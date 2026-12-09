import {
  lowerFirst,
  metricOf,
  type RenderContext,
  resolveSubtitle,
  withheldText,
} from "./chart.js";
import type { HeatmapCell, HeatmapData, MetricInfo } from "./compiler/dashboard-data.js";
import { classOf } from "./compiler/map-scale.js";
import { formatSpan, formatValue } from "./format.js";
import { classColors } from "./map.js";
import { esc, langAttr } from "./svg.js";
import {
  cssVar,
  MAP_COLORS,
  type MapColor,
  type Mode,
  modeRules,
  onMapColor,
  type Theme,
  type ThemeRoot,
} from "./theme.js";

const count = (n: number, ctx: RenderContext) => new Intl.NumberFormat(ctx.data.locale).format(n);

const columnText = (column: string) => column.replaceAll("_", " ");
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function valueLabel(block: HeatmapData, ctx: RenderContext): string {
  return block.kind === "metric"
    ? metricOf(ctx, block.value).label
    : capital(columnText(block.value));
}

/** The card heading of a heatmap: its title (else what colours it by which columns), the window and how many rows it shows. */
export function heatmapHeading(
  block: HeatmapData,
  ctx: RenderContext,
): { title: string; subtitle: string } {
  const what = `${valueLabel(block, ctx)} by ${columnText(block.y)} and ${columnText(block.x)}`;
  const span = block.window && !block.empty ? formatSpan(block.window, ctx.data.locale) : undefined;
  const shown = block.rows.length;
  const extra =
    block.more > 0 ? `first ${count(shown, ctx)} of ${count(shown + block.more, ctx)}` : undefined;
  return {
    title: block.title ?? what,
    subtitle: resolveSubtitle(
      block.subtitle,
      [block.title ? what : undefined, span, extra].filter(Boolean).join(", "),
    ),
  };
}

/** The colour of each class of a metric heatmap's scale, darkest at the end its data marks darker. */
export function heatmapColors(block: HeatmapData): MapColor[] {
  if (block.scale === undefined) return [];
  const colors = classColors(block.scale);
  return block.reversed ? [...colors].reverse() : colors;
}

function number(
  value: number | null,
  block: HeatmapData,
  metric: MetricInfo,
  ctx: RenderContext,
  style: "compact" | "full",
): string {
  if (value === null || !Number.isFinite(value)) return "\u2014";
  return block.years ? String(value) : formatValue(value, metric, ctx.data.locale, style);
}

export function renderHeatmap(block: HeatmapData, ctx: RenderContext): string {
  const lang = langAttr(ctx.data.locale);
  const label = valueLabel(block, ctx);
  const metric = metricOf(ctx, block.value);
  if (block.withheld) {
    const why = withheldText(block.withheld.singleOnly, [label]);
    return `<div class="hm-hx"><p class="hm-hx-empty">${esc(why)}</p></div>`;
  }
  if (block.rows.length === 0 || block.columns.length === 0) {
    const why =
      block.empty === "no_complete_day"
        ? "No complete day yet"
        : block.kind === "metric"
          ? `No ${lowerFirst(label)} in this period`
          : "No rows";
    return `<div class="hm-hx"><p class="hm-hx-empty">${esc(why)}</p></div>`;
  }
  const colors = heatmapColors(block);
  const categories = block.categories ?? [];
  const yName = capital(columnText(block.y));
  let roving = 0;
  let absent = false;
  let valueless = false;
  const cell = (c: HeatmapCell | null, row: string, column: string): string => {
    const head = `${row} \u00b7 ${column}`;
    const tabindex = roving++ === 0 ? 0 : -1;
    const category = c?.category === undefined ? undefined : categories[c.category];
    const value = typeof c?.value === "number" && Number.isFinite(c.value) ? c.value : null;
    const shaded = block.kind === "metric" ? value !== null : category !== undefined;
    if (!shaded && c === null) absent = true;
    if (!shaded && c !== null) valueless = true;
    const color =
      block.kind === "metric" && value !== null && block.scale
        ? `hm-hx-${colors[classOf(value, block.scale.breaks)]}`
        : category !== undefined
          ? `hm-hx-f${category.slot}`
          : "hm-hx-na";
    const shown =
      block.kind === "metric"
        ? value === null
          ? c === null
            ? "No data"
            : "No value"
          : number(value, block, metric, ctx, "full")
        : category === undefined
          ? c === null
            ? "No data"
            : "No value"
          : category.slot === 0
            ? `${category.label} (Other)`
            : category.label;
    const detail =
      block.kind === "category" && c?.rows !== undefined
        ? [
            `${count(c.rows, ctx)} ${c.rows === 1 ? "row" : "rows"}`,
            ...(c.others === undefined
              ? []
              : [`${count(c.others, ctx)} more with another ${columnText(block.value)}`]),
          ].join(", ")
        : undefined;
    const attrs = [
      `tabindex="${tabindex}"`,
      `data-hm-h="${esc(head)}"`,
      `data-hm-v="${esc(shown)}"`,
      ...(detail ? [`data-hm-n="${esc(detail)}"`] : []),
    ];
    const text =
      block.kind === "metric" && value !== null ? number(value, block, metric, ctx, "compact") : "";
    const hidden = `<span class="hm-sr">${esc([shown, ...(detail ? [detail] : [])].join(", "))}</span>`;
    return `<td class="hm-hx-c ${color}" ${attrs.join(" ")}${lang}>${text ? `<span aria-hidden="true">${esc(text)}</span>` : ""}${hidden}</td>`;
  };
  const head = [
    `<tr><th scope="col" class="hm-hx-k">${esc(yName)}</th>`,
    ...block.columns.map(
      (c) =>
        `<th scope="col" class="hm-hx-h"${lang}><span title="${esc(c.label)}">${esc(c.label)}</span></th>`,
    ),
    "</tr>",
  ].join("");
  const body = block.rows
    .map((row, r) => {
      const key = block.pick?.keys[r];
      const pick = key ? ` data-hm-k="${esc(key)}"` : "";
      const cells = block.columns.map((column, k) =>
        cell(block.cells[r]?.[k] ?? null, row.label, column.label),
      );
      return `<tr><th scope="row" class="hm-hx-k"${pick}><span class="hm-hx-l" title="${esc(row.label)}">${esc(row.label)}</span></th>${cells.join("")}</tr>`;
    })
    .join("");
  const caption = `${label} by ${columnText(block.y)} (rows) and ${columnText(block.x)} (columns)`;
  const hatch = absent ? (valueless ? "No data or value" : "No data") : valueless ? "No value" : "";
  const noData = hatch
    ? `<span class="hm-hx-ki"><i class="hm-hx-sw hm-hx-na"></i>${hatch}</span>`
    : "";
  let legend: string;
  if (block.kind === "metric" && block.scale !== undefined) {
    const texts = block.scale.breaks.map((b) => number(b, block, metric, ctx, "compact"));
    const boxes = colors
      .map((color, i) => {
        const edge = texts[i] === undefined ? "" : `<i${lang}>${esc(texts[i] as string)}</i>`;
        return `<span class="hm-hx-lb hm-hx-${color}">${edge}</span>`;
      })
      .join("");
    const thin = block.scale.breaks.length > 4 ? " hm-hx-thin" : "";
    const scale =
      block.scale.breaks.length > 0 ? `<span class="hm-hx-scale${thin}">${boxes}</span>` : "";
    legend = `<div class="hm-hx-legend" aria-hidden="true">${scale}${noData}</div>`;
  } else {
    const other = categories.filter((c) => c.slot === 0);
    const keyed = categories
      .filter((c) => c.slot > 0)
      .map(
        (c) =>
          `<span class="hm-hx-ki"${lang}><i class="hm-hx-sw hm-hx-f${c.slot}"></i>${esc(c.label)}</span>`,
      );
    if (other.length > 0) {
      keyed.push(
        `<span class="hm-hx-ki"><i class="hm-hx-sw hm-hx-f0"></i>Other (${count(other.length, ctx)} more)</span>`,
      );
    }
    legend = `<div class="hm-hx-legend" aria-hidden="true">${keyed.join("")}${noData}</div>`;
  }
  const notes = [
    ...(block.kind === "metric" && block.reversed
      ? ["Earlier years take the strongest shades."]
      : []),
    ...(block.more > 0
      ? [`${block.more === 1 ? "1 more row" : `${count(block.more, ctx)} more rows`} not shown.`]
      : []),
  ];
  const note = notes.length > 0 ? `<p class="hm-hx-note"${lang}>${esc(notes.join(" "))}</p>` : "";
  return [
    `<div class="hm-hx" data-hm-heatmap data-hm-m="${esc(label)}">`,
    '<div class="hm-hx-ro" aria-hidden="true"></div>',
    `<div class="hm-hx-wrap hm-table-wrap" tabindex="0" role="region" aria-label="${esc(caption)}">`,
    `<table class="hm-hx-t${block.columns.some((c) => c.label.length > 4) ? " hm-hx-rot" : ""}"><caption class="hm-sr">${esc(caption)}</caption><thead>${head}</thead><tbody>${body}</tbody></table>`,
    "</div>",
    legend,
    note,
    "</div>",
  ].join("");
}

/** Heatmap styles: cells from the theme's sequential, diverging or categorical colours with ink picked per mode, hatched cells without data, a sticky row column, and a pinned readout on a narrow card. */
export function heatmapStyles(theme: Theme, root: ThemeRoot): string {
  const keys = MAP_COLORS.filter((k) => k !== "land");
  const ink = (mode: Mode) =>
    keys.map((k) => `--hm-on-${k}:${onMapColor(theme, mode, k)}`).join(";");
  const hatch = `repeating-linear-gradient(135deg,color-mix(in srgb,var(--hm-text-subtle) 45%,transparent) 0 1px,transparent 1px 4px)`;
  const rule = "inset 0 -1px 0 var(--hm-border-strong)";
  const edge = "inset -1px 0 0 var(--hm-border)";
  const cover = "0 0 0 2px var(--hm-card)";
  const slots = [1, 2, 3, 4, 5, 6, 7, 8] as const;
  return [
    ...modeRules(root, ink("light"), ink("dark")),
    keys
      .map(
        (k) =>
          `.hm-hx-c.hm-hx-${k}{background-color:var(${cssVar(k)});color:var(--hm-on-${k})}.hm-hx-lb.hm-hx-${k}{background-color:var(${cssVar(k)})}`,
      )
      .join(""),
    slots.map((i) => `.hm-hx-f${i}{background-color:var(${cssVar(`f${i}`)})}`).join(""),
    `.hm-hx-f0{background-color:var(${cssVar("context")})}.hm-hx-na{background-color:var(--hm-card-alt);background-image:${hatch}}`,
    `.hm-heatmap-card{container:hm-hx/inline-size}.hm-hx{position:relative;display:flex;flex-direction:column;gap:8px}.hm-hx-wrap{position:relative;overflow:auto;scrollbar-width:thin;scrollbar-color:var(--hm-border-strong) transparent}`,
    `.hm-hx-t{width:100%;border-collapse:separate;border-spacing:2px;font-size:12px;line-height:16px;font-variant-numeric:tabular-nums}.hm-hx-t th,.hm-hx-t td{height:26px;padding:0 4px;font-weight:400}.hm-hx-t thead th{position:sticky;top:0;z-index:2;height:auto;padding:0 2px 4px;background:var(--hm-card);box-shadow:${rule},${cover};color:var(--hm-text-muted);font-weight:500;vertical-align:bottom;text-align:center}.hm-hx-h span{display:block;max-width:96px;margin:0 auto;overflow-wrap:anywhere;hyphens:auto}`,
    `.hm-hx-t .hm-hx-k{position:sticky;left:0;z-index:1;width:1%;max-width:180px;background:var(--hm-card);text-align:left;padding:0 10px 0 0;color:var(--hm-text);white-space:nowrap}.hm-hx-t thead .hm-hx-k{z-index:3;color:var(--hm-text-muted)}.hm-hx-l{display:block;max-width:180px;overflow:hidden;text-overflow:ellipsis}.hm-hx-k .hm-pick-b{max-width:100%}`,
    `.hm-hx-sx .hm-hx-t .hm-hx-k{box-shadow:${edge}}.hm-hx-sx .hm-hx-t thead .hm-hx-k{box-shadow:${edge},${rule},${cover}}`,
    `.hm-hx-c{min-width:32px;text-align:center;white-space:nowrap;color:var(--hm-text);cursor:default}.hm-hx-c:hover,.hm-hx-c.hm-on,.hm-hx-c:focus-visible{outline:2px solid var(--hm-text);outline-offset:0}`,
    `.hm-hx-legend{display:flex;flex-wrap:wrap;align-items:flex-start;gap:6px 16px;font-size:12px;line-height:16px;color:var(--hm-text-muted)}.hm-hx-legend:empty{display:none}.hm-hx-scale{display:inline-flex;padding:0 16px 18px 0}.hm-hx-lb{position:relative;width:40px;height:10px}.hm-hx-lb i{position:absolute;top:14px;right:0;transform:translateX(50%);font-style:normal;white-space:nowrap}.hm-hx-ki{display:inline-flex;align-items:center;gap:6px}.hm-hx-sw{width:10px;height:10px;box-sizing:border-box;border-radius:2px}`,
    `.hm-hx-note{font-size:12px;line-height:16px;color:var(--hm-text-subtle)}.hm-hx-empty{color:var(--hm-text-muted);padding:24px 0;text-align:center}`,
    `.hm-hx-ro{display:none}.hm-hx-ro .hm-tip{position:static;display:flex;width:100%;max-width:none;padding:0;border:0;background:none;box-shadow:none}`,
    `@container hm-hx (max-width:520px){.hm-hx-scale{display:flex;max-width:100%;box-sizing:border-box}.hm-hx-lb{flex:0 1 40px;min-width:0}.hm-hx-thin .hm-hx-lb:nth-child(even) i{display:none}.hm-hx-ro{display:flex;flex-direction:column;justify-content:center;min-height:72px;padding:0 0 4px}.hm-hx-t .hm-hx-k,.hm-hx-l{max-width:112px}.hm-hx-t .hm-hx-k{box-shadow:${edge};padding-right:6px;white-space:normal}.hm-hx-l{white-space:nowrap}.hm-hx-t thead .hm-hx-k{box-shadow:${edge},${rule},${cover}}.hm-hx-c{min-width:36px;padding:0 2px}.hm-hx-h span{max-width:56px}.hm-hx-rot .hm-hx-h span{writing-mode:vertical-rl;transform:rotate(180deg);max-width:none;max-height:96px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left}}`,
    `@media (pointer:coarse){.hm-hx-c{min-width:44px}.hm-hx-t tbody th,.hm-hx-t tbody td{height:40px}}`,
    `@media print{.hm-hx-wrap{overflow:visible}.hm-hx-t th{transform:none!important}.hm-hx-c:hover{outline:none}.hm-hx-ro{display:none!important}}`,
  ].join("\n");
}
