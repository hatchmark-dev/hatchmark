import { HatchmarkChart } from "./chart.js";
import { HatchmarkScope } from "./scope.js";

export type { BlockPayload } from "../../hatchmark/src/render/payload.js";
export { type ChartState, type Filters, HatchmarkChart, type Period } from "./chart.js";
export type { BlockName, BlockTypes, FiltersOf, PeriodOf, Register } from "./register.js";
export { HatchmarkScope, type PickDetail, type Picks } from "./scope.js";
export { type BlockQuery, blockUrl, problemOf } from "./url.js";

if (typeof customElements !== "undefined") {
  if (!customElements.get("hatchmark-scope"))
    customElements.define("hatchmark-scope", HatchmarkScope);
  if (!customElements.get("hatchmark-chart"))
    customElements.define("hatchmark-chart", HatchmarkChart);
}

declare global {
  interface HTMLElementTagNameMap {
    "hatchmark-chart": HatchmarkChart;
    "hatchmark-scope": HatchmarkScope;
  }
}
