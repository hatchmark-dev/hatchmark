import { describe, expect, it } from "vitest";
import { markdownBlocks, parseReportFile, parseSpecFile } from "../../src/spec/index.js";

const FRONT = [
  "---",
  "title: T",
  "period:",
  "  asOf: 2026-10-31",
  "  range: last_complete_month",
  "  compare: previous_year",
  "---",
];
const F = "```";
const time = (f: () => void) => {
  const t0 = performance.now();
  f();
  return performance.now() - t0;
};

describe("report parsing stays linear", () => {
  it("parses a long report about as fast as the same dashboard in YAML", () => {
    const body: string[] = [];
    const yaml = ["title: T", "blocks:"];
    for (let i = 0; i < 1000; i++) {
      const para = `Para {{revenue}} ${"w ".repeat(200)}`;
      body.push(para, `${F}hatchmark`, "type: kpi", "metric: revenue", F);
      yaml.push("  - type: text", `    markdown: ${para}`, "  - type: kpi", "    metric: revenue");
    }
    let blocks = 0;
    const report = time(() => {
      blocks =
        parseReportFile("reports/r.md", [...FRONT, ...body].join("\n")).spec?.blocks.length ?? 0;
    });
    const dashboard = time(() => parseSpecFile("dashboard", "dashboards/d.yaml", yaml.join("\n")));
    expect(blocks).toBe(2000);
    expect(report).toBeLessThan(dashboard * 10 + 500);
  });

  it("keeps the cost of a fence independent of the report's length", () => {
    const fences = (n: number) =>
      [
        ...FRONT,
        ...Array.from(
          { length: n },
          (_, i) => `Para ${i} {{revenue}}.\n\n${F}hatchmark\ntype: kpi\nmetric: revenue\n${F}\n`,
        ),
      ].join("\n");
    const small = time(() => parseReportFile("reports/r.md", fences(250)));
    const large = time(() => parseReportFile("reports/r.md", fences(2000)));
    expect(large).toBeLessThan(small * 8 * 4 + 200);
  });

  it("reports every empty fence without rescanning the file", () => {
    const text = [...FRONT, "x\n".repeat(20000), `${F}hatchmark\n${F}\n`.repeat(2000)].join("\n");
    let found = 0;
    const took = time(() => {
      found = parseReportFile("reports/r.md", text).diagnostics.filter(
        (d) => d.code === "HM1010",
      ).length;
    });
    expect(found).toBe(2000);
    expect(took).toBeLessThan(2000);
  });

  it("reads a long ## line in linear time", () => {
    const short = time(() => markdownBlocks(`## x${" ".repeat(10_000)}y`));
    const long = time(() => markdownBlocks(`## x${" ".repeat(80_000)}y`));
    expect(long).toBeLessThan(short * 20 + 50);
  });
});
