import path from "node:path";
import {
  checkedOnce,
  type DistinctSet,
  distinctChecks,
  type ExplainedQuery,
  explainDashboard,
  explainDefaults,
  type MapMatchReport,
  matchDiagnostics,
  matchReports,
  missingAxisColumns,
  planDashboard,
  projectColumns,
  readsNoData,
  repeatedRegionOptions,
  runDashboard,
  symbolSizeDiagnostics,
  thresholdScaleDiagnostics,
  unusedPeriods,
} from "../../compiler/index.js";
import {
  createReport,
  type Diagnostic,
  docsCommand,
  isUnsupportedFeature,
  renderHuman,
} from "../../diagnostics/index.js";
import { nodeProjectHost } from "../../node/host.js";
import { createDatabaseStore, createDuckDbExecutor } from "../../node/index.js";
import {
  blockId,
  CONFIG_FILE,
  checkReferences,
  dashboardDependencies,
  leafBlocks,
  loadProject,
  parseDiagnostics,
  sourceTables,
} from "../../spec/index.js";
import type { CommandHelp } from "../help.js";
import { type CommandContext, type CommandResult, EXIT, type ExitCode } from "../io.js";
import { distinctSets } from "./build.js";
import { type CreateSqlExecutor, renderQueries } from "./explain.js";
import { asksInTerminal, suggestHint } from "./suggest.js";

export const checkHelp: CommandHelp = {
  name: "check",
  summary: "Check the project's files: YAML syntax, spec shape, and references between files.",
  usage: "hatchmark check [paths...] [--strict] [--sql]",
  options: [
    {
      flag: "[paths...]",
      description: "Only report diagnostics for these files or directories, relative to --cwd.",
    },
    { flag: "--strict", description: "Exit 1 on warnings too." },
    {
      flag: "--sql",
      description:
        "Also print the SQL every block runs, as build runs it with the filter defaults (JSON: sql).",
    },
  ],
  example: {
    command: "hatchmark check --json",
    description:
      'Prints {"format_version":"1","ok":true,...}; see docs/reference/diagnostics.md for the format.',
  },
};

const ENVIRONMENT_CODES = new Set([
  "HM1001",
  "HM2010",
  "HM2040",
  "HM2041",
  "HM2044",
  "HM2047",
  "HM2053",
  "HM2054",
  "HM2056",
  "HM2059",
]);

const LEFT_OUT_CODES = new Set(["HM4002", "HM4023"]);

export function exitCodeFor(diagnostics: readonly Diagnostic[], strict: boolean): ExitCode {
  const errors = diagnostics.filter((d) => d.severity === "error");
  if (errors.some((d) => d.file === CONFIG_FILE && !ENVIRONMENT_CODES.has(d.code)))
    return EXIT.usage;
  if (errors.length > 0)
    return errors.every((d) => ENVIRONMENT_CODES.has(d.code)) ? EXIT.environment : EXIT.check;
  if (strict && diagnostics.some((d) => d.severity === "warning")) return EXIT.check;
  return EXIT.ok;
}

export async function check(
  ctx: CommandContext,
  positionals: string[],
  flags: { strict?: boolean; sql?: boolean },
  createExecutor: CreateSqlExecutor = createDuckDbExecutor,
): Promise<CommandResult> {
  const databases = createDatabaseStore({ root: ctx.root, env: ctx.io.env, readOnly: true });
  const { project, diagnostics: loadDiagnostics } = await loadProject(
    nodeProjectHost(ctx.root, ctx.io.env, databases),
  );
  if (project === undefined) {
    const report = createReport(loadDiagnostics);
    return { exitCode: EXIT.usage, json: report, human: renderHuman(report, { color: ctx.color }) };
  }
  const prefixes = positionals.map((p) =>
    path.relative(ctx.root, path.resolve(ctx.root, p)).split(path.sep).join("/"),
  );
  const selected = (file: string | undefined) =>
    prefixes.length === 0 ||
    file === undefined ||
    file === CONFIG_FILE ||
    prefixes.some((p) => p === "" || file === p || file.startsWith(`${p}/`));
  let diagnostics = [...parseDiagnostics(project), ...loadDiagnostics, ...checkReferences(project)];
  const projectErrors = diagnostics.some((d) => d.severity === "error");
  diagnostics.push(...explainDefaults(project));
  diagnostics = diagnostics.filter((d) => selected(d.file));
  for (const [name, file] of [...project.dashboards].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (!selected(file.file)) continue;
    diagnostics.push(...repeatedRegionOptions(project, name));
    if (projectErrors) continue;
    const planned = planDashboard(project, name);
    diagnostics.push(
      ...planned.diagnostics.filter((d) => LEFT_OUT_CODES.has(d.code) && selected(d.file)),
      ...(planned.plan === undefined ? [] : missingAxisColumns(project, name, planned.plan)),
      ...(planned.plan !== undefined && readsNoData(planned.plan) ? unusedPeriods(file) : []),
    );
  }

  const sql: { dashboard: string; block: string; queries: ExplainedQuery[] }[] = [];
  const config = project.config.spec;
  databases.project(projectColumns(project));
  if (
    flags.sql === true &&
    config !== undefined &&
    !diagnostics.some((d) => d.severity === "error")
  ) {
    const executor = await createExecutor({
      root: ctx.root,
      config,
      databases,
      state: databases.state,
    });
    try {
      const crossed = checkedOnce({ ...project, crossfilter: true });
      for (const [name, file] of [...project.dashboards].sort(([a], [b]) => (a < b ? -1 : 1))) {
        if (!selected(file.file)) continue;
        const explained = await explainDashboard(crossed, name, executor, undefined, new Date());
        const seen = new Set(diagnostics.map((d) => JSON.stringify(d)));
        diagnostics.push(
          ...explained.diagnostics.filter((d) => selected(d.file) && !seen.has(JSON.stringify(d))),
        );
        const outside = explained.diagnostics.filter(
          (d) => d.severity === "error" && !selected(d.file),
        );
        if (explained.blocks === undefined && outside.length > 0) {
          const files = [...new Set(outside.map((d) => d.file ?? "the project"))].join(", ");
          diagnostics.push({
            code: "HM2015",
            severity: "error",
            message: `cannot print the SQL of dashboard "${name}": errors in ${files} keep it from building`,
            file: file.file,
            help: "run hatchmark check without paths to see them",
            docs: docsCommand("HM2015"),
          });
        }
        for (const block of explained.blocks ?? []) {
          sql.push({ dashboard: name, block: block.blockId, queries: block.queries });
        }
      }
    } finally {
      await executor.close();
    }
  }
  const maps: MapMatchReport[] = [];
  const sources = config?.sources ?? {};
  const unread = (name: string) =>
    [...dashboardDependencies(project, name).sources].some((s) =>
      sourceTables(sources, s).some((t) => project.missingData.has(t)),
    );
  const mapped = [...project.dashboards].filter(
    ([name, file]) =>
      selected(file.file) &&
      leafBlocks(file.spec?.blocks ?? []).some(({ block }) => block.type === "map") &&
      !unread(name),
  );
  if (
    mapped.length > 0 &&
    config !== undefined &&
    !diagnostics.some((d) => d.severity === "error")
  ) {
    const executor = await createExecutor({
      root: ctx.root,
      config,
      databases,
      state: databases.state,
    });
    try {
      const shared = checkedOnce(project);
      for (const [name, file] of mapped.sort(([a], [b]) => (a < b ? -1 : 1))) {
        const blocks = new Set(
          leafBlocks(file.spec?.blocks ?? []).flatMap(({ block, index }) =>
            block.type === "map" ? [blockId(block, index)] : [],
          ),
        );
        const run = await runDashboard(shared, name, executor, new Date(), {}, { blocks });
        const seen = new Set(diagnostics.map((d) => JSON.stringify(d)));
        if (run.data === undefined) {
          diagnostics.push(...run.diagnostics.filter((d) => !seen.has(JSON.stringify(d))));
          continue;
        }
        maps.push(...matchReports(run.data));
        diagnostics.push(...matchDiagnostics(project, run.data));
        diagnostics.push(...symbolSizeDiagnostics(project, name, [run.data]));
        diagnostics.push(...thresholdScaleDiagnostics(project, name, [run.data]));
      }
    } finally {
      await executor.close();
    }
  }
  const distinct: DistinctSet[] = [];
  const multiple = [...project.dashboards].filter(
    ([name, file]) =>
      selected(file.file) &&
      (file.spec?.filters ?? []).some((f) => f.type === "select" && f.multiple === true) &&
      !unread(name),
  );
  if (
    multiple.length > 0 &&
    config !== undefined &&
    !diagnostics.some((d) => d.severity === "error")
  ) {
    const executor = await createExecutor({
      root: ctx.root,
      config,
      databases,
      state: databases.state,
    });
    try {
      for (const [name] of multiple.sort(([a], [b]) => (a < b ? -1 : 1))) {
        const run = await distinctChecks(project, name, executor, new Date());
        const seen = new Set(diagnostics.map((d) => JSON.stringify(d)));
        diagnostics.push(...run.diagnostics.filter((d) => !seen.has(JSON.stringify(d))));
        distinct.push(...run.checks.sets);
      }
    } finally {
      await executor.close();
    }
  }
  await databases.close();
  if (projectErrors || diagnostics.some((d) => d.severity === "error"))
    diagnostics = diagnostics.filter((d) => d.code !== "HM4040");
  const blockType = (d: Diagnostic) => {
    const index = /^\/blocks\/(\d+)(?:\/|$)/.exec(d.pointer ?? "")?.[1];
    if (index === undefined) return undefined;
    const dashboard = [...project.dashboards.values()].find((f) => f.file === d.file);
    const type = dashboard?.spec?.blocks?.[Number(index)]?.type;
    return typeof type === "string" ? type : undefined;
  };
  const unsupported = diagnostics
    .filter((d) => isUnsupportedFeature(d.code))
    .map((d) => ({ code: d.code, component: blockType(d) }));
  diagnostics = diagnostics.map((d) =>
    isUnsupportedFeature(d.code)
      ? { ...d, suggest: suggestHint([{ code: d.code, component: blockType(d) }]) }
      : d,
  );
  const report = createReport(diagnostics);
  const quietOk = ctx.quiet && report.ok && report.warning_count === 0;
  const printed = sql.map(
    (b) => `-- block "${b.block}" of dashboard "${b.dashboard}"\n${renderQueries(b.queries)}`,
  );
  const guidance = (await asksInTerminal(ctx))
    ? "It asks for a title and a description, and sends only after you confirm."
    : "Add --title and --body to it; without --yes it prints a preview and sends nothing.";
  const hint =
    unsupported.length > 0
      ? `\n\nMissing something? Suggest it: ${suggestHint(unsupported)}\n${guidance}`
      : "";
  const human = quietOk ? "" : `${renderHuman(report, { color: ctx.color })}${hint}`;
  return {
    exitCode: exitCodeFor(report.diagnostics, flags.strict === true),
    json: {
      ...report,
      ...(flags.sql === true ? { sql } : {}),
      ...(maps.length > 0 ? { maps } : {}),
      ...(distinct.length > 0 ? { distinct_sets: distinctSets(distinct) } : {}),
    },
    human:
      printed.length > 0 ? `${[...printed, human].filter((s) => s !== "").join("\n\n")}` : human,
  };
}
