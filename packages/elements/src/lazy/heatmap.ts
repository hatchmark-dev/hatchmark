import type * as Heatmap from "../../../hatchmark/src/render/heatmap.js";
import { loadGrid } from "./grid.js";
import { loadMap } from "./map.js";

let real: typeof Heatmap | undefined;
let loading: Promise<void> | undefined;

const loaded = (): typeof Heatmap => {
  if (real === undefined) throw new Error("heatmap drawing was used before it loaded");
  return real;
};

/** Fetches heatmap drawing once, with the map colours it shares. */
export function loadHeatmap(): Promise<void> {
  loading ??= Promise.all([
    loadMap(),
    loadGrid(),
    import("../../../hatchmark/src/render/heatmap.js").then((m) => {
      real = m;
    }),
  ]).then(() => undefined);
  return loading;
}

export const heatmapHeading: typeof Heatmap.heatmapHeading = (...a) =>
  loaded().heatmapHeading(...a);
export const heatmapStyles: typeof Heatmap.heatmapStyles = (...a) => loaded().heatmapStyles(...a);
export const renderHeatmap: typeof Heatmap.renderHeatmap = (...a) => loaded().renderHeatmap(...a);
