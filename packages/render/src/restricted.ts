import type { RenderContext } from "./chart.js";
import type { BlockData } from "./compiler/dashboard-data.js";
import type { HeightPreset } from "./spec/layout.js";
import { esc } from "./svg.js";
import type { Theme } from "./theme.js";
import { type Edges, PAGE_EDGES } from "./tiers.js";

/**
 * A block drawn in place of one the reader can't open: its place in the layout, its title as the
 * spec writes it when that names no metric's value, and the labels of the metrics whose numbers it
 * needs.
 */
export interface RestrictedBlock {
  id: string;
  type: BlockData["type"];
  restricted: true;
  title?: string;
  span: number;
  height?: HeightPreset;
  metrics: string[];
  /** The KPI's spec asks for a sparkline, which its placeholder keeps room for. */
  sparkline?: true;
  /** The block's data is still loading: it draws as a busy placeholder of the block's size. */
  pending?: true;
}

export const isRestricted = (block: unknown): block is RestrictedBlock =>
  (block as Partial<RestrictedBlock>).restricted === true;

const LOCK =
  '<svg class="hm-lock" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M3.5 5V3.75a2.5 2.5 0 0 1 5 0V5" fill="none" stroke="currentColor" stroke-width="1.25"/><rect x="2.25" y="5" width="7.5" height="5.5" rx="1" fill="none" stroke="currentColor" stroke-width="1.25"/></svg>';

const KIND: Partial<Record<BlockData["type"], string>> = {
  table: "table",
  bar_list: "list",
  map: "map",
  text: "text",
};

const listed = (labels: readonly string[]) =>
  labels.length <= 2
    ? labels.join(" and ")
    : `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;

const BAR = '<span class="hm-pending-bar"></span>';

const marked = (block: RestrictedBlock) =>
  block.pending
    ? `data-hm-pending="${esc(block.id)}" aria-busy="true"`
    : `data-hm-restricted="${esc(block.id)}"`;

export function restrictedKpi(block: RestrictedBlock, compared = false): string {
  const label = block.title ?? block.metrics[0] ?? "Metric";
  const body = block.pending
    ? `<div class="hm-kpi-figure"><span class="hm-kpi-value">${BAR}</span></div><div class="hm-kpi-note">${BAR}${compared ? `<br>${BAR}` : ""}</div><div class="hm-kpi-note-m">${BAR}</div>${block.sparkline ? '<div class="hm-spark"></div>' : ""}`
    : `<div class="hm-restricted-head">${LOCK}Restricted</div><div class="hm-restricted-note">You don't have access to this metric</div>`;
  return `<div class="hm-kpi hm-${block.pending ? "pending" : "restricted"}" style="--span:${block.span}"${block.height && block.height !== "default" ? ` data-hm-height="${block.height}"` : ""} ${marked(block)}><div class="hm-kpi-label">${esc(label)}</div>${body}</div>`;
}

export function restrictedCard(block: RestrictedBlock, ctx: RenderContext, span: number): string {
  const { pending } = block;
  const text = pending && block.type === "text";
  const title = block.title ?? (text ? "" : listed(block.metrics));
  const id = `hm-${block.id}-${pending ? "p" : "t"}`;
  const kind = KIND[block.type] ?? "chart";
  const uses =
    block.metrics.length === 0
      ? `This ${kind} is restricted`
      : `This ${kind} uses ${listed(block.metrics)}`;
  const { desktop, phone } = ctx.theme.height[block.height ?? "default"];
  const heading = title
    ? `<header class="hm-card-head"><h2 id="${esc(id)}">${esc(title)}</h2>${pending && !text ? `<p>${BAR}</p>` : ""}</header>`
    : "";
  const body = text
    ? `<div class="hm-prose"><p>${BAR}<br>${BAR}</p></div>`
    : `<div class="hm-restricted-box" style="--hm-restricted-h:${desktop.chart}px;--hm-restricted-phone-h:${phone.chart}px">${pending ? "" : `<p class="hm-restricted-head">${LOCK}${esc(uses)}</p><p class="hm-restricted-note">You don't have access to this ${kind}.</p>`}</div>`;
  return `<section class="hm-card hm-${pending ? "pending" : "restricted"}" style="--span:${span}"${title ? ` aria-labelledby="${esc(id)}"` : ""} ${marked(block)}>${heading}${body}</section>`;
}

/** Styles for blocks drawn as placeholders while their data loads. */
export const PENDING_STYLES = `.hm-pending-bar{display:inline-block;vertical-align:middle;width:60%;height:.75em;border-radius:4px;background:var(--hm-border)}br+.hm-pending-bar{width:40%}.hm-pending .hm-kpi-value{flex:1}.hm-pending .hm-restricted-box{border:0}.hm-pending .hm-spark{border-radius:4px;background:var(--hm-card-alt)}@media (prefers-reduced-motion:no-preference){.hm-pending[aria-busy] :is(.hm-pending-bar,.hm-spark,.hm-restricted-box){animation:hm-pending 1.6s infinite}}@keyframes hm-pending{50%{opacity:.5}}.hm-load-failed{margin:0;font-size:13px;line-height:18px;color:var(--hm-text-muted)}@media screen{[data-hm-loading] :is([data-hm-period],[data-hm-select],[data-hm-segment-filter],[data-hm-grain-filter],main .hm-seg){opacity:.45}[data-hm-loading] :is([data-hm-period],[data-hm-select],[data-hm-segment-filter],[data-hm-grain-filter],main .hm-seg) button,[data-hm-loading] [data-hm-zoom] .hm-v svg{cursor:default}}`;

export const holdButtons = (html: string): string =>
  html.replace(/<button((?:\s+[\w-]+(?:="[^"]*")?)*)/g, (tag, attributes: string) =>
    /\saria-disabled(?=[\s=]|$)/.test(attributes.replace(/="[^"]*"/g, ""))
      ? tag
      : `<button aria-disabled="true" data-hm-held${attributes}`,
  );

export function restrictedStyles(theme: Theme, edges: Edges = PAGE_EDGES): string {
  return [
    `.hm-restricted-head{display:flex;align-items:center;gap:6px;font-weight:600;color:var(--hm-text)}`,
    `.hm-kpi.hm-restricted .hm-restricted-head{margin:6px 0 2px}`,
    `.hm-lock{flex:none;color:var(--hm-text-muted)}`,
    `.hm-restricted-box{flex:1;display:flex;flex-direction:column;justify-content:center;gap:4px;padding:16px;background:var(--hm-card-alt);border:1px dashed var(--hm-border-strong);border-radius:${theme.radius.control}px;min-height:var(--hm-restricted-h)}${edges.phone}{.hm-restricted-box{min-height:var(--hm-restricted-phone-h)}}`,
    `.hm-restricted-note{color:var(--hm-text-muted)}`,
    `.hm-picks-off{margin:0;font-size:13px;line-height:18px;color:var(--hm-text-muted)}`,
  ].join("");
}
