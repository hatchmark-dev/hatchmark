import { sizeCss, type Theme } from "./theme.js";
import { type Edges, PAGE_EDGES } from "./tiers.js";

/**
 * The header slot that names the category a reader picked in a block, with a button that clears
 * it. The runtime fills it; it stays hidden until a pick.
 */
export const PICK_SLOT = '<div class="hm-picks" data-hm-picks hidden></div>';

export function pickStyles(theme: Theme, edges: Edges = PAGE_EDGES): string {
  return [
    `.hm-pickable svg[data-hm-kind]:not([data-hm-kind=map]),.hm-pickable .hm-region,.hm-pickable .hm-map-list li,tr.hm-pickable,li.hm-pickable{cursor:pointer}`,
    `.hm-pick-band{fill:var(--hm-text);fill-opacity:.07;pointer-events:none}`,
    `svg.hm-picked .hm-slice:not(.hm-sel){opacity:.35}svg.hm-picked .hm-slice.hm-sel{stroke:var(--hm-text);stroke-width:2}`,
    `.hm-pick-ring{fill:none;stroke:var(--hm-text);pointer-events:none}`,
    `tr.hm-picked>*{background:var(--hm-card-alt)}tr.hm-picked>th{box-shadow:inset 3px 0 0 var(--hm-text)}li.hm-picked{background:var(--hm-card-alt);box-shadow:inset 3px 0 0 var(--hm-text)}`,
    `.hm-pick-b{display:inline-block;vertical-align:top;font:inherit;line-height:inherit;letter-spacing:inherit;color:inherit;text-align:inherit;background:none;border:0;padding:0;margin:0;cursor:pointer;min-width:0;max-width:100%}.hm-pick-b:focus-visible{outline:2px solid var(--hm-focus);outline-offset:2px;border-radius:2px}`,
    pickChipStyles(theme, edges.phone),
  ].join("");
}

/**
 * The styles of the chip that names the pick and clears it, floating at the bottom of the screen
 * under the phone condition, as a dashboard's header shows it.
 */
export function pickChipStyles(theme: Theme, phone: string): string {
  return [
    `.hm-picks{display:inline-flex;align-items:center;gap:6px;max-width:100%;padding:3px 3px 3px 10px;${sizeCss(theme.type.caption)};color:var(--hm-text);background:var(--hm-card);border:1px solid var(--hm-border-strong);border-radius:999px}.hm-picks[hidden]{display:none}.hm-picks-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.hm-picks-text b{font-weight:500}`,
    `.hm-picks-clear{display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;width:22px;height:22px;padding:0;font:inherit;color:var(--hm-text-muted);background:none;border:0;border-radius:999px;cursor:pointer}.hm-picks-clear:hover{color:var(--hm-text);background:var(--hm-card-alt)}.hm-picks-clear:focus-visible{outline:2px solid var(--hm-focus);outline-offset:1px}@media (pointer:coarse){.hm-picks-clear{width:32px;height:32px}}`,
    `${phone}{.hm-picks{position:fixed;left:16px;right:16px;bottom:16px;z-index:30;justify-content:space-between;padding:6px 6px 6px 14px;box-shadow:var(--hm-shadow)}}`,
    `@media print{.hm-picks{position:static;box-shadow:none;border:0;padding:0}.hm-picks-clear{display:none}}`,
  ].join("");
}
