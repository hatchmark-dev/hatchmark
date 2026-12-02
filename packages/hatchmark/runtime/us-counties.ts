import type { Geography } from "@hatchmark/render/geo/types.js";

/**
 * The period engine's stand-in for src/geo/us-counties.ts: county aliases read the boundaries the
 * page loaded for its county maps, so the engine itself never carries them.
 */
export const US_COUNTIES: Pick<Geography, "regions"> = {
  get regions() {
    const geography = (globalThis as { hatchmarkGeo?: Partial<Record<string, Geography>> })
      .hatchmarkGeo?.["us-counties"];
    if (geography === undefined) throw new Error("the us-counties boundaries are not loaded");
    return geography.regions;
  },
};
