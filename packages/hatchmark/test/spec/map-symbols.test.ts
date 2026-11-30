import { describe, expect, it } from "vitest";
import { checkReferences, parseDiagnostics } from "../../src/spec/index.js";
import { DASHBOARD, projectFrom } from "./helpers.js";

const CODES = new Set(["HM2036", "HM2037", "HM5040", "HM5044"]);

const check = (block: Record<string, unknown>) => {
  const project = projectFrom({
    dashboards: {
      sales: {
        ...DASHBOARD,
        filters: [],
        blocks: [{ type: "map", geo: "us-states", region: "country", ...block }],
      },
    },
  });
  return [...parseDiagnostics(project), ...checkReferences(project)]
    .filter((d) => CODES.has(d.code) || d.severity === "error")
    .map((d) => [d.code, d.severity, d.pointer]);
};

describe("map symbol checks", () => {
  it("accepts symbols on us-states and world-countries", () => {
    expect(check({ shape: "symbols", value: "revenue" })).toEqual([]);
    expect(check({ geo: "world-countries", shape: "symbols", value: "revenue" })).toEqual([]);
  });

  it("warns about a sum on a filled map (HM5040), never on a symbol map", () => {
    expect(check({ value: "revenue" })).toEqual([["HM5040", "warning", "/blocks/0/value"]]);
    expect(check({ shape: "symbols", value: "revenue" })).toEqual([]);
  });

  it("warns about a metric that does not add up on a symbol map (HM5044)", () => {
    expect(check({ shape: "symbols", value: "avg_order_value" })).toEqual([
      ["HM5044", "warning", "/blocks/0/value"],
    ]);
    expect(check({ shape: "symbols", values: ["revenue", "avg_order_value"] })).toEqual([
      ["HM5044", "warning", "/blocks/0/values/1"],
    ]);
  });

  it("warns about a scale on a symbol map (HM2036)", () => {
    expect(check({ shape: "symbols", value: "revenue", scale: { classes: 3 } })).toEqual([
      ["HM2036", "warning", "/blocks/0/scale"],
    ]);
  });

  it("rejects symbols on us-counties (HM2037)", () => {
    expect(
      check({ geo: "us-counties", region: "county", shape: "symbols", value: "revenue" }),
    ).toEqual([["HM2037", "error", "/blocks/0/shape"]]);
    expect(check({ geo: "us-counties", region: "county", value: "revenue" })).toEqual([
      ["HM5040", "warning", "/blocks/0/value"],
    ]);
  });

  it("rejects an unknown shape", () => {
    expect(check({ shape: "bubbles", value: "revenue" }).map((d) => d[1])).toEqual(["error"]);
  });
});
