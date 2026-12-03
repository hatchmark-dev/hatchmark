import type { Geographies } from "./chart.js";
import type { BlockData, DashboardData, MetricInfo } from "./compiler/dashboard-data.js";
import { recordRanges } from "./format.js";
import { gridItems, renderedHeading } from "./page.js";
import { readTitle } from "./text.js";
import type { PaletteName } from "./theme.js";
import { cssPaint, themeFor } from "./theme.js";
import { VERSION } from "./version.js";

export const BLOCK_SCHEMA = "hatchmark.block/1";

const CONTEXT_KEYS = [
  "version",
  "name",
  "title",
  "project",
  "asOf",
  "asOfTime",
  "horizons",
  "period",
  "locale",
  "currency",
  "currencies",
  "timezone",
  "anchors",
] as const satisfies readonly (keyof DashboardData)[];

/** The dashboard-level fields block renderers read. */
export interface BlockContext
  extends Omit<Pick<DashboardData, (typeof CONTEXT_KEYS)[number]>, "asOf"> {
  /** The resolved end date of every window (latest_data resolved once per plan). */
  asOf: string;
}

/** The filter state a payload was computed for, in page URL terms. */
export interface BlockState {
  /** The period filter's selected key: a preset's, or "<first>..<last>" for a custom range. */
  period?: string;
  grain?: string;
  /** The segments switched on; empty for all rows. */
  segments?: string[];
  /** Each select filter's selected values, by filter id; empty for all rows. */
  selects?: Record<string, string[]>;
  /** The pick applied, by its filter id. */
  picks?: Record<string, string>;
  /** The filter id of a requested pick these filters leave with no rows, so it was dropped. */
  cleared?: string;
}

/** The project's look, as hatchmark.yaml sets it. */
export interface BlockLook {
  palette: PaletteName;
}

/** One dashboard block as the API serves it: the block's render model and everything its renderer reads. */
export interface BlockPayload {
  schema: typeof BLOCK_SCHEMA;
  /** Engine version that computed the payload. */
  engine: string;
  dashboard: string;
  /** The block exactly as DashboardData version 2 holds it; titleValues stay so the renderer resolves live titles. */
  block: BlockData;
  /** The block's title and subtitle as its card shows them, for clients that do not render. */
  heading: { title: string; subtitle: string };
  context: BlockContext;
  /** Every metric the block names. */
  metrics: Record<string, MetricInfo>;
  look: BlockLook;
  /** Display strings formatted by the server's ICU, which the client must reuse. */
  texts: { ranges: Record<string, string> };
  state: BlockState;
  /** The serve build the payload comes from; absent in static files. */
  build?: string;
  /** Serve's freshness for the build; absent in static files. */
  freshness?: { updatedAt: string; staleAt?: string; late: boolean };
}

function ownMetrics(block: BlockData): string[] {
  switch (block.type) {
    case "kpi":
    case "pie":
    case "donut":
    case "bar_list":
    case "cohort":
      return [block.metric];
    case "line":
    case "area":
    case "bar":
      return [
        ...block.series,
        ...(block.grains?.options.flatMap((o) => o.series) ?? []),
        ...(block.facet?.panels.flatMap((p) => p.series) ?? []),
      ]
        .map((s) => s.metric)
        .concat(
          block.target ? [block.target.metric] : [],
          block.grains?.options.flatMap((o) => (o.target ? [o.target.metric] : [])) ?? [],
          block.type === "bar" ? (block.reads?.flatMap((r) => r.metrics) ?? []) : [],
        );
    case "waterfall":
      return [block.metric, ...block.steps.map((s) => s.metric)];
    case "funnel":
      return block.steps.map((s) => s.metric);
    case "heatmap":
      return block.kind === "metric" ? [block.value] : [];
    case "table":
      return block.metrics;
    case "scatter":
      return [block.x, block.y, ...(block.size === undefined ? [] : [block.size])];
    case "map":
      return [block.metric, ...(block.values?.map((v) => v.metric) ?? [])];
    case "text":
      return Object.keys(block.values);
  }
}

function namedMetrics(
  block: BlockData,
  metrics: Record<string, MetricInfo>,
): Record<string, MetricInfo> {
  const found = new Set([
    ...ownMetrics(block),
    ...Object.keys(block.titleValues ?? {}),
    ...(block.withheld?.metrics ?? []),
  ]);
  return Object.fromEntries(Object.entries(metrics).filter(([name]) => found.has(name)));
}

function filterState(data: DashboardData): BlockState {
  return {
    ...(data.periodFilter ? { period: data.periodFilter.selected } : {}),
    ...(data.grainFilter ? { grain: data.grainFilter.selected } : {}),
    ...(data.segmentFilter ? { segments: data.segmentFilter.selected } : {}),
    ...(data.selectFilters?.length
      ? { selects: Object.fromEntries(data.selectFilters.map((f) => [f.id, f.selected])) }
      : {}),
  };
}

/** The dashboard a payload's block is drawn from: its context, its metrics and the block alone. */
export function payloadDashboard(payload: BlockPayload): DashboardData {
  return { ...payload.context, metrics: payload.metrics, blocks: [payload.block] };
}

/**
 * The payload of one block of a dashboard's data. Its range texts are those drawing the block at
 * every page tier formats, so a client draws it with the server's dates whatever its ICU.
 * Undefined for a block the data lacks, and for every block of a page that reads no data.
 */
export function blockPayload(
  data: DashboardData,
  blockId: string,
  look: BlockLook,
  options: Pick<BlockState, "picks" | "cleared"> & { geographies?: Geographies } = {},
): BlockPayload | undefined {
  const { geographies, ...picked } = options;
  const block = data.blocks.find((b) => b.id === blockId);
  if (block === undefined || data.asOf === undefined) return undefined;
  const context: BlockContext = {
    ...(Object.fromEntries(
      CONTEXT_KEYS.flatMap((key) => (data[key] === undefined ? [] : [[key, data[key]]])),
    ) as Omit<BlockContext, "asOf">),
    asOf: data.asOf,
  };
  const metrics = namedMetrics(block, data.metrics);
  const one: DashboardData = { ...context, metrics, blocks: [block] };
  const theme = themeFor(look.palette);
  const { ranges } = recordRanges(() =>
    gridItems(one.blocks, {
      data: one,
      theme,
      paint: cssPaint,
      ...(geographies ? { geographies } : {}),
    }),
  );
  const ctx = { data: one, theme, paint: cssPaint };
  return {
    schema: BLOCK_SCHEMA,
    engine: VERSION,
    dashboard: data.name,
    block,
    heading: renderedHeading(readTitle(block, ctx), ctx),
    context,
    metrics,
    look: { palette: look.palette },
    texts: { ranges },
    state: { ...filterState(data), ...picked },
  };
}
