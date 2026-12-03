import type { PagePeriods, PageSegments, SpecFilter } from "@hatchmark/render/page.js";
import type * as Render from "@hatchmark/render/spec-types.js";
import { describe, expectTypeOf, it } from "vitest";
import type { PeriodData } from "../../src/compiler/period-data.js";
import type { SegmentData } from "../../src/compiler/segment-build.js";
import type * as Spec from "../../src/spec/index.js";

type SelectOption = NonNullable<
  Extract<Spec.DashboardFilter, { type: "select" }>["options"]
>[number];
type MapGeography = Extract<Spec.LeafBlock, { type: "map" }>["geo"];
type ConfigAnchors = {
  [K in keyof NonNullable<Spec.ProjectConfig["anchors"]>]-?: NonNullable<
    NonNullable<Spec.ProjectConfig["anchors"]>[K]
  >;
};

describe("the render model's spec types", () => {
  it("accept exactly what the spec's schemas accept", () => {
    expectTypeOf<Spec.TimeGrain>().toExtend<Render.TimeGrain>();
    expectTypeOf<Render.TimeGrain>().toExtend<Spec.TimeGrain>();
    expectTypeOf<Spec.PeriodRange>().toExtend<Render.PeriodRange>();
    expectTypeOf<Render.PeriodRange>().toExtend<Spec.PeriodRange>();
    expectTypeOf<Spec.Weekday>().toExtend<Render.Weekday>();
    expectTypeOf<Render.Weekday>().toExtend<Spec.Weekday>();
    expectTypeOf<Spec.RangeSpec>().toExtend<Render.RangeSpec>();
    expectTypeOf<Render.RangeSpec>().toExtend<Spec.RangeSpec>();
    expectTypeOf<Spec.Comparison>().toExtend<Render.Comparison>();
    expectTypeOf<Render.Comparison>().toExtend<Spec.Comparison>();
    expectTypeOf<Spec.Format>().toExtend<Render.Format>();
    expectTypeOf<Render.Format>().toExtend<Spec.Format>();
    expectTypeOf<Spec.NavConfig>().toExtend<Render.NavConfig>();
    expectTypeOf<Render.NavConfig>().toExtend<Spec.NavConfig>();
    expectTypeOf<SelectOption>().toExtend<Render.SelectValue>();
    expectTypeOf<Render.SelectValue>().toExtend<SelectOption>();
    expectTypeOf<MapGeography>().toExtend<Render.GeographyId>();
    expectTypeOf<Render.GeographyId>().toExtend<MapGeography>();
    expectTypeOf<ConfigAnchors>().toExtend<Render.Anchors>();
    expectTypeOf<Render.Anchors>().toExtend<ConfigAnchors>();
  });

  it("take what the engine builds for a page", () => {
    expectTypeOf<Spec.DashboardFilter>().toExtend<SpecFilter>();
    expectTypeOf<PeriodData>().toExtend<PagePeriods>();
    expectTypeOf<SegmentData>().toExtend<PageSegments>();
  });
});
