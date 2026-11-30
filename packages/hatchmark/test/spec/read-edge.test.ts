import { describe, expect, it } from "vitest";
import { type Metric, readEdge } from "../../src/spec/index.js";

const base = { label: "M", format: { type: "number" }, better: "up" };
const agg = (extra: Record<string, unknown>) => ({
  ...base,
  type: "aggregate",
  table: "t",
  aggregate: "sum",
  column: "v",
  time: "at",
  ...extra,
});
const METRICS = new Map(
  Object.entries({
    flow: agg({}),
    last: agg({ over_time: "last" }),
    first: agg({ over_time: "first" }),
    avg: agg({ over_time: "avg" }),
    max: agg({ over_time: "max" }),
    entity_last: agg({ over_time: "last", entity: "id" }),
    entity_first: agg({ over_time: "first", entity: "id" }),
    active: { ...agg({}), time: undefined, active: { from: "start", to: "end" } },
    trailing: agg({ trailing: { days: 30 } }),
    sql: { ...base, type: "sql", table: "t", sql: "sum(v)", time: "at", additive: true },
    retained: { ...base, type: "per_entity", of: "entity_last", entity: "id" },
    share: { ...base, type: "ratio", numerator: "last", denominator: "trailing" },
    mixed: { ...base, type: "ratio", numerator: "last", denominator: "first" },
    over_flow: { ...base, type: "ratio", numerator: "last", denominator: "flow" },
    net: { ...base, type: "formula", expr: "last - entity_last" },
    loop: { ...base, type: "formula", expr: "loop + last" },
  }) as [string, Metric][],
);

describe("readEdge", () => {
  it("reads the end for last, active, trailing, entity last and per_entity", () => {
    for (const name of ["last", "entity_last", "active", "trailing", "retained"]) {
      expect(readEdge(name, METRICS), name).toBe("end");
    }
  });

  it("reads the start only for a snapshot's first", () => {
    expect(readEdge("first", METRICS)).toBe("start");
    expect(readEdge("entity_first", METRICS)).toBeUndefined();
  });

  it("has no edge for flows, window summaries and SQL", () => {
    for (const name of ["flow", "avg", "max", "sql", "missing"]) {
      expect(readEdge(name, METRICS), name).toBeUndefined();
    }
  });

  it("derives ratios and formulas only when every part reads the same edge", () => {
    expect(readEdge("share", METRICS)).toBe("end");
    expect(readEdge("net", METRICS)).toBe("end");
    expect(readEdge("mixed", METRICS)).toBeUndefined();
    expect(readEdge("over_flow", METRICS)).toBeUndefined();
    expect(readEdge("loop", METRICS)).toBeUndefined();
  });
});
