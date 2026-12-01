import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, removeProjects, writeProject } from "./fixture.js";

afterAll(removeProjects);

const ZIPS = ["94103", "10001", "60601", "73301", "98101", "30301", "80202", "97201", "SW1A 1AA"];

const SEGMENTS = /(<script type="application\/json" data-hm-segments[^>]*>)(.*?)(<\/script>)/s;

function withoutSpecEcho(html: string): string {
  return html.replace(SEGMENTS, (_, open: string, json: string, close: string) => {
    const { combine, ...rest } = JSON.parse(json);
    return `${open}${JSON.stringify({ ...rest, combine: combine === undefined ? null : "spec" })}${close}`;
  });
}

async function build(filter: Record<string, unknown>) {
  const fixture = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Zips",
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "orders.csv" } },
    },
    "orders.csv": `day,zip,amount\n${ZIPS.map((zip, i) => `2026-04-${10 + i},${zip},${i + 1}`).join("\n")}\n`,
    "metrics/revenue.yaml": metric({
      type: "aggregate",
      table: "orders",
      aggregate: "sum",
      column: "amount",
      time: "day",
    }),
    "dashboards/d.yaml": {
      title: "D",
      period: { asOf: "2026-04-18", range: "all_time", compare: "none" },
      filters: [{ type: "select", id: "zip", column: "zip", ...filter }],
      blocks: [{ type: "kpi", id: "revenue", metric: "revenue" }],
    },
  });
  const out = path.join(fixture.root, "out");
  const { code, report } = await buildProject(fixture.root, ["--out", out]);
  const files: Record<string, string> = {};
  if (code !== 0) return { code, report: report as { diagnostics: { code: string }[] }, files };
  for (const entry of await readdir(out, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    files[path.relative(out, file)] = withoutSpecEcho(await readFile(file, "utf8"));
  }
  return { code, report: report as { diagnostics: { code: string }[] }, files };
}

describe("a select default written as a number on a text column", { timeout: 30_000 }, () => {
  it("builds the same page as the default written as text", async () => {
    for (const multiple of [true, false]) {
      const numeric = await build({ multiple, default: multiple ? [94103, 10001] : 94103 });
      const text = await build({ multiple, default: multiple ? ["94103", "10001"] : "94103" });
      expect(numeric.report.diagnostics.map((d) => d.code)).toEqual([]);
      expect(numeric.code).toBe(0);
      expect(text.code).toBe(0);
      expect(Object.values(numeric.files).some((html) => SEGMENTS.test(html))).toBe(true);
      expect(numeric.files).toEqual(text.files);
    }
  });
});
