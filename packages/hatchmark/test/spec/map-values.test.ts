import { describe, expect, it } from "vitest";
import { checkReferences, parseDiagnostics } from "../../src/spec/index.js";
import { DASHBOARD, METRICS, projectFrom } from "./helpers.js";

const check = (block: Record<string, unknown>) => {
  const project = projectFrom({
    metrics: {
      ...METRICS,
      refund_rate: {
        label: "Refund rate",
        type: "ratio",
        numerator: "net_revenue",
        denominator: "revenue",
        format: { type: "percent" },
        better: "down",
      },
    },
    dashboards: {
      sales: {
        ...DASHBOARD,
        filters: [],
        blocks: [{ type: "map", geo: "world-countries", region: "country", ...block }],
      },
    },
  });
  return [...parseDiagnostics(project), ...checkReferences(project)]
    .filter((d) => d.code === "HM5040" || d.severity === "error")
    .map((d) => [d.code, d.severity, d.pointer]);
};

describe("map values", () => {
  it("accepts metrics to switch between", () => {
    expect(check({ values: ["avg_order_value", "refund_rate"] })).toEqual([]);
  });

  it("needs value or values, not both", () => {
    expect(check({})).toEqual([["HM3001", "error", "/blocks/0/value"]]);
    expect(check({ value: "avg_order_value", values: ["avg_order_value", "refund_rate"] })).toEqual(
      [["HM3007", "error", "/blocks/0/values"]],
    );
  });

  it("lists each metric once, at least two and at most four", () => {
    expect(check({ values: ["refund_rate", "avg_order_value", "refund_rate"] })).toEqual([
      ["HM3007", "error", "/blocks/0/values/2"],
    ]);
    expect(check({ values: ["refund_rate"] }).map(([code]) => code)).toEqual(["HM3005"]);
    expect(
      check({
        values: ["refund_rate", "avg_order_value", "revenue", "orders", "merchants"],
      }).filter(([, severity]) => severity === "error"),
    ).toHaveLength(1);
  });

  it("rejects breaks and a midpoint, which are in one metric's unit", () => {
    expect(
      check({
        values: ["avg_order_value", "refund_rate"],
        scale: { type: "threshold", breaks: [10, 20, 30], midpoint: 20 },
      }),
    ).toEqual([
      ["HM3007", "error", "/blocks/0/scale/breaks"],
      ["HM3007", "error", "/blocks/0/scale/midpoint"],
    ]);
    expect(check({ values: ["avg_order_value", "refund_rate"], scale: { classes: 4 } })).toEqual(
      [],
    );
  });

  it("points at the value that is unknown or adds up", () => {
    expect(check({ values: ["refund_rate", "revenue", "nope"] })).toEqual([
      ["HM2003", "error", "/blocks/0/values/2"],
      ["HM5040", "warning", "/blocks/0/values/1"],
    ]);
  });
});
