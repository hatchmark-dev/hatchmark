import type { GeographyId } from "../../hatchmark/src/spec/units.js";
import type { Geographies } from "../../render/src/chart.js";
import type { Geography } from "../../render/src/geo/types.js";
import type { BlockPayload } from "../../render/src/payload.js";
import { loadDrawing } from "./drawing.js";

const LOADERS: Record<GeographyId, () => Promise<Geography>> = {
  "us-states": () => import("../../render/src/geo/us-states.js").then((m) => m.US_STATES),
  "us-counties": () => import("../../render/src/geo/us-counties.js").then((m) => m.US_COUNTIES),
  "world-countries": () =>
    import("../../render/src/geo/world-countries.js").then((m) => m.WORLD_COUNTRIES),
  "canada-provinces": () =>
    import("../../render/src/geo/canada-provinces.js").then((m) => m.CANADA_PROVINCES),
  "uk-nations": () => import("../../render/src/geo/uk-nations.js").then((m) => m.UK_NATIONS),
  "uk-regions": () => import("../../render/src/geo/uk-regions.js").then((m) => m.UK_REGIONS),
  "germany-states": () =>
    import("../../render/src/geo/germany-states.js").then((m) => m.GERMANY_STATES),
  "france-regions": () =>
    import("../../render/src/geo/france-regions.js").then((m) => m.FRANCE_REGIONS),
  "australia-states": () =>
    import("../../render/src/geo/australia-states.js").then((m) => m.AUSTRALIA_STATES),
  "india-states": () => import("../../render/src/geo/india-states.js").then((m) => m.INDIA_STATES),
  "brazil-states": () =>
    import("../../render/src/geo/brazil-states.js").then((m) => m.BRAZIL_STATES),
  "mexico-states": () =>
    import("../../render/src/geo/mexico-states.js").then((m) => m.MEXICO_STATES),
  "japan-prefectures": () =>
    import("../../render/src/geo/japan-prefectures.js").then((m) => m.JAPAN_PREFECTURES),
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
