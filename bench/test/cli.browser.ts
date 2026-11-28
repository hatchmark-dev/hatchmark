import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PROFILES } from "../src/profiles.ts";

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

describe("measure results", () => {
  it("refuses to add desktop runs to a file of phone runs", () => {
    work = mkdtempSync(join(tmpdir(), "bench-cli-"));
    const results = join(work, "results.json");
    expect(run("dataset", "--rows", "8", "--work", work).code).toBe(0);
    writeFileSync(results, JSON.stringify({ conditions: { placeholder: true }, targets: {} }));
    const now = run("build-time", "metabase", "--work", work, "--threshold", "1000")
      .stderr.split("\n")
      .find((line) => line.startsWith("now:"));
    if (!now) throw new Error("no conditions in the refusal");
    const recorded = JSON.stringify({
      conditions: JSON.parse(now.slice("now:".length)),
      measure: { profile: PROFILES.phone, browser: "Chromium (recorded)" },
      targets: { evidence: { version: "x", runs: [] } },
    });
    writeFileSync(results, recorded);

    const refused = run(
      "measure",
      "hatchmark",
      "--profile",
      "desktop",
      "--work",
      work,
      "--threshold",
      "1000",
    );
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("another profile or browser");
    expect(readFileSync(results, "utf8")).toBe(recorded);
  });
});
