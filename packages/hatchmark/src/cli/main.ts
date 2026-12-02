import path from "node:path";
import { type ParseArgsConfig, parseArgs } from "node:util";
import { VERSION } from "@hatchmark/render/version.js";
import "../geo/counties.js";
import { build, buildHelp } from "./commands/build.js";
import { check, checkHelp } from "./commands/check.js";
import { data, dataHelp } from "./commands/data.js";
import { dev, devHelp } from "./commands/dev.js";
import { docs, docsHelp } from "./commands/docs.js";
import { doctor, doctorHelp } from "./commands/doctor.js";
import { explain, explainHelp } from "./commands/explain.js";
import { init, initHelp } from "./commands/init.js";
import { mcp, mcpHelp } from "./commands/mcp.js";
import { query, queryHelp } from "./commands/query.js";
import { render, renderHelp } from "./commands/render.js";
import { schema, schemaHelp } from "./commands/schema.js";
import { serve, serveHelp } from "./commands/serve.js";
import { skills, skillsHelp } from "./commands/skills.js";
import { suggest, suggestHelp } from "./commands/suggest.js";
import { telemetry, telemetryHelp } from "./commands/telemetry.js";
import { test, testFailed, testHelp } from "./commands/test.js";
import { version, versionHelp } from "./commands/version.js";
import { type CommandHelp, GLOBAL_OPTIONS, renderCommandHelp, renderTopHelp } from "./help.js";
import {
  type CliIO,
  type CommandContext,
  type CommandResult,
  EXIT,
  type OutputMode,
  type PrintedResult,
} from "./io.js";
import { errorCodes, recordCommand } from "./telemetry.js";
import { usageError } from "./usage.js";

type Options = NonNullable<ParseArgsConfig["options"]>;
type Flags = Record<string, string | boolean | string[] | undefined>;

interface Command {
  help: CommandHelp;
  options: Options;
  run(
    ctx: CommandContext,
    positionals: string[],
    flags: Flags,
  ): CommandResult | PrintedResult | Promise<CommandResult | PrintedResult>;
  /** Shapes an error report the command itself didn't produce: a usage error found before it runs, or an internal error. */
  failed?(result: CommandResult): CommandResult;
}

const GLOBAL: Options = {
  json: { type: "boolean" },
  format: { type: "string" },
  cwd: { type: "string" },
  quiet: { type: "boolean" },
  "no-color": { type: "boolean" },
  yes: { type: "boolean", short: "y" },
  help: { type: "boolean", short: "h" },
};

const COMMANDS: Record<string, Command> = {
  init: {
    help: initHelp,
    options: {
      template: { type: "string" },
      name: { type: "string" },
      force: { type: "boolean" },
    },
    run: (ctx, positionals, flags) =>
      init(ctx, positionals, {
        ...(typeof flags.template === "string" ? { template: flags.template } : {}),
        ...(typeof flags.name === "string" ? { name: flags.name } : {}),
        force: flags.force === true,
      }),
  },
  check: {
    help: checkHelp,
    options: {
      strict: { type: "boolean" },
      sql: { type: "boolean" },
    },
    run: (ctx, positionals, flags) =>
      check(ctx, positionals, {
        strict: flags.strict === true,
        sql: flags.sql === true,
      }),
  },
  data: {
    help: dataHelp,
    options: { limit: { type: "string" } },
    run: (ctx, positionals, flags) =>
      data(ctx, positionals, typeof flags.limit === "string" ? { limit: flags.limit } : {}),
  },
  build: {
    help: buildHelp,
    options: {
      out: { type: "string" },
      "no-cache": { type: "boolean" },
      split: { type: "boolean" },
      "split-manifest": { type: "string" },
    },
    run: (ctx, positionals, flags) =>
      positionals.length > 0
        ? usageError("HM0002", `unexpected argument "${positionals[0]}"`, {
            help: "run hatchmark build --help",
          })
        : build(ctx, {
            ...(typeof flags.out === "string" ? { out: flags.out } : {}),
            cache: flags["no-cache"] !== true,
            ...(flags.split === true ? { split: true } : {}),
            ...(typeof flags["split-manifest"] === "string"
              ? { splitManifest: flags["split-manifest"] }
              : {}),
          }),
  },
  render: {
    help: renderHelp,
    options: {
      block: { type: "string" },
      out: { type: "string" },
      width: { type: "string" },
      scale: { type: "string" },
      theme: { type: "string" },
      filter: { type: "string", multiple: true },
      paper: { type: "string" },
      landscape: { type: "boolean" },
      "page-pngs": { type: "boolean" },
      "install-browser": { type: "boolean" },
    },
    run: (ctx, positionals, flags) =>
      render(ctx, positionals, {
        ...(typeof flags.block === "string" ? { block: flags.block } : {}),
        ...(typeof flags.out === "string" ? { out: flags.out } : {}),
        ...(typeof flags.width === "string" ? { width: flags.width } : {}),
        ...(typeof flags.scale === "string" ? { scale: flags.scale } : {}),
        ...(typeof flags.theme === "string" ? { theme: flags.theme } : {}),
        filters: Array.isArray(flags.filter) ? flags.filter : [],
        installBrowser: flags["install-browser"] === true,
        ...(typeof flags.paper === "string" ? { paper: flags.paper } : {}),
        landscape: flags.landscape === true,
        pagePngs: flags["page-pngs"] === true,
      }),
  },
  dev: {
    help: devHelp,
    options: { port: { type: "string" }, host: { type: "string" }, open: { type: "boolean" } },
    run: (ctx, positionals, flags) =>
      positionals.length > 0
        ? usageError("HM0002", `unexpected argument "${positionals[0]}"`, {
            help: "run hatchmark dev --help",
          })
        : dev(ctx, {
            ...(typeof flags.port === "string" ? { port: flags.port } : {}),
            ...(typeof flags.host === "string" ? { host: flags.host } : {}),
            open: flags.open === true,
          }),
  },
  serve: {
    help: serveHelp,
    options: {
      every: { type: "string" },
      at: { type: "string" },
      tz: { type: "string" },
      timeout: { type: "string" },
      port: { type: "string" },
      host: { type: "string" },
      "state-dir": { type: "string" },
      out: { type: "string" },
    },
    run: (ctx, positionals, flags) => {
      if (positionals.length > 0) {
        return usageError("HM0002", `unexpected argument "${positionals[0]}"`, {
          help: "run hatchmark serve --help",
        });
      }
      const text = (name: string) => (typeof flags[name] === "string" ? flags[name] : undefined);
      return serve(ctx, {
        ...(text("every") !== undefined ? { every: text("every") as string } : {}),
        ...(text("at") !== undefined ? { at: text("at") as string } : {}),
        ...(text("tz") !== undefined ? { tz: text("tz") as string } : {}),
        ...(text("timeout") !== undefined ? { timeout: text("timeout") as string } : {}),
        ...(text("port") !== undefined ? { port: text("port") as string } : {}),
        ...(text("host") !== undefined ? { host: text("host") as string } : {}),
        ...(text("state-dir") !== undefined ? { stateDir: text("state-dir") as string } : {}),
        ...(text("out") !== undefined ? { out: text("out") as string } : {}),
      });
    },
  },
  docs: {
    help: docsHelp,
    options: { search: { type: "string" }, limit: { type: "string" } },
    run: (_ctx, positionals, flags) =>
      docs(positionals, {
        ...(typeof flags.search === "string" ? { search: flags.search } : {}),
        ...(typeof flags.limit === "string" ? { limit: flags.limit } : {}),
      }),
  },
  schema: { help: schemaHelp, options: {}, run: (ctx, positionals) => schema(ctx, positionals) },
  explain: {
    help: explainHelp,
    options: { dashboard: { type: "string" }, block: { type: "string" } },
    run: (ctx, positionals, flags) =>
      explain(ctx, positionals, {
        ...(typeof flags.dashboard === "string" ? { dashboard: flags.dashboard } : {}),
        ...(typeof flags.block === "string" ? { block: flags.block } : {}),
      }),
  },
  query: {
    help: queryHelp,
    options: {
      range: { type: "string" },
      "as-of": { type: "string" },
      compare: { type: "string" },
      grain: { type: "string" },
      by: { type: "string", multiple: true },
      where: { type: "string", multiple: true },
      segment: { type: "string", multiple: true },
      sort: { type: "string" },
      limit: { type: "string" },
      dashboard: { type: "string" },
      query: { type: "string" },
    },
    run: (ctx, positionals, flags) => {
      const text = (key: string) =>
        typeof flags[key] === "string" ? (flags[key] as string) : undefined;
      const list = (key: string) => (Array.isArray(flags[key]) ? (flags[key] as string[]) : []);
      const named = {
        range: text("range"),
        asOf: text("as-of"),
        compare: text("compare"),
        grain: text("grain"),
        sort: text("sort"),
        limit: text("limit"),
        dashboard: text("dashboard"),
        query: text("query"),
      };
      return query(ctx, positionals, {
        ...Object.fromEntries(Object.entries(named).filter(([, v]) => v !== undefined)),
        by: list("by"),
        where: list("where"),
        segments: list("segment"),
      });
    },
  },
  mcp: { help: mcpHelp, options: {}, run: (ctx) => mcp(ctx) },
  skills: {
    help: skillsHelp,
    options: { agent: { type: "string" }, scope: { type: "string" }, force: { type: "boolean" } },
    run: (ctx, positionals, flags) =>
      skills(ctx, positionals, {
        ...(typeof flags.agent === "string" ? { agent: flags.agent } : {}),
        ...(typeof flags.scope === "string" ? { scope: flags.scope } : {}),
        force: flags.force === true,
      }),
  },
  telemetry: {
    help: telemetryHelp,
    options: {},
    run: (ctx, positionals) => telemetry(ctx, positionals),
  },
  test: {
    help: testHelp,
    options: {},
    run: (ctx, positionals) => test(ctx, positionals),
    failed: testFailed,
  },
  version: { help: versionHelp, options: {}, run: (ctx) => version(ctx) },
  doctor: { help: doctorHelp, options: {}, run: (ctx) => doctor(ctx) },
  suggest: {
    help: suggestHelp,
    options: {
      title: { type: "string" },
      body: { type: "string" },
      email: { type: "string" },
      component: { type: "string" },
      code: { type: "string", multiple: true },
      from: { type: "string" },
    },
    run: (ctx, positionals, flags) =>
      suggest(ctx, positionals, {
        ...(typeof flags.title === "string" ? { title: flags.title } : {}),
        ...(typeof flags.body === "string" ? { body: flags.body } : {}),
        ...(typeof flags.email === "string" ? { email: flags.email } : {}),
        ...(typeof flags.component === "string" ? { component: flags.component } : {}),
        codes: Array.isArray(flags.code) ? flags.code : [],
        ...(typeof flags.from === "string" ? { from: flags.from } : {}),
        yes: flags.yes === true,
      }),
  },
};

const COMMAND_NAMES = Object.keys(COMMANDS);

function lookup(name: string | undefined): Command | undefined {
  return name !== undefined && Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
}

function helpJson(help: CommandHelp) {
  return {
    format_version: "1",
    command: help.name,
    summary: help.summary,
    usage: help.usage,
    options: help.options,
    global_options: GLOBAL_OPTIONS,
    example: help.example,
  };
}

function helpResult(help: CommandHelp | undefined): CommandResult {
  const commands = COMMAND_NAMES.map((n) => COMMANDS[n]?.help as CommandHelp);
  return {
    exitCode: EXIT.ok,
    json:
      help === undefined
        ? {
            format_version: "1",
            version: VERSION,
            commands: commands.map((c) => ({ name: c.name, summary: c.summary, usage: c.usage })),
            global_options: GLOBAL_OPTIONS,
            exit_codes: { ok: 0, check: 1, usage: 2, environment: 3, internal: 4 },
          }
        : helpJson(help),
    human: help === undefined ? renderTopHelp(commands, VERSION) : renderCommandHelp(help),
  };
}

async function outputMode(io: CliIO, flags: Flags): Promise<OutputMode | CommandResult> {
  if (flags.format !== undefined && flags.format !== true) {
    if (flags.format === "json" || flags.format === "human") return flags.format;
    return usageError("HM0002", `unknown --format "${String(flags.format)}"`, {
      expected: ["human", "json"],
      input: String(flags.format),
    });
  }
  if (flags.json === true) return "json";
  if (!io.stdoutIsTTY) return "json";
  return (await io.isAgent()) ? "json" : "human";
}

interface Outcome {
  command: string | null;
  root: string;
  codes: string[];
}

function print(
  io: CliIO,
  mode: OutputMode,
  result: CommandResult | PrintedResult,
  outcome: Outcome,
): number {
  if ("printed" in result) return result.exitCode;
  outcome.codes = errorCodes(result.json);
  if (mode === "json") io.stdout(`${JSON.stringify(result.json)}\n`);
  else if (result.human !== "") io.stdout(`${result.human}\n`);
  return result.exitCode;
}

export async function run(argv: readonly string[], io: CliIO): Promise<number> {
  const started = performance.now();
  const outcome: Outcome = { command: null, root: io.cwd, codes: [] };
  const exitCode = await dispatch(argv, io, outcome);
  await recordCommand(io, { ...outcome, durationMs: performance.now() - started });
  return exitCode;
}

async function dispatch(argv: readonly string[], io: CliIO, outcome: Outcome): Promise<number> {
  const everyOption: Options = Object.assign(
    {},
    GLOBAL,
    ...Object.values(COMMANDS).map((c) => c.options),
  );
  const loose = parseArgs({
    args: [...argv],
    options: everyOption,
    allowPositionals: true,
    strict: false,
  });
  const name = loose.positionals[0];
  const command = lookup(name);
  outcome.command =
    name === undefined || name === "help" ? "help" : command === undefined ? null : name;
  if (typeof loose.values.cwd === "string") outcome.root = path.resolve(io.cwd, loose.values.cwd);
  const looseMode = await outputMode(io, loose.values as Flags);
  const fallbackMode: OutputMode =
    typeof looseMode === "string"
      ? looseMode
      : ((await outputMode(io, { ...(loose.values as Flags), format: undefined })) as OutputMode);
  const options: Options = { ...GLOBAL, ...(command?.options ?? {}) };
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({ args: [...argv], options, allowPositionals: true, strict: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const flag = /'(-{1,2}[^' ]+)/.exec(message)?.[1];
    const known = Object.keys(options).map((o) => `--${o}`);
    const unknown = /^Unknown option/.test(message) && flag !== undefined;
    const result = usageError(
      "HM0002",
      unknown ? `unknown option ${flag}` : (message.split(". ")[0] ?? message),
      {
        expected: known,
        ...(flag ? { input: flag } : {}),
        help: `run hatchmark ${name ?? ""} --help`.replace("  ", " "),
      },
    );
    return print(io, fallbackMode, command?.failed?.(result) ?? result, outcome);
  }
  const flags = parsed.values as Flags;
  const positionals = parsed.positionals.slice(1);

  const mode = await outputMode(io, flags);
  if (typeof mode !== "string") {
    return print(io, fallbackMode, command?.failed?.(mode) ?? mode, outcome);
  }

  if (name === undefined || name === "help") {
    const topic = name === "help" ? positionals[0] : undefined;
    const target = lookup(topic);
    if (topic !== undefined && target === undefined) {
      return print(
        io,
        mode,
        usageError("HM0001", `unknown command "${topic}"`, {
          expected: COMMAND_NAMES,
          input: topic,
        }),
        outcome,
      );
    }
    return print(io, mode, helpResult(target?.help), outcome);
  }
  if (command === undefined) {
    return print(
      io,
      mode,
      usageError("HM0001", `unknown command "${name}"`, { expected: COMMAND_NAMES, input: name }),
      outcome,
    );
  }
  if (flags.help === true) return print(io, mode, helpResult(command.help), outcome);

  const ctx: CommandContext = {
    io,
    root: path.resolve(io.cwd, typeof flags.cwd === "string" ? flags.cwd : "."),
    mode,
    color:
      mode === "human" &&
      io.stdoutIsTTY &&
      flags["no-color"] !== true &&
      io.env.NO_COLOR === undefined,
    quiet: flags.quiet === true,
  };
  try {
    return print(io, mode, await command.run(ctx, positionals, flags), outcome);
  } catch (error) {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
    io.stderr(`hatchmark: internal error, please report it with this output\n${detail}\n`);
    outcome.codes = ["HM9001"];
    if (mode === "json") {
      const internal: CommandResult = {
        exitCode: EXIT.internal,
        human: "",
        json: {
          format_version: "1",
          ok: false,
          error_count: 1,
          warning_count: 0,
          diagnostics: [
            {
              code: "HM9001",
              severity: "error",
              message: `internal error: ${error instanceof Error ? error.message : String(error)}`,
              docs: "hatchmark explain HM9001",
            },
          ],
        },
      };
      io.stdout(`${JSON.stringify((command.failed?.(internal) ?? internal).json)}\n`);
    }
    return EXIT.internal;
  }
}
