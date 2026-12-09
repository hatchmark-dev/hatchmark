import { isNumber, lowerFirst, metricOf, type RenderContext, resolveSubtitle } from "./chart.js";
import type { BarListData } from "./compiler/dashboard-data.js";
import { formatSpan, formatValue } from "./format.js";
import { esc, langAttr } from "./svg.js";
import { sizeCss, type Theme } from "./theme.js";

export interface RankedRow {
  attrs?: string;
  rank: number | undefined;
  name: string;
  value: string;
  missing: boolean;
  /** The bar's colour class and its width as a percent of the track; absent draws no bar. */
  bar?: { color: string; width: number };
}

/** One row of a ranked list: rank, name, bar and value, as in the map's list and the bar_list block. */
export function rankedRow(row: RankedRow, lang: string): string {
  const bar = row.bar
    ? `<i class="${row.bar.color}" style="width:${Math.round(row.bar.width * 10) / 10}%"></i>`
    : "";
  return `<li${row.attrs ?? ""}><span class="hm-ml-k">${row.rank ?? ""}</span><span class="hm-ml-n" title="${esc(row.name)}"><span>${esc(row.name)}</span></span><span class="hm-ml-bar">${bar}</span><span${row.missing ? "" : ` data-hm-t="${esc(row.value)}"`} class="hm-ml-v${row.missing ? " hm-null" : ""}"${lang}>${esc(row.value)}</span></li>`;
}

export function rankedListStyles(theme: Theme): string[] {
  return [
    `.hm-map-list{display:grid;grid-template-columns:auto fit-content(40%) minmax(48px,1fr) auto;column-gap:8px;align-content:start;list-style:none;margin:0;padding:0 4px 0 0;max-height:320px;overflow-y:auto;scrollbar-width:thin;scrollbar-color:var(--hm-border-strong) transparent}`,
    `.hm-map-list li{grid-column:1/-1;display:grid;grid-template-columns:subgrid;align-items:center;height:24px;${sizeCss(theme.type.caption)};border-radius:${theme.radius.control}px;padding:0 4px}.hm-ml-k{color:var(--hm-text-subtle);text-align:right}.hm-ml-n{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--hm-text-muted)}.hm-ml-bar{height:8px;background:var(--hm-card-alt)}.hm-ml-bar i{display:block;height:8px;min-width:1px}.hm-ml-v{text-align:right;white-space:nowrap}.hm-ml-v.hm-null{color:var(--hm-text-subtle)}`,
  ];
}

/** Bar list styles: the ranked list grows with its rows instead of scrolling, and a hovered row is outlined. */
export function barListStyles(theme: Theme): string {
  return [
    ...rankedListStyles(theme),
    `.hm-bar-list{display:flex;flex-direction:column;gap:8px}.hm-bar-list .hm-map-list{max-height:none;overflow:visible;padding:0}.hm-bar-list li{height:auto;min-height:24px;padding:4px}.hm-bar-list .hm-ml-n{white-space:normal;overflow-wrap:anywhere;text-overflow:clip}.hm-bar-list li:hover{background:var(--hm-card-alt)}.hm-bar-list li:hover .hm-ml-n{color:var(--hm-text)}.hm-bar-list li:hover .hm-ml-bar{background:var(--hm-card)}.hm-bl-neg{opacity:.45}.hm-bl-note{${sizeCss(theme.type.caption)};color:var(--hm-text-subtle)}.hm-bl-empty{color:var(--hm-text-muted);padding:24px 0;text-align:center}`,
  ].join("");
}

const count = (n: number, ctx: RenderContext) => new Intl.NumberFormat(ctx.data.locale).format(n);

/** The card heading of a bar list: its title (else what it measures by which column), the window and how many it shows. */
export function barListHeading(
  block: BarListData,
  ctx: RenderContext,
  humanize: (column: string) => string,
): { title: string; subtitle: string } {
  const what = `${metricOf(ctx, block.metric).label} by ${humanize(block.column)}`;
  const window = block.window ?? ctx.data.period.current;
  const span = window ? formatSpan(window, ctx.data.locale) : undefined;
  const shown = block.rows.length;
  const extra =
    block.more > 0
      ? `${block.order === "asc" ? "bottom" : "top"} ${count(shown, ctx)} of ${count(shown + block.more, ctx)}`
      : undefined;
  return {
    title: block.title ?? what,
    subtitle: resolveSubtitle(
      block.subtitle,
      [block.title ? what : undefined, span, extra].filter(Boolean).join(", "),
    ),
  };
}

export function renderBarList(block: BarListData, ctx: RenderContext): string {
  const metric = metricOf(ctx, block.metric);
  if (block.rows.length === 0) {
    const why =
      block.empty === "no_complete_day"
        ? "No complete day yet"
        : `No ${lowerFirst(metric.label)} in this period`;
    return `<div class="hm-bar-list"><p class="hm-bl-empty">${esc(why)}</p></div>`;
  }
  const peak = Math.max(0, ...block.rows.map((r) => Math.abs(r.value ?? 0)));
  const lang = langAttr(ctx.data.locale);
  const rows = block.rows.map((r, i) =>
    rankedRow(
      {
        ...(block.pick?.keys[i] ? { attrs: ` data-hm-k="${esc(block.pick.keys[i])}"` } : {}),
        rank: r.rank,
        name: r.label,
        value: formatValue(r.value, metric, ctx.data.locale, "compact"),
        missing: !isNumber(r.value),
        ...(isNumber(r.value) && r.value !== 0
          ? {
              bar: {
                color: r.value < 0 ? "hm-b-c1 hm-bl-neg" : "hm-b-c1",
                width: peak === 0 ? 0 : (Math.abs(r.value) / peak) * 100,
              },
            }
          : {}),
      },
      lang,
    ),
  );
  const note =
    block.more > 0
      ? `<p class="hm-bl-note"${lang}>${block.more === 1 ? "1 more category" : `${count(block.more, ctx)} more categories`} not shown.</p>`
      : "";
  const label = `${metric.label}, ${block.order === "asc" ? "lowest first" : "ranked"}`;
  return `<div class="hm-bar-list"><ol class="hm-map-list" aria-label="${esc(label)}">${rows.join("")}</ol>${note}</div>`;
}
