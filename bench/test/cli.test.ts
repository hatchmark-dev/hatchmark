import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const cli = resolve(import.meta.dirname, "../src/cli.ts");
const run = (...args: string[]) => {
  const result = spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    env: { ...process.env, TZ: "UTC" },
  });
  return { code: result.status, stderr: result.stderr };
};

let work: string;
afterEach(() => rmSync(work, { recursive: true, force: true }));

function currentConditions(results: string): unknown {
  writeFileSync(results, JSON.stringify({ conditions: { placeholder: true }, targets: {} }));
  const { stderr } = run("build-time", "metabase", "--work", work, "--threshold", "1000");
  const now = stderr.split("\n").find((line) => line.startsWith("now:"));
  if (!now) throw new Error(stderr);
  return JSON.parse(now.slice("now:".length));
}

describe("results files", () => {
  it("refuses to add runs recorded on another dataset instead of relabelling the old ones", () => {
    work = mkdtempSync(join(tmpdir(), "bench-cli-"));
    const results = join(work, "results.json");
    expect(run("dataset", "--rows", "8", "--work", work).code).toBe(0);
    const conditions = currentConditions(results);
    const recorded = JSON.stringify({
      conditions,
      targets: { evidence: { version: "x", runs: [] } },
    });
    writeFileSync(results, recorded);
    expect(run("build-time", "metabase", "--work", work, "--threshold", "1000").code).toBe(0);

    expect(run("dataset", "--rows", "12", "--work", work).code).toBe(0);
    const refused = run("build-time", "metabase", "--work", work, "--threshold", "1000");
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("recorded under other conditions");
    expect(readFileSync(results, "utf8")).toBe(recorded);
  }, 30_000);
});
