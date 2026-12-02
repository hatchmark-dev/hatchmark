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
