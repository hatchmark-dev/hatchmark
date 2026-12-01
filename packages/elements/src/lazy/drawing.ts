import type { BlockPayload } from "../../../hatchmark/src/render/payload.js";
import { loadCohort } from "./cohort.js";
import { loadMap } from "./map.js";
import { loadPalettes } from "./palette-store.js";

/** Loads the palette, map or cohort drawing a payload needs, each once. */
export async function loadDrawing(payload: BlockPayload): Promise<void> {
  const { block } = payload;
  await Promise.all([
    payload.look.palette === "bluebell" ? undefined : loadPalettes(),
    block.type === "map" ? loadMap() : undefined,
    block.type === "cohort" ? loadCohort() : undefined,
  ]);
}
