import type { DashboardData } from "../compiler/dashboard-data.js";
import { LAYOUTS } from "../spec/layout.js";
import { textWidth } from "./measure.js";
import type { SelectValue } from "./spec-types.js";
import { esc } from "./svg.js";
import { DEFAULT_THEME, sizeCss, type Theme, typeCss } from "./theme.js";

type SelectFilter = NonNullable<DashboardData["selectFilters"]>[number];

/** One choice of a select filter: its key (also its text) and the value bound for it. */
export interface SelectOption {
  key: string;
  value: SelectValue;
}

/** A select filter's choices: every value its column holds in the sources it filters. */
export interface SelectChoices {
  id: string;
  multiple: boolean;
  options: SelectOption[];
  /**
   * Some rows hold no option (null or empty text): "All" keeps them, every value checked leaves them
   * out. Without them, every value of a multiple select is "All".
   */
  blanks?: true;
  /** The options are the filter's own list, in its order, and there is no "All". */
  listed?: true;
}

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

const SEGMENTED_MAX_WIDTH = Math.min(...LAYOUTS.filter((l) => l.min > 0).map((l) => l.content));

function choiceTexts(choices: SelectChoices): string[] {
  return [...(choices.listed ? [] : ["All"]), ...choices.options.map((o) => o.key)];
}

const SEGMENTED_MAX_CHOICES = 7;

function selectSegmented(choices: SelectChoices, theme: Theme = DEFAULT_THEME): boolean {
  if (choices.multiple) return false;
  const texts = choiceTexts(choices);
  if (texts.length > SEGMENTED_MAX_CHOICES) return false;
  const style = { size: theme.type.label.size, weight: 500 as const };
  const width = texts.reduce((sum, text) => sum + textWidth(text, style) + 20, 0);
  return width + 2 * (texts.length - 1) + 6 <= SEGMENTED_MAX_WIDTH;
}

function segmentedControl(filter: SelectFilter, choices: SelectChoices): string {
  const chosen = filter.selected[0];
  const button = (key: string | undefined, text: string) => {
    const on = key === chosen;
    return `<button type="button" role="radio" aria-checked="${on}" tabindex="${on ? 0 : -1}"${key === undefined ? " data-hm-all" : ` data-hm-option="${esc(key).replaceAll("\r", "&#13;")}"`}>${esc(text)}</button>`;
  };
  const buttons = [
    ...(choices.listed ? [] : [button(undefined, "All")]),
    ...choices.options.map((o) => button(o.key, o.key)),
  ].join("");
  return `<div class="hm-select hm-select-seg" data-hm-select="${esc(filter.id)}"><span class="hm-select-label" aria-hidden="true">${esc(filter.label)}</span><div class="hm-seg" role="radiogroup" aria-label="${esc(filter.label)}">${buttons}</div></div>`;
}

/**
 * A select filter. A single select of at most seven choices that fit one line of a 390 px phone
 * draws as a row of buttons, one per choice, which wraps on narrower screens. Otherwise it is a
 * button naming the filter and the values the page shows, which opens a list of "All" (unless the
 * filter lists its options) and every value, with a search field above long lists. Both state the
 * applied values on a page without scripts and in print. Without choices (a page built without
 * them) only the statement is drawn.
 */
export function selectControl(
  filter: SelectFilter,
  choices: SelectChoices | undefined,
  theme: Theme = DEFAULT_THEME,
): string {
  if (choices !== undefined && !filter.multiple && selectSegmented(choices, theme)) {
    return segmentedControl(filter, choices);
  }
  const id = `hm-select-${esc(filter.id)}`;
  const text = selectText(filter.selected);
  const face = `<span class="hm-select-label">${esc(filter.label)}<span class="hm-sr">:</span></span><span class="hm-select-value" data-hm-select-value>${esc(text)}</span>`;
  if (choices === undefined) {
    return `<div class="hm-select" data-hm-select-static><span class="hm-select-button">${face}</span></div>`;
  }
  const option = (key: string, label: string, all: boolean) => {
    const every = filter.selected.length === 0;
    const on = all ? every : filter.selected.includes(key);
    return `<li role="option" id="${id}-${all ? "all" : esc(encodeURIComponent(key).replaceAll("%", "_"))}" aria-selected="${on}"${all ? " data-hm-all" : ` data-hm-option="${esc(key).replaceAll("\r", "&#13;")}"`}>${CHECK}<span>${esc(label)}</span></li>`;
  };
  const items = [
    ...(choices.listed ? [] : [option("", "All", true)]),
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
    `.hm-select{position:relative;max-width:100%;min-width:0}.hm-select-button{display:inline-flex;align-items:center;gap:6px;max-width:100%;min-width:0;font:inherit;${typeCss(theme.type.label)};padding:5px 10px;background:var(--hm-card);color:var(--hm-text);border:1px solid var(--hm-border);border-radius:${r}px;white-space:nowrap}button.hm-select-button{cursor:pointer}button.hm-select-button:hover{border-color:var(--hm-border-strong)}.hm-select-button[aria-expanded=true]{border-color:var(--hm-border-strong);box-shadow:0 0 0 1px var(--hm-border-strong)}.hm-select-button:focus-visible{outline:2px solid var(--hm-focus);outline-offset:1px}`,
    `.hm-select-seg{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px}.hm-select-seg>.hm-select-label{${sizeCss(theme.type.label)}}.hm-select-label{flex-shrink:0;font-weight:400;color:var(--hm-text-muted)}.hm-select-value{min-width:0;max-width:240px;overflow:hidden;text-overflow:ellipsis}.hm-select-chevron{flex-shrink:0;margin-left:auto;color:var(--hm-text-muted)}`,
    `.hm-select-panel{position:absolute;right:0;top:calc(100% + 6px);z-index:20;display:flex;flex-direction:column;gap:6px;width:max-content;min-width:100%;max-width:min(320px,calc(100vw - 32px));padding:6px;background:var(--hm-card);border:1px solid var(--hm-border-strong);border-radius:${theme.radius.card}px;box-shadow:var(--hm-shadow);text-align:left}.hm-select-panel[hidden]{display:none}`,
    `.hm-select-search{width:100%;font:inherit;${sizeCss(theme.type.body)};padding:5px 8px;color:var(--hm-text);background:var(--hm-card);border:1px solid var(--hm-border-strong);border-radius:${r}px;min-width:0}.hm-select-search:focus-visible{outline:2px solid var(--hm-focus);outline-offset:0}`,
    `.hm-select-list{list-style:none;margin:0;padding:0;max-height:288px;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin}.hm-select-list:focus{outline:none}.hm-select-list:focus-visible{outline:2px solid var(--hm-focus);outline-offset:1px;border-radius:${r}px}`,
    `.hm-select-list li{display:flex;align-items:center;gap:8px;${sizeCss(theme.type.body)};padding:6px 8px;border-radius:${Math.max(0, r - 1)}px;color:var(--hm-text);cursor:pointer;overflow-wrap:anywhere}.hm-select-list li[hidden]{display:none}.hm-select-list li:hover,.hm-select-list li.hm-active{background:var(--hm-card-alt)}.hm-select-list li.hm-active{box-shadow:inset 0 0 0 1px var(--hm-border-strong)}.hm-select-list li[aria-selected=true]{font-weight:500}.hm-select-list li[data-hm-all]{border-bottom:1px solid var(--hm-border);border-radius:0;margin-bottom:2px}`,
    `.hm-select-check{display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;width:12px;height:12px;color:var(--hm-text)}.hm-select-check svg{display:block;visibility:hidden}[aria-selected=true]>.hm-select-check svg{visibility:visible}[aria-multiselectable=true] .hm-select-check{border:1px solid var(--hm-border-strong);border-radius:3px;color:var(--hm-card)}[aria-multiselectable=true] [aria-selected=true]>.hm-select-check{background:var(--hm-text);border-color:var(--hm-text)}`,
    `.hm-select-empty{${sizeCss(theme.type.caption)};padding:6px 8px;color:var(--hm-text-muted)}.hm-select-empty[hidden]{display:none}`,
    `@media print{.hm-select-panel,.hm-select-chevron{display:none}.hm-select-button{white-space:normal;border:0;padding:0}.hm-select-value{max-width:none;overflow:visible}}`,
  ].join("");
}

export const SELECT_MOBILE =
  ".hm-select{align-self:stretch}.hm-select-button{width:100%}.hm-select-button>.hm-select-value{max-width:none;flex:1 1 auto;text-align:left}.hm-select-panel{left:0;right:0;width:auto;max-width:none}.hm-select-list{max-height:min(320px,50vh)}.hm-select-list li{min-height:40px}";
