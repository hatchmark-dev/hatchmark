import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  defaultServeDeps,
  type ServeDeps,
  type ServeFlags,
  serve,
  type WebhookPayload,
} from "../../src/cli/commands/serve.js";
import type { CommandContext } from "../../src/cli/io.js";
import { run } from "../../src/cli/main.js";
import type { BuildOutcome } from "../../src/serve/refresher.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function project(): Promise<string> {
  const base = await mkdtemp(path.join(tmpdir(), "hatchmark-serve-"));
  dirs.push(base);
  const root = path.join(base, "shop");
  await mkdir(path.join(root, "dashboards"), { recursive: true });
  await writeFile(path.join(root, "hatchmark.yaml"), "name: Shop\n");
  await writeFile(path.join(root, "dashboards/sales.yaml"), "title: Sales\n");
  return root;
}

function context(
  root: string,
  env: Record<string, string> = {},
  onLine: (line: Record<string, unknown>) => void = () => {},
) {
  const lines: Record<string, unknown>[] = [];
  const ctx: CommandContext = {
    io: {
      stdout: (t) => {
        for (const text of t.split("\n").filter(Boolean)) {
          const line = JSON.parse(text) as Record<string, unknown>;
          lines.push(line);
          onLine(line);
        }
      },
      stderr: () => {},
      cwd: root,
      env,
      stdoutIsTTY: false,
      isAgent: async () => false,
    },
    root,
    mode: "json",
    color: false,
    quiet: false,
  };
  return { ctx, lines };
}

async function writeBuild(out: string, title: string) {
  await mkdir(path.join(out, "sales"), { recursive: true });
  await mkdir(path.join(out, "_hatchmark"), { recursive: true });
  await writeFile(path.join(out, "sales/index.html"), `<h1>${title}</h1>`);
  await writeFile(
    path.join(out, "_hatchmark/manifest.json"),
    JSON.stringify({ format_version: "1", files: ["sales/index.html"] }),
  );
}

async function serveOnce(
  root: string,
  flags: ServeFlags,
  outcome: (out: string, workspace: string) => Promise<BuildOutcome>,
  check: (base: string) => Promise<void>,
  env: Record<string, string> = {},
) {
  let settled = () => {};
  const firstBuild = new Promise<void>((r) => {
    settled = r;
  });
  const { ctx, lines } = context(root, env, (line) => {
    if (line.event === "build") settled();
  });
  let stop = () => {};
  let base = "";
  const sent: WebhookPayload[] = [];
  const deps: ServeDeps = {
    ...defaultServeDeps,
    build: ({ out, root: workspace }) => outcome(out, workspace),
    listen: async (handler, port, host) => {
      const server = await defaultServeDeps.listen(handler, port, host);
      base = server.url.replace(/\/$/, "");
      return server;
    },
    stopped: () =>
      new Promise((r) => {
        stop = r;
      }),
    notify: async (_url, payload) => {
      sent.push(payload);
      return undefined;
    },
  };
  const result = serve(ctx, { port: "0", host: "127.0.0.1", ...flags }, deps);
  await firstBuild;
  await check(base);
  stop();
  expect(await result).toEqual({ exitCode: 0, printed: true });
  return { lines, sent };
}

const ok = async (out: string, title = "Sales") => {
  await writeBuild(out, title);
  return {
    ok: true,
    dir: out,
    build: "a1b2c3d4e5f6",
    diagnostics: [],
    cache: { hits: 2, misses: 1 },
  } satisfies BuildOutcome;
};
const failing = async (): Promise<BuildOutcome> => ({
  ok: false,
  diagnostics: [
    {
      code: "HM2041",
      severity: "error",
      message: 'cannot connect to database source "orders"',
      docs: "hatchmark explain HM2041",
    },
  ],
});

describe("hatchmark serve", () => {
  it("refuses bad schedules and state directories", async () => {
    const root = await project();
    const cases: [ServeFlags, string][] = [
      [{ every: "1h", at: "06:00" }, "cannot be used together"],
      [{ tz: "UTC" }, "--tz applies only to --at"],
      [{ at: "6am" }, "--at must be times of day"],
      [{ at: "06:00", tz: "Mars/Base" }, "IANA time zone"],
      [{ every: "30s" }, "--every must be a duration"],
      [{ timeout: "0m" }, "--timeout must be a duration"],
      [{ port: "http" }, "--port must be a whole number"],
      [{ stateDir: "state" }, "outside the project or inside its .hatchmark/"],
      [{ stateDir: ".." }, "must not contain the project"],
    ];
    for (const [flags, message] of cases) {
      const { ctx } = context(root);
      const result = await serve(ctx, flags, defaultServeDeps);
      expect("json" in result && JSON.stringify(result.json), JSON.stringify(flags)).toContain(
        message,
      );
      expect(result.exitCode).toBe(2);
    }
    for (const url of ["slack://nope", "http://[synthetic-marker"]) {
      const { ctx } = context(root, { HATCHMARK_WEBHOOK_URL: url });
      const refused = JSON.stringify(await serve(ctx, {}, defaultServeDeps));
      expect(refused).toContain("HATCHMARK_WEBHOOK_URL");
      expect(refused).not.toContain("synthetic-marker");
    }
  });

  it("builds from a copy of the project, serves the good build and keeps it across a failed restart", async () => {
    const root = await project();
    const stateDir = path.join(path.dirname(root), "state");
    let copied = "";
    const first = await serveOnce(
      root,
      { stateDir, every: "1h" },
      async (out, workspace) => {
        copied = await readFile(path.join(workspace, "dashboards/sales.yaml"), "utf8");
        return ok(out);
      },
      async (base) => {
        expect((await fetch(`${base}/readyz`)).status).toBe(200);
        expect(await (await fetch(`${base}/sales/`)).text()).toBe("<h1>Sales</h1>");
        const status = await (await fetch(`${base}/status`)).json();
        expect(status).toMatchObject({
          ready: true,
          stale: false,
          schedule: "every 1h",
          timeout_ms: 3_600_000,
          grace_ms: 900_000,
          runs: [{ ok: true, cache: { hits: 2, misses: 1 } }],
        });
        const viewer = await (await fetch(`${base}/_hatchmark/status.json`)).json();
        expect(viewer).toMatchObject({ format_version: "1", last_run: { ok: true } });
        expect(Date.parse(viewer.stale_at) - Date.parse(viewer.updated_at)).toBe(
          2 * 3_600_000 + 900_000,
        );
      },
    );
    expect(copied).toBe("title: Sales\n");
    expect(first.lines.map((l) => l.event)).toEqual(["listening", "build"]);
    expect(first.sent).toEqual([]);

    const second = await serveOnce(
      root,
      { stateDir },
      failing,
      async (base) => {
        expect(await (await fetch(`${base}/sales/`)).text()).toBe("<h1>Sales</h1>");
        const status = await (await fetch(`${base}/status`)).json();
        expect(status.runs.map((r: { ok: boolean }) => r.ok)).toEqual([false, true]);
        expect(status.last_failure).toMatchObject({ codes: ["HM2041"], error_count: 1 });
        expect(status.stale).toBe(false);
        expect(JSON.stringify(status)).not.toContain("orders");
        const viewer = await (await fetch(`${base}/_hatchmark/status.json`)).json();
        expect(viewer.last_run.ok).toBe(false);
        expect(viewer.build).toBe("a1b2c3d4e5f6");
        expect(JSON.stringify(viewer)).not.toContain("orders");
      },
      { HATCHMARK_WEBHOOK_URL: "https://hooks.example.com/hatchmark" },
    );
    expect(second.lines[0]).toMatchObject({ event: "listening", serving: expect.any(String) });
    expect(second.lines[1]).toMatchObject({ event: "build", ok: false, codes: ["HM2041"] });
    expect(second.sent).toEqual([]);

    const third = await serveOnce(
      root,
      { stateDir },
      (out) => ok(out, "Sales again"),
      async (base) => {
        expect(await (await fetch(`${base}/sales/`)).text()).toBe("<h1>Sales again</h1>");
      },
      { HATCHMARK_WEBHOOK_URL: "https://hooks.example.com/hatchmark" },
    );
    expect(third.sent).toEqual([]);
  });

  it("sends data.late once a run's window has passed without a success, then data.recovered", async () => {
    const root = await project();
    const stateDir = path.join(path.dirname(root), "state");
    const old = path.join(stateDir, "builds", "old");
    await writeBuild(old, "Old sales");
    const hour = 3_600_000;
    const now = Date.now();
    const at = (ago: number) => new Date(now - ago).toISOString();
    const record = (ago: number, ok: boolean) => ({
      started_at: at(ago),
      finished_at: at(ago - 60_000),
      duration_ms: 60_000,
      timeout_ms: hour,
      ok,
      timed_out: false,
      error_count: ok ? 0 : 1,
      warning_count: 0,
      codes: ok ? [] : ["HM2041"],
    });
    await writeFile(
      path.join(stateDir, "state.json"),
      JSON.stringify({
        current: old,
        updated_at: at(4 * hour),
        runs: [record(3 * hour, false), record(4 * hour, true)],
        outage: { started_at: at(3 * hour), timeout_ms: hour },
      }),
    );
    const env = { HATCHMARK_WEBHOOK_URL: "https://hooks.example.com/hatchmark" };
    const late = await serveOnce(
      root,
      { stateDir },
      async (out) => {
        await new Promise((r) => setTimeout(r, 50));
        return ok(out);
      },
      async () => {},
      env,
    );
    expect(late.sent.map((p) => p.event)).toEqual(["data.late", "data.recovered"]);
    expect(late.sent[0]).toMatchObject({
      updated_at: at(4 * hour),
      expected_by: at(3 * hour - hour - 900_000),
      last_run: { ok: false, codes: ["HM2041"], timed_out: false },
    });
    expect(late.sent[0]?.text).toContain("no build has succeeded since");
    expect(JSON.stringify(late.sent)).not.toContain("hooks.example.com");
    expect(JSON.stringify(late.lines)).not.toContain("hooks.example.com");
    expect(late.lines.map((l) => l.event)).toContain("late");
    const saved = JSON.parse(await readFile(path.join(stateDir, "state.json"), "utf8"));
    expect(saved.late_notified).toBeUndefined();
    expect(saved.outage).toBeUndefined();
  });

  it("sends data.late once per outage, across restarts", async () => {
    const root = await project();
    const stateDir = path.join(path.dirname(root), "state");
    const old = path.join(stateDir, "builds", "old");
    await writeBuild(old, "Old sales");
    const started = new Date(Date.now() - 3 * 3_600_000).toISOString();
    await writeFile(
      path.join(stateDir, "state.json"),
      JSON.stringify({
        current: old,
        updated_at: new Date(Date.now() - 4 * 3_600_000).toISOString(),
        runs: [],
        outage: { started_at: started, timeout_ms: 60_000 },
      }),
    );
    const env = { HATCHMARK_WEBHOOK_URL: "https://hooks.example.com/hatchmark" };
    const slowFailure = async () => {
      await new Promise((r) => setTimeout(r, 50));
      return failing();
    };
    const first = await serveOnce(root, { stateDir }, slowFailure, async () => {}, env);
    expect(first.sent.map((p) => p.event)).toEqual(["data.late"]);
    const saved = JSON.parse(await readFile(path.join(stateDir, "state.json"), "utf8"));
    expect(saved).toMatchObject({ late_notified: true, outage: { started_at: started } });
    const second = await serveOnce(
      root,
      { stateDir },
      slowFailure,
      async (base) => {
        const status = await (await fetch(`${base}/status`)).json();
        expect(status.stale).toBe(true);
        expect(status.stale_at).toBe(
          new Date(Date.parse(started) + 60_000 + 900_000).toISOString(),
        );
      },
      env,
    );
    expect(second.sent).toEqual([]);
  });

  it("keeps serving and scheduling when --out cannot be written", async () => {
    const root = await project();
    const stateDir = path.join(path.dirname(root), "state");
    const out = path.join(path.dirname(root), "public");
    await serveOnce(
      root,
      { stateDir, out },
      (dir) => ok(dir),
      async () => {},
    );
    await chmod(path.join(out, "sales"), 0o555);
    try {
      const blocked = await serveOnce(
        root,
        { stateDir, out },
        (dir) => ok(dir, "Sales 2"),
        async (base) => {
          expect(await (await fetch(`${base}/sales/`)).text()).toBe("<h1>Sales 2</h1>");
          const status = await (await fetch(`${base}/status`)).json();
          expect(status.next_run_at).not.toBeNull();
        },
      );
      expect(blocked.lines).toContainEqual(expect.objectContaining({ event: "out", ok: false }));
      expect(await readFile(path.join(out, "sales/index.html"), "utf8")).toBe("<h1>Sales</h1>");
    } finally {
      await chmod(path.join(out, "sales"), 0o755);
    }
  });

  it("also writes each good build to --out, and records failures there", async () => {
    const root = await project();
    const stateDir = path.join(path.dirname(root), "state");
    const out = path.join(path.dirname(root), "public");
    await serveOnce(
      root,
      { stateDir, out },
      (dir) => ok(dir),
      async () => {},
    );
    expect(await readFile(path.join(out, "sales/index.html"), "utf8")).toBe("<h1>Sales</h1>");
    const written = JSON.parse(await readFile(path.join(out, "_hatchmark/status.json"), "utf8"));
    expect(written.last_run.ok).toBe(true);
    await serveOnce(root, { stateDir, out }, failing, async () => {});
    expect(await readFile(path.join(out, "sales/index.html"), "utf8")).toBe("<h1>Sales</h1>");
    const failed = JSON.parse(await readFile(path.join(out, "_hatchmark/status.json"), "utf8"));
    expect(failed).toMatchObject({ updated_at: written.updated_at, last_run: { ok: false } });
  });

  it("never starts a build whose run was already stopped, and sleeps past the timer limit", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "hatchmark-serve-"));
    dirs.push(base);
    const outcome = await defaultServeDeps.build({
      root: base,
      out: path.join(base, "out"),
      env: {},
      signal: AbortSignal.abort(),
    });
    expect(outcome).toMatchObject({ ok: false, message: expect.stringContaining("stopped") });
    const started = Date.now();
    await defaultServeDeps.clock.sleep(30 * 86_400_000, AbortSignal.timeout(150));
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
  });

  it("is listed in help with an example", async () => {
    let text = "";
    const code = await run(["serve", "--help", "--json"], {
      stdout: (t) => {
        text += t;
      },
      stderr: () => {},
      cwd: "/",
      env: {},
      stdoutIsTTY: false,
      isAgent: async () => false,
    });
    expect(code).toBe(0);
    expect(JSON.parse(text)).toMatchObject({
      command: "serve",
      example: { command: expect.stringContaining("serve") },
    });
  });
});
