import { readFile } from "node:fs/promises";
import path from "node:path";
import { projectColumns } from "../../compiler/index.js";
import { createReport, renderHuman } from "../../diagnostics/index.js";
import {
  createCachedExecutor,
  createDatabaseStore,
  createDuckDbExecutor,
  nodeProjectHost,
} from "../../node/index.js";
import { answerQuery, answerText, parseMetricQuery, queryDashboard } from "../../query/index.js";
import { loadProject, parseDiagnostics } from "../../spec/index.js";
import type { CommandHelp } from "../help.js";
import { type CommandContext, type CommandResult, EXIT } from "../io.js";
import { usageError } from "../usage.js";
import { exitCodeFor } from "./check.js";
import type { CreateSqlExecutor } from "./explain.js";

export const queryHelp: CommandHelp = {
  name: "query",
  summary:
    "Answer a question about metrics with the numbers a dashboard would show: a value, a series by time, or a table by columns, each with its formatted text and where it came from.",
  usage:
    "hatchmark query <metric>... [--range <range>] [--as-of <date>] [--compare <comparison>] [--grain <grain>] [--by <column>]... [--where <filter>]... [--segment <name>]... [--sort <name>[:asc|desc]] [--limit <n>] [--dashboard <name>] | --query <json|@file|->",
  options: [
    {
      flag: "<metric>...",
      description: "One to six metric names: their file names under metrics/.",
    },
    {
      flag: "--range <range>",
      description:
        "A named range such as last_90_days, last_complete_quarter or year_to_date, or first..last days such as 2026-01-01..2026-03-31 (both included). Defaults to the dashboard's period with --dashboard, else last_12_months.",
    },
    {
      flag: "--as-of <date>",
      description: "latest_data (default), latest_common_data or YYYY-MM-DD.",
    },
    {
      flag: "--compare <comparison>",
      description:
        "none, previous_period or previous_year, for single values. Defaults to the dashboard's comparison, else previous_period.",
    },
    {
      flag: "--grain <grain>",
      description: "day, week, month, quarter or year: answers with a series instead of one value.",
    },
    {
      flag: "--by <column>",
      description:
        "Group by a column: one value per group with a total. Repeat for two columns. With --grain, splits the series by one column.",
    },
    {
      flag: "--where <filter>",
      description:
        "Keep rows where a column compares to a value: region=West, channel=Direct,Retail (any of), region!=West, amount>=100. Repeat to require several. Use --query for between, is_null and not_null.",
    },
    {
      flag: "--segment <name>",
      description: "Turn a segment on. Repeat for several, combined with AND.",
    },
    {
      flag: "--sort <name>[:asc|desc]",
      description:
        "With --by: order groups by a metric or a by column (default the first metric, desc).",
    },
    {
      flag: "--limit <n>",
      description:
        "With --by: keep this many groups, 1 to 500 (default 50); the rest fold into an Other row.",
    },
    {
      flag: "--dashboard <name>",
      description:
        "Read the numbers as that dashboard shows them: its period, select defaults and default segments.",
    },
    {
      flag: "--query <json|@file|->",
      description:
        "The whole question as one MetricQuery JSON object, inline, from a file, or from standard input. It takes every range form and every filter operator except in_table and not_in_table, which belong in a segment, and cannot be combined with the other options.",
    },
  ],
  example: {
    command: "hatchmark query revenue --range last_complete_quarter --compare previous_year --json",
    description:
      'Prints {"format_version":"1","ok":true,"kind":"value","values":[{"metric":"revenue","value":4820000,"formatted":"$4.82M",...}],...}.',
  },
};

export interface QueryFlags {
  range?: string;
  asOf?: string;
  compare?: string;
  grain?: string;
  by: string[];
  where: string[];
  segments: string[];
  sort?: string;
  limit?: string;
  dashboard?: string;
  query?: string;
}

const HELP = "run hatchmark query --help";
const DAYS = /^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/;
const WHERE = /^([^!<>=]+)(!=|>=|<=|=|>|<)(.*)$/;
const OPS = { "=": "eq", "!=": "neq", ">": "gt", ">=": "gte", "<": "lt", "<=": "lte" } as const;
const NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?$/;

function calendarDay(day: string): Date | undefined {
  const date = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== day ? undefined : date;
}

type Input = { input: unknown } | { error: CommandResult };

const scalar = (text: string): string | number =>
  NUMBER.test(text) && String(Number(text)) === text ? Number(text) : text;

const fail = (...args: Parameters<typeof usageError>) => ({ error: usageError(...args) });

function whereFilter(raw: string): { filter: Record<string, unknown> } | { error: CommandResult } {
  const match = WHERE.exec(raw);
  const [, column, symbol, value] = match ?? [];
  if (column === undefined || symbol === undefined || value === undefined || value === "") {
    return fail("HM0002", `--where "${raw}" is not <column><operator><value>`, {
      help: "pass a filter such as --where region=West, --where amount>=100 or --where channel=Direct,Retail",
    });
  }
  const op = OPS[symbol as keyof typeof OPS];
  const values = value.split(",");
  if (values.length > 1) {
    if (op !== "eq" && op !== "neq") {
      return fail("HM0002", `--where "${raw}" lists several values for ${symbol}`, {
        help: "several values work with = (any of) and != (none of)",
      });
    }
    return {
      filter: {
        column: column.trim(),
        op: op === "eq" ? "in" : "not_in",
        values: values.map(scalar),
      },
    };
  }
  return { filter: { column: column.trim(), op, value: scalar(value) } };
}

async function readQuery(ctx: CommandContext, raw: string, stdin: () => Promise<string>) {
  if (raw === "-") return stdin();
  if (raw.startsWith("@")) return readFile(path.resolve(ctx.root, raw.slice(1)), "utf8");
  return raw;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function queryInput(
  ctx: CommandContext,
  metrics: string[],
  flags: QueryFlags,
  stdin: () => Promise<string>,
): Promise<Input> {
  const { query, by, where, segments, ...rest } = flags;
  const others = [
    ...metrics,
    ...by,
    ...where,
    ...segments,
    ...Object.values(rest).filter((v) => v !== undefined),
  ];
  if (query !== undefined) {
    if (others.length > 0) {
      return fail(
        "HM0002",
        "--query takes the whole question; it cannot be combined with metrics or other options",
        {
          help: "put every part of the question in the --query JSON, or drop --query and use options",
        },
      );
    }
    let text: string;
    try {
      text = await readQuery(ctx, query, stdin);
    } catch (error) {
      return fail(
        "HM0002",
        `cannot read --query ${query}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      return { input: JSON.parse(text) as unknown };
    } catch (error) {
      return fail(
        "HM0002",
        `--query is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        {
          help: HELP,
        },
      );
    }
  }
  if (metrics.length === 0) {
    return fail("HM0003", "query needs at least one metric name", {
      help: 'run hatchmark query revenue, or hatchmark query --query \'{"metrics":["revenue"]}\'',
    });
  }
  const filters: Record<string, unknown>[] = [];
  for (const raw of where) {
    const parsed = whereFilter(raw);
    if ("error" in parsed) return parsed;
    filters.push(parsed.filter);
  }
  const days = flags.range === undefined ? null : DAYS.exec(flags.range);
  const [, first, last] = days ?? [];
  let range: unknown = flags.range;
  if (first !== undefined && last !== undefined) {
    const start = calendarDay(first);
    const end = calendarDay(last);
    if (start === undefined || end === undefined) {
      return fail("HM0002", `--range ${flags.range} names a day that is not on the calendar`, {
        input: flags.range as string,
        help: "pass first..last as YYYY-MM-DD days, such as 2026-01-01..2026-03-31",
      });
    }
    end.setUTCDate(end.getUTCDate() + 1);
    range = { start: first, end: end.toISOString().slice(0, 10) };
  }
  const sortParts = flags.sort?.split(":") ?? [];
  const [sortBy, order = "desc", ...extra] = sortParts;
  if (
    flags.sort !== undefined &&
    (sortBy === "" || extra.length > 0 || (order !== "asc" && order !== "desc"))
  ) {
    return fail("HM0002", `--sort "${flags.sort}" is not <name>[:asc|desc]`, {
      input: flags.sort,
      help: "pass a metric or by column, optionally with :asc or :desc, such as --sort revenue:asc",
    });
  }
  const limit = flags.limit === undefined ? undefined : Number(flags.limit);
  if (limit !== undefined && (flags.limit?.trim() === "" || !Number.isInteger(limit))) {
    return fail("HM0002", "--limit must be a whole number", {
      input: flags.limit as string,
      help: HELP,
    });
  }
  return {
    input: {
      metrics,
      ...(range !== undefined ? { range } : {}),
      ...(flags.asOf !== undefined ? { as_of: flags.asOf } : {}),
      ...(flags.compare !== undefined ? { compare: flags.compare } : {}),
      ...(flags.grain !== undefined ? { grain: flags.grain } : {}),
      ...(by.length > 0 ? { by } : {}),
      ...(filters.length > 0 ? { filters } : {}),
      ...(segments.length > 0 ? { segments } : {}),
      ...(sortBy !== undefined ? { sort: { by: sortBy, order } } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(flags.dashboard !== undefined ? { dashboard: flags.dashboard } : {}),
    },
  };
}

export async function query(
  ctx: CommandContext,
  positionals: string[],
  flags: QueryFlags,
  createExecutor: CreateSqlExecutor = createDuckDbExecutor,
  stdin: () => Promise<string> = readStdin,
): Promise<CommandResult> {
  const decoded = await queryInput(ctx, positionals, flags, stdin);
  if ("error" in decoded) return decoded.error;
  const parsed = parseMetricQuery(decoded.input);
  if (parsed.query === undefined) {
    const report = createReport(parsed.diagnostics);
    return { exitCode: EXIT.usage, json: report, human: renderHuman(report, { color: ctx.color }) };
  }
  const databases = createDatabaseStore({ root: ctx.root, env: ctx.io.env, readOnly: true });
  const { project, diagnostics: loaded } = await loadProject(
    nodeProjectHost(ctx.root, ctx.io.env, databases),
  );
  if (project === undefined || project.config.spec === undefined) {
    await databases.close();
    const report = createReport([
      ...loaded,
      ...(project === undefined ? [] : parseDiagnostics(project)),
    ]);
    return { exitCode: EXIT.usage, json: report, human: renderHuman(report, { color: ctx.color }) };
  }
  const config = project.config.spec;
  const built = queryDashboard(project, parsed.query).project;
  databases.project(projectColumns(project, ...(built === undefined ? [] : [built])));
  const executor = await createCachedExecutor({
    root: ctx.root,
    config,
    createInner: (root) => createExecutor({ root, config, databases }),
    readOnly: true,
    databases,
  });
  try {
    const { answer, diagnostics } = await answerQuery(project, parsed.query, executor, new Date());
    const report = createReport(diagnostics);
    if (answer === undefined || report.error_count > 0) {
      return {
        exitCode: exitCodeFor(report.diagnostics, false),
        json: report,
        human: renderHuman(report, { color: ctx.color }),
      };
    }
    const warnings =
      report.warning_count > 0 ? `${renderHuman(report, { color: ctx.color })}\n\n` : "";
    return {
      exitCode: EXIT.ok,
      json: { ...report, ...answer },
      human: ctx.quiet && warnings === "" ? "" : `${warnings}${answerText(answer)}`,
    };
  } finally {
    await executor.close();
    await databases.close();
  }
}
