import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "../../src/cli/main.js";
import {
  errorCodes,
  sendInBackground,
  TELEMETRY_NOTICE,
  type TelemetryEvent,
} from "../../src/cli/telemetry.js";
import { VERSION } from "../../src/version.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function setup() {
  const config = await tempDir("hatchmark-telemetry-config-");
  const cwd = await tempDir("hatchmark-telemetry-acme-secret-project-");
  const sent: TelemetryEvent[] = [];
  const cli = async (
    argv: string[],
    opts: {
      env?: Record<string, string>;
      agent?: boolean;
      send?: (e: TelemetryEvent) => void;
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
      sendTelemetry: opts.send ?? ((event) => void sent.push(event)),
    });
    return { code, stdout, stderr, json: () => JSON.parse(stdout) };
  };
  const stateFile = path.join(config, "hatchmark", "telemetry.json");
  return { cli, sent, cwd, config, stateFile };
}

describe("telemetry", () => {
  it("shows the notice on the first run and sends nothing, then sends on the next", async () => {
    const { cli, sent, stateFile } = await setup();
    const first = await cli(["version"]);
    expect(first.code).toBe(0);
    expect(first.stderr).toBe(`${TELEMETRY_NOTICE}\n`);
    expect(sent).toEqual([]);
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    expect(state).toEqual({ enabled: true, id: expect.stringMatching(/^[0-9a-f-]{36}$/) });

    const second = await cli(["version"], { agent: true });
    expect(second.stderr).toBe("");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      id: state.id,
      command: "version",
      codes: [],
      version: VERSION,
      os: process.platform,
      duration_ms: expect.any(Number),
      agent: true,
    });
    expect(Object.keys(sent[0] as object).sort()).toEqual([
      "agent",
      "codes",
      "command",
      "duration_ms",
      "id",
      "os",
      "version",
    ]);
  });

  it("sends error codes, never arguments, paths or project names", async () => {
    const { cli, sent, cwd } = await setup();
    await cli(["version"]);
    await cli(["init", "acme-secret-shop", "--name", "Acme Secret Shop"]);
    await writeFile(path.join(cwd, "acme-secret-shop", "metrics", "revenue.yaml"), "label: [\n");
    const failed = await cli(["check", "--cwd", "acme-secret-shop"]);
    expect(failed.code).not.toBe(0);
    await cli(["/Users/ada/acme-secret-shop", "SELECT 1"]);
    expect(sent.map((e) => e.command)).toEqual(["init", "check", null]);
    expect(sent[1]?.codes.length).toBeGreaterThan(0);
    expect(sent[1]?.codes.every((c) => /^HM\d{4}$/.test(c))).toBe(true);
    expect(sent[2]?.codes).toEqual(["HM0001"]);
    const text = JSON.stringify(sent);
    for (const secret of ["acme", "Acme", "Users", "SELECT", cwd, "revenue"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("reports help as help", async () => {
    const { cli, sent } = await setup();
    await cli(["version"]);
    await cli([]);
    await cli(["help", "build"]);
    expect(sent.map((e) => e.command)).toEqual(["help", "help"]);
  });

  it.each([
    ["DO_NOT_TRACK", "1"],
    ["DO_NOT_TRACK", "true"],
    ["HATCHMARK_TELEMETRY_DISABLED", "1"],
    ["HATCHMARK_TELEMETRY_DISABLED", "yes"],
  ])("sends nothing and shows no notice with %s=%s", async (name, value) => {
    const { cli, sent, stateFile } = await setup();
    const first = await cli(["version"], { env: { [name]: value } });
    await cli(["version"], { env: { [name]: value } });
    expect(first.stderr).toBe("");
    expect(sent).toEqual([]);
    await expect(readFile(stateFile, "utf8")).rejects.toThrow();
    const status = await cli(["telemetry"], { env: { [name]: value } });
    expect(status.json()).toMatchObject({ enabled: false, off: name });
  });

  it.each(["0", "false", ""])("treats DO_NOT_TRACK=%j as unset", async (value) => {
    const { cli, sent } = await setup();
    await cli(["version"], { env: { DO_NOT_TRACK: value } });
    await cli(["version"], { env: { DO_NOT_TRACK: value } });
    expect(sent).toHaveLength(1);
  });

  it("sends nothing from a project whose hatchmark.yaml sets telemetry: false", async () => {
    const { cli, sent, cwd } = await setup();
    await cli(["version"]);
    await cli(["init", "shop"]);
    const config = path.join(cwd, "shop", "hatchmark.yaml");
    const text = await readFile(config, "utf8");
    expect(text).toContain("telemetry: true");
    await writeFile(config, text.replace("telemetry: true", "telemetry: false"));
    sent.length = 0;
    await cli(["check", "--cwd", "shop"]);
    await cli(["check"], {});
    expect(sent.map((e) => e.command)).toEqual(["check"]);
    const status = await cli(["telemetry", "--cwd", "shop"]);
    expect(status.json()).toMatchObject({ enabled: false, off: "hatchmark.yaml" });
  });

  it("turns off and on with hatchmark telemetry, which never sends an event itself", async () => {
    const { cli, sent, stateFile } = await setup();
    const off = await cli(["telemetry", "disable"]);
    expect(off.code).toBe(0);
    expect(off.stderr).toBe("");
    expect(off.json()).toEqual({
      format_version: "1",
      action: "disable",
      enabled: false,
      off: "hatchmark telemetry disable",
      id: null,
      file: stateFile,
    });
    expect(JSON.parse(await readFile(stateFile, "utf8"))).toEqual({ enabled: false });
    await cli(["version"]);
    expect(sent).toEqual([]);

    const on = await cli(["telemetry", "enable"]);
    expect(on.json()).toMatchObject({ action: "enable", enabled: true, off: null });
    const id = on.json().id;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const next = await cli(["version"]);
    expect(next.stderr).toBe("");
    expect(sent.map((e) => [e.command, e.id])).toEqual([["version", id]]);
    await cli(["telemetry"]);
    expect(sent).toHaveLength(1);
  });

  it("refuses an unknown telemetry action", async () => {
    const { cli } = await setup();
    const result = await cli(["telemetry", "off"]);
    expect(result.code).toBe(2);
    expect(result.json().diagnostics[0]).toMatchObject({ code: "HM0002" });
  });

  it("keeps the command's result when sending throws", async () => {
    const { cli } = await setup();
    await cli(["version"]);
    const result = await cli(["version"], {
      send: () => {
        throw new Error("no network");
      },
    });
    expect(result.code).toBe(0);
    expect(result.json()).toMatchObject({ version: VERSION });
  });

  it("sends nothing when the setting cannot be stored", async () => {
    const { cli, sent, config } = await setup();
    await writeFile(path.join(config, "hatchmark"), "a file where the directory should be");
    const first = await cli(["version"]);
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

  it("hands the event to a background process without waiting for it", () => {
    const started = performance.now();
    sendInBackground({
      id: "3f1c2b9e-8d4a-4f6b-9c2e-1a7d5e3b8f20",
      command: "build",
      codes: [],
      version: VERSION,
      os: process.platform,
      duration_ms: 1,
      agent: false,
    });
    expect(performance.now() - started).toBeLessThan(500);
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
