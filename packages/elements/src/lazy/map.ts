import type * as MapRuntime from "../../../hatchmark/runtime/map.js";
import type * as Focus from "../../../hatchmark/src/geo/focus.js";
import type * as Insets from "../../../hatchmark/src/geo/insets.js";
import type * as Tiles from "../../../hatchmark/src/geo/us-tiles.js";
import type * as MapModule from "../../../hatchmark/src/render/map.js";

type Map = typeof MapModule & typeof MapRuntime & typeof Focus & typeof Insets & typeof Tiles;

let real: Map | undefined;
let loading: Promise<void> | undefined;

const loaded = (): Map => {
  if (real === undefined) throw new Error("map drawing was used before it loaded");
  return real;
};

export let MAP_LIST_WIDTH = 0;
export let OVERSEAS_OF: Readonly<Record<string, string>> = {};
export let SPLIT_FROM: Readonly<Record<string, string>> = {};

/** Fetches map drawing and its geography helpers once, before a map, cohort or heatmap is drawn. */
export function loadMap(): Promise<void> {
  loading ??= Promise.all([
    import("../../../hatchmark/src/render/map.js"),
    import("../../../hatchmark/runtime/map.js"),
    import("../../../hatchmark/src/geo/focus.js"),
    import("../../../hatchmark/src/geo/insets.js"),
    import("../../../hatchmark/src/geo/us-tiles.js"),
    import("../../../hatchmark/src/geo/world-parts.js"),
  ]).then(([map, runtime, focus, insets, tiles, parts]) => {
    real = { ...map, ...runtime, ...focus, ...insets, ...tiles };
    MAP_LIST_WIDTH = map.MAP_LIST_WIDTH;
    OVERSEAS_OF = parts.OVERSEAS_OF;
    SPLIT_FROM = parts.SPLIT_FROM;
  });
  return loading;
}

export const categoryMapStyles: typeof MapModule.categoryMapStyles = (...a) =>
  loaded().categoryMapStyles(...a);
export const classColors: typeof MapModule.classColors = (...a) => loaded().classColors(...a);
export const countryDotStyles: typeof MapModule.countryDotStyles = (...a) =>
  loaded().countryDotStyles(...a);
export const denseMapPhoneStyles: typeof MapModule.denseMapPhoneStyles = (...a) =>
  loaded().denseMapPhoneStyles(...a);
export const focusStyles: typeof MapModule.focusStyles = (...a) => loaded().focusStyles(...a);
export const lacksData: typeof MapModule.lacksData = (...a) => loaded().lacksData(...a);
export const legendFrame: typeof MapModule.legendFrame = (...a) => loaded().legendFrame(...a);
export const mapBody: typeof MapModule.mapBody = (...a) => loaded().mapBody(...a);
export const mapHeading: typeof MapModule.mapHeading = (...a) => loaded().mapHeading(...a);
export const mapStyles: typeof MapModule.mapStyles = (...a) => loaded().mapStyles(...a);
export const sharedLegendFrame: typeof MapModule.sharedLegendFrame = (...a) =>
  loaded().sharedLegendFrame(...a);
export const symbolStyles: typeof MapModule.symbolStyles = (...a) => loaded().symbolStyles(...a);
export const attachMap: typeof MapRuntime.attachMap = (...a) => loaded().attachMap(...a);
export const focusGeography: typeof Focus.focusGeography = (...a) => loaded().focusGeography(...a);
export const foldParts: typeof Focus.foldParts = (...a) => loaded().foldParts(...a);
export const withoutInsets: typeof Insets.withoutInsets = (...a) => loaded().withoutInsets(...a);
export const tileGeography: typeof Tiles.tileGeography = (...a) => loaded().tileGeography(...a);
