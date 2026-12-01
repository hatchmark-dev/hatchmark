import type * as MapModule from "../../../hatchmark/src/render/map.js";

let real: typeof MapModule | undefined;
let loading: Promise<void> | undefined;

const loaded = (): typeof MapModule => {
  if (real === undefined) throw new Error("map drawing was used before it loaded");
  return real;
};

export let MAP_LIST_WIDTH = 0;

/** Fetches map drawing once, before a map or a cohort is drawn. */
export function loadMap(): Promise<void> {
  loading ??= import("../../../hatchmark/src/render/map.js").then((m) => {
    real = m;
    MAP_LIST_WIDTH = m.MAP_LIST_WIDTH;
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
