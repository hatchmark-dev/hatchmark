import type { BlockPayload } from "../../../hatchmark/src/render/payload.js";
import { loadCohort } from "./cohort.js";
import { loadHeatmap } from "./heatmap.js";
import { loadMap } from "./map.js";
import { loadPalettes } from "./palette-store.js";

/** Loads the palette, map, cohort or heatmap drawing a payload needs, each once. */
export async function loadDrawing(payload: BlockPayload): Promise<void> {
  const { block } = payload;
  await Promise.all([
    payload.look.palette === "bluebell" ? undefined : loadPalettes(),
    block.type === "map" ? loadMap() : undefined,
    block.type === "cohort" ? loadCohort() : undefined,
    block.type === "heatmap" ? loadHeatmap() : undefined,
  ]);
}
