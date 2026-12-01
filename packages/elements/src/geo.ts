import type { Geography } from "../../hatchmark/src/geo/types.js";
import type { Geographies } from "../../hatchmark/src/render/chart.js";
import type { BlockPayload } from "../../hatchmark/src/render/payload.js";
import type { GeographyId } from "../../hatchmark/src/spec/units.js";
import { loadDrawing } from "./drawing.js";

const LOADERS: Record<GeographyId, () => Promise<Geography>> = {
  "us-states": () => import("../../hatchmark/src/geo/us-states.js").then((m) => m.US_STATES),
  "us-counties": () => import("../../hatchmark/src/geo/us-counties.js").then((m) => m.US_COUNTIES),
  "world-countries": () =>
    import("../../hatchmark/src/geo/world-countries.js").then((m) => m.WORLD_COUNTRIES),
  "canada-provinces": () =>
    import("../../hatchmark/src/geo/canada-provinces.js").then((m) => m.CANADA_PROVINCES),
  "uk-nations": () => import("../../hatchmark/src/geo/uk-nations.js").then((m) => m.UK_NATIONS),
  "uk-regions": () => import("../../hatchmark/src/geo/uk-regions.js").then((m) => m.UK_REGIONS),
  "germany-states": () =>
    import("../../hatchmark/src/geo/germany-states.js").then((m) => m.GERMANY_STATES),
  "france-regions": () =>
    import("../../hatchmark/src/geo/france-regions.js").then((m) => m.FRANCE_REGIONS),
  "australia-states": () =>
    import("../../hatchmark/src/geo/australia-states.js").then((m) => m.AUSTRALIA_STATES),
  "india-states": () =>
    import("../../hatchmark/src/geo/india-states.js").then((m) => m.INDIA_STATES),
  "brazil-states": () =>
    import("../../hatchmark/src/geo/brazil-states.js").then((m) => m.BRAZIL_STATES),
  "mexico-states": () =>
    import("../../hatchmark/src/geo/mexico-states.js").then((m) => m.MEXICO_STATES),
  "japan-prefectures": () =>
    import("../../hatchmark/src/geo/japan-prefectures.js").then((m) => m.JAPAN_PREFECTURES),
};

const loaded = new Map<GeographyId, Promise<Geography>>();

/**
 * What a payload needs before it is drawn: the drawing code the bundle left out, and the boundaries
 * its map draws, each loaded once.
 */
export async function prepare(payload: BlockPayload): Promise<Geographies> {
  await loadDrawing(payload);
  const { block } = payload;
  if (block.type !== "map" || block.shape === "tiles") return {};
  const id = block.geo;
  let geography = loaded.get(id);
  if (geography === undefined) {
    geography = LOADERS[id]();
    loaded.set(id, geography);
  }
  return { [id]: await geography };
}
