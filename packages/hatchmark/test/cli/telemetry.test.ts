import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { VERSION } from "@hatchmark/render/version.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../../src/cli/main.js";
import {
  errorCodes,
  MAX_QUEUE,
  SEND_INTERVAL_MS,
  sendInBackground,
  TELEMETRY_NOTICE,
  type TelemetryBatch,
  type TelemetryEvent,
  validBatch,
  validEvent,
} from "../../src/cli/telemetry.js";

const START = Date.UTC(2026, 10, 30, 12, 0, 0);
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const dirs: string[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
});

afterEach(async () => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function later(ms: number): void {
  vi.setSystemTime(Date.now() + ms);
}

async function setup() {
  const config = await tempDir("hatchmark-telemetry-config-");
  const cwd = await tempDir("hatchmark-telemetry-acme-secret-project-");
  const sent: TelemetryBatch[] = [];
  const cli = async (
    argv: string[],
    opts: {
      env?: Record<string, string>;
      agent?: boolean;
      send?: (batch: TelemetryBatch) => void;
    } = {},
  ) => {
    let stdout = "";
    let stderr = "";
    const code = await run(argv, {
      stdout: (t) => {
        stdout += t;
      },
      stderr: (t) => {
        stderr += t;
      },
      cwd,
      env: { XDG_CONFIG_HOME: config, ...opts.env },
      stdoutIsTTY: false,
      isAgent: async () => opts.agent ?? false,
      sendTelemetry: opts.send ?? ((batch) => void sent.push(batch)),
    });
    return { code, stdout, stderr, json: () => JSON.parse(stdout) };
  };
  const stateFile = path.join(config, "hatchmark", "telemetry.json");
  const state = async () => JSON.parse(await readFile(stateFile, "utf8"));
  return { cli, sent, cwd, config, stateFile, state };
}

describe("telemetry", () => {
  it("shows the notice first, queues for an hour, then sends every queued event in one batch", async () => {
    const { cli, sent, state } = await setup();
    const first = await cli(["version"]);
    expect(first.code).toBe(0);
    expect(first.stderr).toBe(`${TELEMETRY_NOTICE}\n`);
    const { id } = await state();
    expect(await state()).toEqual({
      enabled: true,
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      sent_at: START,
      queue: [],
    });

    const second = await cli(["version"], { agent: true });
    expect(second.stderr).toBe("");
    later(SEND_INTERVAL_MS - 1);
    await cli(["help"]);
    expect(sent).toEqual([]);
    const queued = (await state()).queue.map((e: TelemetryEvent) => e.uuid);
    expect(queued).toHaveLength(2);

    later(1);
    await cli(["schema"]);
    expect(sent).toHaveLength(1);
    expect(Object.keys(sent[0] as object).sort()).toEqual(["events", "id"]);
    expect(sent[0]?.id).toBe(id);
    expect(sent[0]?.events).toEqual([
      {
        uuid: queued[0],
        command: "version",
        codes: [],
        version: VERSION,
        os: process.platform,
        duration_ms: expect.any(Number),
        agent: true,
      },
      expect.objectContaining({ uuid: queued[1], command: "help", agent: false }),
      expect.objectContaining({ command: "schema" }),
    ]);
    const uuids = sent[0]?.events.map((e) => e.uuid) ?? [];
    expect(uuids.every((uuid) => UUID_V4.test(uuid))).toBe(true);
    expect(new Set(uuids).size).toBe(3);
    for (const event of sent[0]?.events ?? []) {
      expect(Object.keys(event).sort()).toEqual([
        "agent",
        "codes",
        "command",
        "duration_ms",
        "os",
        "uuid",
        "version",
      ]);
    }
    expect(await state()).toEqual({ enabled: true, id, sent_at: Date.now(), queue: [] });
  });

  it("sends at most one request per hour, however many commands run", async () => {
    const { cli, sent } = await setup();
    await cli(["version"]);
    later(SEND_INTERVAL_MS);
    for (let i = 0; i < 30; i++) {
      await cli(["version"]);
      later(60_000);
    }
    expect(sent).toHaveLength(1);
    expect(sent[0]?.events).toHaveLength(1);
    later(SEND_INTERVAL_MS);
    await cli(["version"]);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.events).toHaveLength(30);
  });

  it("keeps at most the newest MAX_QUEUE events, dropping the oldest", async () => {
    const { cli, sent } = await setup();
    await cli(["version"]);
    for (let i = 0; i < MAX_QUEUE + 20; i++) await cli([i < 20 ? "help" : "version"]);
    later(SEND_INTERVAL_MS);
    await cli(["schema"]);
    const events = sent[0]?.events ?? [];
    expect(events).toHaveLength(MAX_QUEUE);
    expect(events.filter((e) => e.command === "help")).toEqual([]);
    expect(events.at(-1)?.command).toBe("schema");
  });

  it("sends when the clock has moved back before the last send", async () => {
    const { cli, sent } = await setup();
    await cli(["version"]);
    await cli(["version"]);
    later(-1000);
    await cli(["version"]);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.events).toHaveLength(2);
  });

  it("sends error codes, never arguments, paths or project names", async () => {
    const { cli, sent, cwd } = await setup();
    await cli(["version"]);
    await cli(["init", "acme-secret-shop", "--name", "Acme Secret Shop"]);
    await writeFile(path.join(cwd, "acme-secret-shop", "metrics", "revenue.yaml"), "label: [\n");
    const failed = await cli(["check", "--cwd", "acme-secret-shop"]);
    expect(failed.code).not.toBe(0);
    later(SEND_INTERVAL_MS);
    await cli(["/Users/ada/acme-secret-shop", "SELECT 1"]);
    const events = sent[0]?.events ?? [];
    expect(events.map((e) => e.command)).toEqual(["init", "check", null]);
    expect(events[1]?.codes.length).toBeGreaterThan(0);
    expect(events[1]?.codes.every((c) => /^HM\d{4}$/.test(c))).toBe(true);
    expect(events[2]?.codes).toEqual(["HM0001"]);
    const text = JSON.stringify(sent);
    for (const secret of ["acme", "Acme", "Users", "SELECT", cwd, "revenue"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("reports help as help", async () => {
    const { cli, sent } = await setup();
    await cli(["version"]);
    await cli([]);
    later(SEND_INTERVAL_MS);
    await cli(["help", "build"]);
    expect(sent[0]?.events.map((e) => e.command)).toEqual(["help", "help"]);
  });

  it.each([
    ["DO_NOT_TRACK", "1"],
    ["DO_NOT_TRACK", "true"],
    ["HATCHMARK_TELEMETRY_DISABLED", "1"],
    ["HATCHMARK_TELEMETRY_DISABLED", "yes"],
  ])("queues and sends nothing and shows no notice with %s=%s", async (name, value) => {
    const { cli, sent, stateFile } = await setup();
    const first = await cli(["version"], { env: { [name]: value } });
    later(SEND_INTERVAL_MS);
    await cli(["version"], { env: { [name]: value } });
    expect(first.stderr).toBe("");
    expect(sent).toEqual([]);
    await expect(readFile(stateFile, "utf8")).rejects.toThrow();
    const status = await cli(["telemetry"], { env: { [name]: value } });
    expect(status.json()).toMatchObject({ enabled: false, off: name, queued: 0 });
  });

  it.each(["0", "false", ""])("treats DO_NOT_TRACK=%j as unset", async (value) => {
    const { cli, state } = await setup();
    await cli(["version"], { env: { DO_NOT_TRACK: value } });
    await cli(["version"], { env: { DO_NOT_TRACK: value } });
    expect((await state()).queue).toHaveLength(1);
  });

  it("queues nothing from a project whose hatchmark.yaml sets telemetry: false", async () => {
    const { cli, cwd, state } = await setup();
    await cli(["version"]);
    await cli(["init", "shop"]);
    const config = path.join(cwd, "shop", "hatchmark.yaml");
    const text = await readFile(config, "utf8");
    expect(text).toContain("telemetry: true");
    await writeFile(config, text.replace("telemetry: true", "telemetry: false"));
    await cli(["check", "--cwd", "shop"]);
    await cli(["check"]);
    expect((await state()).queue.map((e: { command: string }) => e.command)).toEqual([
      "init",
      "check",
    ]);
    const status = await cli(["telemetry", "--cwd", "shop"]);
    expect(status.json()).toMatchObject({ enabled: false, off: "hatchmark.yaml" });
  });

  it("turns off and on with hatchmark telemetry, which never queues or sends itself", async () => {
    const { cli, sent, stateFile, state } = await setup();
    await cli(["version"]);
    await cli(["version"]);
    expect((await cli(["telemetry"])).json()).toMatchObject({ enabled: true, queued: 1 });
    const off = await cli(["telemetry", "disable"]);
    expect(off.code).toBe(0);
    expect(off.stderr).toBe("");
    expect(off.json()).toEqual({
      format_version: "1",
      action: "disable",
      enabled: false,
      off: "hatchmark telemetry disable",
      id: null,
      queued: 0,
      file: stateFile,
    });
    expect(await state()).toEqual({ enabled: false });
    later(SEND_INTERVAL_MS);
    await cli(["version"]);
    expect(sent).toEqual([]);

    const on = await cli(["telemetry", "enable"]);
    expect(on.json()).toMatchObject({ action: "enable", enabled: true, off: null, queued: 0 });
    const id = on.json().id;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const next = await cli(["version"]);
    expect(next.stderr).toBe("");
    await cli(["telemetry"]);
    later(SEND_INTERVAL_MS);
    await cli(["schema"]);
    expect(sent.map((b) => [b.id, b.events.map((e) => e.command)])).toEqual([
      [id, ["version", "schema"]],
    ]);
  });

  it("refuses an unknown telemetry action", async () => {
    const { cli } = await setup();
    const result = await cli(["telemetry", "off"]);
    expect(result.code).toBe(2);
    expect(result.json().diagnostics[0]).toMatchObject({ code: "HM0002" });
  });

  it("keeps the command's result when sending throws, and does not resend", async () => {
    const { cli, state } = await setup();
    await cli(["version"]);
    later(SEND_INTERVAL_MS);
    let calls = 0;
    const send = () => {
      calls++;
      throw new Error("no network");
    };
    const result = await cli(["version"], { send });
    expect(result.code).toBe(0);
    expect(result.json()).toMatchObject({ version: VERSION });
    await cli(["version"], { send });
    expect(calls).toBe(1);
    expect((await state()).queue).toHaveLength(1);
  });

  it("queues and sends nothing when the setting cannot be stored", async () => {
    const { cli, sent, config } = await setup();
    await writeFile(path.join(config, "hatchmark"), "a file where the directory should be");
    const first = await cli(["version"]);
    later(SEND_INTERVAL_MS);
    await cli(["version"]);
    expect(first.code).toBe(0);
    expect(first.stderr).toBe("");
    expect(sent).toEqual([]);
  });

  it("does nothing without a sender, so embedding run() never writes a setting", async () => {
    const config = await tempDir("hatchmark-telemetry-config-");
    let stderr = "";
    await run(["version"], {
      stdout: () => {},
      stderr: (t) => {
        stderr += t;
      },
      cwd: config,
      env: { XDG_CONFIG_HOME: config },
      stdoutIsTTY: false,
      isAgent: async () => false,
    });
    expect(stderr).toBe("");
    await expect(readFile(path.join(config, "hatchmark", "telemetry.json"))).rejects.toThrow();
  });

  it("hands the batch to a background process without waiting for it", () => {
    vi.useRealTimers();
    const started = performance.now();
    sendInBackground({
      id: "3f1c2b9e-8d4a-4f6b-9c2e-1a7d5e3b8f20",
      events: [
        {
          uuid: "9b2d7c41-6e0a-4c3f-8b15-2f4e7a9d0c63",
          command: "build",
          codes: [],
          version: VERSION,
          os: process.platform,
          duration_ms: 1,
          agent: false,
        },
      ],
    });
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("telemetry state", () => {
  const UUIDS: Record<string, string> = {
    build: "0c8e6b1a-5d2f-4a97-9e31-6b4f0d7c2a58",
    check: "7f3a9d20-1c6e-4b85-a2d7-3e9b5f0c8164",
    query: "b5e0c3d7-8a41-4f2e-9c6b-0d7a1e4f9b32",
  };
  const event = (command: string) => ({
    uuid: UUIDS[command],
    command,
    codes: [],
    version: "1.2.3",
    os: "linux",
    duration_ms: 7,
    agent: false,
  });
  const ID = "3f1c2b9e-8d4a-4f6b-9c2e-1a7d5e3b8f20";

  async function dueState(stateFile: string, queue: unknown[], id: unknown = ID) {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(path.dirname(stateFile), { recursive: true });
    await writeFile(
      stateFile,
      JSON.stringify({ enabled: true, id, sent_at: START - SEND_INTERVAL_MS, queue }),
    );
  }

  it("sends each queued event under one uuid when commands overlap", async () => {
    const { cli, sent, stateFile, state } = await setup();
    await dueState(stateFile, [event("build"), event("check"), event("query")]);
    await Promise.all(Array.from({ length: 8 }, () => cli(["version"])));
    expect(sent.length).toBeGreaterThan(0);
    const delivered = new Map<string, TelemetryEvent>();
    for (const e of sent.flatMap((batch) => batch.events)) {
      expect(e).toEqual(delivered.get(e.uuid) ?? e);
      delivered.set(e.uuid, e);
    }
    const events = [...delivered.values()];
    expect(events.slice(0, 3)).toEqual([event("build"), event("check"), event("query")]);
    expect(events.slice(3).every((e) => e.command === "version")).toBe(true);
    const after = await state();
    expect(after.sent_at).toBe(START);
    expect(after.queue.length).toBeLessThanOrEqual(7);
    const before = sent.length;
    await Promise.all(Array.from({ length: 8 }, () => cli(["version"])));
    expect(sent).toHaveLength(before);
  });

  it("sends a queued event under the same uuid when two commands send the same queue", async () => {
    const { cli, sent, stateFile } = await setup();
    await dueState(stateFile, [event("build")]);
    const readByBoth = await readFile(stateFile, "utf8");
    await cli(["version"]);
    await writeFile(stateFile, readByBoth);
    await cli(["check"]);
    expect(sent.map((batch) => batch.events.map((e) => e.command))).toEqual([
      ["build", "version"],
      ["build", "check"],
    ]);
    expect(sent[1]?.events[0]).toEqual(sent[0]?.events[0]);
    expect(sent[0]?.events[0]?.uuid).toBe(UUIDS.build);
    expect(sent[1]?.events[1]?.uuid).not.toBe(sent[0]?.events[1]?.uuid);
  });

  it("keeps telemetry off when disable overlaps running commands", async () => {
    const { cli, sent, stateFile, state } = await setup();
    await dueState(stateFile, [event("build")]);
    await Promise.all([
      ...Array.from({ length: 4 }, () => cli(["version"])),
      cli(["telemetry", "disable"]),
      ...Array.from({ length: 4 }, () => cli(["version"])),
    ]);
    expect(await state()).toEqual({ enabled: false });
    const before = sent.length;
    later(SEND_INTERVAL_MS);
    await cli(["version"]);
    expect(sent).toHaveLength(before);
  });

  it("drops this run's event while another process holds the lock, and clears a stale lock", async () => {
    const { cli, sent, stateFile, state } = await setup();
    await dueState(stateFile, [event("build")]);
    const lock = `${stateFile}.lock`;
    await writeFile(lock, String(Date.now()));
    const held = await cli(["version"]);
    expect(held.code).toBe(0);
    expect(sent).toEqual([]);
    expect((await state()).queue).toHaveLength(1);
    await writeFile(lock, String(Date.now() - 60_000));
    await cli(["version"]);
    expect(sent.map((b) => b.events.map((e) => e.command))).toEqual([["build", "version"]]);
    await expect(readFile(lock)).rejects.toThrow();
  });

  it.each([
    ["truncated JSON", '{"enabled":false'],
    ["a string for enabled", '{"enabled":"false"}'],
    ["enabled without an ID", '{"enabled":true,"queue":[]}'],
    ["an ID that is not a UUID", '{"enabled":true,"id":"ada@example.com","queue":[]}'],
    ["an array", "[]"],
  ])("treats a setting file with %s as off and leaves it alone", async (_, text) => {
    const { cli, sent, stateFile } = await setup();
    const { mkdir } = await import("node:fs/promises");
    await mkdir(path.dirname(stateFile), { recursive: true });
    await writeFile(stateFile, text);
    const first = await cli(["version"]);
    later(SEND_INTERVAL_MS);
    await cli(["version"]);
    expect(first.stderr).toBe("");
    expect(sent).toEqual([]);
    expect(await readFile(stateFile, "utf8")).toBe(text);
    expect((await cli(["telemetry"])).json()).toMatchObject({
      enabled: false,
      off: "unreadable setting",
      id: null,
    });
    await cli(["telemetry", "enable"]);
    expect((await cli(["telemetry"])).json()).toMatchObject({ enabled: true, off: null });
  });

  it("sends only queued events that match the published format, rebuilt field by field", async () => {
    const { cli, sent, stateFile } = await setup();
    await dueState(stateFile, [
      { ...event("build"), path: "/Users/ada/acme-secret", sql: "select * from payroll" },
      "free text",
      42,
      null,
      { ...event("check"), command: "/Users/ada" },
      { ...event("check"), codes: ["select 1"] },
      { ...event("check"), duration_ms: -1 },
      { ...event("check"), agent: "yes" },
      { ...event("check"), uuid: "not-a-uuid" },
      { ...event("check"), uuid: undefined },
      event("query"),
    ]);
    await cli(["version"]);
    const events = sent[0]?.events ?? [];
    expect(events.map((e) => e.command)).toEqual(["build", "query", "version"]);
    expect(events[0]).toEqual(event("build"));
    const text = JSON.stringify(sent);
    for (const secret of ["acme", "payroll", "free text", "Users"])
      expect(text).not.toContain(secret);
  });

  it("records nothing while a switch is on, and keeps what was queued before", async () => {
    const { cli, sent, stateFile, state } = await setup();
    await dueState(stateFile, [event("build")]);
    later(-SEND_INTERVAL_MS / 2);
    for (const env of [{ DO_NOT_TRACK: "1" }, { HATCHMARK_TELEMETRY_DISABLED: "1" }]) {
      await cli(["version"], { env });
    }
    later(SEND_INTERVAL_MS);
    await cli(["check"], { env: { DO_NOT_TRACK: "1" } });
    expect(sent).toEqual([]);
    expect((await state()).queue).toEqual([event("build")]);
    await cli(["version"]);
    expect(sent.map((b) => b.events.map((e) => e.command))).toEqual([["build", "version"]]);
  });
});

describe("telemetry sender", () => {
  const SENDER = path.join(import.meta.dirname, "../../src/cli/telemetry-send.ts");

  async function withServer(
    handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
    fn: (url: string) => Promise<void>,
  ) {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => handler(req, res, body));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    try {
      await fn(`http://127.0.0.1:${port}/v1/telemetry`);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  function runSender(url: string, input: string): Promise<number> {
    vi.useRealTimers();
    const started = performance.now();
    const child = spawn(process.execPath, [SENDER, url, "1.2.3"], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.stdin.end(input);
    return new Promise((resolve) => child.on("exit", () => resolve(performance.now() - started)));
  }

  it("posts the batch it reads from stdin, with the version in User-Agent", async () => {
    const received: {
      method: string | undefined;
      ua: string | undefined;
      type: string | undefined;
      body: string;
    }[] = [];
    await withServer(
      (req, res, body) => {
        received.push({
          method: req.method,
          ua: req.headers["user-agent"],
          type: req.headers["content-type"],
          body,
        });
        res.end('{"ok":true}');
      },
      async (url) => {
        const batch = JSON.stringify({
          id: "x",
          events: Array.from({ length: 100 }, () => ({ command: "build" })),
        });
        await runSender(url, batch);
        expect(received).toEqual([
          { method: "POST", ua: "hatchmark/1.2.3", type: "application/json", body: batch },
        ]);
      },
    );
  });

  it("gives up after its timeout when the collector never answers", async () => {
    await withServer(
      () => {},
      async (url) => {
        const ms = await runSender(url, '{"id":"x","events":[]}');
        expect(ms).toBeGreaterThan(2500);
        expect(ms).toBeLessThan(8000);
      },
    );
  }, 15_000);
});

describe("telemetry.schema.json", () => {
  const fixture = async (name: string) =>
    JSON.parse(
      await readFile(new URL(`../fixtures/telemetry/${name}.json`, import.meta.url), "utf8"),
    ) as { name: string; batch: TelemetryBatch; errors?: string[] }[];

  it("accepts every valid fixture as it is, batch and events", async () => {
    for (const { name, batch } of await fixture("valid")) {
      expect(validBatch(batch), name).toEqual(batch);
      for (const event of batch.events) expect(validEvent(event), name).toEqual(event);
    }
  });

  it("refuses every invalid fixture", async () => {
    for (const { name, batch } of await fixture("invalid"))
      expect(validBatch(batch), name).toBeUndefined();
  });
});

describe("errorCodes", () => {
  it("keeps distinct error codes and drops warnings and malformed entries", () => {
    expect(
      errorCodes({
        diagnostics: [
          { code: "HM2003", severity: "error" },
          { code: "HM2003", severity: "error" },
          { code: "HM4040", severity: "warning" },
          { code: "not a code", severity: "error" },
          null,
          { code: "HM5040", severity: "error" },
        ],
      }),
    ).toEqual(["HM2003", "HM5040"]);
    expect(errorCodes({})).toEqual([]);
    expect(errorCodes(undefined)).toEqual([]);
  });

  it("caps the codes at 20", () => {
    const diagnostics = Array.from({ length: 30 }, (_, i) => ({
      code: `HM${String(1000 + i)}`,
      severity: "error",
    }));
    expect(errorCodes({ diagnostics })).toHaveLength(20);
  });
});
