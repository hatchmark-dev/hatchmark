import { describe, expect, it } from "vitest";
import { checkReferences } from "../../src/spec/index.js";
import { projectFrom } from "./helpers.js";

const time = (f: () => void) => {
  const t0 = performance.now();
  f();
  return performance.now() - t0;
};

const rows = (n: number) => ({
  title: "Long",
  period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
  blocks: Array.from({ length: n }, () => [
    { type: "kpi", metric: "revenue", span: 3 },
    { type: "line", metrics: ["revenue"], grain: "month", span: 9 },
  ]).flat(),
});

const fills = (project: ReturnType<typeof projectFrom>) =>
  checkReferences(project).filter((d) => d.code === "HM5080").length;

describe("checking a long page stays linear", () => {
  it("checks KPI rows beside charts on one long page about as fast as on many short pages", () => {
    const long = projectFrom({ dashboards: { long: rows(4000) } });
    const short = projectFrom({
      dashboards: Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`p${i}`, rows(250)])),
    });
    fills(short);
    let found = { long: 0, short: 0 };
    const shortMs = time(() => {
      found = { ...found, short: fills(short) };
    });
    const longMs = time(() => {
      found = { ...found, long: fills(long) };
    });
    expect(found).toEqual({ long: 4000, short: 4000 });
    expect(longMs).toBeLessThan(shortMs * 2 + 50);
  });
});
