import type { DashboardData } from "../compiler/dashboard-data.js";
import type { SelectChoices } from "../compiler/segment-build.js";
import { esc } from "./svg.js";
import type { Theme } from "./theme.js";

type SelectFilter = NonNullable<DashboardData["selectFilters"]>[number];

/** Above this many options the list opens with a search field. */
export const SELECT_SEARCH_FROM = 9;

const CHEVRON =
  '<svg class="hm-select-chevron" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" focusable="false"><path d="M2 3.5 5 6.5l3-3" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const CHECK =
  '<span class="hm-select-check" aria-hidden="true"><svg width="10" height="10" viewBox="0 0 12 12"><path d="M2.5 6.2 5 8.5l4.5-5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></span>';

/** The text a select filter's button shows for its chosen values: "All" for none. */
export function selectText(selected: readonly string[]): string {
  return selected.length === 0 ? "All" : selected.join(", ");
}

/**
 * A select filter: a button naming the filter and the values the page shows, which opens a list of
 * "All" and every value (a search field above it for long lists); a multiple select at "All" checks
 * every value too. The button states the applied
 * values on a page without scripts and in print. Without choices (a page built without them) only
 * the statement is drawn.
 */
export function selectControl(filter: SelectFilter, choices: SelectChoices | undefined): string {
  const id = `hm-select-${esc(filter.id)}`;
  const text = selectText(filter.selected);
  const face = `<span class="hm-select-label">${esc(filter.label)}<span class="hm-sr">:</span></span><span class="hm-select-value" data-hm-select-value>${esc(text)}</span>`;
  if (choices === undefined) {
    return `<div class="hm-select" data-hm-select-static><span class="hm-select-button">${face}</span></div>`;
  }
  const option = (key: string, label: string, all: boolean) => {
    const every = filter.selected.length === 0;
    const on = all ? every : (filter.multiple && every) || filter.selected.includes(key);
    return `<li role="option" id="${id}-${all ? "all" : esc(encodeURIComponent(key).replaceAll("%", "_"))}" aria-selected="${on}"${all ? " data-hm-all" : ` data-hm-option="${esc(key).replaceAll("\r", "&#13;")}"`}>${CHECK}<span>${esc(label)}</span></li>`;
  };
  const items = [
    option("", "All", true),
    ...choices.options.map((o) => option(o.key, o.key, false)),
  ].join("");
  const search =
    choices.options.length >= SELECT_SEARCH_FROM
      ? `<input type="search" class="hm-select-search" role="combobox" aria-expanded="true" aria-controls="${id}-list" aria-autocomplete="list" aria-label="Search ${esc(filter.label)}" placeholder="Search" autocomplete="off" spellcheck="false">`
      : "";
  return `<div class="hm-select" data-hm-select="${esc(filter.id)}"${filter.multiple ? " data-hm-multiple" : ""}><button type="button" class="hm-select-button" aria-haspopup="listbox" aria-expanded="false" aria-controls="${id}">${face}${CHEVRON}</button><div class="hm-select-panel" id="${id}" hidden>${search}<ul class="hm-select-list" id="${id}-list" role="listbox" tabindex="-1" aria-label="${esc(filter.label)}"${filter.multiple ? ' aria-multiselectable="true"' : ""}>${items}</ul><p class="hm-select-empty" hidden>No matching values</p></div></div>`;
}

export function selectStyles(theme: Theme): string {
  const r = theme.radius.control;
  return [
    `.hm-select{position:relative;max-width:100%;min-width:0}.hm-select-button{display:inline-flex;align-items:center;gap:6px;max-width:100%;min-width:0;font:inherit;font-size:12px;line-height:16px;font-weight:500;padding:5px 10px;background:var(--hm-card);color:var(--hm-text);border:1px solid var(--hm-border);border-radius:${r}px;white-space:nowrap}button.hm-select-button{cursor:pointer}button.hm-select-button:hover{border-color:var(--hm-border-strong)}.hm-select-button[aria-expanded=true]{border-color:var(--hm-border-strong);box-shadow:0 0 0 1px var(--hm-border-strong)}.hm-select-button:focus-visible{outline:2px solid var(--hm-focus);outline-offset:1px}`,
    `.hm-select-label{flex-shrink:0;font-weight:400;color:var(--hm-text-muted)}.hm-select-value{min-width:0;max-width:240px;overflow:hidden;text-overflow:ellipsis}.hm-select-chevron{flex-shrink:0;color:var(--hm-text-muted)}`,
    `.hm-select-panel{position:absolute;right:0;top:calc(100% + 6px);z-index:20;display:flex;flex-direction:column;gap:6px;width:max-content;min-width:100%;max-width:min(320px,calc(100vw - 32px));padding:6px;background:var(--hm-card);border:1px solid var(--hm-border-strong);border-radius:${theme.radius.card}px;box-shadow:var(--hm-shadow);text-align:left}.hm-select-panel[hidden]{display:none}`,
    `.hm-select-search{width:100%;font:inherit;font-size:13px;line-height:18px;padding:5px 8px;color:var(--hm-text);background:var(--hm-card);border:1px solid var(--hm-border-strong);border-radius:${r}px;min-width:0}.hm-select-search:focus-visible{outline:2px solid var(--hm-focus);outline-offset:0}`,
    `.hm-select-list{list-style:none;margin:0;padding:0;max-height:288px;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin}.hm-select-list:focus{outline:none}.hm-select-list:focus-visible{outline:2px solid var(--hm-focus);outline-offset:1px;border-radius:${r}px}`,
    `.hm-select-list li{display:flex;align-items:center;gap:8px;font-size:13px;line-height:18px;padding:6px 8px;border-radius:${Math.max(0, r - 1)}px;color:var(--hm-text);cursor:pointer;overflow-wrap:anywhere}.hm-select-list li[hidden]{display:none}.hm-select-list li:hover,.hm-select-list li.hm-active{background:var(--hm-card-alt)}.hm-select-list li.hm-active{box-shadow:inset 0 0 0 1px var(--hm-border-strong)}.hm-select-list li[aria-selected=true]{font-weight:500}.hm-select-list li[data-hm-all]{border-bottom:1px solid var(--hm-border);border-radius:0;margin-bottom:2px}`,
    `.hm-select-check{display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;width:12px;height:12px;color:var(--hm-text)}.hm-select-check svg{display:block;visibility:hidden}[aria-selected=true]>.hm-select-check svg{visibility:visible}[aria-multiselectable=true] .hm-select-check{border:1px solid var(--hm-border-strong);border-radius:3px;color:var(--hm-card)}[aria-multiselectable=true] [aria-selected=true]>.hm-select-check{background:var(--hm-text);border-color:var(--hm-text)}`,
    `.hm-select-empty{font-size:12px;line-height:16px;padding:6px 8px;color:var(--hm-text-muted)}.hm-select-empty[hidden]{display:none}`,
    `@media print{.hm-select-panel,.hm-select-chevron{display:none}.hm-select-button{white-space:normal;border:0;padding:0}.hm-select-value{max-width:none;overflow:visible}}`,
  ].join("");
}

export const SELECT_MOBILE =
  ".hm-select{align-self:stretch}.hm-select-button{width:100%}.hm-select-value{max-width:none;flex:1 1 auto;text-align:left}.hm-select-panel{left:0;right:0;width:auto;max-width:none}.hm-select-list{max-height:min(320px,50vh)}.hm-select-list li{min-height:40px}";
