import type * as Cohort from "../../../hatchmark/src/render/cohort.js";
import { loadGrid } from "./grid.js";
import { loadMap } from "./map.js";

let real: typeof Cohort | undefined;
let loading: Promise<void> | undefined;

const loaded = (): typeof Cohort => {
  if (real === undefined) throw new Error("cohort drawing was used before it loaded");
  return real;
};

/** Fetches cohort drawing once, with the map colours it shares. */
export function loadCohort(): Promise<void> {
  loading ??= Promise.all([
    loadMap(),
    loadGrid(),
    import("../../../hatchmark/src/render/cohort.js").then((m) => {
      real = m;
    }),
  ]).then(() => undefined);
  return loading;
}

export const cohortHeading: typeof Cohort.cohortHeading = (...a) => loaded().cohortHeading(...a);
export const cohortStyles: typeof Cohort.cohortStyles = (...a) => loaded().cohortStyles(...a);
export const renderCohort: typeof Cohort.renderCohort = (...a) => loaded().renderCohort(...a);
