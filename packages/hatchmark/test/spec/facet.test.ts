import { describe, expect, it } from "vitest";
import { checkReferences, parseDiagnostics } from "../../src/spec/index.js";
import { DASHBOARD, projectFrom } from "./helpers.js";

const project = (...blocks: unknown[]) =>
  projectFrom({ dashboards: { sales: { ...DASHBOARD, filters: [], blocks } } });
const errors = (...blocks: unknown[]) =>
  parseDiagnostics(project(...blocks)).map((d) => [d.code, d.pointer, d.message]);

describe("facet", () => {
  it("accepts facet on line, area and bar blocks", () => {
    for (const block of [
      { type: "line", metrics: ["revenue"], grain: "month", facet: "country" },
      {
        type: "area",
        metrics: ["revenue"],
        grain: "month",
        split: "plan",
        stack: true,
        facet: "country",
      },
      { type: "bar", metrics: ["revenue"], grain: "month", facet: "country" },
      {
        type: "bar",
        metrics: ["revenue"],
        by: "plan",
        orientation: "horizontal",
        facet: "country",
      },
    ]) {
      const p = project(block);
      expect(parseDiagnostics(p)).toEqual([]);
      expect(checkReferences(p).filter((d) => d.severity !== "note")).toEqual([]);
    }
  });

  it("rejects facet by the column the chart already splits or groups by (HM3007)", () => {
    expect(
      errors({ type: "line", metrics: ["revenue"], grain: "month", split: "plan", facet: "plan" }),
    ).toEqual([
      [
        "HM3007",
        "/blocks/0/facet",
        'facet repeats the chart per value of "plan", which is already its split; facet by another column',
      ],
    ]);
    expect(errors({ type: "bar", metrics: ["revenue"], by: "plan", facet: "plan" })).toEqual([
      [
        "HM3007",
        "/blocks/0/facet",
        'facet repeats the chart per value of "plan", which is already its by; facet by another column',
      ],
    ]);
  });

  it("rejects facet with grains or a target, and on one bar of shares (HM3007)", () => {
    expect(
      errors({
        type: "line",
        metrics: ["revenue"],
        grain: "month",
        grains: ["week", "month"],
        facet: "country",
      }),
    ).toEqual([
      [
        "HM3007",
        "/blocks/0/grains",
        'a faceted chart does not take "grains" yet; remove "grains", or remove "facet"',
      ],
    ]);
    expect(
      errors({
        type: "line",
        metrics: ["revenue"],
        grain: "month",
        target: "plan",
        facet: "country",
      }).map(([code, pointer]) => [code, pointer]),
    ).toContainEqual(["HM3007", "/blocks/0/target"]);
    expect(errors({ type: "bar", metrics: ["revenue"], split: "plan", facet: "country" })).toEqual([
      [
        "HM3007",
        "/blocks/0/facet",
        'a bar with "split" and no "by" or "grain" is one bar of shares; remove "facet", or add "by" for a bar per category',
      ],
    ]);
  });
});
