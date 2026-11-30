import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { run as cli } from "../../src/cli/main.js";

const EXAMPLES = fileURLToPath(new URL("../../../../examples/", import.meta.url));

const projects = existsSync(EXAMPLES)
  ? readdirSync(EXAMPLES, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((name) => existsSync(path.join(EXAMPLES, name, "hatchmark.yaml")))
  : [];

async function json(args: string[], cwd: string): Promise<{ code: number; report: unknown }> {
  let stdout = "";
  const code = await cli([...args, "--json", "--cwd", cwd], {
    stdout: (text) => {
      stdout += text;
    },
    stderr: () => {},
    cwd,
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, report: JSON.parse(stdout.trim().split("\n").pop() ?? "null") };
}

describe.runIf(projects.length > 0)("example projects", () => {
  it.each(projects)(
    "%s checks and builds with no diagnostics",
    async (name) => {
      const root = path.join(EXAMPLES, name);
      const check = await json(["check", "--strict"], root);
      expect(check.report).toMatchObject({ diagnostics: [] });
      expect(check.code).toBe(0);
      const out = await mkdtemp(path.join(tmpdir(), `hatchmark-example-${name}-`));
      try {
        const build = await json(["build", "--no-cache", "--out", out], root);
        expect(build.report).toMatchObject({ ok: true, diagnostics: [] });
        expect(build.code).toBe(0);
      } finally {
        await rm(out, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
