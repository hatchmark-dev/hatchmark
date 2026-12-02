import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const FILES: Record<string, string> = {
  "hatchmark.yaml": `version: 1
name: County smoke
timezone: UTC
telemetry: false
sources:
  sales:
    type: csv
    path: county.csv
dataDir: data
metricsDir: metrics
dashboardsDir: dashboards
outDir: dist
locale: en-US
currency: USD
`,
  "county.csv": `date,county,amount
2026-01-01,"Los Angeles, CA",10
2026-01-15,"Los Angeles County, CA",20
`,
  "metrics/amount.yaml": `type: aggregate
label: Amount
table: sales
time: date
aggregate: sum
column: amount
format: {type: number}
better: up
`,
  "dashboards/counties.yaml": `title: County sales
period: {asOf: "2026-01-31", range: last_30_days, compare: none}
blocks:
  - type: map
    id: mapped
    geo: us-counties
    region: county
    value: amount
`,
};

let dir: string | undefined;
const argv = process.argv;

afterEach(async () => {
  process.argv = argv;
  process.exitCode = undefined;
  vi.restoreAllMocks();
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
});

describe("the serve child build", () => {
  it("registers county names itself, without the CLI's bootstrap", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "serve-build-"));
    for (const [name, text] of Object.entries(FILES)) {
      await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await writeFile(path.join(dir, name), text);
    }
    const out = path.join(dir, "out");
    let written = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      written += String(chunk);
      return true;
    });
    process.argv = [argv[0] ?? "node", "serve-build", dir, out];
    vi.resetModules();
    await import("../../src/cli/serve-build.js");
    const report = JSON.parse(written.trim().split("\n").at(-1) ?? "{}") as {
      diagnostics?: { severity?: string; message?: string }[];
    };
    expect((report.diagnostics ?? []).filter((d) => d.severity === "error")).toEqual([]);
    expect(process.exitCode).toBe(0);
    expect(await readdir(out)).toContain("index.html");
  }, 60_000);
});
