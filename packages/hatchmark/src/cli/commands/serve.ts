import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "@hatchmark/render/version.js";
import type { Diagnostic } from "../../diagnostics/index.js";
import { nodeMcpHost } from "../../node/mcp.js";
import {
  createMcpHttp,
  MCP_PATH,
  MCP_TOKENS_ENV,
  parseMcpTokens,
  TOKENS_ENV,
} from "../../node/mcp-http.js";
import { operatorEnvironment } from "../../node/network.js";
import {
  ALLOWED_ORIGINS_ENV,
  createApi,
  hasDotSegment,
  parseAllowedOrigins,
} from "../../serve/api.js";
import { createHandler, type ServeView, STATUS_FILE } from "../../serve/http.js";
import {
  type BuildOutcome,
  type Clock,
  createRefresher,
  defaultTimeout,
  graceFor,
  type RunRecord,
  type ServeState,
} from "../../serve/refresher.js";
import {
  describeSchedule,
  isTimeZone,
  parseDuration,
  parseTimes,
  type Schedule,
} from "../../serve/schedule.js";
import { createStateStore } from "../../serve/store.js";
import { syncProject } from "../../serve/workspace.js";
import type { CommandHelp } from "../help.js";
import { type CommandContext, type CommandResult, EXIT, type PrintedResult } from "../io.js";
import { usageError } from "../usage.js";
import { replaceStatus, statusJson, writeOutput } from "./build.js";

export const serveHelp: CommandHelp = {
  name: "serve",
  summary:
    "Rebuild every dashboard on a schedule and serve the last good build over HTTP: one long-running process next to your data. It answers the read-only API at /api/v1, and with HATCHMARK_TOKENS set, AI agents over MCP at /mcp and servers at /embed/v1.",
  usage:
    "hatchmark serve [--every <duration> | --at <HH:MM> [--tz <zone>]] [--timeout <duration>] [--port <n>] [--host <host>] [--state-dir <dir>] [--out <dir>]",
  options: [
    {
      flag: "--every <duration>",
      description:
        "Rebuild this often, counted from the start of each build: 30m, 1h, 1d. Default: 1h. A build that runs longer is followed by the next one at once, never in parallel.",
    },
    {
      flag: "--at <HH:MM>",
      description:
        "Rebuild every day at these times instead, comma separated (06:00,18:00), in --tz.",
    },
    {
      flag: "--tz <zone>",
      description: "The IANA time zone of --at, such as America/New_York. Default: UTC.",
    },
    {
      flag: "--timeout <duration>",
      description:
        "Stop a build that runs longer than this and record it as failed. Default: twice the slowest of the last 20 good builds, at least the interval up to 1h, and 1h until a build succeeds.",
    },
    { flag: "--port <n>", description: "Listen on this port. Default: 8080." },
    {
      flag: "--host <host>",
      description:
        "Listen on this address. Default: localhost only; 0.0.0.0 serves the network, as in the Docker image.",
    },
    {
      flag: "--state-dir <dir>",
      description:
        "Keep the build cache, the builds and the run history here. Default: HATCHMARK_STATE_DIR, else .hatchmark/serve in the project.",
    },
    {
      flag: "--out <dir>",
      description:
        "Also write each good build here, for a separate web server or a sync to object storage.",
    },
  ],
  example: {
    command: "hatchmark serve --at 06:00 --tz America/New_York --host 0.0.0.0",
    description:
      "Builds at once, then every day at 6 AM New York time, and serves the last good build on port 8080 with /healthz, /readyz and /status. Logs one JSON line per build; runs until stopped.",
  },
};

export interface ServeFlags {
  every?: string;
  at?: string;
  tz?: string;
  timeout?: string;
  port?: string;
  host?: string;
  stateDir?: string;
  out?: string;
}

export interface ServeDeps {
  clock: Clock;
  build(options: {
    root: string;
    out: string;
    env: Readonly<Record<string, string | undefined>>;
    signal: AbortSignal;
  }): Promise<BuildOutcome>;
  listen(
    handler: ReturnType<typeof createHandler>,
    port: number,
    host: string,
  ): Promise<{ url: string; close(): Promise<void> }>;
  stopped(): Promise<void>;
  notify(url: string, payload: WebhookPayload): Promise<string | undefined>;
}

export interface WebhookPayload {
  event: "data.late" | "data.recovered";
  text: string;
  at: string;
  schedule: string;
  updated_at: string | null;
  expected_by: string | null;
  last_run: { at: string; ok: boolean; timed_out: boolean; codes: string[] } | null;
}

const WEBHOOK_ATTEMPTS = [0, 5_000, 30_000];

const MINUTE = 60_000;
const KILL_GRACE = 5_000;
const LONGEST_TIMER = 2_147_483_647;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const until = Date.now() + Math.max(0, ms);
    let timer: NodeJS.Timeout;
    const arm = () => {
      const left = until - Date.now();
      if (left <= 0) return done();
      timer = setTimeout(arm, Math.min(left, LONGEST_TIMER));
    };
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done);
    arm();
  });
}

const STOPPED: BuildOutcome = {
  ok: false,
  diagnostics: [],
  message: "the build was stopped before it started",
};

function childBuild(options: Parameters<ServeDeps["build"]>[0]): Promise<BuildOutcome> {
  const bin = fileURLToPath(new URL("../serve-build.js", import.meta.url));
  if (options.signal.aborted) return Promise.resolve(STOPPED);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, options.root, options.out], {
      env: operatorEnvironment(options.env) as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-4000);
    });
    let killer: NodeJS.Timeout | undefined;
    const stop = () => {
      child.kill("SIGTERM");
      killer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE);
    };
    options.signal.addEventListener("abort", stop, { once: true });
    child.on("error", (error) => {
      options.signal.removeEventListener("abort", stop);
      resolve({
        ok: false,
        diagnostics: [],
        message: `the build could not start: ${error.message}`,
      });
    });
    child.on("close", (code) => {
      clearTimeout(killer);
      options.signal.removeEventListener("abort", stop);
      const report = (() => {
        try {
          return JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as {
            diagnostics?: Diagnostic[];
            build?: unknown;
            cache?: { enabled?: boolean; hits?: number; misses?: number };
          };
        } catch {
          return undefined;
        }
      })();
      const cache = report?.cache;
      const build = typeof report?.build === "string" ? report.build : undefined;
      resolve({
        ok: code === 0,
        ...(code === 0 ? { dir: options.out } : {}),
        ...(build !== undefined ? { build } : {}),
        diagnostics: report?.diagnostics ?? [],
        ...(cache?.enabled && typeof cache.hits === "number" && typeof cache.misses === "number"
          ? { cache: { hits: cache.hits, misses: cache.misses } }
          : {}),
        ...(report === undefined
          ? {
              message: `the build exited with ${code === null ? "a signal" : `code ${code}`}${stderr.trim() ? `: ${stderr.trim()}` : ""}`,
            }
          : {}),
      });
    });
  });
}

export const defaultServeDeps: ServeDeps = {
  clock: { now: () => new Date(), sleep },
  build: childBuild,
  listen: (handler, port, host) =>
    new Promise((resolve, reject) => {
      const server = createServer((req, res) => {
        handler(req, res).catch(() => {
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
      });
      server.once("error", reject);
      server.listen(port, host, () => {
        const address = server.address();
        const shown = host === "0.0.0.0" || host === "::" ? "localhost" : host;
        const bound = typeof address === "object" && address !== null ? address.port : port;
        resolve({
          url: `http://${shown.includes(":") ? `[${shown}]` : shown}:${bound}/`,
          close: () =>
            new Promise((done) => {
              server.closeAllConnections();
              server.close(() => done());
            }),
        });
      });
    }),
  stopped: () =>
    new Promise((resolve) => {
      process.once("SIGINT", () => resolve());
      process.once("SIGTERM", () => resolve());
    }),
  async notify(url, payload) {
    let problem = "";
    for (const delay of WEBHOOK_ATTEMPTS) {
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      try {
        const response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", "user-agent": `hatchmark/${VERSION}` },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(10_000),
        });
        if (response.ok) return undefined;
        problem = `the webhook answered ${response.status}`;
      } catch (error) {
        const code = (error as { cause?: { code?: unknown } }).cause?.code;
        problem =
          typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code)
            ? `the webhook could not be reached (${code})`
            : "the webhook could not be reached";
      }
    }
    return problem;
  },
};

export function scheduleFrom(flags: ServeFlags): Schedule | CommandResult {
  if (flags.every !== undefined && flags.at !== undefined) {
    return usageError("HM0002", "--every and --at cannot be used together; choose one");
  }
  if (flags.tz !== undefined && flags.at === undefined) {
    return usageError("HM0002", "--tz applies only to --at");
  }
  if (flags.at !== undefined) {
    const times = parseTimes(flags.at);
    if (times === undefined) {
      return usageError(
        "HM0002",
        `--at must be times of day as HH:MM, comma separated, such as 06:00 or 06:00,18:00, not "${flags.at}"`,
      );
    }
    const timeZone = flags.tz ?? "UTC";
    if (!isTimeZone(timeZone)) {
      return usageError(
        "HM0002",
        `--tz must be an IANA time zone, such as America/New_York or Europe/London, not "${timeZone}"`,
      );
    }
    return { kind: "daily", times, timeZone };
  }
  const text = flags.every ?? "1h";
  const ms = parseDuration(text);
  if (ms === undefined) {
    return usageError(
      "HM0002",
      `--every must be a duration of at least a minute, such as 30m, 1h or 1d, not "${text}"`,
    );
  }
  return { kind: "every", ms, text };
}

function webhookUrl(text: string | undefined): string | undefined | null {
  if (text === undefined || text === "") return undefined;
  try {
    const url = new URL(text);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function errorLines(diagnostics: Diagnostic[], message: string | undefined): string[] {
  return [
    ...(message === undefined ? [] : [message]),
    ...diagnostics
      .filter((d) => d.severity === "error")
      .map((d) => `${d.code} ${d.file ?? ""}${d.file ? ": " : ""}${d.message}`),
  ];
}

export async function serve(
  ctx: CommandContext,
  flags: ServeFlags,
  deps: ServeDeps = defaultServeDeps,
): Promise<CommandResult | PrintedResult> {
  const schedule = scheduleFrom(flags);
  if ("exitCode" in schedule) return schedule;
  const fixedTimeout = flags.timeout === undefined ? undefined : parseDuration(flags.timeout);
  if (flags.timeout !== undefined && fixedTimeout === undefined) {
    return usageError(
      "HM0002",
      `--timeout must be a duration of at least a minute, such as 30m or 2h, not "${flags.timeout}"`,
    );
  }
  const port = flags.port === undefined ? 8080 : Number(flags.port);
  if (!(Number.isInteger(port) && port >= 0 && port <= 65535)) {
    return usageError(
      "HM0002",
      `--port must be a whole number from 0 to 65535, not "${flags.port}"`,
    );
  }
  const root = ctx.root;
  const stateDir = path.resolve(
    ctx.io.cwd,
    flags.stateDir ?? ctx.io.env.HATCHMARK_STATE_DIR ?? path.join(root, ".hatchmark", "serve"),
  );
  if (isInside(root, stateDir) && !isInside(path.join(root, ".hatchmark"), stateDir)) {
    return usageError(
      "HM0002",
      "the state directory must be outside the project or inside its .hatchmark/, because serve copies the project before each build",
    );
  }
  if (isInside(stateDir, root)) {
    return usageError("HM0002", "the state directory must not contain the project");
  }
  const out = flags.out === undefined ? undefined : path.resolve(root, flags.out);
  const webhook = webhookUrl(ctx.io.env.HATCHMARK_WEBHOOK_URL);
  if (webhook === null) {
    return usageError("HM0002", "HATCHMARK_WEBHOOK_URL must be an http or https URL");
  }
  const tokensEnv = ctx.io.env[TOKENS_ENV]?.trim() ? TOKENS_ENV : MCP_TOKENS_ENV;
  const tokens = parseMcpTokens(ctx.io.env[tokensEnv]);
  if (typeof tokens === "string") return usageError("HM0002", `${tokensEnv}: ${tokens}`);
  const allowedOrigins = parseAllowedOrigins(ctx.io.env[ALLOWED_ORIGINS_ENV]);
  if (typeof allowedOrigins === "string")
    return usageError("HM0002", `${ALLOWED_ORIGINS_ENV}: ${allowedOrigins}`);
  const store = createStateStore(stateDir);
  const initial = await store.load();
  const { clock } = deps;
  const log = (event: Record<string, unknown>, human: string) => {
    if (ctx.mode === "json") ctx.io.stdout(`${JSON.stringify(event)}\n`);
    else if (!ctx.quiet || event.ok === false) ctx.io.stdout(`${human}\n`);
  };

  const publicStatus = (state: ServeState, staleAt: Date | undefined) => {
    const last = state.runs[0];
    return {
      updatedAt: state.updated_at === undefined ? undefined : new Date(state.updated_at),
      staleAt,
      lastRun:
        last === undefined
          ? { at: clock.now(), ok: true }
          : { at: new Date(last.started_at), ok: last.ok },
      ...(state.build !== undefined ? { build: state.build } : {}),
    };
  };

  const announce = (event: WebhookPayload["event"], at: Date, state: ServeState) => {
    const last = state.runs[0];
    const serving = state.updated_at ?? null;
    const expected = refresher.staleAt();
    const lastRun =
      last === undefined
        ? ""
        : last.ok
          ? ` The last build, at ${last.started_at}, succeeded.`
          : ` The last build, at ${last.started_at}, ${last.timed_out ? "timed out" : "failed"}${last.codes.length ? ` (${last.codes.join(", ")})` : ""}.`;
    const payload: WebhookPayload = {
      event,
      text:
        event === "data.late"
          ? `Hatchmark: no build has succeeded ${serving ? `since ${serving}` : "yet"}, and one was expected by ${expected?.toISOString() ?? at.toISOString()}.${lastRun} ${serving ? `The dashboards still show data updated ${serving}.` : "No dashboards are served yet."}`
          : `Hatchmark: the build at ${last?.started_at ?? at.toISOString()} succeeded, so the dashboards are up to date again.`,
      at: at.toISOString(),
      schedule: describeSchedule(schedule),
      updated_at: serving,
      expected_by: event === "data.late" ? (expected?.toISOString() ?? null) : null,
      last_run:
        last === undefined
          ? null
          : { at: last.started_at, ok: last.ok, timed_out: last.timed_out, codes: last.codes },
    };
    log(
      { event: event === "data.late" ? "late" : "recovered", at: payload.at, serving },
      event === "data.late"
        ? `Late: no build has succeeded by ${payload.expected_by}`
        : "Recovered: the dashboards are up to date again",
    );
    if (webhook === undefined) return;
    void deps.notify(webhook, payload).then((problem) =>
      log(
        {
          event: "webhook",
          ok: problem === undefined,
          sent: payload.event,
          ...(problem ? { error: problem } : {}),
        },
        problem === undefined
          ? `Sent ${payload.event} to the webhook`
          : `Could not send ${payload.event}: ${problem}`,
      ),
    );
  };

  const exportFailure = (error: unknown) => {
    const code = (error as NodeJS.ErrnoException).code;
    const message = typeof code === "string" ? code : "an unexpected error";
    log(
      { event: "out", ok: false, error: message },
      `Could not write --out (${message}); serving carries on`,
    );
  };

  const refresher = createRefresher({
    schedule,
    timeout: (runs) => fixedTimeout ?? defaultTimeout(schedule, runs),
    clock,
    initial,
    async build(signal) {
      await syncProject(root, store.workspace);
      if (signal.aborted) return STOPPED;
      return deps.build({
        root: store.workspace,
        out: store.newBuildDir(clock.now()),
        env: ctx.io.env,
        signal,
      });
    },
    async settle(state: ServeState, run: RunRecord, previous: string | undefined) {
      await store.save(refresher.state(), [state.current, previous]);
      if (
        run.ok &&
        state.current !== undefined &&
        !(await store.keepAssets(state.current, clock.now()))
      )
        log(
          { event: "assets", ok: false, error: "the build's _hatchmark is not a directory" },
          "Warning: kept no assets from this build because its _hatchmark is a symlink, not a directory",
        );
      if (run.ok && state.late_notified) {
        announce("data.recovered", new Date(run.started_at), state);
        await store.saveState(refresher.markLate(false));
      }
      if (out !== undefined) {
        const status = statusJson(publicStatus(state, refresher.staleAt()));
        try {
          if (run.ok && state.current !== undefined) {
            const refused = await publish(root, state.current, out, status);
            if (refused !== undefined) {
              const [problem] = (refused.json as { diagnostics: Diagnostic[] }).diagnostics;
              log(
                { event: "out", ok: false, error: problem?.message ?? "refused" },
                `Could not write --out: ${problem?.message ?? "refused"}`,
              );
            }
          } else {
            await replaceStatus(root, out, status);
          }
        } catch (error) {
          exportFailure(error);
        }
      }
      const failure = run.ok ? undefined : state.last_failure;
      const errors = failure ? errorLines(failure.diagnostics, failure.message) : [];
      log(
        {
          event: "build",
          ...run,
          ...(failure ? { errors } : {}),
          serving: state.updated_at ?? null,
        },
        run.ok
          ? `Built at ${run.started_at} in ${(run.duration_ms / 1000).toFixed(1)}s${run.cache ? `, reused ${run.cache.hits} of ${run.cache.hits + run.cache.misses} queries` : ""}`
          : `Build at ${run.started_at} failed${state.updated_at ? `; still serving the build from ${state.updated_at}` : "; nothing to serve yet"}\n${errors.map((e) => `  ${e}`).join("\n")}`,
      );
    },
    failed(error) {
      const code = (error as NodeJS.ErrnoException).code;
      log(
        {
          event: "state",
          ok: false,
          error: typeof code === "string" ? code : "an unexpected error",
        },
        `Could not save the run (${typeof code === "string" ? code : "an unexpected error"}); serving carries on`,
      );
    },
  });

  const view: ServeView = {
    current: () => refresher.state().current,
    assets: () => store.assets,
    publicStatus: () => {
      const state = refresher.state();
      return JSON.parse(statusJson(publicStatus(state, refresher.staleAt())));
    },
    status: () => {
      const state = refresher.state();
      const staleAt = refresher.staleAt();
      const next = refresher.nextRunAt();
      const failure = state.last_failure;
      return {
        format_version: "1",
        ready: state.current !== undefined,
        stale: staleAt !== undefined && clock.now().getTime() > staleAt.getTime(),
        updated_at: state.updated_at ?? null,
        stale_at: staleAt?.toISOString() ?? null,
        running: refresher.running(),
        next_run_at: next?.toISOString() ?? null,
        schedule: describeSchedule(schedule),
        timeout_ms: refresher.timeoutMs(),
        grace_ms: graceFor(schedule),
        last_failure:
          failure === undefined
            ? null
            : (({ diagnostics: _, message: __, ...record }) => record)(failure),
        runs: state.runs,
      };
    },
  };

  const stopping = new AbortController();
  const watchLateness = async () => {
    while (!stopping.signal.aborted) {
      const staleAt = refresher.staleAt();
      const now = clock.now().getTime();
      if (staleAt !== undefined && now > staleAt.getTime() && !refresher.state().late_notified) {
        announce("data.late", clock.now(), refresher.state());
        await store.saveState(refresher.markLate(true)).catch((error: unknown) => {
          const code = (error as NodeJS.ErrnoException).code;
          log(
            {
              event: "state",
              ok: false,
              error: typeof code === "string" ? code : "an unexpected error",
            },
            "Could not save the late notice; serving carries on",
          );
        });
      }
      const wait =
        staleAt === undefined || now > staleAt.getTime()
          ? MINUTE
          : Math.min(MINUTE, staleAt.getTime() - now + 1);
      await clock.sleep(wait, stopping.signal);
    }
  };

  const mcp =
    tokens.length === 0
      ? undefined
      : createMcpHttp(nodeMcpHost(root, ctx.io.env), tokens, (entry) =>
          log(
            { event: "mcp", ...entry },
            `MCP ${entry.method} ${entry.status}${entry.token === null ? "" : ` (${entry.token})`}`,
          ),
        );
  const files = createHandler(view);
  const api = createApi(
    {
      current: view.current,
      build: () => refresher.state().build,
      freshness: () => {
        const { updated_at } = refresher.state();
        if (updated_at === undefined) return undefined;
        const staleAt = refresher.staleAt();
        return {
          updatedAt: updated_at,
          ...(staleAt === undefined ? {} : { staleAt: staleAt.toISOString() }),
          late: staleAt !== undefined && clock.now() > staleAt,
        };
      },
    },
    {
      tokens,
      allowedOrigins,
      log: (entry) =>
        log(
          { event: "embed", ...entry },
          `embed ${entry.path} ${entry.status}${entry.token === null ? "" : ` (${entry.token})`}`,
        ),
    },
  );
  const handler: ReturnType<typeof createHandler> = async (req, res) => {
    if (hasDotSegment(req.url ?? "/")) {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("a path can't have . or .. segments\n");
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    if (await api(req, res, url)) return;
    if (mcp !== undefined && url.pathname === MCP_PATH) return mcp.handle(req, res);
    return files(req, res);
  };
  let server: Awaited<ReturnType<ServeDeps["listen"]>>;
  try {
    server = await deps.listen(handler, port, flags.host ?? "localhost");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EADDRINUSE" && code !== "EADDRNOTAVAIL" && code !== "EACCES") throw error;
    const result = usageError(
      "HM0006",
      `cannot listen on ${flags.host ?? "localhost"}:${port}: ${code === "EADDRINUSE" ? "the port is in use" : (error as Error).message}`,
      { help: "pass another --port, or stop the process that uses it" },
    );
    return { ...result, exitCode: EXIT.environment };
  }
  log(
    {
      event: "listening",
      url: server.url,
      schedule: describeSchedule(schedule),
      state_dir: stateDir,
      serving: initial.updated_at ?? null,
      mcp: mcp === undefined ? null : { path: MCP_PATH, tokens: tokens.map((t) => t.name) },
    },
    `Serving ${server.url} and rebuilding ${describeSchedule(schedule)}${initial.updated_at ? ` (the build from ${initial.updated_at} until the first one finishes)` : ""}${mcp === undefined ? "" : `; MCP at ${MCP_PATH} for ${tokens.map((t) => t.name).join(", ")}`}`,
  );
  const running = refresher.run();
  const watching = watchLateness();
  await Promise.race([deps.stopped(), running]);
  refresher.stop();
  stopping.abort();
  await Promise.all([running, watching]);
  await mcp?.close();
  await server.close();
  return { exitCode: EXIT.ok, printed: true };
}

async function publish(
  root: string,
  dir: string,
  out: string,
  status: string,
): Promise<CommandResult | undefined> {
  const manifest = JSON.parse(
    await readFile(path.join(dir, "_hatchmark", "manifest.json"), "utf8"),
  ) as { files: string[] };
  const files = new Map<string, Uint8Array | string>();
  for (const file of manifest.files)
    files.set(file, await readFile(path.join(dir, ...file.split("/"))));
  files.set(STATUS_FILE, status);
  return writeOutput(root, out, files);
}
