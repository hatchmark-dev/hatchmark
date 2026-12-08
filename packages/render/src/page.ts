import { barCategories, barHeight, renderBar } from "./bar.js";
import { barListHeading, barListStyles, renderBarList } from "./bar-list.js";
import {
  type Geographies,
  isNumber,
  metricOf,
  type RenderContext,
  resolveSubtitle,
} from "./chart.js";
import { cohortHeading, cohortStyles, renderCohort } from "./cohort.js";
import type {
  BarData,
  BarListData,
  BlockData,
  CohortData,
  DashboardData,
  DateSpan,
  FunnelData,
  GrainOption,
  GrainSwitch,
  HeatmapData,
  KpiData,
  LineData,
  MapData,
  MetricRead,
  PieData,
  ScatterData,
  TableData,
  WaterfallData,
} from "./compiler/dashboard-data.js";
import { type BuiltSegments, embedSegments, type Selection } from "./compiler/state-patch.js";
import { chartRuntimeData, chartTable, describeChart } from "./describe.js";
import { facetBody, facetStyles, isFaceted } from "./facet.js";
import { formatDate, formatSpan, formatThrough, recordRanges } from "./format.js";
import { funnelHeading, funnelStyles, renderFunnel } from "./funnel.js";
import { focusGeography, foldParts } from "./geo/focus.js";
import { withoutInsets } from "./geo/insets.js";
import { tileGeography } from "./geo/us-tiles.js";
import { OVERSEAS_OF, SPLIT_FROM } from "./geo/world-parts.js";
import { heatmapHeading, heatmapStyles, renderHeatmap } from "./heatmap.js";
import {
  KPI_GOAL_MAX,
  KPI_GOAL_MIN,
  KPI_GOAL_STEP,
  KPI_SPARK_COLUMN,
  kpiFigure,
  renderKpi,
  stripPeriod,
} from "./kpi.js";
import { lineHeight, renderLine } from "./line.js";
import {
  categoryMapStyles,
  countryDotStyles,
  denseMapPhoneStyles,
  focusStyles,
  lacksData,
  legendFrame,
  MAP_LIST_WIDTH,
  mapBody,
  mapHeading,
  mapStyles,
  sharedLegendFrame,
  symbolStyles,
} from "./map.js";
import { textWidth } from "./measure.js";
import { timeOf } from "./partial.js";
import { PERIOD_MOBILE, periodCaption, periodControl, periodStyles, periodText } from "./period.js";
import { PICK_SLOT, pickStyles } from "./pick.js";
import { isPie, pieHeight, renderPie } from "./pie.js";
import { inPage, type PageSelect, pageSections, reportBands } from "./report-layout.js";
import { isRestricted, restrictedCard, restrictedKpi, restrictedStyles } from "./restricted.js";
import { renderScatter } from "./scatter.js";
import { segmentControl, segmentStyles } from "./segment.js";
import { SELECT_MOBILE, type SelectChoices, selectControl, selectStyles } from "./select.js";
import {
  type GroupDirection,
  type HeightPreset,
  LAYOUTS,
  type LayoutItem,
  type LayoutTier,
  layoutItems,
  MIN_CHART_SPAN,
  NAV_LAYOUTS,
  NAV_SIDEBAR_MIN,
  nestBlocks,
  rowWidths,
  stripFits,
} from "./spec/layout.js";
import { type NavGroup, pageHref, pageRoot } from "./spec/nav.js";
import type { FaviconFile, GeographyId } from "./spec-types.js";
import { esc, scriptJson } from "./svg.js";
import { unfilteredNote } from "./unfiltered.js";
import { renderWaterfall, waterfallHeight } from "./waterfall.js";

export { scriptJson };

import { renderTable, tableHeight } from "./table.js";
import { MEASURE, REPORT_TYPE, readTitle, renderText, textStyles } from "./text.js";
import {
  type BlockHeight,
  COLOR_KEYS,
  colorValue,
  cssPaint,
  cssVar,
  DEFAULT_THEME,
  type Device,
  groupColorKeys,
  hexPaint,
  MAP_COLORS,
  type Mode,
  modeRules,
  onTileColor,
  sizeCss,
  type Theme,
  type ThemeRoot,
  themeFor,
  themeSelectors,
  typeCss,
} from "./theme.js";
import { BLOCK_EDGES, type Edges, PAGE_EDGES, tierRule } from "./tiers.js";
import { type ZoomBlock, type ZoomRange, zoomable, zoomBlock } from "./zoom.js";

export { LAYOUTS };
export type Layout = LayoutTier;

const WEEK_ORDER = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];

/** The container width below which blocks are drawn for phones. */
export const PHONE_WIDTH = Math.min(...LAYOUTS.filter((l) => !l.mobile).map((l) => l.min));

const GRID_QUERY = `(min-width:${Math.min(...LAYOUTS.filter((l) => l.grid).map((l) => l.min))}px)`;

const edgesOf = (ctx: RenderContext): Edges => (ctx.alone ? BLOCK_EDGES : PAGE_EDGES);

export function heightStyle(
  theme: Theme,
  preset: HeightPreset,
  rules: (h: BlockHeight, scope: string) => string,
  print = "",
  edges: Edges = PAGE_EDGES,
): string {
  const scope = `[data-hm-height=${preset}]`;
  const { desktop, phone } = theme.height[preset];
  return `<style>${rules(desktop, scope)}${edges.phone}{${rules(phone, scope)}}${print ? `@media print{${print.replaceAll("&", scope)}}` : ""}</style>`;
}

export interface FontFile {
  file: string;
  weight: 400 | 500 | 600;
  unicodeRange: string;
}

const LATIN1 =
  "U+0020-007E, U+00A0-00FF, U+0131, U+0152-0153, U+02C6, U+02DA, U+02DC, U+2013-2014, U+2018-201A, U+201C-201E, U+2020-2022, U+2026, U+2030, U+2039-203A, U+2044, U+20AC, U+2122, U+2212, U+FB01-FB02";
const LATIN2 =
  "U+0100-0101, U+0104-0130, U+0132-0151, U+0154-017F, U+018F, U+0192, U+01A0-01A1, U+01AF-01B0, U+01FA-01FF, U+0218-021B, U+0237, U+0259, U+1E80-1E85, U+1E9E, U+20A1, U+20A4, U+20A6, U+20A8-20AA, U+20AD-20AE, U+20B1-20B2, U+20B4-20B5, U+20B8-20BA, U+20BD, U+20BF";

/**
 * The IBM Plex Sans subsets in packages/hatchmark/assets/fonts that pages use (SIL OFL 1.1, see
 * packages/hatchmark/assets/fonts/OFL.txt).
 */
export const FONT_FILES: FontFile[] = (
  [
    [400, "Regular"],
    [500, "Medium"],
    [600, "SemiBold"],
  ] as const
).flatMap(([weight, style]) => [
  { file: `IBMPlexSans-${style}-Latin1.woff2`, weight, unicodeRange: LATIN1 },
  { file: `IBMPlexSans-${style}-Latin2.woff2`, weight, unicodeRange: LATIN2 },
]);

export interface PageAssets {
  runtime: string;
  periods?: string;
  /** The script that fills serve's update time and banner; required with PageOptions.status. */
  freshness?: string;
  fonts: Record<string, string>;
  /**
   * Scripts holding a geography's boundaries, by id, for the period engine to redraw maps; listed
   * only for pages whose maps a period filter redraws.
   */
  geo?: Partial<Record<GeographyId, string>>;
  /** The project's icon files by name, as URLs relative to the page. */
  icons?: Partial<Record<FaviconFile, string>>;
}

/** A dashboard's data for each preset of its period filter, by rangeKey (PeriodData). */
export interface PagePeriods {
  presets: Record<string, DashboardData>;
}

/** Every built combination of a page's filters (SegmentData), as far as the page reads it. */
export interface PageSegments extends BuiltSegments {
  states: Record<string, Selection & { data: DashboardData; periods?: PagePeriods }>;
  selects?: SelectChoices[];
  crossfilter?: readonly unknown[];
}

export interface PageOptions {
  assets: PageAssets;
  theme?: Theme;
  /** The project's SVG logo (brand.logo), drawn in the header in place of the accent square. */
  logo?: string;
  sources?: string[];
  periods?: PagePeriods;
  /** Every combination of the segment filter, embedded in the page (runSegmentData). */
  segments?: PageSegments;
  /** Boundaries for the page's map blocks. */
  geographies?: Geographies;
  /** URL of serve's status file, relative to the page: the footer shows its update time, and a banner says when the data is late or a newer build replaced this page. */
  status?: string;
  /**
   * Every dashboard of the project, two or more. Links between its pages then prefetch, change with
   * a view transition, and carry the filter choices both pages share.
   */
  pages?: readonly PageLink[];
  /** Links to every page of the project, drawn as a sidebar or a menu. */
  nav?: PageNav;
  /**
   * For a page drawn without its blocks, which the runtime puts in once they load: the whole page,
   * whose blocks the page's styles, formatted ranges and engine cover.
   */
  whole?: { data: DashboardData; periods?: PagePeriods; segments?: PageSegments };
}

/** A dashboard of the project, as links to it see it. */
export interface PageLink {
  name: string;
  /** The filters a link may carry, as filterKey gives them. */
  filters: string[];
}

/** A dashboard filter as its spec gives it. */
export interface SpecFilter {
  type: string;
  id: string;
  column?: string;
  [key: string]: unknown;
}

/**
 * What a filter's query parameter means: a link carries the parameter only to a page whose filter
 * has the same key.
 */
export function filterKey(filter: SpecFilter): string {
  return filter.type === "select"
    ? `select:${filter.id}:${filter.column}`
    : `${filter.type}:${filter.id}`;
}

/** The page links for a project's dashboards, or none when it has fewer than two. */
export function pageLinks(
  dashboards: readonly {
    name: string;
    spec?: { filters?: readonly SpecFilter[] | undefined } | undefined;
  }[],
): PageLink[] | undefined {
  const links = dashboards.flatMap(({ name, spec }) =>
    spec === undefined ? [] : [{ name, filters: (spec.filters ?? []).map(filterKey) }],
  );
  return links.length > 1 ? links.sort((a, b) => (a.name < b.name ? -1 : 1)) : undefined;
}

function context(
  data: DashboardData,
  theme: Theme,
  geographies?: Geographies,
  layouts?: readonly LayoutTier[],
): RenderContext {
  return {
    data,
    theme,
    paint: cssPaint,
    ...(geographies ? { geographies } : {}),
    ...(layouts ? { layouts } : {}),
  };
}

const tiers = (ctx: RenderContext): readonly LayoutTier[] => ctx.layouts ?? LAYOUTS;

const humanize = (column: string) => column.replaceAll("_", " ");

const listOf = (labels: string[]) =>
  labels.length <= 2
    ? labels.join(" and ")
    : `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;

function metricLabels(ctx: RenderContext, names: string[]): string {
  return listOf([...new Set(names)].map((n) => ctx.data.metrics[n]?.label ?? n));
}

export function blockHeading(
  block: LineData | BarData | PieData | TableData | ScatterData | WaterfallData,
  ctx: RenderContext,
): { title: string; subtitle: string } {
  const locale = ctx.data.locale;
  if (block.type === "scatter") return scatterHeading(block, ctx);
  if (block.type === "waterfall") {
    const what = `${metricLabels(ctx, [block.metric])} from start to end`;
    const span = block.window
      ? formatSpan(block.window, locale)
      : block.empty
        ? undefined
        : "all time";
    const subtitle = [block.title ? what : undefined, span].filter(Boolean).join(", ");
    return {
      title: block.title ?? what,
      subtitle: resolveSubtitle(
        block.subtitle,
        subtitle.charAt(0).toUpperCase() + subtitle.slice(1),
      ),
    };
  }
  if (isPie(block)) {
    const what = `${metricLabels(ctx, [block.metric])} by ${humanize(block.column)}`;
    const window = block.window ?? ctx.data.period.current;
    const span = window ? formatSpan(window, locale) : undefined;
    const extra = block.other
      ? `top ${block.slices.length} of ${block.slices.length + block.other.count}`
      : undefined;
    const subtitle = [what, span, extra].filter((p) => p !== undefined).join(", ");
    return {
      title: block.title ?? what,
      subtitle: resolveSubtitle(
        block.subtitle,
        block.title ? subtitle : [span, extra].filter(Boolean).join(", "),
      ),
    };
  }
  const measured = metricLabels(
    ctx,
    block.type === "table" ? block.metrics : block.series.map((s) => s.metric),
  );
  let by: string;
  let span: string | undefined;
  if (block.type === "table") {
    by = listOf(block.by.map((b) => b.label));
    span = tableSpan(block, ctx);
  } else if (block.axis.kind === "time") {
    by = block.axis.grain;
    span = formatSpan(block.axis.window, locale);
  } else {
    by = humanize(block.axis.column);
    const period = ctx.data.period.current;
    span =
      block.type === "bar" && block.reads !== undefined
        ? readsSpan(block.reads, ctx)
        : period
          ? formatSpan(period, locale)
          : undefined;
  }
  const what = `${measured} by ${by}`;
  const extra =
    block.type === "bar" && block.omittedCategories
      ? `top ${barCategories(block, locale).length} of ${barCategories(block, locale).length + block.omittedCategories}`
      : undefined;
  const subtitle = [what, span, extra].filter((p) => p !== undefined).join(", ");
  return {
    title: block.title ?? what,
    subtitle: resolveSubtitle(
      block.subtitle,
      block.title ? subtitle : [span, extra].filter(Boolean).join(", "),
    ),
  };
}

function tableSpan(block: TableData, ctx: RenderContext): string | undefined {
  if (block.empty) return undefined;
  return readSpan(block.window, block.through, block.throughAt, ctx.data.locale) ?? "all time";
}

function readsSpan(reads: MetricRead[], ctx: RenderContext): string | undefined {
  const locale = ctx.data.locale;
  const text = (read: MetricRead) =>
    read.empty === undefined
      ? (readSpan(read.window, read.through, read.throughAt, locale) ?? "all time")
      : undefined;
  const [only, ...others] = reads;
  if (only === undefined || others.length === 0) return only && text(only);
  return reads
    .map(
      (read) =>
        `${metricLabels(ctx, read.metrics)}: ${text(read) ?? (read.empty === "no_data" ? "no data" : "no complete day yet")}`,
    )
    .join("; ");
}

function readSpan(
  window: DateSpan | undefined,
  through: string | undefined,
  throughAt: string | undefined,
  locale: string,
): string | undefined {
  if (window?.endAt !== undefined) {
    return `${formatSpan(window, locale)}, through ${timeOf(window.endAt, locale)}`;
  }
  if (window) return formatSpan(window, locale);
  if (through === undefined) return undefined;
  const day = `through ${formatDate(through, locale)}`;
  return throughAt === undefined ? day : `${day}, ${timeOf(throughAt, locale)}`;
}

function scatterHeading(
  block: ScatterData,
  ctx: RenderContext,
): { title: string; subtitle: string } {
  const label = (m: string) => ctx.data.metrics[m]?.label ?? m;
  const what = `${label(block.y)} against ${label(block.x)} by ${humanize(block.column)}`;
  const dated = readSpan(block.window, block.through, block.throughAt, ctx.data.locale);
  const span = dated
    ? [dated, ...(block.allTime ?? []).map((m) => `${label(m)} over all time`)].join(", ")
    : block.empty
      ? undefined
      : "all time";
  const shown = block.points.length;
  const limited = block.omittedCategories
    ? `top ${shown} of ${shown + block.omittedCategories}`
    : undefined;
  const missing = block.omittedPoints ? `${block.omittedPoints} without data not shown` : undefined;
  const extra = [span, limited, missing].filter((p) => p !== undefined);
  return {
    title: block.title ?? what,
    subtitle: resolveSubtitle(
      block.subtitle,
      (block.title ? [what, ...extra] : extra).join(", ").replace(/^./, (c) => c.toUpperCase()),
    ),
  };
}

export function cardWidth(layout: Layout, span: number, theme: Theme = DEFAULT_THEME): number {
  if (!layout.grid) return layout.content;
  const gap = theme.density.gap;
  const column = (layout.content - 11 * gap) / 12;
  return Math.floor(span * column + (span - 1) * gap);
}

function chartBody(
  block: LineData | BarData | PieData | ScatterData | WaterfallData,
  ctx: RenderContext,
  label: string,
  rowHeight: HeightPreset,
  slot: Slot,
): string {
  const { theme } = ctx;
  const variants = new Map<string, { svg: string; layouts: number[] }>();
  tiers(ctx).forEach((layout, index) => {
    const width = (slot.outerWidths[index] ?? 0) - slot.inset;
    const preset = layout.grid ? rowHeight : (block.height ?? "default");
    const sizes = theme.height[preset][layout.mobile ? "phone" : "desktop"];
    const base = sizes.chart;
    const height =
      block.type === "bar"
        ? barHeight(block, ctx, width, base, sizes, layout.mobile)
        : isPie(block)
          ? pieHeight(block, ctx, width, base, sizes.pie)
          : block.type === "waterfall"
            ? waterfallHeight(block, ctx, width, base, sizes.barRow)
            : block.type === "scatter"
              ? base
              : lineHeight(block, ctx, width, base);
    const key = `${width}x${height}x${base}${layout.mobile ? "p" : ""}`;
    const found = variants.get(key);
    if (found) {
      found.layouts.push(index);
      return;
    }
    const size = { width, height, ...(layout.mobile ? { phoneChart: base } : {}) };
    const svg =
      block.type === "bar"
        ? renderBar(block, ctx, size)
        : isPie(block)
          ? renderPie(block, ctx, size, undefined, sizes.pie)
          : block.type === "scatter"
            ? renderScatter(block, ctx, size)
            : block.type === "waterfall"
              ? renderWaterfall(block, ctx, size, undefined, sizes.barRow)
              : renderLine(block, ctx, size);
    variants.set(key, {
      svg: svg.replace("<svg ", `<svg tabindex="0" aria-describedby="hm-${esc(block.id)}-d" `),
      layouts: [index],
    });
  });
  const description = describeChart(block, ctx);
  return [
    `<figure class="hm-chart" data-hm-chart="${esc(block.id)}">`,
    `<script type="application/json">${scriptJson(chartRuntimeData(block, ctx))}</script>`,
    ...[...variants.values()].map(
      (v) => `<div class="hm-v ${v.layouts.map((l) => `hm-l${l}`).join(" ")}">${v.svg}</div>`,
    ),
    `<figcaption class="hm-sr" id="hm-${esc(block.id)}-d">${esc(description)}</figcaption>`,
    chartTable(block, ctx, label),
    "</figure>",
  ].join("");
}

function grainControl(
  options: readonly Pick<GrainOption, "key" | "label">[],
  selected: string,
  label: string,
  extra = "",
): string {
  const buttons = options
    .map(
      (o) =>
        `<button type="button" role="radio" aria-checked="${o.key === selected}" tabindex="${o.key === selected ? 0 : -1}" data-hm-grain="${esc(o.key)}">${esc(o.label)}</button>`,
    )
    .join("");
  return `<div class="hm-seg"${extra} role="radiogroup" aria-label="${esc(label)}">${buttons}</div>`;
}

function grainVariant(
  block: (LineData | BarData) & { grains: GrainSwitch },
  o: GrainSwitch["options"][number],
): LineData | BarData {
  const { totals: _, target: __, ...rest } = block;
  return {
    ...rest,
    id: `${block.id}-${o.key.replace(":", "-")}`,
    axis: o.axis,
    series: o.series,
    ...(o.totals === undefined ? {} : { totals: o.totals }),
    ...(o.target === undefined ? {} : { target: o.target }),
  } as LineData | BarData;
}

function grainCard(
  block: (LineData | BarData) & { grains: GrainSwitch },
  ctx: RenderContext,
  rowHeight: HeightPreset,
  slot: Slot,
  zoom: string,
): string {
  const id = `hm-${block.id}-t`;
  const { selected, options } = block.grains;
  const panels = options.map((o) => {
    const variant = grainVariant(block, o);
    const { title, subtitle } = blockHeading(variant, ctx);
    const hidden = o.key === selected ? "" : " hidden";
    return {
      title: `<span data-hm-grain="${esc(o.key)}"${hidden}>${esc(title)}</span>`,
      subtitle: subtitle
        ? `<span data-hm-grain="${esc(o.key)}"${hidden}>${esc(subtitle)}</span>`
        : "",
      body: `<div class="hm-grain-panel" data-hm-grain="${esc(o.key)}"${hidden}>${chartBody(variant, ctx, title, rowHeight, slot)}</div>`,
    };
  });
  const subtitles = panels.map((p) => p.subtitle).join("");
  const head = `<header class="hm-card-head hm-switch"><div class="hm-card-titles"><h2 id="${esc(id)}">${panels.map((p) => p.title).join("")}</h2>${subtitles ? `<p>${subtitles}</p>` : ""}${unfilteredNote(block)}</div>${grainControl(
    options,
    selected,
    `Grain: ${
      block.title ??
      metricLabels(
        ctx,
        block.series.map((s) => s.metric),
      )
    }`,
  )}</header>`;
  return `<section class="hm-card hm-${block.type}" style="--span:${slot.span}" aria-labelledby="${esc(id)}" data-hm-grains${zoom ? ` data-hm-zoom="${esc(block.id)}"` : ""}>${zoom}${head}${panels.map((p) => p.body).join("")}</section>`;
}

function tableStyle(block: TableData, ctx: RenderContext, alone: boolean): string {
  const preset = tableHeight(block, alone);
  if (preset === undefined) return "";
  const row = ctx.theme.density.tableRow;
  const [footer, foot] = block.total ? [row, ""] : [0, ".hm-nofoot"];
  return heightStyle(
    ctx.theme,
    preset,
    (h, scope) =>
      `.hm-table-wrap${scope}.hm-tall${foot}{max-height:${row - 4 + Math.round(h.tableRows * row) + footer}px}`,
    `.hm-table-wrap&.hm-tall${foot}{max-height:none}`,
    edgesOf(ctx),
  );
}

function barListCard(block: BarListData, ctx: RenderContext): string {
  const { title, subtitle } = barListHeading(block, ctx, humanize);
  const id = `hm-${block.id}-t`;
  return `<section class="hm-card hm-bar-list-card" style="--span:${Math.max(block.span, MIN_CHART_SPAN)}" aria-labelledby="${esc(id)}"><header class="hm-card-head"><h2 id="${esc(id)}">${esc(title)}</h2>${subtitle ? `<p>${esc(subtitle)}</p>` : ""}${unfilteredNote(block)}</header>${renderBarList(block, ctx)}</section>`;
}

function funnelCard(block: FunnelData, ctx: RenderContext): string {
  const { title, subtitle } = funnelHeading(block, ctx);
  const id = `hm-${block.id}-t`;
  return `<section class="hm-card hm-funnel-card" style="--span:${Math.max(block.span, MIN_CHART_SPAN)}" aria-labelledby="${esc(id)}"><header class="hm-card-head"><h2 id="${esc(id)}">${esc(title)}</h2>${subtitle ? `<p>${esc(subtitle)}</p>` : ""}${unfilteredNote(block)}</header>${renderFunnel(block, ctx)}</section>`;
}

function heatmapCard(block: HeatmapData, ctx: RenderContext): string {
  const { title, subtitle } = heatmapHeading(block, ctx);
  const id = `hm-${block.id}-t`;
  return `<section class="hm-card hm-heatmap-card" style="--span:${Math.max(block.span, MIN_CHART_SPAN)}" aria-labelledby="${esc(id)}"><header class="hm-card-head"><h2 id="${esc(id)}">${esc(title)}</h2>${subtitle ? `<p>${esc(subtitle)}</p>` : ""}${unfilteredNote(block)}</header>${renderHeatmap(block, ctx)}</section>`;
}

function cohortCard(block: CohortData, ctx: RenderContext): string {
  const { title, subtitle } = cohortHeading(block, ctx);
  const id = `hm-${block.id}-t`;
  return `<section class="hm-card hm-cohort-card" style="--span:${Math.max(block.span, MIN_CHART_SPAN)}" aria-labelledby="${esc(id)}"><header class="hm-card-head"><h2 id="${esc(id)}">${esc(title)}</h2>${subtitle ? `<p>${esc(subtitle)}</p>` : ""}${unfilteredNote(block)}</header>${renderCohort(block, ctx)}</section>`;
}

function partsWithoutRows(view: MapData): Record<string, string> {
  const own = new Set(view.regions.map((g) => g.id));
  return Object.fromEntries(
    Object.entries({ ...SPLIT_FROM, ...OVERSEAS_OF }).filter(([part]) => !own.has(part)),
  );
}

function metricViews(
  block: MapData,
  ctx: RenderContext,
): { key: string; label: string; view: MapData }[] {
  const { values = [], window: _, empty: __, ...one } = block;
  return values.map((v, i) => ({
    key: `metric:${v.metric}`,
    label: metricOf(ctx, v.metric).label,
    view: { ...one, ...v, id: `${block.id}-${i}` } satisfies MapData,
  }));
}

/** A block's title and subtitle as its card first shows them, for a block whose title is already read. */
export function renderedHeading(
  block: BlockData,
  ctx: RenderContext,
): { title: string; subtitle: string } {
  switch (block.type) {
    case "kpi":
      return { title: block.title ?? metricOf(ctx, block.metric).label, subtitle: "" };
    case "text":
      return { title: block.title ?? "", subtitle: "" };
    case "bar_list":
      return barListHeading(block, ctx, humanize);
    case "cohort":
      return cohortHeading(block, ctx);
    case "funnel":
      return funnelHeading(block, ctx);
    case "heatmap":
      return heatmapHeading(block, ctx);
    case "map":
      return mapHeading(metricViews(block, ctx)[0]?.view ?? block, ctx);
    case "line":
    case "area":
    case "bar": {
      const { grains } = block;
      const shown = grains?.options.find((o) => o.key === grains.selected);
      return blockHeading(grains && shown ? grainVariant({ ...block, grains }, shown) : block, ctx);
    }
    default:
      return blockHeading(block, ctx);
  }
}

function mapCard(block: MapData, ctx: RenderContext, slot: Slot): string {
  const { title, subtitle } = mapHeading(block, ctx);
  const id = `hm-${block.id}-t`;
  const widths = slot.outerWidths.map((w) => w - slot.inset);
  const loaded = ctx.geographies?.[block.geo];
  const world = loaded && block.hiddenInsets ? withoutInsets(loaded, block.hiddenInsets) : loaded;
  const geography = (view: MapData) =>
    view.shape === "tiles"
      ? tileGeography(view.tile ?? "square", block.hiddenInsets)
      : world && view.focus
        ? focusGeography(world, view.focus, partsWithoutRows(view))
        : world && view.geo === "world-countries"
          ? foldParts(world, partsWithoutRows(view))
          : world;
  if (block.values === undefined) {
    const body = mapBody(block, ctx, title, widths, geography(block));
    return `<section class="hm-card hm-map-card" style="--span:${slot.span}" aria-labelledby="${esc(id)}"><header class="hm-card-head"><h2 id="${esc(id)}">${esc(title)}</h2>${subtitle ? `<p>${esc(subtitle)}</p>` : ""}${unfilteredNote(block)}</header>${body}</section>`;
  }
  const options = metricViews(block, ctx);
  const selected = options[0]?.key ?? "";
  const frame = {
    ...sharedLegendFrame(options.map((o) => legendFrame(o.view, ctx))),
    noData: options.some((o) => {
      const drawn = geography(o.view);
      return drawn !== undefined && lacksData(o.view, ctx, drawn);
    }),
  };
  const panels = options.map((o) => {
    const heading = mapHeading(o.view, ctx);
    const hidden = o.key === selected ? "" : " hidden";
    const at = `data-hm-grain="${esc(o.key)}"${hidden}`;
    return {
      title: `<span ${at}>${esc(heading.title)}</span>`,
      subtitle: heading.subtitle ? `<span ${at}>${esc(heading.subtitle)}</span>` : "",
      body: `<div class="hm-grain-panel" ${at}>${mapBody(o.view, ctx, heading.title, widths, geography(o.view), frame)}</div>`,
    };
  });
  const subtitles = panels.map((p) => p.subtitle).join("");
  const control = grainControl(options, selected, `Metric: ${block.title ?? title}`);
  return `<section class="hm-card hm-map-card" style="--span:${slot.span}" aria-labelledby="${esc(id)}" data-hm-grains data-hm-values="${esc(block.id)}"><header class="hm-card-head hm-switch"><div class="hm-card-titles"><h2 id="${esc(id)}">${panels.map((p) => p.title).join("")}</h2>${subtitles ? `<p>${subtitles}</p>` : ""}${unfilteredNote(block)}</div>${control}</header>${panels.map((p) => p.body).join("")}</section>`;
}

function card(
  block: LineData | BarData | PieData | TableData | ScatterData | WaterfallData,
  ctx: RenderContext,
  alone: boolean,
  rowHeight: HeightPreset,
  slot: Slot,
  whole = block,
): string {
  const zoom = zoomable(whole) ? zoomScript(whole as ZoomBlock, ctx, rowHeight, slot) : "";
  if ((block.type === "line" || block.type === "area" || block.type === "bar") && block.grains) {
    return grainCard(
      block as (LineData | BarData) & { grains: GrainSwitch },
      ctx,
      rowHeight,
      slot,
      zoom,
    );
  }
  const { title, subtitle } = blockHeading(block, ctx);
  const id = `hm-${block.id}-t`;
  const body =
    block.type === "table"
      ? renderTable(block, ctx, alone, subtitle !== "") + tableStyle(block, ctx, alone)
      : (block.type === "line" || block.type === "area" || block.type === "bar") && isFaceted(block)
        ? facetBody(block, ctx, title, rowHeight, slot.outerWidths)
        : chartBody(block, ctx, title, rowHeight, slot);
  if (block.type === "table") {
    const csv = `<button type="button" class="hm-csv" data-hm-csv="${esc(block.id)}" aria-label="Download CSV of ${esc(title)}" hidden>Download CSV</button>`;
    const download = block.search
      ? `<div class="hm-table-tools"><input type="search" class="hm-tsearch" data-hm-search="${esc(block.id)}" placeholder="Search" aria-label="Search the rows of ${esc(title)}" autocomplete="off" spellcheck="false" hidden>${csv}</div>`
      : csv;
    return `<section class="hm-card hm-table" style="--span:${slot.span}" aria-labelledby="${esc(id)}"><header class="hm-card-head hm-switch"><div class="hm-card-titles"><h2 id="${esc(id)}">${esc(title)}</h2>${subtitle ? `<p id="hm-${esc(block.id)}-s">${esc(subtitle)}</p>` : ""}${unfilteredNote(block)}</div>${download}</header>${body}</section>`;
  }
  return `<section class="hm-card hm-${block.type}" style="--span:${slot.span}" aria-labelledby="${esc(id)}"${zoom ? ` data-hm-zoom="${esc(block.id)}"` : ""}>${zoom}<header class="hm-card-head"><h2 id="${esc(id)}">${esc(title)}</h2>${subtitle ? `<p>${esc(subtitle)}</p>` : ""}${unfilteredNote(block)}</header>${body}</section>`;
}

/** What a time chart's card needs to draw itself again over a zoom range in the browser. */
export interface ZoomPayload {
  block: ZoomBlock;
  height: HeightPreset;
  slot: Slot;
  palette: Theme["palette"];
  data: DashboardData;
}

function zoomScript(
  block: ZoomBlock,
  ctx: RenderContext,
  height: HeightPreset,
  slot: Slot,
): string {
  const { version, name, title, project, asOf, asOfTime, horizons, period, metrics } = ctx.data;
  const { locale, currency, timezone, anchors } = ctx.data;
  const used = new Set([
    ...block.series.map((s) => s.metric),
    ...(block.grains?.options ?? []).flatMap((o) => o.series.map((s) => s.metric)),
    ...(block.target ? [block.target.metric] : []),
  ]);
  const { height: own, ...rest } = block;
  const payload: ZoomPayload = {
    block: own === "default" ? rest : block,
    height,
    slot,
    palette: ctx.theme.palette,
    data: {
      version,
      name,
      title,
      project,
      ...(asOf === undefined ? {} : { asOf }),
      ...(asOfTime === undefined ? {} : { asOfTime }),
      horizons,
      period,
      locale,
      currency,
      timezone,
      anchors,
      metrics: Object.fromEntries(Object.entries(metrics).filter(([metric]) => used.has(metric))),
      blocks: [],
    },
  };
  return `<script type="application/json" data-hm-zoom>${scriptJson(payload)}</script>`;
}

/** A time chart's card over the buckets a zoom range touches, or whole without a range. */
export function zoomCard(
  payload: ZoomPayload,
  range: ZoomRange | undefined,
  layouts?: readonly LayoutTier[],
): string {
  const whole = payload.block;
  const block = (range && zoomBlock(whole, range)) ?? whole;
  const ctx = context(payload.data, themeFor(payload.palette), undefined, layouts);
  return card(block, ctx, false, payload.height, payload.slot, whole);
}

function strip(
  kpis: KpiData[],
  ctx: RenderContext,
  height: HeightPreset,
  span: number,
  direction: GroupDirection,
  grouped: boolean,
  outerWidths: readonly number[],
  stacks: readonly number[] = [],
): GridItem {
  const lone = ctx.alone === true && kpis.length === 1;
  const open = kpis.filter((k) => !isRestricted(k));
  const period = lone ? undefined : stripPeriod(open, ctx.data);
  const parts = kpis.map((k) =>
    isRestricted(k) ? restrictedKpi(k) : renderKpi(k, ctx, period !== undefined),
  );
  const fit = deltaFit(
    open,
    kpis.length,
    ctx,
    height,
    span,
    direction,
    grouped,
    outerWidths,
    stacks,
  );
  const kpiRules = (h: BlockHeight, scope: string) =>
    `${scope} .hm-kpi-value{font-size:${h.kpiSize}px;line-height:${h.kpiLineHeight}px}${scope} .hm-spark{height:${h.sparkline}px}`;
  const presets = [...new Set(kpis.map((k) => k.height ?? "default"))];
  const tiles = presets
    .filter((p) => p !== "default")
    .map((p) =>
      heightStyle(ctx.theme, p, (h, scope) => kpiRules(h, `.hm-kpi${scope}`), "", edgesOf(ctx)),
    );
  const level =
    presets.length > 1
      ? `<style>@container hm ${GRID_QUERY}{${kpiRules(ctx.theme.height[height].desktop, `.hm-strip[data-hm-height=${height}] .hm-kpi`)}}</style>`
      : "";
  const sized =
    tiles.length === 0 && level === ""
      ? ">"
      : ` data-hm-height="${height}">${tiles.join("")}${level}`;
  return {
    blocks: kpis.map((k) => k.id),
    html: `<section class="hm-strip${direction === "column" ? " hm-strip-col" : ""}${grouped && kpis.length === 1 ? " hm-strip-one" : ""}${stacks.map((i) => ` hm-ss${i}`).join("")}${fit.classes.map((c) => ` ${c}`).join("")}" style="--span:${span}${lone ? ";--cols:1" : ""}${fit.vars.map((v) => `;${v}`).join("")}" aria-label="Key metrics"${sized}${period === undefined ? "" : `<div class="hm-strip-period">${esc(period)}</div>`}${parts.join("")}</section>`,
    kpis: parts,
  };
}

const PHONE_MIN = 320;
// The change's arrow and thin space are outside the bundled font's subsets, so browsers draw them
// from a system font; 0.95 em covers the widest of those seen (about 0.9 em).
const ARROW_EM = 0.95;
const MIN_ZOOM = 0.5;

interface DeltaFit {
  classes: string[];
  vars: string[];
}

function deltaFit(
  kpis: readonly KpiData[],
  tiles: number,
  ctx: RenderContext,
  height: HeightPreset,
  span: number,
  direction: GroupDirection,
  grouped: boolean,
  outerWidths: readonly number[],
  stacks: readonly number[],
): DeltaFit {
  const fit: DeltaFit = { classes: [], vars: [] };
  const figures = kpis.map((kpi) => {
    const figure = kpiFigure(kpi, ctx);
    const marker = figure.arrow ? ARROW_EM * 13 : 0;
    return {
      kpi,
      value: figure.value,
      delta:
        figure.change === undefined
          ? undefined
          : marker + textWidth(figure.change, { size: 13, weight: 500 }),
    };
  });
  const { kpiPadding } = ctx.theme.density;
  tiers(ctx).forEach((layout, i) => {
    const full = layout.grid
      ? direction === "column" || stacks.includes(i)
      : layout.mobile || ((grouped || ctx.alone === true) && tiles === 1);
    const sizes = figures.map(({ kpi, value, delta }) => {
      const preset = layout.grid ? height : (kpi.height ?? "default");
      const size = ctx.theme.height[preset][layout.mobile ? "phone" : "desktop"].kpiSize;
      const figure =
        textWidth(value, { size }) + (layout.mobile ? -0.01 : -0.02) * size * [...value].length;
      const spark =
        layout.mobile && (kpi.sparkline?.values.filter(isNumber).length ?? 0) > 1
          ? KPI_SPARK_COLUMN
          : 0;
      return { kpi, figure, delta, gap: layout.mobile ? 8 : 10, spark };
    });
    const narrowest = layout.min === 0 ? (PHONE_MIN - 2 * layout.page) / layout.content : 1;
    const room = (scale: number) => {
      const inner = ((outerWidths[i] ?? 0) - 2) * scale;
      return sizes.map(
        ({ kpi, spark }) =>
          (full ? inner : layout.grid ? (inner * kpi.span) / span : inner / 2) -
          2 * kpiPadding -
          spark,
      );
    };
    const fits = (scale: number) => {
      const r = room(scale);
      return sizes.every(
        (s, j) => s.delta === undefined || s.figure + s.gap + s.delta <= (r[j] ?? 0),
      );
    };
    const place = (suffix: string, scale: number, below: boolean) => {
      if (below) fit.classes.push(`hm-db${suffix}`);
      const r = room(scale);
      const zoom = Math.min(
        1,
        ...sizes.map(({ figure, gap, delta }, j) => {
          const width =
            delta === undefined ? figure : below ? Math.max(figure, delta) : figure + gap + delta;
          return (r[j] ?? 0) / width;
        }),
      );
      if (zoom >= 1) return;
      fit.classes.push(`hm-kz${suffix}`);
      fit.vars.push(`--hm-kz${suffix}:${Math.max(MIN_ZOOM, Math.floor(zoom * 100) / 100)}`);
      if (zoom < MIN_ZOOM) fit.classes.push(`hm-kw${suffix}`);
    };
    if (!fits(1)) {
      place(String(i), narrowest, true);
      return;
    }
    place(String(i), 1, false);
    if (narrowest < 1) place("n", narrowest, !fits(narrowest));
  });
  return fit;
}

export interface GridItem {
  blocks: string[];
  html: string;
  kpis?: string[];
  children?: GridItem[];
}

export function renderBlocks(blocks: readonly BlockData[], ctx: RenderContext): string {
  return gridItems(blocks, ctx)
    .map((item) => item.html)
    .join("");
}

interface Slot {
  span: number;
  outerWidths: readonly number[];
  /** Width a card's padding and border take from its content, in px. */
  inset: number;
}

/** A card's padding and border on both sides. */
function cardInset(theme: Theme): number {
  return 2 * theme.density.cardPadding + 2;
}

export function gridItems(blocks: readonly BlockData[], ctx: RenderContext): GridItem[] {
  const read = blocks.map((block) => readTitle(block, ctx));
  return layoutItems(nestBlocks(read, ctx.data.layoutGroups)).map((item) =>
    gridItem(item, read, ctx, {
      span: item.span,
      outerWidths: tiers(ctx).map((layout) => cardWidth(layout, item.span, ctx.theme)),
      inset: cardInset(ctx.theme),
    }),
  );
}

function gridItem(
  item: LayoutItem,
  blocks: readonly BlockData[],
  ctx: RenderContext,
  slot: Slot,
  inCard = false,
  grouped = false,
): GridItem {
  if (item.kind === "group") return groupItem(item, blocks, ctx, slot, inCard);
  const shown = item.blocks.map((i) => blocks[i] as BlockData);
  if (item.kind === "strip") {
    const stacks = grouped
      ? tiers(ctx).flatMap((layout, i) =>
          layout.grid &&
          !stripFits(item, slot.outerWidths[i] ?? 0, {
            ...ctx.theme.density,
            content: layout.content,
          })
            ? [i]
            : [],
        )
      : [];
    return strip(
      shown as KpiData[],
      ctx,
      item.height,
      item.span,
      item.direction ?? "row",
      grouped,
      slot.outerWidths,
      stacks,
    );
  }
  const block = shown[0] as Exclude<BlockData, KpiData>;
  return {
    blocks: [block.id],
    html: isRestricted(block)
      ? restrictedCard(block, ctx, slot.span)
      : block.type === "map"
        ? mapCard(block, ctx, slot)
        : block.type === "text"
          ? renderText(block, ctx)
          : block.type === "bar_list"
            ? barListCard(block, ctx)
            : block.type === "cohort"
              ? cohortCard(block, ctx)
              : block.type === "funnel"
                ? funnelCard(block, ctx)
                : block.type === "heatmap"
                  ? heatmapCard(block, ctx)
                  : card(block, ctx, item.alone, item.height, slot),
  };
}

function groupItem(
  item: LayoutItem,
  blocks: readonly BlockData[],
  ctx: RenderContext,
  slot: Slot,
  inCard: boolean,
): GridItem {
  const children = item.children ?? [];
  const card = item.card === true;
  const widths = tiers(ctx).map((layout, i) =>
    layout.grid
      ? rowWidths(
          item,
          slot.outerWidths[i] ?? 0,
          { ...ctx.theme.density, content: layout.content },
          inCard,
        )
      : undefined,
  );
  const stacks = tiers(ctx).flatMap((layout, i) =>
    layout.grid && widths[i] === undefined ? [i] : [],
  );
  const row = widths.some((w) => w !== undefined);
  const parts = children.map((child, j) =>
    gridItem(
      child,
      blocks,
      ctx,
      {
        span: child.span,
        outerWidths: tiers(ctx).map(
          (_, i) => widths[i]?.[j] ?? (slot.outerWidths[i] ?? 0) - (card ? 2 : 0),
        ),
        inset: cardInset(ctx.theme),
      },
      inCard || card,
      true,
    ),
  );
  const ids = parts.flatMap((p) => p.blocks);
  const inner = parts.map((p) => p.html).join("");
  const body = row
    ? `hm-group-body hm-group-row${stacks.map((i) => ` hm-gs${i}`).join("")}`
    : "hm-group-body hm-group-col";
  const tracks = row
    ? `;--tracks:${children.map((c) => `minmax(0,${Number((c.share ?? 1).toFixed(4))}fr)`).join(" ")}`
    : "";
  if (!card) {
    return {
      blocks: ids,
      html: `<div class="hm-group ${body}" style="--span:${slot.span}${tracks}">${inner}</div>`,
      children: parts,
    };
  }
  const head = `hm-${ids[0] ?? "group"}-g`;
  const title =
    item.title === undefined
      ? ""
      : `<header class="hm-card-head hm-group-head"><h2 id="${esc(head)}">${esc(item.title)}</h2></header>`;
  return {
    blocks: ids,
    html: `<section class="hm-group hm-group-card" style="--span:${slot.span}"${title ? ` aria-labelledby="${esc(head)}"` : ""}>${title}<div class="${body}"${tracks ? ` style="${tracks.slice(1)}"` : ""}>${inner}</div></section>`,
    children: parts,
  };
}

export function themeVariables(theme: Theme, mode: Mode, maps: boolean): string {
  return [
    ...COLOR_KEYS.map((k) => `${cssVar(k)}:${colorValue(theme, mode, k)}`),
    ...(maps
      ? [
          ...MAP_COLORS.map((k) => `${cssVar(k)}:${colorValue(theme, mode, k)}`),
          `--hm-nodata:${theme.noData.opacity[mode]}`,
        ]
      : []),
    `--hm-partial-region:${theme.partial.regionOpacity[mode]}`,
  ].join(";");
}

function groupStyles(theme: Theme, root: ThemeRoot): string {
  const keys = groupColorKeys(theme);
  if (keys.length === 0) return "";
  const vars = (mode: Mode) =>
    keys.map((k) => `${cssVar(k)}:${colorValue(theme, mode, k)}`).join(";");
  return [
    ...modeRules(root, vars("light"), vars("dark")),
    keys
      .map(
        (k) =>
          `.hm-f-${k}{fill:var(${cssVar(k)})}.hm-s-${k}{stroke:var(${cssVar(k)})}.hm-b-${k}{background:var(${cssVar(k)})}.hm-tip i.hm-h-${k}{color:var(${cssVar(k)})}`,
      )
      .join(""),
    `.hm-tip-g{${typeCss(theme.type.label)};color:var(--hm-text);margin-bottom:-2px}`,
  ].join("\n");
}

function layoutGroupStyles(theme: Theme): string {
  const d = theme.density;
  return [
    `.hm-strip-col{display:flex;flex-direction:column}.hm-strip-col>.hm-kpi{flex:1 1 auto}`,
    `.hm-group{grid-column:span var(--span);display:flex;flex-direction:column;min-width:0}.hm-group-body{display:flex;flex:1 1 auto;gap:${d.gap}px;min-width:0}.hm-group-row{display:grid;grid-template-columns:var(--tracks)}.hm-group-body>*{grid-column:auto;min-width:0}.hm-group-col{flex-direction:column}.hm-group-col>*{flex:1 1 auto}`,
    `.hm-group-card{background:var(--hm-card);border:1px solid var(--hm-border);border-radius:${theme.radius.card}px;overflow:hidden}.hm-group-card .hm-group-body{gap:0}.hm-group-card :is(.hm-card,.hm-strip){border:0;border-radius:0;background:none}.hm-group-card .hm-group-col>*+*{border-top:1px solid var(--hm-border)}.hm-group-card .hm-group-row>*+*{border-left:1px solid var(--hm-border)}.hm-group-head{padding:${d.cardPadding}px ${d.cardPadding}px 0}`,
  ].join("");
}

function tileStyles(theme: Theme, root: ThemeRoot): string {
  const keys = MAP_COLORS.filter((k) => k !== "land");
  const vars = (mode: Mode) =>
    keys.map((k) => `--hm-tile-on-${k}:${onTileColor(theme, mode, k)}`).join(";");
  return [
    ...modeRules(root, vars("light"), vars("dark")),
    keys.map((k) => `.hm-tile-on-${k}{fill:var(--hm-tile-on-${k})}`).join(""),
  ].join("\n");
}

/** Whether a block names a target, so the page needs the target styles. */
export function usesTargets(data: DashboardData): boolean {
  return data.blocks.some(
    (b) =>
      ("target" in b && b.target !== undefined) ||
      ("grains" in b && b.grains?.options.some((o) => o.target !== undefined) === true),
  );
}

function kpiRowStyles(targets: boolean): string {
  return [
    `.hm-strip{--cols:1}.hm-kpi{display:grid;grid-template-columns:minmax(0,1fr) auto;row-gap:2px;align-content:start;padding:12px 16px}.hm-kpi>*{grid-column:1}`,
    `.hm-root .hm-strip .hm-kpi>.hm-spark{grid-column:2;grid-row:2/span 2;align-self:center;width:${KPI_SPARK_COLUMN - 12}px;margin:0 0 0 12px}`,
    targets
      ? ".hm-kpi>.hm-kt{margin-top:6px;container:hm-kt/inline-size}.hm-kt .hm-kt-pv{display:inline}.hm-kt .hm-kt-gm{display:var(--hm-gm,none);color:var(--hm-text-subtle);white-space:nowrap}.hm-kt .hm-kt-g{display:var(--hm-g,block)}.hm-kt .hm-kt-note:not(:has(>:not(.hm-kt-g,.hm-kt-p,.hm-kt-sep))){display:var(--hm-g,flex)}.hm-kt .hm-kt-p,.hm-kt .hm-kt-bar:empty,.hm-kt .hm-kt-note:empty{display:none}"
      : "",
  ].join("");
}

function goalFitStyles(): string {
  let css = "";
  for (let width = KPI_GOAL_MIN; width <= KPI_GOAL_MAX; width += KPI_GOAL_STEP) {
    css += `@container hm-kt (min-width:${width}px){[data-hm-gw="${width}"]>*{--hm-gm:inline;--hm-g:none}}`;
  }
  return css;
}

function targetStyles(theme: Theme): string {
  const meter = theme.target.meterHeight;
  const line = theme.target.line;
  const tick = theme.target.tick;
  return [
    `.hm-kt{display:flex;flex-direction:column;gap:4px;margin-top:8px;${sizeCss(theme.type.caption)}}.hm-kt-row{display:flex;justify-content:space-between;align-items:baseline;gap:8px;min-height:16px;min-width:0}.hm-kt-lead{min-width:0}`,
    `.hm-kt-att{font-weight:500;color:var(--hm-text);white-space:nowrap}.hm-kt-att.hm-good{color:var(--hm-good)}.hm-kt-att.hm-bad{color:var(--hm-bad)}.hm-kt-muted{color:var(--hm-text-muted)}`,
    `.hm-kt-bar{--hm-kt:var(--hm-c1);position:relative;height:${meter}px;border-radius:${meter / 2}px;background:var(--hm-grid)}.hm-kt-bar:empty{background:none}.hm-kt-fill,.hm-kt-plus,.hm-kt-tick{position:absolute;top:0;bottom:0}.hm-kt-fill{left:0;border-radius:${meter / 2}px;background:var(--hm-kt)}.hm-kt-plus{border-radius:0 ${meter / 2}px ${meter / 2}px 0;background:color-mix(in srgb,var(--hm-kt) 45%,var(--hm-card))}.hm-kt-tick{top:-${tick.overhang}px;bottom:-${tick.overhang}px;width:${tick.width}px;margin-left:-${tick.width / 2}px;background:var(${cssVar(tick.color)});box-shadow:${tick.haloWidth}px 0 var(${cssVar(tick.halo)}),-${tick.haloWidth}px 0 var(${cssVar(tick.halo)})}`,
    `.hm-kt:is([data-hm-t=ahead],[data-hm-t=even]) .hm-kt-bar{--hm-kt:var(--hm-good)}.hm-kt[data-hm-t=behind] .hm-kt-bar{--hm-kt:var(--hm-bad)}`,
    `.hm-kt-note{min-height:16px;color:var(--hm-text-subtle)}.hm-kt-gm,.hm-kt-pv{display:none}`,
    `.hm-tip i.hm-tip-tg{width:10px;height:0;border-radius:0;background:none;border-top:${line.width}px dashed var(${cssVar(line.color)})}.hm-tip-tr .hm-tip-n{padding-left:16px}.hm-tip-tt{padding-top:6px;border-top:1px solid var(--hm-border)}`,
  ].join("");
}

/** Whether a chart lists annotations, so the page needs their tooltip styles. */
export function usesNotes(data: DashboardData): boolean {
  return data.blocks.some((b) => "annotations" in b && b.annotations !== undefined);
}

function noteStyles(theme: Theme): string {
  return `.hm-tip-note{${sizeCss(theme.type.caption)};display:flex;flex-direction:column;gap:2px;padding-top:6px;border-top:1px solid var(--hm-border);white-space:normal;overflow-wrap:anywhere}.hm-tip>.hm-tip-note:first-child{padding-top:0;border-top:0}.hm-tip-nh{font-weight:500;color:var(--hm-text)}.hm-tip-nw{font-weight:400;margin-left:6px;color:var(--hm-text-muted)}.hm-tip-nt{color:var(--hm-text-muted)}`;
}

export function usesGroups(data: DashboardData): boolean {
  return data.blocks.some((b) => "groups" in b && b.groups !== undefined);
}

export interface PageFeatures {
  groups?: boolean;
  /** Blocks the reader can't open may be drawn in place (restrictedCard, restrictedKpi). */
  restricted?: boolean;
  layoutGroups?: boolean;
  segments?: boolean;
  selects?: boolean;
  maps?: boolean;
  tiles?: boolean;
  symbols?: boolean;
  focus?: boolean;
  /** A world map, which draws the countries too small for its scale as dots. */
  countryDots?: boolean;
  /** A map coloured by a category column. */
  categoryMaps?: boolean;
  targets?: boolean;
  text?: boolean;
  barLists?: boolean;
  cohorts?: boolean;
  funnels?: boolean;
  heatmaps?: boolean;
  report?: boolean;
  freshness?: boolean;
  pages?: boolean;
  /** Some time chart can be zoomed. */
  zoom?: boolean;
  /** Some table has a search box or pages. */
  tableTools?: boolean;
  /** The page sits beside the navigation sidebar, so it uses NAV_LAYOUTS. */
  nav?: boolean;
  facets?: boolean;
  notes?: boolean;
  /** A block says which select filters leave it as it is (BlockCommon.unfiltered). */
  unfiltered?: boolean;
  /** A reader can pick a category in a block to filter the others. */
  picks?: boolean;
}

/** Where styles apply: the theme root they declare variables on, and the tiers blocks are drawn at. */
export interface StyleFrame {
  root: ThemeRoot;
  tiers: readonly LayoutTier[];
}

export function pageStyles(
  assets: PageAssets,
  theme: Theme = DEFAULT_THEME,
  {
    groups = false,
    layoutGroups = false,
    segments = false,
    selects = false,
    picks = false,
    maps = false,
    tiles = false,
    symbols = false,
    focus = false,
    countryDots = false,
    categoryMaps = false,
    targets = false,
    text = false,
    barLists = false,
    cohorts = false,
    funnels = false,
    heatmaps = false,
    restricted = false,
    report = false,
    freshness = false,
    pages = false,
    zoom = false,
    tableTools = false,
    nav = false,
    facets = false,
    notes = false,
    unfiltered = false,
  }: PageFeatures = {},
  frame?: StyleFrame,
): string {
  const d = theme.density;
  const bodyFont = `font:${theme.type.body.weight} ${theme.type.body.size}px/${theme.type.body.lineHeight}px var(--hm-font);font-variant-numeric:tabular-nums`;
  const root = frame?.root ?? "page";
  const edges = root === "host" ? BLOCK_EDGES : PAGE_EDGES;
  const s = themeSelectors(root);
  const fonts = FONT_FILES.filter((f) => assets.fonts[f.file] !== undefined)
    .map(
      (f) =>
        `@font-face{font-family:"${theme.font.family}";font-style:normal;font-weight:${f.weight};font-display:swap;src:url("${assets.fonts[f.file]}") format("woff2");unicode-range:${f.unicodeRange}}`,
    )
    .join("");
  const paint = COLOR_KEYS.map(
    (k) => `.hm-f-${k}{fill:var(${cssVar(k)})}.hm-s-${k}{stroke:var(${cssVar(k)})}`,
  ).join("");
  const light = themeVariables(theme, "light", maps || cohorts || heatmaps);
  const dark = themeVariables(theme, "dark", maps || cohorts || heatmaps);
  const ladder = frame?.tiers ?? (nav ? NAV_LAYOUTS : LAYOUTS);
  const layouts = ladder
    .map((layout, i) => {
      const width =
        layout.min === 0
          ? `width:${layout.content}px;max-width:calc(100% - ${2 * layout.page}px)`
          : `width:${layout.content}px`;
      const column = layout.grid
        ? layoutGroups
          ? `.hm-ss${i}{display:flex;flex-direction:column}.hm-ss${i}>.hm-kpi{flex:1 1 auto}.hm-gs${i}{grid-template-columns:minmax(0,1fr)}.hm-group-card .hm-gs${i}>*+*{border-left:0;border-top:1px solid var(--hm-border)}`
          : ""
        : `.hm-grid>*{grid-column:1/-1}.hm-strip{--cols:2}.hm-kpi{grid-column:span 1}${layoutGroups ? ".hm-strip-col{display:grid}.hm-strip-one{--cols:1}.hm-group-row{grid-template-columns:minmax(0,1fr)}.hm-group-card .hm-group-row>*+*{border-left:0;border-top:1px solid var(--hm-border)}" : ""}`;
      const mobile = layout.mobile
        ? `${PERIOD_MOBILE}${selects ? SELECT_MOBILE : ""}.hm-header{grid-template-columns:minmax(0,1fr)}.hm-root .hm-header>*{grid-row:auto;grid-column:1}.hm-header>:is(.hm-header-side,.hm-asof){margin-top:12px}.hm-header-side{align-items:flex-start;align-self:stretch}.hm-kpi-value{font-size:20px;line-height:28px;letter-spacing:-0.01em}.hm-kpi-figure{gap:8px}.hm-kpi-note{display:none}.hm-kpi-about{display:block}.hm-kpi-label:not(:has(.hm-kpi-about)),.hm-kpi-lt{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}.hm-kpi-note-m{display:block}.hm-kpi-note-m>span{display:inline-block;max-width:100%}.hm-kpi-note-m>span:not(:last-child)::after{content:"\\a0·"}.hm-strip-period{display:block}.hm-kt-note{display:flex;flex-direction:column}.hm-kt-sep{display:none}.hm-track{display:none}.hm-table td.hm-cellbar,.hm-table td.hm-share{padding-left:16px}.hm-table:is(.hm-ma,.hm-mb) tr>.hm-outer{width:0;min-width:0;max-width:0;padding:0;border-left:0;overflow:hidden}.hm-table:is(.hm-ma,.hm-mb) tr>.hm-outer>*{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}.hm-table:is(.hm-ma,.hm-mb) thead tr>.hm-outer>.hm-sort{display:none}.hm-table:is(.hm-ma,.hm-mb) .hm-key span.hm-ohead{display:block}.hm-table:is(.hm-ma,.hm-mb) tr>.hm-fill{position:sticky;left:0;z-index:1;padding-left:0;padding-right:12px;background:var(--hm-card);box-shadow:inset -1px 0 0 var(--hm-border)}.hm-table:is(.hm-ma,.hm-mb) thead tr>.hm-fill{z-index:3}.hm-tall .hm-table:is(.hm-ma,.hm-mb) thead tr>.hm-fill{box-shadow:inset -1px 0 0 var(--hm-border),inset 0 -1px 0 var(--hm-border-strong)}.hm-table:is(.hm-ma,.hm-mb) .hm-fill span{max-width:176px}.hm-table:is(.hm-ma,.hm-mb) tr>.hm-fill+*{padding-left:12px}.hm-table:is(.hm-ma,.hm-mb) .hm-key span.hm-m{display:block}.hm-table .hm-key span.hm-msub{-webkit-line-clamp:1;${typeCss(theme.type.caption)};color:var(--hm-text-muted)}.hm-table.hm-deep tr[data-hm-level="2"] .hm-m{padding-left:12px}.hm-table.hm-deep tr:not(.hm-subtotal)>.hm-fill>span{padding-left:24px}.hm-table:is(.hm-ma,.hm-mb) tfoot tr>:first-child{box-shadow:inset -1px 0 0 var(--hm-border)}.hm-tall .hm-table:is(.hm-ma,.hm-mb) tfoot tr>:first-child{box-shadow:inset -1px 0 0 var(--hm-border),inset 0 1px 0 var(--hm-border-strong)}`
        : "";
      const rows = layout.mobile ? kpiRowStyles(targets) : "";
      const title =
        layout.mobile && theme.type.page.phone
          ? `.hm-root h1{font-size:${theme.type.page.phone.size}px;line-height:${theme.type.page.phone.lineHeight}px}`
          : "";
      const mapSide = !maps
        ? ""
        : `.hm-ms${i}{grid-template-columns:minmax(0,1fr) ${MAP_LIST_WIDTH}px}.hm-ms${i} .hm-map-side{position:relative;min-height:160px}.hm-ms${i} .hm-map-side-in{position:absolute;inset:0}.hm-ms${i} .hm-map-list{flex:0 1 auto;min-height:0;max-height:none}`;
      const phone =
        layout.min === 0
          ? `@container hm ${edges.below(layout.content + 2 * layout.page)}{.hm-dbn .hm-delta{flex-basis:100%}.hm-kzn .hm-kpi-figure{zoom:var(--hm-kzn)}.hm-kwn :is(.hm-kpi-value,.hm-delta){white-space:normal;overflow-wrap:anywhere}}`
          : "";
      const rules = `.hm-page{${width};padding:${layout.page}px 0}.hm-l${i}{display:block}.hm-db${i} .hm-delta{flex-basis:100%}.hm-kz${i} .hm-kpi-figure{zoom:var(--hm-kz${i})}.hm-kw${i} :is(.hm-kpi-value,.hm-delta){white-space:normal;overflow-wrap:anywhere}${column}${mobile}${rows}${title}${mapSide}`;
      return tierRule(ladder, i, rules, phone, edges);
    })
    .join("");
  return [
    fonts,
    ...modeRules(
      root,
      `color-scheme:light;${light};--hm-shadow:0 4px 12px rgba(0,0,0,.08);--hm-font:"${theme.font.family}",${theme.font.fallback}`,
      `color-scheme:dark;${dark};--hm-shadow:none`,
    ),
    root === "page"
      ? `*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}body{margin:0;background:var(--hm-page);color:var(--hm-text);${bodyFont}}`
      : `*{box-sizing:border-box}:host{display:block;color:var(--hm-text);${bodyFont}}`,
    `.hm-root{container:hm/inline-size}.hm-root :where(h1,h2,p,ul,li,section,header,footer,main,figure,figcaption){margin:0;padding:0;border:0;max-width:none}.hm-page{margin:0 auto;display:flex;flex-direction:column;gap:${d.gap}px}`,
    `.hm-header{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:end;column-gap:12px;padding:4px 0 8px}.hm-header>.hm-titles{grid-row:1;grid-column:1}.hm-header>:is(.hm-header-side,.hm-asof){grid-row:1;grid-column:2}.hm-header>.hm-description{grid-row:2;grid-column:1/-1;margin-top:2px}.hm-asof{white-space:nowrap}`,
    `.hm-titles{display:flex;flex-direction:column;gap:12px}.hm-brand{display:flex;align-items:center;gap:8px;font-weight:600}.hm-logo{width:16px;height:16px;border-radius:3px;background:var(--hm-accent);flex-shrink:0}img.hm-logo{width:auto;max-width:160px;height:20px;border-radius:0;background:none;object-fit:contain}`,
    `.hm-title{display:flex;flex-direction:column;gap:2px}.hm-root h1{${typeCss(theme.type.page)};letter-spacing:-0.01em}`,
    `.hm-caption,.hm-asof,.hm-footer{${sizeCss(theme.type.caption)};color:var(--hm-text-muted)}.hm-asof,.hm-footer{color:var(--hm-text-subtle)}.hm-description{max-width:720px;color:var(--hm-text-muted)}`,
    `.hm-grid{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:${d.gap}px;align-items:stretch}`,
    `.hm-card,.hm-strip{grid-column:span var(--span);background:var(--hm-card);border:1px solid var(--hm-border);border-radius:${theme.radius.card}px;min-width:0}`,
    `.hm-card{display:flex;flex-direction:column;gap:14px;padding:${d.cardPadding}px}.hm-table{gap:10px}`,
    `.hm-card-head{display:flex;flex-direction:column;gap:2px}.hm-root h2{${typeCss(theme.type.title)}}.hm-card-head p{${sizeCss(theme.type.caption)};color:var(--hm-text-muted)}`,
    `.hm-strip{--cols:var(--span);display:grid;grid-template-columns:repeat(var(--cols),minmax(0,1fr));overflow:hidden}`,
    `.hm-kpi{grid-column:span var(--span);position:relative;display:flex;flex-direction:column;gap:4px;padding:${d.kpiPadding}px;box-shadow:-1px 0 0 var(--hm-border),0 -1px 0 var(--hm-border);min-width:0}`,
    `.hm-kpi-label{${sizeCss(theme.type.caption)};color:var(--hm-text-muted);overflow-wrap:break-word;min-width:0}.hm-kpi-about{font:inherit;color:inherit;background:none;border:0;padding:0;margin:0;text-align:inherit;cursor:help;position:relative;text-decoration:underline dotted 1px var(--hm-text-subtle);text-underline-offset:3px;max-inline-size:100%}.hm-kpi-about:hover,.hm-about-open .hm-kpi-about{text-decoration-color:var(--hm-text-muted)}.hm-kpi-about:focus-visible{outline:2px solid var(--hm-focus);outline-offset:2px;border-radius:2px}@media (pointer:coarse){.hm-kpi-about::after{content:"";position:absolute;left:-8px;right:-8px;top:50%;height:44px;transform:translateY(-50%)}}.hm-kpi-desc{display:none;position:fixed;z-index:10;width:max-content;max-width:260px;padding:8px 10px;font-size:12px;line-height:16px;font-weight:400;white-space:normal;color:var(--hm-text);background:var(--hm-card);border:1px solid var(--hm-border-strong);border-radius:${theme.radius.tooltip}px;box-shadow:var(--hm-shadow)}.hm-about-open>.hm-kpi-desc{display:block}${edges.phone}{.hm-kpi-desc{position:static;width:auto;max-width:none;margin-top:-2px;padding:0;border:0;border-radius:0;background:none;box-shadow:none;color:var(--hm-text-muted)}}@media (pointer:coarse){.hm-kpi-desc{position:static;width:auto;max-width:none;margin-top:-2px;padding:0;border:0;border-radius:0;background:none;box-shadow:none;color:var(--hm-text-muted)}}@media print{.hm-kpi-desc{display:none!important}}.hm-kpi-figure{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}`,
    `.hm-kpi-value{font-size:${d.kpiSize}px;line-height:${d.kpiLineHeight}px;letter-spacing:-0.02em;white-space:nowrap}.hm-kpi-value.hm-null{color:var(--hm-text-subtle)}`,
    `.hm-delta{font-weight:500;white-space:nowrap}.hm-good{color:var(--hm-good)}.hm-bad{color:var(--hm-bad)}.hm-neutral{color:var(--hm-text-muted)}`,
    `.hm-kpi-note,.hm-kpi-note-m{${sizeCss(theme.type.caption)};color:var(--hm-text-subtle)}.hm-kpi-note-m{display:none;flex-direction:column}.hm-kpi-note-m>span>span{display:inline-block;max-width:100%}.hm-strip-period{display:none;grid-column:1/-1;${sizeCss(theme.type.caption)};color:var(--hm-text-muted);padding:12px 16px;border-bottom:1px solid var(--hm-border)}.hm-spark{display:block;width:100%;height:24px;margin-top:8px}`,
    `.hm-switch{flex-direction:row;flex-wrap:wrap;justify-content:space-between;align-items:flex-start;gap:8px 12px}.hm-card-titles{display:flex;flex-direction:column;gap:2px;min-width:0}.hm-header-side{display:flex;flex-direction:column;align-items:flex-end;gap:8px;max-width:100%;min-width:0}`,
    `.hm-seg{display:inline-flex;flex:0 1 auto;flex-wrap:wrap;max-width:100%;min-width:0;gap:2px;padding:2px;background:var(--hm-card-alt);border:1px solid var(--hm-border);border-radius:${theme.radius.control}px}.hm-seg button{font:inherit;${typeCss(theme.type.label)};padding:3px 10px;border:0;border-radius:${Math.max(0, theme.radius.control - 2)}px;background:transparent;color:var(--hm-text-muted);cursor:pointer}.hm-seg button:hover{color:var(--hm-text)}.hm-seg button[aria-checked=true]{background:var(--hm-card);color:var(--hm-text);box-shadow:0 0 0 1px var(--hm-border-strong)}.hm-seg button:focus-visible{outline:2px solid var(--hm-focus);outline-offset:1px}[data-hm-grain][hidden]{display:none}`,
    periodStyles(theme),
    `.hm-chart{position:relative}.hm-v{display:none}.hm-v svg{display:block;max-width:100%;height:auto;overflow:visible;touch-action:pan-y}.hm-v svg:focus,.hm-spark:focus{outline:none}.hm-v svg:focus-visible,.hm-spark:focus-visible,.hm-table-wrap:focus-visible{outline:2px solid var(--hm-focus);outline-offset:2px;border-radius:2px}`,
    ...(zoom
      ? [
          `.hm-brush{fill:var(--hm-text);fill-opacity:.05}@media (prefers-color-scheme:dark){${s.auto} .hm-brush{fill-opacity:.12}}${s.dark} .hm-brush{fill-opacity:.12}.hm-brush-edge{stroke:var(--hm-text-muted);stroke-width:1px}.hm-brush-label{fill:var(--hm-text-muted);font-size:${theme.type.caption.size}px}.hm-brushing .hm-tip,.hm-brushing .hm-hover{display:none!important}@media (pointer:fine){[data-hm-zoom] .hm-v svg{cursor:crosshair}}.hm-zoom-reset{font:inherit;padding:0;border:0;background:none;color:var(--hm-text-muted);text-decoration:underline;text-underline-offset:2px;cursor:pointer}.hm-zoom-reset:hover{color:var(--hm-text)}.hm-zoom-reset:focus-visible{outline:2px solid var(--hm-focus);outline-offset:1px;border-radius:2px}@media print{.hm-zoom-act{display:none}}`,
        ]
      : []),
    `.hm-chart text{font-variant-numeric:tabular-nums}.hm-dim .hm-slice:not(.hm-on){opacity:.35}.hm-b-context{background:var(--hm-context)}`,
    `.hm-table-wrap{overflow-x:auto}.hm-table{width:100%;border-collapse:collapse}`,
    `.hm-table th,.hm-table td{height:${d.tableRow}px;padding:0 0 0 16px;text-align:right;font-weight:400;white-space:nowrap}.hm-table .hm-key{text-align:left;padding-left:0;white-space:normal;min-width:120px}.hm-table tbody .hm-key{padding-top:6px;padding-bottom:6px}.hm-table .hm-key2{padding-left:16px}.hm-table .hm-fill{width:100%}@media screen{.hm-table:is(.hm-ma,.hm-mb) tr>.hm-outer{min-width:0}.hm-table:is(.hm-ma,.hm-mb):not(.hm-shrink) tr>.hm-outer{white-space:nowrap}.hm-table.hm-shrink .hm-fill{width:auto}.hm-table.hm-shrink thead th.hm-key{width:var(--hm-w)}}`,
    `.hm-table tr>:first-child{position:sticky;left:0;z-index:1;background:var(--hm-card)}.hm-table .hm-key span{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.hm-table:is(.hm-ma,.hm-mb) .hm-key span{display:block;overflow:visible;overflow-wrap:anywhere}`,
    `.hm-table thead th{height:${d.tableRow - 4}px;${typeCss(theme.type.label)};color:var(--hm-text-muted);border-bottom:1px solid var(--hm-border-strong);vertical-align:bottom;padding-bottom:4px}`,
    `.hm-table tfoot th,.hm-table tfoot td{font-weight:600;border-top:1px solid var(--hm-border-strong)}.hm-table .hm-null{color:var(--hm-text-subtle)}`,
    `.hm-table td.hm-share{min-width:64px}.hm-table td.hm-cellbar,.hm-table td.hm-share{padding-left:108px}.hm-table tbody td.hm-cellbar,.hm-table tbody td.hm-share{position:relative}.hm-track{display:inline-flex;width:80px;height:6px;background:var(--hm-card-alt);vertical-align:middle}.hm-table td .hm-track{position:absolute;left:16px;top:50%;margin-top:-3px}.hm-track span{display:block;height:6px;background:var(--hm-context)}`,
    `.hm-table-note{${sizeCss(theme.type.caption)};color:var(--hm-text-subtle)}`,
    `.hm-table thead th{position:sticky;top:0;z-index:2;background:var(--hm-card)}.hm-table thead tr>:first-child{z-index:3}.hm-tall{max-height:${d.tableRow - 4 + Math.round(15.5 * d.tableRow) + d.tableRow}px;overflow:auto;margin-right:-16px;padding-right:16px}.hm-tall thead th{border-bottom:0;box-shadow:inset 0 -1px 0 var(--hm-border-strong)}.hm-tall tfoot th,.hm-tall tfoot td{position:sticky;bottom:0;z-index:2;background:var(--hm-card);border-top:0;box-shadow:inset 0 1px 0 var(--hm-border-strong)}.hm-tall tfoot tr>:first-child{z-index:3}`,
    `.hm-sort{font:inherit;color:inherit;background:none;border:0;padding:0;margin:0;cursor:pointer;display:inline-flex;align-items:center;gap:4px;text-align:inherit;white-space:nowrap}.hm-sort:hover,.hm-table th[aria-sort=ascending],.hm-table th[aria-sort=descending]{color:var(--hm-text)}.hm-sort:focus-visible{outline:2px solid var(--hm-focus);outline-offset:2px;border-radius:2px}.hm-caret{flex:none;visibility:hidden}.hm-sort:hover .hm-caret{visibility:visible;opacity:.5}[aria-sort=ascending] .hm-caret,[aria-sort=descending] .hm-caret{visibility:visible;opacity:1}[aria-sort=ascending] .hm-caret{transform:rotate(180deg)}`,
    `.hm-more-cue{display:none}@media screen{section.hm-table{position:relative}.hm-more-cue:not([hidden]){position:absolute;z-index:4;display:flex;align-items:center;justify-content:center;width:28px;height:28px;margin:0;padding:0;translate:-100% -50%;color:var(--hm-text-muted);background:var(--hm-card);border:1px solid var(--hm-border-strong);border-radius:50%;box-shadow:var(--hm-shadow);cursor:pointer}.hm-more-cue:hover{color:var(--hm-text)}section.hm-table:has(.hm-table-wrap:focus-visible,.hm-table-wrap :focus-visible) .hm-more-cue{display:none}.hm-table-wrap.hm-more:not(:focus-visible,:has(:focus-visible,.hm-winw:hover,.hm-open)){mask-image:linear-gradient(to left,transparent,#000 48px)}.hm-sx .hm-table tr>:first-child{box-shadow:inset -1px 0 0 var(--hm-border)}.hm-sx.hm-tall .hm-table thead tr>:first-child{box-shadow:inset -1px 0 0 var(--hm-border),inset 0 -1px 0 var(--hm-border-strong)}.hm-sx.hm-tall .hm-table tfoot tr>:first-child{box-shadow:inset -1px 0 0 var(--hm-border),inset 0 1px 0 var(--hm-border-strong)}}`,
    `.hm-table-wrap{scrollbar-width:thin;scrollbar-color:var(--hm-border-strong) transparent}.hm-tall.hm-grow{max-height:none;margin-right:0;padding-right:0}.hm-table .hm-key span.hm-m,.hm-table .hm-key span.hm-ohead{display:none}.hm-table tr[data-hm-solo]{display:none}.hm-table .hm-subtotal>*,.hm-table tr[data-hm-lead]>*{border-top:1px solid var(--hm-border)}.hm-table .hm-subtotal>*{font-weight:500}.hm-table .hm-other{color:var(--hm-text-muted)}.hm-track{position:relative}.hm-zero{position:absolute;top:-2px;bottom:-2px;width:1px;background:var(--hm-baseline)}`,
    `.hm-csv{flex:none;font:inherit;${typeCss(theme.type.label)};padding:3px 10px;border:1px solid var(--hm-border);border-radius:${theme.radius.control}px;background:var(--hm-card-alt);color:var(--hm-text-muted);cursor:pointer}.hm-csv:hover{color:var(--hm-text)}.hm-csv:focus-visible{outline:2px solid var(--hm-focus);outline-offset:1px}.hm-csv[hidden]{display:none}`,
    ...(tableTools
      ? [
          `.hm-table-tools{display:flex;align-items:center;gap:8px;flex:none;min-width:0;max-width:100%}.hm-tsearch{box-sizing:border-box;width:180px;min-width:0;height:24px;margin:0;font:inherit;${sizeCss(theme.type.label)};padding:3px 8px;color:var(--hm-text);background:var(--hm-card);border:1px solid var(--hm-border-strong);border-radius:${theme.radius.control}px}.hm-tsearch::placeholder{color:var(--hm-text-subtle);opacity:1}.hm-tsearch:focus-visible{outline:2px solid var(--hm-focus);outline-offset:0}.hm-tsearch::-webkit-search-cancel-button{filter:grayscale(1)}.hm-tsearch[hidden]{display:none}`,
          `.hm-pager{display:flex;align-items:center;justify-content:flex-end;gap:4px;margin-top:8px}.hm-pager-at{${sizeCss(theme.type.caption)};color:var(--hm-text-muted);font-variant-numeric:tabular-nums;margin-right:8px}.hm-step{display:flex;align-items:center;justify-content:center;box-sizing:border-box;width:28px;height:28px;margin:0;padding:0;color:var(--hm-text-muted);background:var(--hm-card-alt);border:1px solid var(--hm-border);border-radius:${theme.radius.control}px;cursor:pointer}.hm-step:hover:not(:disabled){color:var(--hm-text);border-color:var(--hm-border-strong)}.hm-step:disabled{color:var(--hm-text-subtle);background:none;cursor:default;opacity:.5}.hm-step:focus-visible{outline:2px solid var(--hm-focus);outline-offset:1px}.hm-pager[hidden]{display:none}.hm-table tr[data-hm-miss]{display:none}@media screen{.hm-table tr[data-hm-off]{display:none}}`,
          `@container hm ${edges.below(600)}{.hm-table-tools{flex:1 1 100%}.hm-tsearch{flex:1;width:auto;height:32px;font-size:16px;line-height:22px;padding:4px 8px}.hm-step{width:32px;height:32px}.hm-table-tools .hm-csv{height:32px}}`,
        ]
      : []),
    `@media print{.hm-tall{max-height:none;overflow:visible}.hm-grow th,.hm-grow td{transform:none!important}.hm-csv${tableTools ? ",.hm-tsearch,.hm-pager" : ""}{display:none}}`,
    `.hm-footer{display:flex;justify-content:space-between;gap:2px 12px;flex-wrap:wrap;padding-top:4px}`,
    ...(freshness
      ? [
          `.hm-fresh{padding:8px 12px;border:1px solid color-mix(in srgb,var(--hm-bad) 35%,var(--hm-border));border-radius:${theme.radius.card}px;background:color-mix(in srgb,var(--hm-bad) 7%,var(--hm-card));font-size:13px;line-height:18px}.hm-fresh[hidden]{display:none}.hm-fresh strong{font-weight:600;color:var(--hm-bad)}.hm-fresh a{color:inherit;font-weight:600}`,
        ]
      : []),
    `.hm-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}`,
    `.hm-winw{position:relative;display:inline-block;margin-left:1px}.hm-win{display:inline-block;font:inherit;line-height:inherit;padding:0 4px;margin:0;border:0;background:none;color:var(--hm-text-subtle);cursor:help}.hm-win>span{display:inline-block;width:6px;height:6px;border-radius:50%;border:1.5px solid currentColor;vertical-align:middle}.hm-win:hover,.hm-winw.hm-open .hm-win{color:var(--hm-text-muted)}.hm-win:focus-visible{outline:2px solid var(--hm-focus);outline-offset:0;border-radius:50%}.hm-win-tip{display:none;position:absolute;top:calc(100% + 4px);right:0;z-index:10;width:max-content;max-width:260px;white-space:normal;text-align:left;padding:6px 8px;${typeCss(theme.type.caption)};color:var(--hm-text);background:var(--hm-card);border:1px solid var(--hm-border-strong);border-radius:${theme.radius.tooltip}px;box-shadow:var(--hm-shadow)}.hm-win-tip::before{content:"";position:absolute;left:0;right:0;top:-6px;height:6px}.hm-win-print{display:none}.hm-winw:hover .hm-win-tip,.hm-win:focus-visible+.hm-win-tip,.hm-winw.hm-open .hm-win-tip{display:block}.hm-winw.hm-shut .hm-win-tip{display:none}@media print{.hm-winw{display:none}.hm-win-print{display:block;font-size:10px;line-height:14px;font-weight:400;white-space:normal;color:var(--hm-text-muted)}}`,
    `.hm-tip{position:absolute;z-index:10;pointer-events:none;min-width:168px;max-width:260px;display:flex;flex-direction:column;gap:6px;padding:8px 10px;background:var(--hm-card);border:1px solid var(--hm-border-strong);border-radius:${theme.radius.tooltip}px;box-shadow:var(--hm-shadow)}`,
    `.hm-kpi .hm-tip{position:fixed}.hm-tip-h{${typeCss(theme.type.label)}}.hm-tip-s{${sizeCss(theme.type.caption)};margin-top:-4px;color:var(--hm-text-muted)}.hm-tip-r{display:flex;justify-content:space-between;align-items:center;gap:16px}.hm-tip-n{display:flex;align-items:center;gap:6px;color:var(--hm-text-muted);min-width:0;overflow-wrap:anywhere}.hm-tip-n i{width:10px;height:2px;border-radius:1px;flex-shrink:0}.hm-tip-sq .hm-tip-n i{width:8px;height:8px;border-radius:2px}.hm-tip i.hm-tip-hatch{width:10px;height:10px;border-radius:0;flex-shrink:0;box-sizing:border-box;color:var(--hm-text-subtle);border:1px solid currentColor;background:repeating-linear-gradient(135deg,color-mix(in srgb,currentColor 75%,transparent) 0 1px,transparent 1px 3px),color-mix(in srgb,currentColor 10%,transparent)}.hm-tip-s{display:flex;align-items:center;gap:6px}.hm-pr{opacity:var(--hm-partial-region)}.hm-tip-v{font-weight:500;white-space:nowrap}.hm-tip-p{display:inline-block;min-width:52px;text-align:right;font-weight:400;color:var(--hm-text-muted)}.hm-tip-t{padding-top:6px;border-top:1px solid var(--hm-border)}.hm-tip-t .hm-tip-v{font-weight:600}`,
    paint,
    ...(maps
      ? [
          MAP_COLORS.map(
            (k) => `.hm-f-${k}{fill:var(${cssVar(k)})}.hm-bg-${k}{background:var(${cssVar(k)})}`,
          ).join(""),
          mapStyles(theme),
          `${edges.phone}{${denseMapPhoneStyles(theme)}}`,
        ]
      : []),
    ...(barLists ? [barListStyles(theme)] : []),
    ...(cohorts ? [cohortStyles(theme, root)] : []),
    ...(funnels ? [funnelStyles(theme)] : []),
    ...(heatmaps ? [heatmapStyles(theme, root)] : []),
    ...(restricted ? [restrictedStyles(theme, edges)] : []),
    ...(facets ? [facetStyles(ladder, edges)] : []),
    COLOR_KEYS.filter((k) => /^[cf]\d$/.test(k))
      .map(
        (k) =>
          `.hm-b-${k}{background:var(${cssVar(k)})}.hm-tip i.hm-h-${k}{color:var(${cssVar(k)})}`,
      )
      .join(""),
    ...(layoutGroups ? [layoutGroupStyles(theme)] : []),
    layouts,
    ...(groups ? [groupStyles(theme, root)] : []),
    ...(segments ? [segmentStyles(theme)] : []),
    ...(selects ? [selectStyles(theme)] : []),
    ...(picks ? [pickStyles(theme, edges, root)] : []),
    ...(tiles ? [tileStyles(theme, root)] : []),
    ...(symbols ? [symbolStyles()] : []),
    ...(focus ? [focusStyles(theme, root)] : []),
    ...(categoryMaps ? [categoryMapStyles(theme, root)] : []),
    ...(countryDots
      ? [countryDotStyles(), MAP_COLORS.map((k) => `.hm-s-${k}{stroke:var(${cssVar(k)})}`).join("")]
      : []),
    ...(targets ? [targetStyles(theme), goalFitStyles()] : []),
    ...(notes ? [noteStyles(theme)] : []),
    ...(unfiltered
      ? [
          `.hm-unfiltered{overflow-wrap:anywhere}.hm-kpi .hm-unfiltered{${sizeCss(theme.type.caption)};color:var(--hm-text-muted)}`,
        ]
      : []),
    ...(text ? [textStyles(theme)] : []),
    ...(report ? [reportStyles(theme)] : []),
    ...(pages ? [PAGE_STYLES] : []),
    printStyles(theme, light, root),
  ].join("\n");
}

const REPORT_HEADING_SPACE = 24;
const REPORT_HEADING_GAP = 8;

function reportStyles(theme: Theme): string {
  const above = Math.max(0, REPORT_HEADING_SPACE - theme.density.gap);
  return [
    `.hm-root:has(>.hm-report){max-width:768px;margin:0 auto}`,
    `.hm-report .hm-text{padding:0;border:0;background:none}.hm-report .hm-text .hm-prose{font-size:${REPORT_TYPE.size}px;line-height:${REPORT_TYPE.lineHeight}px}`,
    `.hm-report .hm-text .hm-prose{display:block;max-width:none}.hm-report .hm-prose>:not(.hm-h2,.hm-h3){max-width:${MEASURE}ch}.hm-report .hm-prose>*{margin:0 0 16px}.hm-report .hm-prose>:last-child{margin-bottom:0}.hm-report .hm-prose :is(ul,ol){display:block}.hm-report .hm-prose li+li{margin-top:.25em}`,
    `.hm-prose .hm-h2{font-size:18px;line-height:26px;font-weight:600;letter-spacing:-0.01em}.hm-prose .hm-h3{font-size:15px;line-height:22px;font-weight:600}.hm-report .hm-prose>:is(.hm-h2,.hm-h3){margin:${REPORT_HEADING_SPACE}px 0 ${REPORT_HEADING_GAP}px}.hm-report .hm-prose>:is(.hm-h2,.hm-h3):first-child{margin-top:${above}px}.hm-report .hm-prose>:is(.hm-h2,.hm-h3):last-child{margin-bottom:${REPORT_HEADING_GAP - theme.density.gap}px}.hm-sections>.hm-grid:first-child>.hm-text:first-child .hm-prose>:first-child{margin-top:0}`,
    `.hm-sections,.hm-band{display:flex;flex-direction:column;gap:${theme.density.gap}px}.hm-band[hidden],.hm-band-controls>[hidden]{display:none}.hm-band-controls{position:sticky;top:0;z-index:5;display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px;margin-top:-8px;padding:8px 0;background:var(--hm-page)}.hm-band-controls .hm-select-panel{left:0;right:auto}@media (max-width:${NAV_SIDEBAR_MIN - 0.02}px){.hm-shell:has(>.hm-nav) .hm-band-controls{top:${BAR_HEIGHT}px}}@media print{.hm-sections .hm-break{break-before:page}.hm-band-controls{position:static}}`,
  ].join("");
}

function reportSections(
  data: DashboardData,
  ctx: RenderContext,
  control?: (filter: PageSelect) => string,
): string {
  const items = sectionItems(data, ctx);
  let html = "";
  let next = 0;
  const grids = (run: typeof items) => {
    const out: string[] = [];
    let html = "";
    let starts = false;
    for (const item of run) {
      if (item.starts && html !== "") {
        out.push(gridSection(html, starts));
        html = "";
      }
      if (html === "") starts = item.starts;
      html += item.html;
    }
    if (html !== "") out.push(gridSection(html, starts));
    return out.join("");
  };
  for (const band of placedBands(data, items)) {
    const ids = band.filters.map((f) => f.id).join(" ");
    const controls = control === undefined ? "" : band.filters.map(control).join("");
    const idle = band.idle.length === 0 ? "" : ` data-hm-idle="${esc(band.idle.join(" "))}"`;
    const bar = `<div class="hm-band-controls" data-hm-filter-band="${esc(ids)}"${idle}>${controls}</div>`;
    const first = Math.max(band.first, next);
    if (band.last < first) {
      html += `<div class="hm-band" hidden>${bar}</div>`;
      continue;
    }
    html += grids(items.slice(next, first));
    const [head, ...rest] = items.slice(first, band.last + 1);
    const starts = head?.starts === true;
    html += `<div class="hm-band${starts ? " hm-break" : ""}">${bar}${grids([...(head ? [{ ...head, starts: false }] : []), ...rest])}</div>`;
    next = band.last + 1;
  }
  return html + grids(items.slice(next));
}

function sectionItems(data: DashboardData, ctx: RenderContext) {
  const band = new Map(
    (data.report?.bands ?? []).flatMap((b, i) => b.blocks.map((id) => [id, i] as const)),
  );
  const runs = (blocks: BlockData[]) => {
    const out: BlockData[][] = [];
    for (const block of blocks) {
      const last = out.at(-1);
      if (last !== undefined && band.get(last.at(-1)?.id ?? "") === band.get(block.id))
        last.push(block);
      else out.push([block]);
    }
    return out;
  };
  return pageSections(data).flatMap((blocks, section) =>
    runs(blocks)
      .flatMap((run) => gridItems(run, ctx))
      .map((item, i) => ({ ...item, starts: section > 0 && i === 0 })),
  );
}

function placedBands(data: DashboardData, items: readonly GridItem[]) {
  const plan = data.report?.bands;
  if (plan === undefined) return reportBands(data, items).map((band) => ({ ...band, idle: [] }));
  const shown = new Set(data.blocks.flatMap((b) => (isRestricted(b) ? [] : [b.id])));
  const byId = new Map((data.selectFilters ?? []).map((f) => [f.id, f]));
  return plan.map((band) => {
    const own = new Set(band.blocks);
    const at = items.flatMap((item, i) => (item.blocks.some((id) => own.has(id)) ? [i] : []));
    const filters = band.filters.flatMap((id) => {
      const filter = byId.get(id);
      return filter === undefined ? [] : [filter];
    });
    return {
      filters,
      first: at[0] ?? -1,
      last: at.at(-1) ?? -1,
      idle: filters.filter((f) => !f.blocks?.some((id) => shown.has(id))).map((f) => f.id),
    };
  });
}

function gridSection(html: string, starts: boolean): string {
  return `<section class="hm-grid${starts ? " hm-break" : ""}">${html}</section>`;
}

function printStyles(theme: Theme, light: string, root: ThemeRoot): string {
  const plain =
    "padding:0;border:0;border-radius:0;background:none;box-shadow:none;color:var(--hm-text-muted);font-weight:400";
  return [
    `${themeSelectors(root).print}{color-scheme:light;${light};--hm-shadow:none}`,
    `*{-webkit-print-color-adjust:exact;print-color-adjust:exact}${root === "page" ? "body{background:none}" : ""}.hm-page{padding:0}`,
    `.hm-header,.hm-card,.hm-strip,.hm-group-card,.hm-kpi,.hm-table tr{break-inside:avoid}.hm-root h2{break-after:avoid}`,
    `.hm-tip,.hm-hover{display:none!important}.hm-table-wrap{overflow:visible}.hm-table thead .hm-sort{display:contents}`,
    `.hm-table tr>:first-child,.hm-table thead th,.hm-tall tfoot th,.hm-tall tfoot td{position:static}.hm-table tfoot{display:table-row-group}.hm-tall thead th{border-bottom:1px solid var(--hm-border-strong);box-shadow:none}.hm-tall tfoot th,.hm-tall tfoot td{border-top:1px solid var(--hm-border-strong);box-shadow:none}`,
    `.hm-header{grid-template-columns:minmax(0,1fr)}.hm-root .hm-header>*{grid-row:auto;grid-column:1}.hm-header>:is(.hm-header-side,.hm-asof){margin-top:8px}.hm-header-side{display:block;text-align:left;${sizeCss(theme.type.caption)};color:var(--hm-text-muted)}.hm-header-side>:not(.hm-sr,[hidden]){display:inline}.hm-header-side button{display:contents}.hm-header-side *{white-space:normal}.hm-header-side>:not(.hm-sr,[hidden]):has(~:not(.hm-sr,[hidden]))::after{content:"\\00A0\\00B7\\00A0\\200B";color:var(--hm-text-subtle)}`,
    `.hm-period-panel,.hm-period-icon,.hm-chip-box,.hm-caret,.hm-seg button:not([aria-checked=true]),.hm-chip:not([aria-pressed=true]){display:none!important}`,
    `.hm-period-button,.hm-seg,.hm-seg button[aria-checked=true],.hm-chips,.hm-chip[aria-pressed=true]{${plain};${sizeCss(theme.type.caption)};gap:0}.hm-period-button{gap:4px}.hm-period-button .hm-period-dates::before{content:" ("}.hm-period-button .hm-period-dates::after{content:")"}`,
    `.hm-chip[aria-pressed=true]:has(~.hm-chip[aria-pressed=true])::after{content:", "}.hm-chips:not(:has([aria-pressed=true]))::before{content:"All " attr(aria-label)}`,
  ]
    .map((rule) => `@media print{${rule}}`)
    .join("");
}

const SPECULATION_RULES = JSON.stringify({
  prefetch: [
    {
      where: { selector_matches: "a[data-hm-page]" },
      eagerness: "moderate",
    },
  ],
  prerender: [
    {
      where: { selector_matches: "a[data-hm-page]" },
      eagerness: "moderate",
    },
  ],
});

const PAGE_STYLES = [
  "@view-transition{navigation:auto}",
  "@media (prefers-reduced-motion:reduce){@view-transition{navigation:none}}",
  "::view-transition-old(root),::view-transition-new(root){animation-duration:160ms}",
].join("");

const THEME_SCRIPT =
  'var t=new URLSearchParams(location.search).get("theme");if(t==="dark"||t==="light")document.documentElement.dataset.theme=t';

export function pageHead(
  assets: PageAssets,
  theme: Theme = DEFAULT_THEME,
  features: PageFeatures = {},
): string {
  const preload = FONT_FILES.filter((f) => f.file.endsWith("-Latin1.woff2"))
    .map((f) => assets.fonts[f.file])
    .filter((url) => url !== undefined)
    .map((url) => `<link rel="preload" href="${esc(url)}" as="font" type="font/woff2" crossorigin>`)
    .join("");
  const prefetch = features.pages
    ? `<script type="speculationrules">${SPECULATION_RULES}</script>`
    : "";
  return `${iconLinks(assets.icons ?? {})}${preload}<style>${pageStyles(assets, theme, features)}</style><script>${THEME_SCRIPT}</script>${prefetch}<script defer src="${esc(assets.runtime)}"></script>${features.freshness && assets.freshness ? `<script defer src="${esc(assets.freshness)}"></script>` : ""}`;
}

function iconLinks(icons: Partial<Record<FaviconFile, string>>): string {
  const link = (url: string | undefined, attrs: string) =>
    url === undefined ? "" : `<link ${attrs} href="${esc(url)}">`;
  return [
    link(icons["favicon.ico"], 'rel="icon" sizes="32x32"'),
    link(icons["favicon.png"], 'rel="icon" type="image/png"'),
    link(icons["favicon.svg"], 'rel="icon" type="image/svg+xml" sizes="any"'),
    link(icons["apple-touch-icon.png"], 'rel="apple-touch-icon"'),
  ].join("");
}

function shareMeta(meta: { title: string; site: string; description?: string | undefined }) {
  const tag = (attr: string, name: string, content: string) =>
    `<meta ${attr}="${name}" content="${esc(content)}">`;
  const description = meta.description?.replace(/\s+/g, " ").trim();
  return [
    ...(description ? [tag("name", "description", description)] : []),
    tag("property", "og:type", "website"),
    ...(meta.site ? [tag("property", "og:site_name", meta.site)] : []),
    tag("property", "og:title", meta.title),
    ...(description ? [tag("property", "og:description", description)] : []),
    tag("name", "twitter:card", "summary"),
  ].join("\n");
}

function document(
  title: string,
  head: string,
  body: string,
  nav?: { nav: PageNav; project: string; logo?: string | undefined },
  share?: { title: string; site: string; description?: string | undefined },
): string {
  const root = `<div class="hm-root"${nav ? ' id="hm-content" tabindex="-1"' : ""}>${body}</div>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="Hatchmark">
<title>${esc(title)}</title>
${share ? `${shareMeta(share)}\n` : ""}${head}
</head>
<body>
${nav ? `<div class="hm-shell">${navHtml(nav.nav, nav.project, nav.logo)}${root}</div>` : root}
</body>
</html>
`;
}

export function renderDashboardBlocks(
  data: DashboardData,
  theme: Theme = DEFAULT_THEME,
  geographies?: Geographies,
  layouts?: readonly LayoutTier[],
): string {
  const ctx = context(data, theme, geographies, layouts);
  return data.report ? reportSections(data, ctx) : renderBlocks(data.blocks, ctx);
}

export function dashboardCards(
  data: DashboardData,
  theme: Theme = DEFAULT_THEME,
  geographies?: Geographies,
): GridItem[] {
  return gridItems(data.blocks, context(data, theme, geographies));
}

export function renderFragment(
  data: DashboardData,
  theme: Theme = DEFAULT_THEME,
  geographies?: Geographies,
): string {
  return `<div class="hm-root"><div class="hm-page"><div class="hm-grid">${renderBlocks(data.blocks, context(data, theme, geographies))}</div></div></div>`;
}

export function renderDashboardPage(data: DashboardData, options: PageOptions): string {
  const { periods, segments, whole } = options;
  const { result: html, ranges } = recordRanges(() => {
    const page = dashboardPage(data, options);
    const states = [
      ...Object.values(segments?.states ?? {}),
      ...Object.values(whole?.segments?.states ?? {}),
    ];
    const shown = [
      ...(whole ? [whole.data] : []),
      ...states.map((s) => s.data),
      ...[periods, whole?.periods, ...states.map((s) => s.periods)].flatMap((p) =>
        Object.values(p?.presets ?? {}),
      ),
    ];
    for (const preset of shown) {
      renderDashboardBlocks(
        preset,
        options.theme,
        options.geographies,
        options.nav ? NAV_LAYOUTS : undefined,
      );
      periodCaption(preset);
      if (preset.periodFilter) periodText(preset.periodFilter, preset.locale);
    }
    return page;
  });
  if (!periods && !segments) return html;
  return html.replace(
    RANGES_SLOT,
    () => `<script type="application/json" data-hm-ranges>${scriptJson(ranges)}</script>`,
  );
}

function freshBanner(options: PageOptions, locale: string): string {
  return options.status === undefined
    ? ""
    : `<div class="hm-fresh" role="status" data-hm-fresh="${esc(options.status)}" data-hm-build="" data-hm-locale="${esc(locale)}" hidden></div>`;
}

const RANGES_SLOT = "<!--hm-ranges-->";

const geoAttr = (geo: readonly string[]) =>
  geo.length > 0 ? ` data-hm-geo="${esc(geo.join(" "))}"` : "";

function dashboardPage(data: DashboardData, options: PageOptions): string {
  const theme = options.theme ?? DEFAULT_THEME;
  const ctx = context(data, theme, options.geographies, options.nav ? NAV_LAYOUTS : undefined);
  const locale = data.locale;
  const through = formatThrough(data);
  const asOf = through === undefined ? "" : `<p class="hm-asof">Data through ${esc(through)}</p>`;
  const caption =
    data.asOf === undefined
      ? ""
      : `<p class="hm-caption" data-hm-caption>${esc(periodCaption(data))}</p>`;
  const geo = Object.keys(options.geographies ?? {}).flatMap(
    (id) => options.assets.geo?.[id as GeographyId] ?? [],
  );
  const controls = [
    data.periodFilter
      ? periodControl(
          { ...data, periodFilter: data.periodFilter },
          options.periods ? options.assets.periods : undefined,
          WEEK_ORDER.indexOf(data.anchors.week),
          options.periods ? geo : [],
        )
      : "",
    data.grainFilter
      ? grainControl(
          data.grainFilter.options,
          data.grainFilter.selected,
          `${data.grainFilter.label}, all charts`,
          ` data-hm-grain-filter="${esc(data.grainFilter.id)}"`,
        )
      : "",
    data.segmentFilter ? segmentControl(data.segmentFilter) : "",
    ...(data.selectFilters ?? [])
      .filter((filter) => !inPage(data, filter))
      .map((filter) =>
        selectControl(
          filter,
          options.segments?.selects?.find((s) => s.id === filter.id),
          theme,
        ),
      ),
    options.segments?.crossfilter ? PICK_SLOT : "",
  ].join("");
  const note = data.periodFilter
    ? `<p class="hm-period-note" data-hm-period-note aria-live="polite" hidden></p>`
    : "";
  const header = `<header class="hm-header"><div class="hm-titles">${data.project !== "" || options.logo !== undefined ? `<div class="hm-brand">${logoHtml(options.logo)}${esc(data.project)}</div>` : ""}<div class="hm-title"><h1>${esc(data.title)}</h1>${caption}${note}</div></div>${data.description ? `<p class="hm-description">${esc(data.description)}</p>` : ""}${controls ? `<div class="hm-header-side">${controls}${asOf}</div>` : asOf}</header>`;
  const embedded = [
    options.periods
      ? `<script type="application/json" data-hm-periods>${scriptJson(options.periods)}</script>`
      : "",
    options.segments
      ? `<script type="application/json" data-hm-segments${options.assets.periods ? ` data-hm-engine="${esc(options.assets.periods)}"` : ""}${geoAttr(geo)}>${scriptJson(embedSegments(options.segments, data))}</script>`
      : "",
    options.periods || options.segments ? RANGES_SLOT : "",
    options.pages ? pageLinksScript(options.pages, data.name) : "",
  ].join("");
  const sources = data.report
    ? ""
    : options.sources?.length
      ? `Source: ${options.sources.join(", ")}`
      : data.project
        ? `Source: ${data.project}`
        : "";
  const updated =
    options.status === undefined
      ? ""
      : `<span data-hm-updated data-hm-locale="${esc(locale)}" hidden></span>`;
  const footer =
    sources || updated
      ? `<footer class="hm-footer"><span>${esc(sources)}${updated}</span></footer>`
      : "";
  const engine =
    options.assets.periods && (options.whole?.data ?? data).blocks.some(zoomable)
      ? ` data-hm-engine="${esc(options.assets.periods)}"${options.periods || options.segments ? geoAttr(geo) : ""}`
      : "";
  const control = (filter: PageSelect) =>
    selectControl(
      filter,
      options.segments?.selects?.find((s) => s.id === filter.id),
      theme,
    );
  const main = data.report
    ? `<main class="hm-sections"${engine}>${reportSections(data, ctx, control)}</main>`
    : `<main class="hm-grid"${engine}>${renderBlocks(data.blocks, ctx)}</main>`;
  const body = `<div class="hm-page${data.report ? " hm-report" : ""}">${freshBanner(options, locale)}${header}${main}${footer}</div>${embedded}`;
  return document(
    data.project ? `${data.title} \u00B7 ${data.project}` : data.title,
    `${pageHead(options.assets, theme, {
      ...blockFeatures(options.whole?.data ?? data),
      restricted: options.whole !== undefined,
      layoutGroups: (data.layoutGroups?.length ?? 0) > 0,
      segments: data.segmentFilter !== undefined,
      selects: (data.selectFilters?.length ?? 0) > 0,
      picks: options.segments?.crossfilter !== undefined,
      report: data.report !== undefined,
      freshness: options.status !== undefined,
      pages: options.pages !== undefined,
      nav: options.nav !== undefined,
    })}${options.nav ? `<style>${navStyles(theme, data.project)}</style>` : ""}`,
    body,
    options.nav ? { nav: options.nav, project: data.project, logo: options.logo } : undefined,
    { title: data.title, site: data.project, description: data.description },
  );
}

/** The styles a dashboard's blocks need, whichever page or element draws them. */
export function blockFeatures(data: DashboardData): PageFeatures {
  return {
    groups: usesGroups(data),
    maps: data.blocks.some((b) => b.type === "map"),
    tiles: data.blocks.some((b) => b.type === "map" && b.shape === "tiles"),
    symbols: data.blocks.some((b) => b.type === "map" && b.shape === "symbols"),
    focus: data.blocks.some((b) => b.type === "map" && b.focus !== undefined),
    countryDots: data.blocks.some((b) => b.type === "map" && b.geo === "world-countries"),
    categoryMaps: data.blocks.some((b) => b.type === "map" && b.categories !== undefined),
    targets: usesTargets(data),
    text: data.blocks.some((b) => b.type === "text"),
    barLists: data.blocks.some((b) => b.type === "bar_list"),
    cohorts: data.blocks.some((b) => b.type === "cohort"),
    funnels: data.blocks.some((b) => b.type === "funnel"),
    heatmaps: data.blocks.some((b) => b.type === "heatmap"),
    zoom: data.blocks.some(zoomable),
    tableTools: data.blocks.some(
      (b) => b.type === "table" && (b.search === true || b.rowsPerPage !== undefined),
    ),
    facets: data.blocks.some(
      (b) => (b.type === "line" || b.type === "area" || b.type === "bar") && b.facet !== undefined,
    ),
    notes: usesNotes(data),
    unfiltered: data.blocks.some((b) => (b.unfiltered?.length ?? 0) > 0),
  };
}

/** The page-link data a page embeds for the runtime; current is undefined on the index. */
export function pageLinksScript(pages: readonly PageLink[], current: string | undefined): string {
  const shared = new Set(pages.find((p) => p.name === current)?.filters ?? []);
  const keep = Object.fromEntries(
    pages.map((page) => [
      page.name,
      page.filters.filter((f) => shared.has(f)).map((f) => f.split(":")[1]),
    ]),
  );
  return `<script type="application/json" data-hm-pages data-hm-base="${current === undefined ? "./" : pageRoot(current)}">${scriptJson(keep)}</script>`;
}

function logoHtml(svg: string | undefined): string {
  if (svg === undefined) return '<span class="hm-logo" aria-hidden="true"></span>';
  return `<img class="hm-logo" src="data:image/svg+xml,${esc(encodeURIComponent(svg))}" alt="">`;
}

/**
 * The site root: it opens the first page of the navigation. The relative redirect works on any
 * static host and under any sub-path.
 */
export function renderRootPage(project: string, first: { name: string; title: string }): string {
  const href = `./${pageHref(first.name)}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="Hatchmark">
<script>location.replace((location.protocol === "file:" ? ${JSON.stringify(`${href}index.html`)} : ${JSON.stringify(href)}) + location.search + location.hash);</script>
<noscript><meta http-equiv="refresh" content="0; url=${esc(href)}index.html"></noscript>
<title>${esc(project || first.title)}</title>
</head>
<body>
<p><a href="${esc(href)}index.html">${esc(first.title)}</a></p>
</body>
</html>
`;
}

export interface PageNav {
  groups: NavGroup[];
  /** Name of the page being drawn, marked with aria-current. */
  current: string;
}

function navList(nav: PageNav, id: string): string {
  return nav.groups
    .map((g, i) => {
      const heading = `${id}-g${i}`;
      const links = g.links
        .map(
          (l) =>
            `<li><a href="${esc(pageRoot(nav.current) + pageHref(l.name))}" title="${esc(l.label)}"${l.name === nav.current ? ' aria-current="page"' : ""}>${esc(l.label)}</a></li>`,
        )
        .join("");
      return g.label === undefined
        ? `<ul>${links}</ul>`
        : `<p class="hm-nav-group" id="${heading}">${esc(g.label)}</p><ul aria-labelledby="${heading}">${links}</ul>`;
    })
    .join("");
}

function navHtml(nav: PageNav, project: string, logo: string | undefined): string {
  const first = nav.groups[0]?.links[0]?.name ?? nav.current;
  const current = nav.groups.flatMap((g) => g.links).find((l) => l.name === nav.current);
  const brand = `${logo === undefined ? "" : logoHtml(logo)}<span class="hm-nav-name">${esc(project)}</span><span class="hm-nav-here" aria-hidden="true">${esc(current?.label ?? "")}</span>`;
  const named = project !== "" || logo !== undefined;
  const name =
    project !== ""
      ? `<a class="hm-nav-project" href="${esc(pageRoot(nav.current) + pageHref(first))}">${brand}</a>`
      : named
        ? `<div class="hm-nav-project">${brand}</div>`
        : "";
  const find = `<button type="button" class="hm-find" aria-haspopup="dialog" data-hm-find>${FIND_ICON}<span>Find a page</span><kbd hidden></kbd></button>`;
  const search = `<button type="button" class="hm-nav-menu" aria-label="Find a page" aria-haspopup="dialog" data-hm-find>${SEARCH_ICON}</button>`;
  const menu = `<button type="button" class="hm-nav-menu" aria-label="Pages" aria-controls="hm-sheet" aria-expanded="false" data-hm-sheet-open>${MENU_ICON}</button>`;
  const sidebar = `<nav class="hm-nav" aria-label="Pages" data-hm-nav>${name}${find}${search}${menu}<div class="hm-nav-list">${navList(nav, "hm-nav")}</div></nav>`;
  const sheet = `<dialog class="hm-sheet" id="hm-sheet" aria-label="Pages"><div class="hm-sheet-head">${named ? `<p class="hm-nav-project">${brand}</p>` : ""}${search}<button type="button" class="hm-nav-menu" aria-label="Close" data-hm-sheet-close>${CLOSE_ICON}</button></div><nav aria-label="Pages" class="hm-sheet-list">${navList(nav, "hm-sheet")}</nav></dialog>`;
  return `<a class="hm-skip" href="#hm-content">Skip to content</a>${sidebar}${sheet}`;
}

const MENU_ICON =
  '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M3.5 6h13M3.5 10h13M3.5 14h13"/></svg>';
const CLOSE_ICON =
  '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15"/></svg>';

function navStyles(theme: Theme, project: string): string {
  const r = theme.radius;
  const s = `(min-width:${NAV_SIDEBAR_MIN}px)`;
  const narrow = `(max-width:${NAV_SIDEBAR_MIN - 0.02}px)`;
  const open = "cubic-bezier(.2,0,0,1)";
  const shut = "cubic-bezier(.4,0,1,1)";
  return [
    `:root{--hm-scrim:${theme.color.light.scrim}}@media (prefers-color-scheme:dark){:root:not([data-theme=light]){--hm-scrim:${theme.color.dark.scrim}}}:root[data-theme=dark]{--hm-scrim:${theme.color.dark.scrim}}`,
    `.hm-skip{position:absolute;left:8px;top:8px;z-index:30;padding:6px 10px;font-size:13px;line-height:18px;color:var(--hm-text);background:var(--hm-card);border:1px solid var(--hm-border);border-radius:${r.control}px;transform:translateY(-200%)}.hm-skip:focus{transform:none;outline:2px solid var(--hm-focus);outline-offset:-2px}`,
    `.hm-nav{view-transition-name:hm-nav;background:var(--hm-page)}.hm-nav ul{list-style:none;margin:0;padding:0}`,
    `.hm-nav .hm-nav-project,.hm-sheet .hm-nav-project{display:flex;align-items:center;gap:8px;padding:4px 12px 8px;font-size:14px;line-height:20px;font-weight:600;color:var(--hm-text);text-decoration:none;border-radius:${r.control}px}.hm-nav-project span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.hm-nav-here{display:none}`,
    `.hm-find{display:none;align-items:center;color:var(--hm-text-muted);cursor:pointer}.hm-find svg{flex-shrink:0}`,
    `.hm-nav-group{margin:0;height:28px;display:flex;align-items:center;padding:0 12px;font-size:12px;line-height:16px;font-weight:500;color:var(--hm-text);position:relative}`,
    `.hm-nav-list{display:flex;flex-direction:column}.hm-nav-list ul+ul{margin-top:16px}.hm-nav-list ul+.hm-nav-group{margin-top:20px}.hm-nav-list ul+.hm-nav-group::before{content:"";position:absolute;left:12px;right:12px;top:-10px;height:1px;background:var(--hm-border)}`,
    `.hm-nav a,.hm-sheet a{position:relative;display:flex;align-items:center;padding:0 12px;color:var(--hm-text-muted);text-decoration:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;border-radius:${r.control}px}.hm-nav-list a{display:block;height:30px;line-height:30px;font-size:13px}`,
    `.hm-nav a:hover,.hm-sheet a:hover{color:var(--hm-text)}.hm-nav a[aria-current=page],.hm-sheet a[aria-current=page]{color:var(--hm-text);font-weight:600}`,
    `.hm-nav a[aria-current=page]::before,.hm-sheet a[aria-current=page]::before{content:"";position:absolute;left:0;top:50%;width:2px;height:18px;margin-top:-9px;background:var(--hm-accent)}`,
    `.hm-nav a:focus-visible,.hm-sheet a:focus-visible,.hm-nav-menu:focus-visible{outline:2px solid var(--hm-focus);outline-offset:-2px}`,
    `.hm-nav-menu,.hm-sheet{display:none}#hm-content:focus{outline:none}`,
    `@media ${s}{.hm-shell{display:grid;grid-template-columns:${NAV_WIDTH}px minmax(0,1fr)}.hm-shell>.hm-root{width:100%}.hm-nav{position:sticky;top:0;align-self:start;height:100vh;height:100dvh;overflow-y:auto;padding:20px 12px 24px;border-right:1px solid var(--hm-border)}.hm-nav .hm-nav-project{margin-bottom:12px}.hm-page>.hm-header .hm-brand{display:none}`,
    `.hm-find{display:flex;gap:8px;width:100%;height:32px;margin:0 0 16px;padding:0 8px 0 10px;font:inherit;font-size:13px;line-height:18px;text-align:left;background:var(--hm-card);border:1px solid var(--hm-border);border-radius:${r.control}px}.hm-find:hover{color:var(--hm-text);border-color:var(--hm-border-strong)}.hm-find span{flex:1}.hm-find kbd{font:inherit;font-size:12px;color:var(--hm-text-subtle)}.hm-find:focus-visible{outline:2px solid var(--hm-focus);outline-offset:-2px}}`,
    `@media ${narrow}{:root{--hm-bar-l:16px;--hm-bar-r:4px}.hm-nav,.hm-sheet-head{display:flex;align-items:center;gap:4px;box-sizing:border-box;flex-shrink:0;height:${BAR_HEIGHT}px;padding:0 var(--hm-bar-r) 0 var(--hm-bar-l);background:var(--hm-page);border-bottom:1px solid var(--hm-border)}.hm-nav{position:sticky;top:0;z-index:20}.hm-nav-list{display:none}.hm-page>.hm-header .hm-brand{display:none}${project === "" ? ".hm-nav-menu[data-hm-find]{margin-left:auto}" : ""}`,
    `.hm-nav .hm-nav-project,.hm-sheet-head .hm-nav-project{flex:1;min-width:0;margin:0;padding:0;font-size:16px;line-height:24px}`,
    `[data-hm-scrolled] .hm-nav-project.hm-nav-project{display:grid;grid-template-columns:minmax(0,1fr);gap:0}[data-hm-scrolled] .hm-nav-project .hm-logo{display:none}[data-hm-scrolled] .hm-nav-name{font-size:12px;line-height:16px;font-weight:500;color:var(--hm-text-muted)}[data-hm-scrolled] .hm-nav-here{display:block;font-size:14px;line-height:20px;font-weight:600}@keyframes hm-rise{from{opacity:0;transform:translateY(4px)}}@keyframes hm-back{from{opacity:0;transform:translateY(-4px)}}`,
    `.hm-nav-menu{display:flex;align-items:center;justify-content:center;flex-shrink:0;width:44px;height:44px;padding:0;color:var(--hm-text);background:transparent;border:0;border-radius:${r.control}px;cursor:pointer}.hm-nav-menu:active{background:var(--hm-border)}.hm-sheet-head{position:relative;z-index:1}`,
    `.hm-sheet[open]{display:flex}.hm-sheet{flex-direction:column;position:fixed;inset:0 auto auto 0;margin:0;width:var(--hm-sheet-w,100%);max-width:none;max-height:calc(100dvh - ${BAR_HEIGHT}px);padding:0;color:var(--hm-text);background:transparent;border:0;overflow:visible}`,
    `.hm-sheet-list{flex:0 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:8px 0;background:var(--hm-card);border-bottom:1px solid var(--hm-border);border-radius:0 0 ${r.card}px ${r.card}px;clip-path:inset(0 0 100% 0);transform:translateY(-8px);transition:clip-path .14s ${shut},transform .14s ${shut}}.hm-sheet[open] .hm-sheet-list{clip-path:inset(0);transform:none;transition-duration:.18s;transition-timing-function:${open}}@starting-style{.hm-sheet[open] .hm-sheet-list{clip-path:inset(0 0 100% 0);transform:translateY(-8px)}}`,
    `.hm-sheet{transition:display .14s allow-discrete,overlay .14s allow-discrete}.hm-sheet::backdrop{background:var(--hm-scrim);opacity:0;transition:opacity .14s linear,display .14s allow-discrete,overlay .14s allow-discrete}.hm-sheet[open]::backdrop{opacity:1;transition-duration:.18s}@starting-style{.hm-sheet[open]::backdrop{opacity:0}}@keyframes hm-fade{from{opacity:0}}`,
    `@media (prefers-reduced-motion:no-preference){.hm-nav[data-hm-scrolled] .hm-nav-project{animation:hm-rise .15s ease-out}.hm-nav[data-hm-swapped]:not([data-hm-scrolled]) .hm-nav-project{animation:hm-back .15s ease-out}.hm-sheet-head [data-hm-sheet-close] svg{animation:hm-fade .12s linear}.hm-sheet:not([open]) [data-hm-sheet-close] svg{opacity:0;transition:opacity .14s linear}.hm-nav-menu[data-hm-closed] svg{animation:hm-fade .12s linear .14s backwards}}`,
    `@media (prefers-reduced-motion:reduce){.hm-sheet,.hm-sheet::backdrop,.hm-sheet-list{transition:none}.hm-sheet-list{clip-path:none;transform:none}}.hm-sheet[data-hm-instant],.hm-sheet[data-hm-instant]::backdrop,.hm-sheet[data-hm-instant] .hm-sheet-list{transition:none}`,
    `.hm-sheet ul{list-style:none;margin:0;padding:0}.hm-sheet-list .hm-nav-group{padding:0 var(--hm-bar-l)}.hm-sheet-list ul+ul{margin-top:8px}.hm-sheet-list ul+.hm-nav-group{margin-top:16px}.hm-sheet-list ul+.hm-nav-group::before{content:"";position:absolute;left:var(--hm-bar-l);right:var(--hm-bar-l);top:-8px;height:1px;background:var(--hm-border)}.hm-sheet a{height:44px;padding:0 var(--hm-bar-l);font-size:14px;line-height:20px;border-radius:0}.hm-sheet a:active{background:var(--hm-border)}`,
    `html:has(.hm-sheet[open]){overflow:hidden}}`,
    `@media (min-width:600px) and ${narrow}{:root{--hm-bar-l:24px;--hm-bar-r:12px}.hm-sheet-list{align-self:flex-end;width:360px;margin-right:8px;border:1px solid var(--hm-border);border-top:0;border-radius:${r.card}px}}`,
    `.hm-find-dialog[open]{display:flex;flex-direction:column;position:fixed;inset:calc(var(--hm-find-top,0px) + var(--hm-find-height,100vh) * .12) 0 auto;margin:0 auto;width:560px;max-width:calc(100vw - 32px);max-height:min(480px,calc(var(--hm-find-height,100vh) * .76));padding:0;color:var(--hm-text);background:var(--hm-card);border:1px solid var(--hm-border);border-radius:${r.card}px;box-shadow:var(--hm-shadow)}.hm-find-dialog::backdrop{background:var(--hm-scrim)}html:has(.hm-find-dialog[open]){overflow:hidden}html[data-hm-gutter]:has(.hm-sheet[open],.hm-find-dialog[open]){scrollbar-gutter:stable}`,
    `.hm-find-field{display:flex;align-items:center;gap:10px;padding:0 16px;color:var(--hm-text-subtle);border-bottom:1px solid var(--hm-border)}.hm-find-field input{flex:1;min-width:0;height:52px;padding:0;font:inherit;font-size:16px;color:var(--hm-text);background:none;border:0;outline:0}.hm-find-field input::placeholder{color:var(--hm-text-subtle)}`,
    `.hm-find-list{overflow-y:auto;overscroll-behavior:contain;padding:8px}.hm-find-list:empty{display:none}.hm-find-list a{position:relative;display:flex;align-items:center;gap:12px;height:40px;padding:0 12px;font-size:14px;line-height:20px;color:var(--hm-text);text-decoration:none;border-radius:${r.control}px;scroll-margin:8px}.hm-find-list a[aria-selected=true]{background:var(--hm-card-alt)}`,
    `.hm-find-list a[aria-current=page]::before{content:"";position:absolute;left:0;top:50%;width:2px;height:18px;margin-top:-9px;background:var(--hm-accent)}.hm-find-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.hm-find-group{flex-shrink:0;max-width:40%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;line-height:16px;color:var(--hm-text-muted)}.hm-find-list mark{color:inherit;background:none;font-weight:600}`,
    `.hm-find-empty{margin:0;padding:24px 16px;font-size:14px;line-height:20px;color:var(--hm-text-muted);text-align:center}.hm-find-empty[hidden]{display:none}`,
    `.hm-find-cancel,.hm-find-glyph{display:none}.hm-find-close{display:flex;align-items:center;justify-content:center;flex-shrink:0;width:32px;height:32px;margin-right:-8px;padding:0;color:var(--hm-text-subtle);background:none;border:0;border-radius:${r.control}px;cursor:pointer}.hm-find-close:hover{color:var(--hm-text);background:var(--hm-card-alt)}.hm-find-close:focus-visible{outline:2px solid var(--hm-focus);outline-offset:-2px}`,
    `@media (max-width:599.98px){.hm-find-dialog[open]{inset:var(--hm-find-top,0px) 0 auto;width:100%;max-width:none;max-height:calc(var(--hm-find-height,100dvh) - 8px);background:transparent;border:0;border-radius:0;box-shadow:none;overflow:visible}.hm-find-field{flex-shrink:0;box-sizing:border-box;height:${BAR_HEIGHT}px;gap:12px;padding:0 4px 0 16px;color:var(--hm-text-muted);background:var(--hm-card);animation:hm-fade .12s linear}.hm-find-field input{height:100%;line-height:22px}.hm-find-field svg,.hm-find-close{display:none}.hm-find-field .hm-find-glyph{display:block}.hm-find-cancel{display:flex;align-items:center;flex-shrink:0;height:44px;padding:0 12px;font:inherit;font-size:14px;line-height:20px;font-weight:500;color:var(--hm-text);background:none;border:0;border-radius:${r.control}px;cursor:pointer}.hm-find-cancel:active{background:var(--hm-border)}.hm-find-cancel:focus-visible{outline:2px solid var(--hm-focus);outline-offset:-2px}`,
    `.hm-find-list,.hm-find-empty{flex:0 1 auto;min-height:0;background:var(--hm-card);border-bottom:1px solid var(--hm-border);border-radius:0 0 ${r.card}px ${r.card}px;clip-path:inset(0);transition:clip-path .18s ${open}}.hm-find-list{padding:4px 0 8px}.hm-find-list a{height:44px;padding:0 16px;border-radius:0}.hm-find-list a[aria-current=page] .hm-find-label{font-weight:600}.hm-find-list mark{font-weight:inherit}.hm-find-empty{padding:16px;text-align:left;overflow-wrap:anywhere}@starting-style{.hm-find-dialog[open] .hm-find-list{clip-path:inset(0 0 100% 0)}}}`,
    `@media (prefers-reduced-motion:reduce){.hm-find-field{animation:none}.hm-find-list,.hm-find-empty{transition:none}}`,
    `@media print{.hm-nav,.hm-sheet,.hm-sheet[open],.hm-find-dialog[open],.hm-skip{display:none;transition:none}.hm-shell{display:block;padding:0}.hm-page>.hm-header .hm-brand{display:flex}}`,
  ].join("");
}

const BAR_HEIGHT = 56;

const NAV_WIDTH = 232;

const SEARCH_ICON =
  '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><circle cx="8.75" cy="8.75" r="5.25"/><path d="m12.75 12.75 3.75 3.75"/></svg>';

const FIND_ICON =
  '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><circle cx="7" cy="7" r="4.75"/><path d="m10.5 10.5 3.25 3.25"/></svg>';

export function renderChartSvg(
  block: LineData | BarData | PieData | ScatterData | WaterfallData,
  data: DashboardData,
  options: { width: number; height?: number; device?: Device; mode?: Mode; theme?: Theme },
): string {
  const theme = options.theme ?? DEFAULT_THEME;
  const mode = options.mode ?? "light";
  const ctx: RenderContext = { data, theme, paint: hexPaint(theme, mode) };
  const standalone = {
    font: `${theme.font.family}, ${theme.font.fallback}`,
    background: colorValue(theme, mode, "card"),
  };
  const sizes = theme.height[block.height ?? "default"][options.device ?? "desktop"];
  const base = options.height ?? sizes.chart;
  const phone = options.device === "phone";
  const size = { width: options.width, height: base, ...(phone ? { phoneChart: base } : {}) };
  if (isPie(block)) {
    return renderPie(
      block,
      ctx,
      { ...size, height: pieHeight(block, ctx, size.width, base, sizes.pie) },
      standalone,
      sizes.pie,
    );
  }
  if (block.type === "bar") {
    return renderBar(
      block,
      ctx,
      { ...size, height: barHeight(block, ctx, size.width, base, sizes, phone) },
      standalone,
    );
  }
  if (block.type === "scatter") return renderScatter(block, ctx, size, standalone);
  if (block.type === "waterfall") {
    return renderWaterfall(
      block,
      ctx,
      { ...size, height: waterfallHeight(block, ctx, size.width, base, sizes.barRow) },
      standalone,
      sizes.barRow,
    );
  }
  return renderLine(
    block,
    ctx,
    { ...size, height: lineHeight(block, ctx, size.width, base) },
    standalone,
  );
}

export { pageSections };
