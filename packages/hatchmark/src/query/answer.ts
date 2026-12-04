import { formatBucket, formatValue } from "@hatchmark/render/format.js";
import { kpiDelta } from "@hatchmark/render/kpi.js";
import { VERSION } from "@hatchmark/render/version.js";
import {
  type BarData,
  type BlockData,
  type BlockPlan,
  canonicalJson,
  type DashboardData,
  type DateSpan,
  type EmptyWindow,
  type KpiData,
  type LineData,
  type MetricInfo,
  type PartialBucket,
  PLAN_VERSION,
  planHash,
  type QueryPlan,
  type TableData,
  type Value,
} from "../compiler/index.js";
import type { Comparison, Project, RangeSpec } from "../spec/index.js";
import type { MetricQuery, QueryShape } from "./schema.js";

export const ANSWER_FORMAT_VERSION = "1";

const SHARE: Pick<MetricInfo, "format"> = { format: { type: "percent", decimals: 1 } };

/** A number with the exact text a reader sees for it on the page. */
export interface FormattedValue {
  value: Value;
  formatted: string;
}

export interface ValueAnswer extends FormattedValue {
  metric: string;
  current?: DateSpan;
  /** The local day a point-in-time value is read at, inside current when current is present. */
  current_at?: string;
  previous_window?: DateSpan;
  /** The local day the point-in-time previous value is read at, inside previous_window when present. */
  previous_at?: string;
  previous?: Value;
  previous_formatted?: string;
  change?: Value;
  change_pct?: Value;
  change_kind?: "relative" | "points";
  change_formatted?: string;
  direction?: "good" | "bad" | "neutral";
  /** Set instead of a value when the window has no complete day yet, or no data. */
  empty?: EmptyWindow;
}

export interface SeriesLine {
  key: string;
  metric: string;
  label: string;
  /** The by column's value of this line; absent without by. null is a real group. */
  split?: string | number | boolean | null;
  values: Value[];
  formatted: string[];
  partial?: PartialBucket[];
}

export interface SeriesAnswer {
  grain: string;
  window: DateSpan;
  buckets: string[];
  labels: string[];
  lines: SeriesLine[];
}

export interface RowValue extends FormattedValue {
  share?: Value;
  share_formatted?: string;
}

export interface RowsAnswer {
  columns: string[];
  items: {
    key: Record<string, string | number | boolean | null>;
    values: Record<string, RowValue>;
  }[];
  /** The groups past the limit, folded into one row recomputed from their rows. */
  other?: { groups: number; values: Record<string, RowValue> };
  /** Every group in the window, recomputed from rows (never summed). */
  total?: { values: Record<string, RowValue> };
  /** Groups in the window before the limit. */
  groups: number;
  /** The window most dated metrics read; windows lists the metrics that read another one. */
  window?: DateSpan;
  windows?: Record<string, DateSpan>;
  /** With no start (all time): the last day, inclusive, most dated metrics read; throughs lists the others. */
  through?: string;
  throughs?: Record<string, string>;
  /** Metrics without a time column, read over all their rows whatever the window. */
  all_time?: string[];
  empty?: EmptyWindow;
  /** Metrics with no value because their own window has no complete day yet, or no data. */
  empty_metrics?: Record<string, EmptyWindow>;
  /** Additive metrics given no share, with the reason. */
  shares_omitted?: Record<string, string>;
}

export interface Provenance {
  definitions: Record<string, { file: string }>;
  sources: { name: string; type: string; data_through?: string }[];
  as_of: string;
  timezone: string;
  locale: string;
  currency: string;
  plan: { version: number; hash: string; queries: string[] };
  engine: string;
}

/** A dashboard block whose plan reads exactly the queries the answer read for these metrics. */
export interface AnswerMatch {
  dashboard: string;
  block: string;
  metrics: string[];
}

export interface QueryAnswer {
  format_version: typeof ANSWER_FORMAT_VERSION;
  kind: QueryShape;
  metrics: Record<
    string,
    Pick<MetricInfo, "label" | "format" | "better" | "nature" | "description">
  >;
  /**
   * The range and comparison asked for. The window each number covers is on the number: a value's
   * current and previous_window, the series window, the rows' window and windows.
   */
  window: { range: RangeSpec; compare: Comparison };
  values?: ValueAnswer[];
  series?: SeriesAnswer;
  rows?: RowsAnswer;
  /**
   * On a block question: the block as the page assembles it, every number it shows in data. A KPI
   * also gives values, a line or area over time series, and a table rows, with their formatted text.
   */
  block?: { dashboard: string; id: string; type: BlockData["type"]; data: BlockData };
  provenance: Provenance;
  matches: AnswerMatch[];
}

function valueAnswer(block: KpiData, data: DashboardData): ValueAnswer {
  const metric = data.metrics[block.metric] as MetricInfo;
  const text = (v: Value) => formatValue(v, metric, data.locale, "headline");
  const delta = kpiDelta(block, metric, data.locale);
  return {
    metric: block.metric,
    value: block.value,
    formatted: text(block.value),
    ...(block.current !== undefined ? { current: block.current } : {}),
    ...(block.currentAt !== undefined ? { current_at: block.currentAt } : {}),
    ...(block.previous !== undefined ? { previous_window: block.previous } : {}),
    ...(block.previousAt !== undefined ? { previous_at: block.previousAt } : {}),
    ...(block.previousValue !== undefined
      ? { previous: block.previousValue, previous_formatted: text(block.previousValue) }
      : {}),
    ...(block.change !== undefined ? { change: block.change } : {}),
    ...(block.changePct !== undefined ? { change_pct: block.changePct } : {}),
    ...(block.changeKind !== undefined ? { change_kind: block.changeKind } : {}),
    ...(delta !== undefined ? { change_formatted: delta.text, direction: delta.judged } : {}),
    ...(block.empty !== undefined ? { empty: block.empty } : {}),
  };
}

function seriesAnswer(block: LineData, data: DashboardData): SeriesAnswer {
  const grain = block.axis.grain;
  return {
    grain,
    window: block.axis.window,
    buckets: block.axis.buckets,
    labels: block.axis.buckets.map((b) => formatBucket(b, grain, data.locale)),
    lines: block.series.map((s) => {
      const metric = data.metrics[s.metric] as MetricInfo;
      return {
        key: s.key,
        metric: s.metric,
        label: s.label,
        ...(s.splitValue !== undefined ? { split: s.splitValue } : {}),
        values: s.values,
        formatted: s.values.map((v) => formatValue(v, metric, data.locale, "full")),
        ...(s.partial !== undefined ? { partial: s.partial } : {}),
      };
    }),
  };
}

function rowValues(
  block: TableData,
  data: DashboardData,
  values: Record<string, Value>,
  share?: Record<string, Value>,
): Record<string, RowValue> {
  return Object.fromEntries(
    block.metrics.map((name) => {
      const value = values[name] ?? null;
      const s = share?.[name];
      return [
        name,
        {
          value,
          formatted: formatValue(value, data.metrics[name] as MetricInfo, data.locale, "full"),
          ...(s !== undefined
            ? { share: s, share_formatted: formatValue(s, SHARE, data.locale, "full") }
            : {}),
        },
      ];
    }),
  );
}

const SIGNED =
  "some groups or the total are negative or zero, so a share of the total would not be a part of a whole";
const UNCHECKED =
  "the groups folded into Other could not be checked for negative values, because a by column has the metric's name";

function rowsAnswer(
  block: TableData,
  data: DashboardData,
  lowest?: ReadonlyMap<string, TableData | undefined>,
): RowsAnswer {
  const columns = block.by.map((b) => b.column);
  const items: RowsAnswer["items"] = [];
  let other: RowsAnswer["other"];
  const nonNegative = (v: Value | undefined) => v === undefined || v === null || v >= 0;
  const folded = block.rows.some((r) => r.kind === "other");
  const reasons = new Map<string, string>();
  for (const m of lowest === undefined ? [] : block.metrics) {
    const total = block.total?.values[m];
    const smallest = lowest?.get(m);
    if (folded && smallest === undefined) reasons.set(m, UNCHECKED);
    else if (
      !(
        typeof total === "number" &&
        total > 0 &&
        block.rows.every((r) => nonNegative(r.values[m])) &&
        (smallest?.rows ?? []).every((r) => r.kind !== undefined || nonNegative(r.values[m]))
      )
    )
      reasons.set(m, SIGNED);
  }
  const signed = [...reasons.keys()];
  const sharesOmitted = signed.filter((m) => block.rows.some((r) => r.share?.[m] !== undefined));
  const shares = (share: Record<string, Value> | undefined) =>
    share === undefined
      ? undefined
      : Object.fromEntries(Object.entries(share).filter(([m]) => !signed.includes(m)));
  for (const row of block.rows) {
    const values = rowValues(block, data, row.values, shares(row.share));
    if (row.kind === "other") {
      other = { groups: row.count ?? 0, values };
      continue;
    }
    items.push({
      key: Object.fromEntries(columns.map((c, i) => [c, row.keys[i] ?? null])),
      values,
    });
  }
  return {
    columns,
    items,
    ...(other !== undefined ? { other } : {}),
    ...(block.total !== undefined
      ? { total: { values: rowValues(block, data, block.total.values, shares(block.total.share)) } }
      : {}),
    groups: block.rowCount,
    ...(block.window !== undefined ? { window: block.window } : {}),
    ...(block.windows !== undefined ? { windows: block.windows } : {}),
    ...(block.through !== undefined ? { through: block.through } : {}),
    ...(block.throughs !== undefined ? { throughs: block.throughs } : {}),
    ...(block.allTime !== undefined ? { all_time: block.allTime } : {}),
    ...(block.empty !== undefined ? { empty: block.empty } : {}),
    ...(block.emptyMetrics !== undefined ? { empty_metrics: block.emptyMetrics } : {}),
    ...(sharesOmitted.length > 0
      ? {
          shares_omitted: Object.fromEntries(
            sharesOmitted.map((m) => [m, reasons.get(m) ?? SIGNED]),
          ),
        }
      : {}),
  };
}

const sameExpressions = (
  ours: BlockPlan,
  theirs: BlockPlan,
  metric: string,
  key: "measures" | "previous",
): boolean => {
  const a = ours[key]?.[metric];
  const b = theirs[key]?.[metric];
  return a === undefined
    ? b === undefined
    : b !== undefined && canonicalJson(a) === canonicalJson(b);
};

const same = (a: unknown, b: unknown) => canonicalJson(a ?? null) === canonicalJson(b ?? null);

const isTimeSeries = (b: BlockData): b is LineData | BarData =>
  (b.type === "line" || b.type === "area" || b.type === "bar") && b.axis.kind === "time";

function sameNumbers(ours: BlockData, theirs: BlockData, metrics: readonly string[]): boolean {
  if (ours.type === "kpi" && theirs.type === "kpi") {
    const shown = (b: KpiData) => [
      b.value,
      b.previousValue,
      b.change,
      b.current,
      b.previous,
      b.empty,
    ];
    return ours.metric === theirs.metric && same(shown(ours), shown(theirs));
  }
  if (ours.type === "line" && isTimeSeries(theirs)) {
    const axis = theirs.axis;
    if (
      axis.kind !== "time" ||
      !same(ours.axis.buckets, axis.buckets) ||
      !same(ours.axis.grain, axis.grain)
    ) {
      return false;
    }
    return ours.series.every((s) =>
      theirs.series.some(
        (t) =>
          t.metric === s.metric &&
          same(t.splitValue, s.splitValue) &&
          same(t.values, s.values) &&
          same(t.partial, s.partial),
      ),
    );
  }
  if (ours.type === "table" && theirs.type === "table") {
    const pick = (values: Record<string, Value> | undefined) => metrics.map((m) => values?.[m]);
    const rows = (b: TableData) => [
      b.by.map((c) => c.column),
      b.rows.map((r) => [r.kind, r.keys, r.count, pick(r.values)]),
      pick(b.total?.values),
      b.rowCount,
    ];
    return same(rows(ours), rows(theirs));
  }
  return false;
}

/**
 * Blocks of the query's dashboard that show exactly the answer's numbers: the same measure
 * expressions, read in the same run (so the same as-of, window, filters and segments), and the same
 * values, windows and groups once assembled, Other row and total included. Blocks are only
 * candidates when the query reads the page at its defaults; a match is never inferred.
 */
export function answerMatches(
  dashboard: string | undefined,
  plan: QueryPlan,
  data: DashboardData,
  blocks: readonly string[],
  page: readonly string[],
): AnswerMatch[] {
  if (dashboard === undefined) return [];
  const out: AnswerMatch[] = [];
  for (const id of blocks) {
    const block = plan.blocks.find((b) => b.blockId === id);
    const shown = data.blocks.find((b) => b.id === id);
    if (block === undefined || shown === undefined) continue;
    const metrics = Object.keys(block.measures).sort();
    for (const candidate of plan.blocks) {
      if (!page.includes(candidate.blockId)) continue;
      const theirs = data.blocks.find((b) => b.id === candidate.blockId);
      const expressions = metrics.every(
        (m) =>
          sameExpressions(block, candidate, m, "measures") &&
          sameExpressions(block, candidate, m, "previous"),
      );
      if (expressions && theirs !== undefined && sameNumbers(shown, theirs, metrics)) {
        out.push({ dashboard, block: candidate.blockId, metrics });
      }
    }
  }
  return out;
}

function provenance(
  project: Project,
  data: DatedData,
  plan: QueryPlan,
  metrics: readonly string[],
  blocks: readonly string[],
): Provenance {
  const configured = project.config.spec?.sources ?? {};
  const ids = new Set(
    plan.blocks.filter((b) => blocks.includes(b.blockId)).flatMap((b) => b.queryIds),
  );
  const queries = plan.queries.filter((q) => ids.has(q.id));
  const read = [...new Set(queries.map((q) => q.source))].sort();
  return {
    definitions: Object.fromEntries(
      [...metrics]
        .sort()
        .map((m) => [m, { file: project.metrics.get(m)?.file ?? `metrics/${m}.yaml` }]),
    ),
    sources: read.map((name) => {
      const through = data.horizons.find((h) => h.source === name)?.through;
      return {
        name,
        type: configured[name]?.type ?? "unknown",
        ...(through !== undefined ? { data_through: through } : {}),
      };
    }),
    as_of: data.asOf,
    timezone: data.timezone,
    locale: data.locale,
    currency: data.currency,
    plan: { version: PLAN_VERSION, hash: planHash(plan), queries: queries.map((q) => q.id) },
    engine: `hatchmark ${VERSION}`,
  };
}

type DatedData = DashboardData & { asOf: string };

/**
 * The answer to a query from its dashboard's data: each number with the text the page shows for
 * it (the same formatters and styles as the KPI card, the chart readout and the table cell),
 * where the numbers came from, and which dashboard blocks show the same ones.
 */
export function toAnswer(
  query: MetricQuery,
  shape: QueryShape,
  blocks: readonly string[],
  data: DatedData,
  plan: QueryPlan,
  page: readonly string[],
  queried: Project,
  lowest: Readonly<Record<string, string>> = {},
  citable = false,
): QueryAnswer {
  const shown = data.blocks.filter((b) => blocks.includes(b.id));
  const metrics = Object.fromEntries(
    query.metrics.map((name) => {
      const { label, format, better, nature, description } = data.metrics[name] as MetricInfo;
      return [
        name,
        {
          label,
          format,
          better,
          ...(nature !== undefined ? { nature } : {}),
          ...(description !== undefined ? { description } : {}),
        },
      ];
    }),
  );
  const answer: QueryAnswer = {
    format_version: ANSWER_FORMAT_VERSION,
    kind: shape,
    metrics,
    window: {
      range: data.period.range,
      compare: shape === "series" || shape === "rows" ? "none" : data.period.compare,
    },
    provenance: provenance(queried, data, plan, query.metrics, blocks),
    matches: answerMatches(query.dashboard, plan, data, blocks, page),
  };
  if (shape === "block") {
    const [block] = shown;
    if (block === undefined || query.dashboard === undefined) return answer;
    answer.block = { dashboard: query.dashboard, id: block.id, type: block.type, data: block };
    if (citable) {
      answer.matches = [
        { dashboard: query.dashboard, block: block.id, metrics: [...query.metrics].sort() },
      ];
    }
    if (block.type === "kpi") answer.values = [valueAnswer(block, data)];
    if (
      isTimeSeries(block) &&
      block.type !== "bar" &&
      block.facet === undefined &&
      block.percent === undefined
    ) {
      answer.series = seriesAnswer(block, data);
    }
    if (
      block.type === "table" &&
      block.rows.every((r) => r.kind !== "subtotal") &&
      block.rows.filter((r) => r.kind === "other").length <= 1
    ) {
      answer.rows = rowsAnswer(block, data);
    }
  } else if (shape === "value") {
    answer.values = shown.flatMap((b) => (b.type === "kpi" ? [valueAnswer(b, data)] : []));
  } else if (shape === "series") {
    const block = shown.find((b): b is LineData => b.type === "line");
    if (block !== undefined) answer.series = seriesAnswer(block, data);
  } else {
    const block = shown.find((b): b is TableData => b.type === "table");
    const lowestRows = new Map(
      Object.entries(lowest).map(([m, id]) => [
        m,
        data.blocks.find((b): b is TableData => b.id === id && b.type === "table"),
      ]),
    );
    if (block !== undefined) answer.rows = rowsAnswer(block, data, lowestRows);
  }
  return answer;
}
