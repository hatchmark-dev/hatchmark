import type { Geography, GeoRegion } from "@hatchmark/render/geo/types.js";

export function pageCountyRegions(): readonly GeoRegion[] {
  const geography = (globalThis as { hatchmarkGeo?: Partial<Record<string, Geography>> })
    .hatchmarkGeo?.["us-counties"];
  if (geography === undefined) throw new Error("the us-counties boundaries are not loaded");
  return geography.regions;
}
