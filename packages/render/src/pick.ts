import { modeRules, sizeCss, type Theme, type ThemeRoot } from "./theme.js";
import { type Edges, PAGE_EDGES } from "./tiers.js";

/**
 * The header slot that names the category a reader picked in a block, with a button that clears
 * it. The runtime fills it; it stays hidden until a pick.
 */
export const PICK_SLOT = '<div class="hm-picks" data-hm-picks hidden></div>';

export function pickStyles(
  theme: Theme,
  edges: Edges = PAGE_EDGES,
  root: ThemeRoot = "page",
): string {
  return [
    ...modeRules(root, "--hm-pick-dim:opacity(.35)", "--hm-pick-dim:grayscale(1) opacity(.4)"),
    `.hm-pickable svg[data-hm-kind]:not([data-hm-kind=map]),.hm-pickable .hm-region,.hm-pickable .hm-map-list li,tr.hm-pickable,li.hm-pickable{cursor:pointer}`,
    `.hm-pick-band{fill:var(--hm-text);fill-opacity:.07;pointer-events:none}`,
    `svg.hm-picked .hm-slice:not(.hm-sel){opacity:.35}svg.hm-picked .hm-slice.hm-sel{stroke:var(--hm-text);stroke-width:2}`,
    `.hm-pick-ring{fill:none;stroke:var(--hm-text);pointer-events:none}`,
    `.hm-map-list>li.hm-picked :is(.hm-ml-k,.hm-ml-n,.hm-ml-v),.hm-table tr.hm-picked>*,tr.hm-picked>th{color:var(--hm-text);font-weight:600}.hm-map-list:has(>li.hm-picked)>li:not(.hm-picked,:hover) .hm-ml-bar i{filter:var(--hm-pick-dim)}`,
    `.hm-bar-list .hm-ml-n,.hm-map-list .hm-ml-v[data-hm-t]{display:inline-grid}.hm-bar-list .hm-ml-n::after,.hm-map-list .hm-ml-v[data-hm-t]::after{content:attr(title) attr(data-hm-t);font-weight:600;visibility:hidden}.hm-map-list .hm-ml-v[data-hm-t]::after{height:0;overflow:hidden}.hm-bar-list .hm-ml-n>span,.hm-bar-list .hm-ml-n::after{grid-area:1/1}.hm-bar-list .hm-ml-n>span{align-self:center}`,
    `.hm-pick-b{display:inline-block;vertical-align:top;font:inherit;line-height:inherit;letter-spacing:inherit;color:inherit;text-align:inherit;background:none;border:0;padding:0;margin:0;cursor:pointer;min-width:0;max-width:100%}.hm-pick-b:focus-visible{outline:2px solid var(--hm-focus);outline-offset:2px;border-radius:2px}@supports selector(:has(*)){:is(.hm-bar-list li,.hm-table tr) .hm-pick-b:focus-visible{outline:none}.hm-bar-list li:has(.hm-pick-b:focus-visible){outline:2px solid var(--hm-focus);outline-offset:-2px}.hm-table tr:has(.hm-pick-b:focus-visible)>*{box-shadow:inset 0 2px var(--hm-focus),inset 0 -2px var(--hm-focus)}.hm-table tr:has(.hm-pick-b:focus-visible)>:first-child{box-shadow:inset 2px 2px var(--hm-focus),inset 0 -2px var(--hm-focus)}.hm-table tr:has(.hm-pick-b:focus-visible)>:last-child{box-shadow:inset -2px -2px var(--hm-focus),inset 0 2px var(--hm-focus)}}`,
    pickChipStyles(theme, edges.phone),
    `.hm-header .hm-picks{min-height:30px;max-width:240px}.hm-header .hm-picks[hidden]{display:inline-flex;visibility:hidden}.hm-header-side:has(>.hm-picks){min-width:240px}@media (pointer:coarse){.hm-header .hm-picks{min-height:40px}}${edges.phone}{.hm-header .hm-picks{max-width:none}.hm-header-side:has(>.hm-picks){min-width:0}}@media print{.hm-header .hm-picks[hidden]{display:none}.hm-header-side:has(>.hm-picks){min-width:0}}`,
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
