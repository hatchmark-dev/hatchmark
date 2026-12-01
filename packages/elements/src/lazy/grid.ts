import type * as Grid from "../../../hatchmark/runtime/cohort.js";

let real: typeof Grid | undefined;
let loading: Promise<void> | undefined;

export function loadGrid(): Promise<void> {
  loading ??= import("../../../hatchmark/runtime/cohort.js").then((m) => {
    real = m;
  });
  return loading;
}

export const attachGrid: typeof Grid.attachGrid = (...a) => {
  if (real === undefined) throw new Error("grid wiring was used before it loaded");
  return real.attachGrid(...a);
};
