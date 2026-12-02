import type { Geography } from "@hatchmark/render/geo/types.js";
import type { GeographyId } from "../spec/units.js";
import { AUSTRALIA_STATES } from "./australia-states.js";
import { BRAZIL_STATES } from "./brazil-states.js";
import { CANADA_PROVINCES } from "./canada-provinces.js";
import { FRANCE_REGIONS } from "./france-regions.js";
import { GERMANY_STATES } from "./germany-states.js";
import { INDIA_STATES } from "./india-states.js";
import { JAPAN_PREFECTURES } from "./japan-prefectures.js";
import { MEXICO_STATES } from "./mexico-states.js";
import { UK_NATIONS } from "./uk-nations.js";
import { UK_REGIONS } from "./uk-regions.js";
import { US_COUNTIES } from "./us-counties.js";
import { US_STATES } from "./us-states.js";
import { WORLD_COUNTRIES } from "./world-countries.js";

export type * from "@hatchmark/render/geo/types.js";
export { type TileShape, tileGeography } from "@hatchmark/render/geo/us-tiles.js";
export * from "./aliases.js";

/** Every geography's boundaries, by id. */
export const GEOGRAPHY_DATA: Record<GeographyId, Geography> = {
  "us-states": US_STATES,
  "us-counties": US_COUNTIES,
  "world-countries": WORLD_COUNTRIES,
  "canada-provinces": CANADA_PROVINCES,
  "uk-nations": UK_NATIONS,
  "uk-regions": UK_REGIONS,
  "germany-states": GERMANY_STATES,
  "france-regions": FRANCE_REGIONS,
  "australia-states": AUSTRALIA_STATES,
  "india-states": INDIA_STATES,
  "brazil-states": BRAZIL_STATES,
  "mexico-states": MEXICO_STATES,
  "japan-prefectures": JAPAN_PREFECTURES,
};

/** The geographies a dashboard's map blocks draw, by id. */
export function usedGeographies(
  blocks: readonly { type: string; geo?: GeographyId; shape?: string }[],
): Partial<Record<GeographyId, Geography>> {
  const out: Partial<Record<GeographyId, Geography>> = {};
  for (const b of blocks)
    if (b.type === "map" && b.geo !== undefined && b.shape !== "tiles")
      out[b.geo] = GEOGRAPHY_DATA[b.geo];
  return out;
}

/**
 * A classic script that registers a geography for the period engine, which redraws maps from
 * boundaries the page loads on demand rather than carrying them in the engine itself.
 */
export function geographyScript(geography: Geography): string {
  return `(self.hatchmarkGeo=self.hatchmarkGeo||{})[${JSON.stringify(geography.id)}]=${JSON.stringify(geography)};\n`;
}
