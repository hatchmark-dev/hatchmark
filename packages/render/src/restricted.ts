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

export function restrictedKpi(block: RestrictedBlock): string {
  const label = block.title ?? block.metrics[0] ?? "Metric";
  return `<div class="hm-kpi hm-restricted" style="--span:${block.span}"${block.height && block.height !== "default" ? ` data-hm-height="${block.height}"` : ""} data-hm-restricted="${esc(block.id)}"><div class="hm-kpi-label">${esc(label)}</div><div class="hm-restricted-head">${LOCK}Restricted</div><div class="hm-restricted-note">You don't have access to this metric</div></div>`;
}

export function restrictedCard(block: RestrictedBlock, ctx: RenderContext, span: number): string {
  const title = block.title ?? listed(block.metrics);
  const id = `hm-${block.id}-t`;
  const kind = KIND[block.type] ?? "chart";
  const uses =
    block.metrics.length === 0
      ? `This ${kind} is restricted`
      : `This ${kind} uses ${listed(block.metrics)}`;
  const { desktop, phone } = ctx.theme.height[block.height ?? "default"];
  const heading = title
    ? `<header class="hm-card-head"><h2 id="${esc(id)}">${esc(title)}</h2></header>`
    : "";
  return `<section class="hm-card hm-restricted" style="--span:${span}"${title ? ` aria-labelledby="${esc(id)}"` : ""} data-hm-restricted="${esc(block.id)}">${heading}<div class="hm-restricted-box" style="--hm-restricted-h:${desktop.chart}px;--hm-restricted-phone-h:${phone.chart}px"><p class="hm-restricted-head">${LOCK}${esc(uses)}</p><p class="hm-restricted-note">You don't have access to this ${kind}.</p></div></section>`;
}

const bar = (width: number) => `<span class="hm-pending-bar" style="width:${width}%"></span>`;

const heightAttr = (block: RestrictedBlock) =>
  block.height && block.height !== "default" ? ` data-hm-height="${block.height}"` : "";

export function pendingKpi(block: RestrictedBlock, compared: boolean): string {
  const label = block.title ?? block.metrics[0];
  return `<div class="hm-kpi hm-pending" style="--span:${block.span}"${heightAttr(block)} data-hm-pending="${esc(block.id)}" aria-busy="true"><div class="hm-kpi-label">${label === undefined ? bar(40) : esc(label)}</div><div class="hm-kpi-figure" aria-hidden="true"><span class="hm-kpi-value">${bar(55)}</span></div><div class="hm-kpi-note" aria-hidden="true">${bar(70)}${compared ? `<br>${bar(45)}` : ""}</div><div class="hm-kpi-note-m" aria-hidden="true">${bar(70)}</div>${block.sparkline ? '<div class="hm-spark hm-pending-fill" aria-hidden="true"></div>' : ""}</div>`;
}

export function pendingCard(
  block: RestrictedBlock,
  ctx: RenderContext,
  span: number,
  rowHeight: HeightPreset,
): string {
  const id = `hm-${block.id}-p`;
  const title = block.title ?? (block.type === "text" ? undefined : listed(block.metrics));
  const heading = title
    ? `<header class="hm-card-head"><h2 id="${esc(id)}">${esc(title)}</h2>${block.type === "text" ? "" : `<p aria-hidden="true">${bar(35)}</p>`}</header>`
    : "";
  const desktop = ctx.theme.height[rowHeight].desktop.chart;
  const phone = ctx.theme.height[block.height ?? "default"].phone.chart;
  const body =
    block.type === "text"
      ? `<div class="hm-prose" aria-hidden="true"><p>${bar(90)}<br>${bar(75)}</p></div>`
      : `<div class="hm-pending-box hm-pending-fill" style="--hm-pending-h:${desktop}px;--hm-pending-phone-h:${phone}px" aria-hidden="true"></div>`;
  return `<section class="hm-card hm-pending" style="--span:${span}"${title ? ` aria-labelledby="${esc(id)}"` : ""} data-hm-pending="${esc(block.id)}" aria-busy="true">${heading}${body}</section>`;
}

export function restrictedStyles(theme: Theme, edges: Edges = PAGE_EDGES): string {
  return [
    `.hm-restricted-head{display:flex;align-items:center;gap:6px;font-weight:600;color:var(--hm-text)}`,
    `.hm-kpi.hm-restricted .hm-restricted-head{margin:6px 0 2px}`,
    `.hm-lock{flex:none;color:var(--hm-text-muted)}`,
    `.hm-restricted-box{flex:1;display:flex;flex-direction:column;justify-content:center;gap:4px;padding:16px;background:var(--hm-card-alt);border:1px dashed var(--hm-border-strong);border-radius:${theme.radius.control}px;min-height:var(--hm-restricted-h)}${edges.phone}{.hm-restricted-box{min-height:var(--hm-restricted-phone-h)}}`,
    `.hm-restricted-note{color:var(--hm-text-muted)}`,
    `.hm-picks-off{margin:0;font-size:13px;line-height:18px;color:var(--hm-text-muted)}`,
    `.hm-pending-bar{display:inline-block;vertical-align:middle;max-width:100%;height:.75em;border-radius:4px;background:var(--hm-border)}.hm-pending-fill{background:var(--hm-card-alt)}.hm-pending-box{flex:1;border-radius:${theme.radius.control}px;min-height:var(--hm-pending-h)}${edges.phone}{.hm-pending-box{min-height:var(--hm-pending-phone-h)}}.hm-spark.hm-pending-fill{border-radius:4px}`,
    `@media (prefers-reduced-motion:no-preference){.hm-pending .hm-pending-bar,.hm-pending .hm-pending-fill{animation:hm-pending 1.6s ease-in-out infinite}}@keyframes hm-pending{50%{opacity:.5}}`,
  ].join("");
}
