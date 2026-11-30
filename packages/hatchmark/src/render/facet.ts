import type { BarData, Facet, LineData, Value } from "../compiler/dashboard-data.js";
import { type HeightPreset, LAYOUTS } from "../spec/layout.js";
import { barHeight, drawKey, renderBar } from "./bar.js";
import { isNumber, type RenderContext, seriesName } from "./chart.js";
import { chartRuntimeData, chartTable, describeChart } from "./describe.js";
import { renderLine, stackBands } from "./line.js";
import { esc, scriptJson } from "./svg.js";
import { seriesPaints } from "./theme.js";

type Faceted = (LineData | BarData) & { facet: Facet };

const PANEL_SCALE = 0.7;
const PANEL_GAP = 24;
const PANEL_ROW_GAP = 20;
const MAX_COLUMNS = 4;
const DATED_WIDTH = 240;

export function isFaceted(block: LineData | BarData): block is Faceted {
  return block.facet !== undefined && block.facet.panels.length > 0;
}

function panelBlock(block: Faceted, k: number, title: string): LineData | BarData {
  const panel = block.facet.panels[k];
  const { facet: _, totals: __, ...rest } = block;
  return {
    ...rest,
    id: `${block.id}-${k}`,
    title: `${title}: ${panel?.label ?? ""}`,
    series: panel?.series ?? [],
    ...(panel?.totals === undefined ? {} : { totals: panel.totals }),
  } as LineData | BarData;
}

function drawn(block: LineData | BarData): Value[] {
  if (block.type !== "bar") return stackBands(block).upper.flat();
  const stacked = (block.series.length > 1 && block.stack) || block.percent === true;
  const values = block.series.map((s) => (block.percent && s.share ? s.share : s.values));
  if (!stacked) return values.flat();
  const n = values[0]?.length ?? 0;
  return Array.from({ length: n }, (_, i) => {
    let up = 0;
    let down = 0;
    for (const v of values) {
      const x = v[i];
      if (!isNumber(x)) continue;
      if (x >= 0) up += x;
      else down += x;
    }
    return [up, down];
  }).flat();
}

function columns(count: number, width: number, minimum: number): number {
  const fit = Math.max(
    1,
    Math.min(MAX_COLUMNS, Math.floor((width + PANEL_GAP) / (minimum + PANEL_GAP))),
  );
  return Math.ceil(count / Math.ceil(count / fit));
}

/**
 * A faceted chart's body: a grid of panels, one figure each with its own readout and tooltips,
 * drawn on the value extent of every panel so they share one scale, with one key above the grid
 * when the panels hold several series. The grid's columns follow each page width.
 */
export function facetBody(
  block: Faceted,
  ctx: RenderContext,
  title: string,
  rowHeight: HeightPreset,
  outerWidths: readonly number[],
): string {
  const { theme } = ctx;
  const panels = block.facet.panels.map((_, k) => panelBlock(block, k, title));
  const extent = panels.flatMap(drawn).filter(isNumber);
  const horizontal = block.type === "bar" && block.orientation === "horizontal";
  const grid: string[] = [];
  const keys: { svg: string; layouts: number[] }[] = [];
  const variants = panels.map(() => new Map<string, { svg: string; layouts: number[] }>());
  const paints = seriesPaints(theme, block.series, block.groups?.length);
  LAYOUTS.forEach((layout, index) => {
    const width = (outerWidths[index] ?? 0) - 2 * theme.density.cardPadding - 2;
    const minimum = horizontal ? 260 : layout.mobile ? 130 : 200;
    const cols = columns(panels.length, width, minimum);
    grid.push(`hm-fg${index}-${cols}`);
    const panelWidth = Math.floor((width - (cols - 1) * PANEL_GAP) / cols);
    const preset = layout.grid ? rowHeight : (block.height ?? "default");
    const sizes = theme.height[preset][layout.mobile ? "phone" : "desktop"];
    const base = Math.round(sizes.chart * PANEL_SCALE);
    if (block.series.length > 1) {
      const key = drawKey(
        ctx.paint,
        block.series.map((_, k) => ({
          label: seriesName(block, k),
          fill: block.type === "line" ? (paints[k]?.stroke ?? "c1") : (paints[k]?.fill ?? "c1"),
        })),
        width,
      );
      const svg = `<svg width="${width}" height="${key.height}" viewBox="0 0 ${width} ${key.height}" aria-hidden="true">${key.svg}</svg>`;
      const found = keys.find((k) => k.svg === svg);
      if (found) found.layouts.push(index);
      else keys.push({ svg, layouts: [index] });
    }
    panels.forEach((panel, k) => {
      const panelCtx = {
        ...ctx,
        panel: {
          title: block.facet.panels[k]?.label ?? "",
          extent,
          dated: panelWidth >= DATED_WIDTH,
        },
      };
      const height =
        panel.type === "bar" ? barHeight(panel, panelCtx, panelWidth, base, sizes) : base;
      const key = `${panelWidth}x${height}`;
      const seen = variants[k]?.get(key);
      if (seen) {
        seen.layouts.push(index);
        return;
      }
      const size = { width: panelWidth, height };
      const svg =
        panel.type === "bar" ? renderBar(panel, panelCtx, size) : renderLine(panel, panelCtx, size);
      variants[k]?.set(key, { svg: svg.replace("<svg ", '<svg tabindex="0" '), layouts: [index] });
    });
  });
  const layered = (v: { svg: string; layouts: number[] }) =>
    `<div class="hm-v ${v.layouts.map((l) => `hm-l${l}`).join(" ")}">${v.svg}</div>`;
  const figures = panels.map((panel, k) =>
    [
      `<figure class="hm-chart" data-hm-chart="${esc(panel.id)}">`,
      `<script type="application/json">${scriptJson(chartRuntimeData(panel, ctx))}</script>`,
      ...[...(variants[k]?.values() ?? [])].map(layered),
      "</figure>",
    ].join(""),
  );
  const omitted = block.facet.omitted;
  const { totals: _, ...whole } = block;
  const groups = block.groups ?? [];
  const metric = block.series[0]?.metric ?? "";
  const table = {
    ...whole,
    ...(block.groups === undefined
      ? {}
      : {
          groups: block.facet.panels.flatMap((p) =>
            groups.map((g) => ({ ...g, label: `${p.label} \u00B7 ${g.label}` })),
          ),
        }),
    series: block.facet.panels.flatMap((p, k) => [
      ...p.series.map((s) => ({
        ...s,
        key: `${p.label}\u0000${s.key}`,
        ...(s.group === undefined
          ? { label: block.series.length > 1 ? `${p.label} \u00B7 ${s.label}` : p.label }
          : { group: { ...s.group, index: k * groups.length + s.group.index } }),
      })),
      ...(p.totals === undefined
        ? []
        : [
            {
              key: `${p.label}\u0000total`,
              label: `${p.label} \u00B7 Total`,
              metric,
              values: p.totals,
            },
          ]),
    ]),
  } as LineData | BarData;
  const column = block.facet.column.replaceAll("_", " ");
  const more = omitted ? ` ${omitted} more not shown.` : "";
  const described = `${describeChart(block, ctx)} Repeated for each ${column}: ${block.facet.panels.map((p) => p.label).join(", ")}.${more}`;
  return [
    `<div class="hm-facet" role="group" aria-describedby="hm-${esc(block.id)}-d">`,
    ...keys.map(layered),
    `<div class="hm-facets ${grid.join(" ")}">${figures.join("")}</div>`,
    omitted
      ? `<p class="hm-facet-note">${esc(`${omitted} more ${omitted === 1 ? "value" : "values"} not shown`)}</p>`
      : "",
    `<p class="hm-sr" id="hm-${esc(block.id)}-d">${esc(described)}</p>`,
    chartTable(table, ctx, title),
    "</div>",
  ].join("");
}

export function facetStyles(): string {
  const rules = LAYOUTS.map((layout, i) => {
    const upper = LAYOUTS[i - 1];
    const query = [
      ...(layout.min > 0 ? [`(min-width:${layout.min}px)`] : []),
      ...(upper ? [`(max-width:${upper.min - 0.02}px)`] : []),
    ].join(" and ");
    const cols = Array.from(
      { length: MAX_COLUMNS },
      (_, c) => `.hm-fg${i}-${c + 1}{grid-template-columns:repeat(${c + 1},minmax(0,1fr))}`,
    ).join("");
    return `@container hm ${query}{${cols}}`;
  }).join("");
  return `.hm-facet{display:flex;flex-direction:column;gap:12px}.hm-facets{display:grid;gap:${PANEL_ROW_GAP}px ${PANEL_GAP}px}.hm-facet-note{font-size:12px;line-height:16px;color:var(--hm-text-subtle)}${rules}`;
}
