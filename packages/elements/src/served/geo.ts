import type { Geography } from "../../../hatchmark/src/geo/types.js";
import type { Geographies } from "../../../hatchmark/src/render/chart.js";
import type { BlockPayload } from "../../../hatchmark/src/render/payload.js";
import type { GeographyId } from "../../../hatchmark/src/spec/units.js";
import { ASSETS, assetUrl } from "./assets.js";
import { loadCohort } from "./lazy/cohort.js";
import { loadMap } from "./lazy/map.js";
import { loadPalettes } from "./lazy/palette-store.js";

declare global {
  var hatchmarkGeo: Partial<Record<GeographyId, Geography>> | undefined;
}

const loaded = new Map<GeographyId, Promise<Geography>>();

function load(id: GeographyId): Promise<Geography> {
  return new Promise((resolve, reject) => {
    const name = ASSETS.geo[id];
    if (name === undefined) return reject(new Error(`the build has no boundaries for ${id}`));
    const script = document.createElement("script");
    script.src = assetUrl(name);
    script.onload = () => {
      const geography = globalThis.hatchmarkGeo?.[id];
      if (geography) resolve(geography);
      else reject(new Error(`${name} did not define ${id}`));
    };
    script.onerror = () => reject(new Error(`could not load ${name}`));
    document.head.append(script);
  });
}

/**
 * What a payload needs before it is drawn: its palette, map or cohort drawing when the script left
 * them out, and the boundaries its map draws, from the build's geography scripts.
 */
export async function prepare(payload: BlockPayload): Promise<Geographies> {
  const { block } = payload;
  await Promise.all([
    payload.look.palette === "bluebell" ? undefined : loadPalettes(),
    block.type === "map" ? loadMap() : undefined,
    block.type === "cohort" ? loadCohort() : undefined,
  ]);
  if (block.type !== "map" || block.shape === "tiles") return {};
  const id = block.geo;
  const known = globalThis.hatchmarkGeo?.[id];
  if (known) return { [id]: known };
  let geography = loaded.get(id);
  if (geography === undefined) {
    geography = load(id);
    loaded.set(id, geography);
  }
  return { [id]: await geography };
}
