import { describe, expect, it } from "vitest";
import { checkReferences, parseDiagnostics } from "../../src/spec/index.js";
import { DASHBOARD, projectFrom } from "./helpers.js";

const project = (...blocks: unknown[]) =>
  projectFrom({ dashboards: { sales: { ...DASHBOARD, filters: [], blocks } } });
const errors = (...blocks: unknown[]) =>
  parseDiagnostics(project(...blocks)).map((d) => [d.code, d.pointer, d.message]);
const line = (annotations: unknown) => ({
  type: "line",
  metrics: ["revenue"],
  grain: "month",
  annotations,
});

describe("annotations", () => {
  it("accepts days and spans on line, area, time bar and faceted charts", () => {
    const annotations = [
      { date: "2026-11-27", label: "Black Friday", description: "Doorbusters until noon." },
      { from: "2007-12-01", to: "2009-06-30", label: "Recession" },
    ];
    for (const block of [
      line(annotations),
      {
        type: "area",
        metrics: ["revenue"],
        grain: "week",
        stack: true,
        split: "plan",
        annotations,
      },
      { type: "bar", metrics: ["revenue"], grain: "month", annotations },
      { type: "line", metrics: ["revenue"], grain: "month", facet: "country", annotations },
      {
        type: "line",
        metrics: ["revenue"],
        grain: "month",
        grains: ["week", "month"],
        annotations,
      },
    ]) {
      const p = project(block);
      expect(parseDiagnostics(p)).toEqual([]);
      expect(checkReferences(p).filter((d) => d.severity !== "note")).toEqual([]);
    }
  });

  it("needs a day or both ends of a span, not both, in order", () => {
    expect(errors(line([{ label: "A" }]))).toEqual([
      [
        "HM3001",
        "/blocks/0/annotations/0/date",
        'an annotation needs "date", or "from" and "to" for a span',
      ],
    ]);
    expect(
      errors(line([{ date: "2026-01-01", from: "2026-01-01", to: "2026-02-01", label: "A" }])),
    ).toEqual([
      [
        "HM3007",
        "/blocks/0/annotations/0/date",
        'use "date" for one day or "from" and "to" for a span, not both',
      ],
    ]);
    expect(errors(line([{ from: "2026-01-01", label: "A" }]))).toEqual([
      ["HM3001", "/blocks/0/annotations/0/to", 'a span needs both "from" and "to"; add "to"'],
    ]);
    expect(errors(line([{ from: "2026-03-01", to: "2026-02-01", label: "A" }]))).toEqual([
      ["HM3007", "/blocks/0/annotations/0/to", '"to" (2026-02-01) is before "from" (2026-03-01)'],
    ]);
  });

  it("rejects dates that are not calendar days, an empty label and an empty list", () => {
    expect(errors(line([{ date: "2026-02-30", label: "A" }])).map((e) => e[1])).toEqual([
      "/blocks/0/annotations/0/date",
    ]);
    expect(errors(line([{ date: "2026-02-01", label: "" }])).map((e) => e[1])).toEqual([
      "/blocks/0/annotations/0/label",
    ]);
    expect(errors(line([])).map((e) => e[1])).toEqual(["/blocks/0/annotations"]);
  });

  it("rejects annotations on a category bar or a horizontal time bar (HM3007)", () => {
    const annotations = [{ date: "2026-11-27", label: "Black Friday" }];
    expect(errors({ type: "bar", metrics: ["revenue"], by: "plan", annotations })).toEqual([
      [
        "HM3007",
        "/blocks/0/annotations",
        'annotations mark dates on a time axis; use them with "grain", not "by"',
      ],
    ]);
    expect(
      errors({
        type: "bar",
        metrics: ["revenue"],
        grain: "month",
        orientation: "horizontal",
        annotations,
      }),
    ).toEqual([
      [
        "HM3007",
        "/blocks/0/annotations",
        'annotations mark dates on a time axis drawn across; remove "orientation: horizontal" or the annotations',
      ],
    ]);
  });
});
