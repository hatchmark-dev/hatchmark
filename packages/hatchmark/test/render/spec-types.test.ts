import { describe, expectTypeOf, it } from "vitest";
import type { PeriodData } from "../../src/compiler/period-data.js";
import type { SegmentData } from "../../src/compiler/segment-build.js";
import type { PagePeriods, PageSegments, SpecFilter } from "../../src/render/page.js";
import type * as Render from "../../src/render/spec-types.js";
import type * as Spec from "../../src/spec/index.js";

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
  });

  it("take what the engine builds for a page", () => {
    expectTypeOf<Spec.DashboardFilter>().toExtend<SpecFilter>();
    expectTypeOf<PeriodData>().toExtend<PagePeriods>();
    expectTypeOf<SegmentData>().toExtend<PageSegments>();
  });
});
