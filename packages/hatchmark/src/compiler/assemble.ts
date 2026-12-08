import {
  type BarData,
  type BarListData,
  type BarListRow,
  type BlockCommon,
  type BlockData,
  type BlockTarget,
  type CategoryAxis,
  type CohortCell,
  type CohortData,
  type CohortRow,
  DASHBOARD_DATA_VERSION,
  type DashboardData,
  type DateSpan,
  type EmptyWindow,
  type Facet,
  type FacetPanel,
  type FunnelData,
  type FunnelStep,
  type GrainOption,
  type HeatmapCategory,
  type HeatmapCell,
  type HeatmapData,
  type KpiData,
  type KpiTarget,
  type LineData,
  type MapCategory,
  type MapData,
  type MapMatch,
  type MapRegion,
  type MapValue,
  type MetricInfo,
  type MetricRead,
  type PartialBucket,
  type PeriodFilter,
  type PeriodOption,
  type PieData,
  type PieSlice,
  type ScatterColor,
  type ScatterData,
  type ScatterPoint,
  type Series,
  type SeriesGroup,
  type SeriesTarget,
  type StackTotals,
  type TableData,
  type TableRow,
  type TargetHidden,
  type TextData,
  type TextValue,
  type TimeAxis,
  type Value,
  type WaterfallData,
} from "@hatchmark/render/compiler/dashboard-data.js";
import { classOf, mapScale } from "@hatchmark/render/compiler/map-scale.js";
import { formatValue } from "@hatchmark/render/format.js";
import type { Focus } from "@hatchmark/render/geo/focus.js";
import { INSETS, insetOf } from "@hatchmark/render/geo/insets.js";
import type { GroupLayout } from "@hatchmark/render/spec/layout.js";
import { hasNav } from "@hatchmark/render/spec/nav.js";
import {
  plainNumbers,
  proseText,
  textMetrics,
  textReferences,
  titleReferences,
} from "@hatchmark/render/spec/text.js";
import { DEFAULT_THEME } from "@hatchmark/render/theme.js";
import { type Diagnostic, docsCommand } from "../diagnostics/index.js";
import { notDrawnIds } from "../geo/aliases.js";
import { mapFocus } from "../geo/focus-presets.js";
import { HEATMAP_DEFAULT_LIMIT } from "../spec/dashboard.js";
import { mapCategory, proratedTargetNote } from "../spec/graph.js";
import type {
  Block,
  Comparison,
  DashboardFilter,
  Metric,
  Project,
  RangeSpec,
  ResolvedGrain,
} from "../spec/index.js";
import { compareNumerals } from "../spec/select-default.js";
import { fitTier, textFits } from "../spec/text-fit.js";
import {
  BAR_LIST_DEFAULT_LIMIT,
  blockId,
  FACET_PANELS,
  grainKey,
  groupLayouts,
  leafBlocks,
  mapValues,
  PIE_DEFAULT_LIMIT,
  type PlacedBlock,
  resolveGrain,
} from "../spec/units.js";
import { cellUnscaled, decimalNumber, floatSum } from "./decimal.js";
import { evaluateExpression, expressionRefs } from "./expression.js";
import { allYears, heatmapScale, naturalOrder } from "./heatmap.js";
import type { SourceHorizon } from "./horizons.js";
import {
  firstAtWall,
  formatInstant,
  formatWall,
  lastWallBefore,
  parseInstant,
  startsLocalDay,
  toLocal,
} from "./instants.js";
import { optionKey, segmentValues, selectValues } from "./params.js";
import { rangeKey, rangeName } from "./periods.js";
import type {
  AmongKey,
  BlockPlan,
  ExecutionContext,
  MeasureExpression,
  PlannedParam,
  PlannedQuery,
  PlannedTarget,
  QueryPlan,
  QueryResult,
} from "./plan.js";
import { bindsSelect, waterfallRows } from "./plan.js";
import { tableGroupingSets } from "./planner.js";
import { elapsedShare, flowTarget, pointTarget, targetBuckets } from "./targets.js";
import {
  boundInstant,
  bucketEnd,
  completeAsOf,
  effectiveRange,
  measureHorizon,
  NAMED,
  nextDay,
  pageHorizon,
  periodWindows,
  previousDay,
  queryBounds,
  queryRange,
  readHorizon,
  resolveRange,
  timeBuckets,
  type WindowBounds,
  windowAt,
} from "./windows.js";

const DAY_NS = 86_400_000_000_000n;

/** The most cohorts a grid draws; past it the latest are kept (HM5070). */
export const MAX_COHORTS = 36;

type Key = string | number | boolean | null;

/** An Other row's folded keys whose exact value needs the metric's SQL over their rows. */
export interface OtherRequest {
  queryId: string;
  /** The grouping set the rows read: a real null split and a subtotal's placeholder share tuples. */
  set: number;
  rows: readonly Key[][];
  /** A narrower window to read them over: the buckets a chart shows when it hides the last one. */
  window?: Scope;
  /** The folded rows' dimension values as the data holds them, non-finite DOUBLEs included. */
  among: AmongKey[][];
}

/** The dates [start, end) a chart draws, when it hides its incomplete last bucket. */
interface Scope {
  start: string;
  end: string;
}

interface IndexedQuery {
  query: PlannedQuery;
  rows: Map<string, unknown[]>;
  keys: Map<number, Key[][]>;
  /** By dimension: whether its column holds numbers, some of them exact text such as a wide DECIMAL. */
  numeric: boolean[];
  components: Map<string, number>;
  empty: Record<string, number | null>;
  others: Map<string, Record<string, number | null>>;
  raw: Map<string, AmongKey[][]>;
  nonFinite: Set<string>;
  merged: Set<string>;
  floats: Set<string>;
  exact: Map<string, Exact>;
  unrounded: Map<string, number>;
  magnitudes: Map<string, number>;
}

function rowKey(set: number, keys: readonly Key[]): string {
  return JSON.stringify([set, keys]);
}

function toKey(value: unknown): Key {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? value
    : null;
}

function index(query: PlannedQuery, result: QueryResult): IndexedQuery {
  const dims = query.dimensions.length;
  const rows = new Map<string, unknown[]>();
  const keys = new Map<number, Key[][]>();
  const raw = new Map<string, AmongKey[][]>();
  const nonFinite = new Set<string>();
  const merged = new Set<string>();
  const nonFiniteByRow = new Map<number, NonNullable<QueryResult["nonFinite"]>>();
  for (const cell of result.nonFinite ?? []) {
    const cells = nonFiniteByRow.get(cell.row);
    if (cells === undefined) nonFiniteByRow.set(cell.row, [cell]);
    else cells.push(cell);
  }
  result.rows.forEach((row, i) => {
    const set = result.groupingSet?.[i] ?? 0;
    const values = row.slice(0, dims).map(toKey);
    const key = rowKey(set, values);
    if (rows.has(key)) merged.add(key);
    rows.set(key, row);
    const setKeys = keys.get(set);
    if (setKeys === undefined) keys.set(set, [values]);
    else setKeys.push(values);
    const held: AmongKey[] = [...values];
    for (const cell of nonFiniteByRow.get(i) ?? []) {
      if (cell.column < dims) held[cell.column] = { double: cell.value };
      else nonFinite.add(JSON.stringify([key, result.columns[cell.column]?.name]));
    }
    const heldKeys = raw.get(key);
    if (heldKeys === undefined) raw.set(key, [held]);
    else heldKeys.push(held);
  });
  const components = new Map(result.columns.map((c, i) => [c.name, i]));
  const exact = new Map<string, Exact>();
  for (const [name, scale] of Object.entries(result.decimals ?? {})) {
    const column = components.get(name);
    if (column === undefined) continue;
    result.rows.forEach((row, i) => {
      const value = row[column];
      const unscaled = cellUnscaled(
        typeof value === "number" ? value : null,
        result.scaled?.[name]?.[i],
        scale,
      );
      const key = rowKey(result.groupingSet?.[i] ?? 0, row.slice(0, dims).map(toKey));
      if (unscaled !== null) exact.set(JSON.stringify([key, name]), { unscaled, scale });
    });
  }
  const byCell = (columns: Record<string, (number | null)[]> | undefined) => {
    const cells = new Map<string, number>();
    for (const [name, values] of Object.entries(columns ?? {})) {
      values.forEach((value, i) => {
        const row = result.rows[i];
        if (value === null || row === undefined) return;
        const key = rowKey(result.groupingSet?.[i] ?? 0, row.slice(0, dims).map(toKey));
        cells.set(JSON.stringify([key, name]), value);
      });
    }
    return cells;
  };
  const others = new Map(
    (result.others ?? []).map((o) => [
      JSON.stringify([o.set ?? 0, o.rows, o.window ?? null]),
      o.values,
    ]),
  );
  return {
    query,
    rows,
    numeric: result.columns.slice(0, dims).map((c) => c.type === "number"),
    keys,
    components,
    empty: result.empty ?? {},
    others,
    raw,
    nonFinite,
    merged,
    floats: new Set(result.floats),
    exact,
    unrounded: byCell(result.unrounded),
    magnitudes: byCell(result.magnitudes),
  };
}

function exactDecimal(value: number): Exact | undefined {
  if (Number.isSafeInteger(value)) return { unscaled: BigInt(value), scale: 0 };
  const parts = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(value));
  if (parts === null) return undefined;
  const [, sign = "", whole = "", fraction = "", exponent = "0"] = parts;
  if ((whole + fraction).replace(/^0+/, "").replace(/0+$/, "").length > 15) return undefined;
  const scale = fraction.length - Number(exponent);
  const unscaled = BigInt(`${sign}${whole}${fraction}`);
  return scale >= 0
    ? { unscaled, scale }
    : { unscaled: unscaled * 10n ** BigInt(-scale), scale: 0 };
}

interface Exact {
  unscaled: bigint;
  scale: number;
}

function addDecimals(parts: readonly Exact[]): Exact {
  const scale = Math.max(0, ...parts.map((p) => p.scale));
  const unscaled = parts.reduce((sum, p) => sum + p.unscaled * 10n ** BigInt(scale - p.scale), 0n);
  return { unscaled, scale };
}

function exactSum(
  values: readonly { value: Value; exact: Exact | undefined; unrounded: number | undefined }[],
): {
  value: number;
  exact: Exact | undefined;
  magnitude: number;
} {
  const terms = values.filter(
    (v): v is { value: number; exact: Exact | undefined; unrounded: number | undefined } =>
      v.value !== null,
  );
  const exact = terms.map((t) => t.exact ?? exactDecimal(t.value));
  if (terms.some((t) => t.unrounded !== undefined) || exact.some((e) => e === undefined)) {
    const addends = terms.map((t) => t.unrounded ?? t.value);
    const sum = floatSum(addends);
    return {
      value: Number.isFinite(sum) ? Number(sum.toPrecision(15)) : sum,
      exact: undefined,
      magnitude: addends.reduce((total, v) => total + Math.abs(v), 0),
    };
  }
  const parts = exact as Exact[];
  const scale = Math.max(0, ...parts.map((e) => e.scale));
  const unscaled = parts.reduce((sum, e) => sum + e.unscaled * 10n ** BigInt(scale - e.scale), 0n);
  return { value: decimalNumber(unscaled, scale), exact: { unscaled, scale }, magnitude: 0 };
}

function divide(a: Value, b: Value): Value {
  return a === null || b === null || b === 0 ? null : a / b;
}

function attainment(value: Value, against: Value): Value {
  return against === null || against <= 0 ? null : divide(value, against);
}

const TYPE_RANK = { boolean: 0, number: 1, string: 2 } as const;

type CompareText = (a: string, b: string) => number;

/**
 * How text keys compare: by a given order of every text (a page's embedded build order), or by
 * the project locale's collation, in en-US when this runtime cannot collate in that locale.
 */
export function textComparer(locale: string, order?: readonly string[]): CompareText {
  if (order !== undefined) {
    const rank = new Map(order.map((text, i) => [text, i]));
    return (a, b) => (rank.get(a) ?? order.length) - (rank.get(b) ?? order.length);
  }
  const supported = Intl.Collator.supportedLocalesOf(locale).length > 0;
  return new Intl.Collator(supported ? locale : "en-US", { numeric: true }).compare;
}

function compareKey(a: Key, b: Key, compareText: CompareText, numeric = false): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  if (numeric && typeof a !== "boolean" && typeof b !== "boolean") {
    const order = compareNumerals(String(a), String(b));
    if (order) return order;
  }
  const ta = TYPE_RANK[typeof a as keyof typeof TYPE_RANK];
  const tb = TYPE_RANK[typeof b as keyof typeof TYPE_RANK];
  if (ta !== tb) return ta - tb;
  if (typeof a === "string" && typeof b === "string") {
    return compareText(a, b) || (a < b ? -1 : 1);
  }
  return a < b ? -1 : 1;
}

function compareKeys(
  a: readonly Key[],
  b: readonly Key[],
  compareText: CompareText,
  numeric: readonly boolean[] = [],
): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const c = compareKey(a[i] ?? null, b[i] ?? null, compareText, numeric[i]);
    if (c !== 0) return c;
  }
  return 0;
}

function compareKeyOrdered(
  a: Key,
  b: Key,
  order: "asc" | "desc",
  compareText: CompareText,
  numeric = false,
): number {
  if (a === null || b === null) return compareKey(a, b, compareText);
  return order === "asc"
    ? compareKey(a, b, compareText, numeric)
    : compareKey(b, a, compareText, numeric);
}

function compareValues(a: Value, b: Value, order: "asc" | "desc"): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return order === "asc" ? a - b : b - a;
}

const wallAt = (bound: string, timezone: string) =>
  formatWall(toLocal(parseInstant(bound), timezone));

const atMidnight = (bound: string, timezone: string) =>
  startsLocalDay(parseInstant(bound), timezone);

const dayEnding = (bound: string, timezone: string) => {
  const day = wallAt(bound, timezone).slice(0, 10);
  return atMidnight(bound, timezone) ? day : nextDay(day);
};

function asOfTime(
  context: ExecutionContext,
  plan: Pick<QueryPlan, "horizons" | "timezone">,
): string | undefined {
  const through = pageHorizon(context);
  if (through === undefined) return undefined;
  return through < boundInstant(nextDay(context.asOf), plan.timezone)
    ? formatInstant(through)
    : undefined;
}

function span(bounds: WindowBounds | undefined, timezone: string): DateSpan | undefined {
  if (bounds?.kind !== "bounded") return undefined;
  const { start, end } = bounds;
  const startWall = start.endsWith("Z") ? wallAt(start, timezone) : undefined;
  const endWall = end.endsWith("Z") ? wallAt(end, timezone) : undefined;
  const startAt = startWall !== undefined && !atMidnight(start, timezone) ? startWall : undefined;
  const endAt = endWall !== undefined && !atMidnight(end, timezone) ? endWall : undefined;
  return {
    start: startWall === undefined ? start : startWall.slice(0, 10),
    end: endWall === undefined ? end : dayEnding(end, timezone),
    ...(startAt !== undefined ? { startAt } : {}),
    ...(endAt !== undefined ? { endAt } : {}),
  };
}

function throughOf(
  end: string | undefined,
  timezone: string,
): { through: string; throughAt?: string } | undefined {
  const last = end === undefined ? undefined : span({ kind: "bounded", start: end, end }, timezone);
  if (last === undefined) return undefined;
  return {
    through: previousDay(last.end),
    ...(last.endAt !== undefined ? { throughAt: last.endAt } : {}),
  };
}

function refs(expression: MeasureExpression): string[] {
  return expressionRefs(expression).map((ref) => ref.queryId);
}

class Assembler {
  readonly diagnostics: Diagnostic[] = [];
  private readonly queries = new Map<string, IndexedQuery>();
  private readonly unfolded = new Set<string>();
  readonly requests = new Map<string, OtherRequest>();
  readonly folded = new Map<string, Set<string>>();
  readonly hidden = new Map<string, Key[]>();
  private pending = 0;

  constructor(
    private readonly project: Project,
    private readonly plan: QueryPlan,
    results: ReadonlyMap<string, QueryResult>,
    private readonly context: ExecutionContext,
    private readonly compareText: CompareText,
    private readonly queried: boolean,
  ) {
    for (const query of plan.queries) {
      const result = results.get(query.id);
      if (result) this.queries.set(query.id, index(query, result));
    }
  }

  metric(name: string): Metric | undefined {
    return this.project.metrics.get(name)?.spec;
  }

  private measure(queryId: string, metric: string, key: string, parts: boolean): Value {
    return this.measureOver(queryId, metric, [key], false, parts);
  }

  private measureOver(
    queryId: string,
    metric: string,
    keys: string[],
    fold: boolean,
    parts = false,
    tuples: readonly Key[][] = [],
    set = 0,
    request?: { window?: Scope },
  ): Value {
    const indexed = this.queries.get(queryId);
    const measure = indexed?.query.measures.find((m) => m.metric === metric);
    if (indexed === undefined || measure === undefined) return null;
    const { combine } = measure;
    const rowsAt = measure.rows === undefined ? undefined : indexed.components.get(measure.rows);
    const gapless = indexed.query.evaluation === undefined;
    const component = (id: string): Value => {
      const at = indexed.components.get(id);
      const reaggregate = measure.components.find((c) => c.id === id)?.reaggregate ?? "none";
      const known = id in indexed.empty && !parts;
      const empty = known ? (indexed.empty[id] ?? null) : reaggregate === "sum" ? 0 : null;
      const values = keys.map((key) => {
        const row = indexed.rows.get(key);
        if (row !== undefined && rowsAt !== undefined && row[rowsAt] === 0) return 0;
        if (row === undefined) return gapless ? empty : null;
        const raw = at === undefined ? null : row[at];
        return typeof raw === "number" ? raw : null;
      });
      if (!fold) return values[0] ?? null;
      if (reaggregate === "none" && request === undefined) return null;
      const filled = keys.map((key) => {
        const row = indexed.rows.get(key);
        return row === undefined || (rowsAt !== undefined && row[rowsAt] === 0);
      });
      if (filled.every(Boolean)) return values[0] ?? null;
      const exactly = (): Value => {
        const window = request?.window;
        const exact = indexed.others.get(JSON.stringify([set, tuples, window ?? null]));
        if (exact !== undefined) return exact[id] ?? null;
        const among = [
          ...new Map(
            keys
              .flatMap((key, i) => indexed.raw.get(key) ?? [[...(tuples[i] ?? [])]])
              .map((row) => [JSON.stringify(row), row]),
          ).values(),
        ];
        this.requests.set(JSON.stringify([queryId, set, tuples, window ?? null]), {
          queryId,
          set,
          rows: tuples,
          among,
          ...(window === undefined ? {} : { window }),
        });
        this.unfolded.add(metric);
        this.pending++;
        return null;
      };
      if (request !== undefined || reaggregate === "none") return exactly();
      if (
        (known && empty !== 0) ||
        keys.some(
          (key) => indexed.merged.has(key) || indexed.nonFinite.has(JSON.stringify([key, id])),
        )
      )
        return exactly();
      const present = values.filter((v, i): v is number => v !== null && !filled[i]);
      if (present.length === 0) return null;
      if (reaggregate === "min") return present.reduce((m, v) => Math.min(m, v));
      if (reaggregate === "max") return present.reduce((m, v) => Math.max(m, v));
      const cells = keys.flatMap((key, i) =>
        values[i] === null || filled[i] ? [] : [indexed.exact.get(JSON.stringify([key, id]))],
      );
      if (cells.every((cell) => cell !== undefined)) {
        const total = addDecimals(cells);
        return decimalNumber(total.unscaled, total.scale);
      }
      const sum = present.reduce((total, v) => total + v, 0);
      return Number.isFinite(sum) ? sum : exactly();
    };
    return combine.op === "identity"
      ? component(combine.component)
      : divide(component(combine.numerator), component(combine.denominator));
  }

  fold(
    expression: MeasureExpression | undefined,
    set: number,
    rows: readonly Key[][],
    exact?: { window?: Scope },
  ): Value {
    if (expression === undefined) return null;
    const keys = rows.map((k) => rowKey(set, k));
    return evaluateExpression(expression, (ref) => {
      const value = this.measureOver(ref.queryId, ref.metric, keys, true, false, rows, set, exact);
      return this.exactMeasure(ref.queryId, ref.metric, keys, value) ?? value;
    });
  }

  evaluate(
    expression: MeasureExpression | undefined,
    set: number,
    keys: readonly Key[],
    parts = false,
  ): Value {
    if (expression === undefined) return null;
    const key = rowKey(set, keys);
    return evaluateExpression(expression, (ref) => {
      const value = this.measure(ref.queryId, ref.metric, key, parts);
      return this.exactMeasure(ref.queryId, ref.metric, [key], value) ?? value;
    });
  }

  /**
   * The exact decimal of a summed integer or DECIMAL measure over rows, from the cells the query
   * returned, when it rounds to value; undefined when any counted cell has no exact decimal.
   */
  private exactMeasure(
    queryId: string,
    metric: string,
    keys: readonly string[],
    value: Value,
  ): Exact | undefined {
    if (value === null) return undefined;
    const indexed = this.queries.get(queryId);
    const measure = indexed?.query.measures.find((m) => m.metric === metric);
    if (indexed === undefined || measure?.combine.op !== "identity") return undefined;
    const id = measure.combine.component;
    const reaggregate = measure.components.find((c) => c.id === id)?.reaggregate;
    if (keys.length > 1 && reaggregate !== "sum") return undefined;
    const at = indexed.components.get(id);
    const rowsAt = measure.rows === undefined ? undefined : indexed.components.get(measure.rows);
    const cells: Exact[] = [];
    for (const key of keys) {
      const row = indexed.rows.get(key);
      if (row === undefined || (rowsAt !== undefined && row[rowsAt] === 0)) continue;
      if (at === undefined || row[at] === null) continue;
      const cell = indexed.exact.get(JSON.stringify([key, id]));
      if (cell === undefined) return undefined;
      cells.push(cell);
    }
    const { unscaled, scale } = addDecimals(cells);
    return decimalNumber(unscaled, scale) === value ? { unscaled, scale } : undefined;
  }

  bounds(expression: MeasureExpression | undefined): WindowBounds | undefined {
    const query = expression && this.queries.get(refs(expression)[0] ?? "")?.query;
    return query && queryBounds(query, this.context);
  }

  reads(metrics: string[], measures: BlockPlan["measures"]): MetricRead[] {
    const groups = new Map<string, MetricRead>();
    for (const metric of metrics) {
      const read = this.read(measures[metric]);
      const key = JSON.stringify(read);
      const group = groups.get(key);
      if (group === undefined) groups.set(key, { metrics: [metric], ...read });
      else group.metrics.push(metric);
    }
    return [...groups.values()];
  }

  read(expression: MeasureExpression | undefined): Omit<MetricRead, "metrics"> {
    const empty = this.empty(expression);
    if (empty !== undefined) return { empty };
    const bounds = this.bounds(expression);
    if (bounds?.kind === "bounded") {
      const window = span(bounds, this.context.timezone);
      return window === undefined ? {} : { window };
    }
    return throughOf(bounds?.end, this.context.timezone) ?? {};
  }

  empty(expression: MeasureExpression | undefined): EmptyWindow | undefined {
    const bounds = this.bounds(expression);
    if (bounds?.kind !== "bounded" || bounds.start !== bounds.end) return undefined;
    const horizon = this.horizon(expression, measureHorizon);
    const start = boundInstant(bounds.start, this.context.timezone);
    return horizon !== undefined && horizon > start ? "no_complete_day" : "no_data";
  }

  private seriesHorizon(expression: MeasureExpression | undefined): bigint | undefined {
    const page = pageHorizon(this.context);
    const own = this.horizon(expression);
    let at = own !== undefined && page !== undefined && page < own ? page : own;
    for (const id of expression ? refs(expression) : []) {
      const query = this.queries.get(id)?.query;
      if (query?.window.shift !== "none") continue;
      const range = queryRange(query, this.context);
      if (typeof range !== "object" || !("start" in range)) continue;
      const end = windowAt(query, this.context, page)?.end;
      if (end === undefined || end === windowAt(query, this.context, undefined)?.end) continue;
      const stop = boundInstant(end, this.context.timezone);
      if (at !== undefined && stop < at) at = stop;
    }
    return at;
  }

  horizon(expression: MeasureExpression | undefined, read = readHorizon): bigint | undefined {
    let earliest: bigint | undefined;
    for (const id of expression ? refs(expression) : []) {
      const query = this.queries.get(id)?.query;
      const h = query && read(query, this.context);
      if (h !== undefined && (earliest === undefined || h < earliest)) earliest = h;
    }
    return earliest;
  }

  /**
   * A time series cut at its measure's horizon (RFC 0001 section 6.5): buckets at or after it have
   * no value, and the bucket it falls inside is partial, with the share of it elapsed.
   */
  cut<T extends { values: Value[] }>(
    series: T,
    expression: MeasureExpression | undefined,
    buckets: string[],
    grain: ResolvedGrain,
    clipFrom?: string,
  ): T & { partial?: PartialBucket[] } {
    const spans = this.spans(expression, buckets, grain, clipFrom);
    if (spans === undefined) return series;
    const partial: PartialBucket[] = [];
    const values = series.values.map((value, index) => {
      const span = spans[index];
      if (span === undefined || span === null) return null;
      const { start, end, from, to } = span;
      if (from > start || to < end) {
        partial.push({
          index,
          elapsed: Number(((to - from) * 1_000_000n) / (end - start)) / 1e6,
          ...(from > start ? { edge: "start" as const } : {}),
          days: Number((to - 1n) / DAY_NS - from / DAY_NS) + 1,
          ...(to < end ? { through: formatWall(to).slice(0, 19) } : {}),
        });
      }
      return value;
    });
    return { ...series, values, ...(partial.length > 0 ? { partial } : {}) };
  }

  /** Whether nothing at or after a wall time is read before a horizon wall time, a skipped hour included. */
  private atOrPast(wall: bigint, horizon: bigint): boolean {
    if (wall >= horizon) return true;
    if (horizon - wall >= DAY_NS) return false;
    const { timezone } = this.context;
    return toLocal(firstAtWall(wall, timezone), timezone) >= horizon;
  }

  /**
   * What a time series reads of each bucket [start, end), in local wall-clock nanoseconds: from a
   * clipped window start or the bucket start, to the measure's horizon or the bucket end; null for
   * a bucket at or after the horizon. Undefined when there is neither a horizon nor a clip.
   */
  private spans(
    expression: MeasureExpression | undefined,
    buckets: string[],
    grain: ResolvedGrain,
    clipFrom?: string,
  ): ({ start: bigint; end: bigint; from: bigint; to: bigint } | null)[] | undefined {
    const at = this.seriesHorizon(expression);
    const clip = clipFrom === undefined ? undefined : parseInstant(clipFrom);
    if (at === undefined && clip === undefined) return undefined;
    const horizon = at === undefined ? undefined : toLocal(at, this.context.timezone);
    const lastRead = at === undefined ? undefined : lastWallBefore(at, this.context.timezone);
    return buckets.map((bucket, index) => {
      const start = parseInstant(bucket);
      const end = parseInstant(bucketEnd(bucket, grain));
      const from = index === 0 && clip !== undefined && clip > start ? clip : start;
      if (
        horizon !== undefined &&
        this.atOrPast(from, horizon) &&
        !(lastRead !== undefined && lastRead >= from)
      ) {
        return null;
      }
      const cut = horizon !== undefined && horizon < end ? horizon : end;
      const to = cut <= from && lastRead !== undefined ? lastRead + 1n : cut;
      return { start, end, from, to };
    });
  }

  /**
   * A time-series block's incomplete option (RFC 0001 section 6.5): "mark" keeps each series'
   * partial buckets; "show" drops the markers (executionContext warns with HM4014 when a flow
   * metric's last bucket is partial); "hide" gives partial buckets no value and drops the leading
   * buckets that are then empty in every series and the trailing ones that are also partial or past
   * every series' horizon, ending the axis window where the kept buckets do. hidden
   * lists the kept positions where a value was hidden, so a stack has no total there.
   */
  incomplete<S extends Series>(
    block: Block & { type: "line" | "area" | "bar" },
    plan: BlockPlan,
    axis: TimeAxis,
    series: S[],
  ): { axis: TimeAxis; series: S[]; hidden: number[] } {
    const mode = block.incomplete ?? "mark";
    if (mode === "mark") return { axis, series, hidden: [] };
    const plain = series.map(({ partial: _, ...rest }) => rest as S);
    if (mode === "show") return { axis, series: plain, hidden: [] };
    const hidden = series.map((s, k) => {
      const cut = new Set((s.partial ?? []).map((p) => p.index));
      return { ...plain[k], values: s.values.map((v, i) => (cut.has(i) ? null : v)) } as S;
    });
    const partialAt = new Set(series.flatMap((s) => (s.partial ?? []).map((p) => p.index)));
    const horizons = series.map((s) => this.seriesHorizon(plan.measures[s.metric]));
    const past = (i: number) => {
      const bucket = axis.buckets[i] ?? "";
      const from = i === 0 && axis.window.start > bucket ? axis.window.start : bucket;
      return horizons.every(
        (h) =>
          h !== undefined && this.atOrPast(parseInstant(from), toLocal(h, this.context.timezone)),
      );
    };
    const empty = (i: number) => hidden.every((s) => s.values[i] === null);
    let first = 0;
    while (first < axis.buckets.length && (partialAt.has(first) || past(first)) && empty(first)) {
      first++;
    }
    let last = axis.buckets.length;
    while (last > first && (partialAt.has(last - 1) || past(last - 1)) && empty(last - 1)) last--;
    const { startAt, endAt, ...window } = axis.window;
    const start = first > 0 && first < last ? axis.buckets[first] : undefined;
    const end =
      first === last
        ? (start ?? window.start)
        : last < axis.buckets.length
          ? axis.buckets[last]
          : undefined;
    return {
      axis: {
        ...axis,
        buckets: axis.buckets.slice(first, last),
        window: {
          ...window,
          ...(start !== undefined ? { start } : startAt !== undefined ? { startAt } : {}),
          ...(end !== undefined ? { end } : endAt !== undefined ? { endAt } : {}),
        },
      },
      series: hidden.map((s) => ({ ...s, values: s.values.slice(first, last) })),
      hidden: [...partialAt].filter((i) => i >= first && i < last).map((i) => i - first),
    };
  }

  keys(expressions: (MeasureExpression | undefined)[], set: number): Key[][] {
    const seen = new Map<string, Key[]>();
    for (const id of new Set(expressions.flatMap((e) => (e ? refs(e) : [])))) {
      for (const keys of this.queries.get(id)?.keys.get(set) ?? []) {
        seen.set(JSON.stringify(keys), keys);
      }
    }
    const numeric = this.numeric(expressions);
    return [...seen.values()].sort((a, b) => compareKeys(a, b, this.compareText, numeric));
  }

  /** By dimension of the expressions' first query: whether it holds numbers (IndexedQuery.numeric). */
  numeric(expressions: (MeasureExpression | undefined)[]): boolean[] {
    const id = expressions.flatMap((e) => (e ? refs(e) : []))[0];
    return (id === undefined ? undefined : this.queries.get(id)?.numeric) ?? [];
  }

  timeAxis(expressions: (MeasureExpression | undefined)[], grain: ResolvedGrain): TimeAxis {
    const query = expressions[0] && this.queries.get(refs(expressions[0])[0] ?? "")?.query;
    const { timezone } = this.context;
    const bounds = query && windowAt(query, this.context, pageHorizon(this.context));
    const window = span(bounds, timezone);
    if (window !== undefined) {
      return {
        kind: "time",
        grain: grain.unit,
        buckets: timeBuckets(window.start, window.end, grain),
        window,
      };
    }
    const observed = this.keys(expressions, 0)
      .map((keys) => keys[0])
      .filter((k): k is string => typeof k === "string");
    const last = [this.context.asOf, ...observed].sort().at(-1) ?? this.context.asOf;
    const endWall = bounds?.end?.endsWith("Z") ? wallAt(bounds.end, timezone) : undefined;
    const end =
      endWall === undefined || bounds?.end === undefined
        ? (bounds?.end ?? nextDay(last))
        : dayEnding(bounds.end, timezone);
    const start = observed[0] ?? end;
    const buckets = timeBuckets(start, end, grain);
    return {
      kind: "time",
      grain: grain.unit,
      buckets,
      window: {
        start: buckets[0] ?? start,
        end,
        ...(endWall !== undefined && bounds?.end !== undefined && !atMidnight(bounds.end, timezone)
          ? { endAt: endWall }
          : {}),
      },
    };
  }

  splitSeries(
    metric: string,
    expression: MeasureExpression | undefined,
    positions: Key[],
    totalsSet: number,
    dims: number,
    parts = false,
  ): Series[] {
    const splitAt = dims - 1;
    const values = this.keys([expression], 0).map((keys) => keys[splitAt] ?? null);
    const unique = [...new Map(values.map((v) => [JSON.stringify(v), v])).values()];
    const total = (v: Key): Value => {
      const keys: Key[] = Array.from({ length: dims }, () => null);
      keys[splitAt] = v;
      return this.evaluate(expression, totalsSet, keys);
    };
    const ordered = unique
      .map((value) => ({ value, total: total(value) }))
      .sort(
        (a, b) =>
          compareValues(a.total, b.total, "desc") ||
          compareKey(a.value, b.value, this.compareText, this.numeric([expression])[splitAt]),
      );
    const used = new Set<string>();
    return ordered.map(({ value }) => {
      const label = value === null ? "(empty)" : String(value);
      let key = `${metric}:${label}`;
      for (let n = 2; used.has(key); n++) key = `${metric}:${label}~${n}`;
      used.add(key);
      return {
        key,
        metric,
        label,
        splitValue: value,
        values: positions.map((p) =>
          this.evaluate(expression, 0, dims === 2 ? [p, value] : [value], parts),
        ),
      };
    });
  }

  tagGroups(
    block: Block & { type: "line" | "area" | "bar" },
    plan: BlockPlan,
    series: Series[],
  ): Series[] {
    const groups = block.groups;
    const labelOf = (v: Key) => (v === null ? "(empty)" : String(v));
    const domain =
      plan.domain === undefined
        ? undefined
        : this.keys(Object.values(plan.domain), 0).map((keys) => keys[0] ?? null);
    series = splitOrder(block.split_order, series);
    if (groups === undefined) return series;
    const nameOf = (s: Series) => (block.split === undefined ? s.metric : s.label);
    const claimed: Key[] = [];
    const owner = new Map<Series, { index: number; step: number }>();
    groups.forEach((g, index) => {
      g.series.forEach((member, step) => {
        const name = String(member);
        const candidates = series.filter((s) => nameOf(s) === name && !owner.has(s));
        const values = domain?.filter((v) => labelOf(v) === name && !claimed.includes(v));
        const value = values?.includes(null) ? null : values?.[0];
        if (value !== undefined) claimed.push(value);
        if (value === null && values?.includes(name)) {
          this.groupWarning(
            plan,
            index,
            step,
            `group "${g.label}" names "(empty)", which matches both empty values and the text "(empty)" in "${block.split}"; the group takes the empty values`,
            `rename the text "(empty)" in the data, or list the series it names in no group`,
          );
        }
        const match =
          domain === undefined
            ? (candidates.find((s) => s.splitValue === null) ?? candidates[0])
            : candidates.find((s) => s.splitValue === value);
        if (match !== undefined) {
          owner.set(match, { index, step });
          return;
        }
        if (block.split === undefined || value !== undefined) return;
        this.groupWarning(
          plan,
          index,
          step,
          `group "${g.label}" names "${name}", which "${block.split}" has no rows for`,
          `check the spelling against the values of "${block.split}"; the group keeps this series' colour step`,
        );
      });
    });
    const free = domain?.filter((v) => !claimed.includes(v)) ?? [];
    return series.map((s) => {
      const group = owner.get(s);
      if (group !== undefined) return { ...s, group };
      const rank = s.splitValue === undefined ? -1 : free.indexOf(s.splitValue);
      return rank < 0 ? s : { ...s, colorRank: rank };
    });
  }

  groupWarning(plan: BlockPlan, index: number, step: number, message: string, help: string): void {
    if (this.diagnostics.some((d) => d.code === "HM2027" && d.message === message)) return;
    const file = this.project.dashboards.get(this.plan.dashboard);
    const pointer = `${plan.pointer}/groups/${index}/series/${step}`;
    this.diagnostics.push({
      code: "HM2027",
      severity: "warning",
      message,
      ...(file ? { file: file.file, pointer, ...file.document.locationOf(pointer) } : {}),
      help,
      docs: docsCommand("HM2027"),
    });
  }

  metricSeries(
    names: string[],
    measures: Record<string, MeasureExpression>,
    positions: Key[],
  ): Series[] {
    return names.map((name) => ({
      key: name,
      metric: name,
      label: this.metric(name)?.label ?? name,
      values: positions.map((p) => this.evaluate(measures[name], 0, [p])),
    }));
  }

  stacked(
    stack: boolean | "percent" | undefined,
    series: Series[],
    total: ((i: number) => Value) | undefined,
    plan: BlockPlan,
    signed: Series[] = series,
  ): { series: Series[]; extra: StackTotals } {
    if (!stack) return { series, extra: {} };
    const n = series[0]?.values.length ?? 0;
    const totals = Array.from({ length: n }, (_, i): Value => {
      const values = series.map((s) => s.values[i] ?? null).filter((v) => v !== null);
      return total ? total(i) : values.length === 0 ? null : values.reduce((a, b) => a + b, 0);
    });
    const noise = totals.map((sum, i) =>
      floatSumNoise(
        sum,
        series.map((s) => s.values[i] ?? null),
      ),
    );
    if (stack === "percent") {
      const negative = signed.find((s) => s.values.some((v) => v !== null && v < 0));
      if (negative) this.negativeShare(plan, `${plan.pointer}/stack`, negative.label);
    }
    const unshared = this.fallbackShares(
      plan,
      series.map((s) => s.metric),
    );
    if (unshared && stack !== "percent") return { series, extra: { totals } };
    return {
      series: series.map((s) => ({
        ...s,
        share: s.values.map((v, i) => (unshared || noise[i] ? null : divide(v, totals[i] ?? null))),
      })),
      extra: {
        totals,
        ...(stack === "percent" ? { percent: true as const } : {}),
        ...(unshared ? { unshared: true as const } : {}),
      },
    };
  }

  fallbackShares(plan: BlockPlan, metrics: string[]): boolean {
    const metric = [...new Set(metrics)].find((m) => {
      const empty = this.noRowsValue(plan.measures[m]);
      return empty !== undefined && empty !== 0;
    });
    if (metric === undefined) return false;
    const empty = this.noRowsValue(plan.measures[metric]);
    const pointer = `${plan.pointer}/stack`;
    const message = `block "${plan.blockId}" shows no shares: the SQL of "${metric}" gives ${empty === null || empty === undefined ? "a value that could not be computed" : empty} over no rows, so a segment with no values to add shows it as if it were data`;
    if (this.diagnostics.some((d) => d.code === "HM4063" && d.message === message)) return true;
    const file = this.project.dashboards.get(this.plan.dashboard);
    this.diagnostics.push({
      code: "HM4063",
      severity: "note",
      message,
      ...(file ? { file: file.file, pointer, ...file.document.locationOf(pointer) } : {}),
      help: `the values and totals stay in the tooltips; to show shares, give the SQL of "${metric}" a value of 0 or NULL over no rows, or show it unstacked`,
      docs: docsCommand("HM4063"),
    });
    return true;
  }

  private noRowsValue(expression: MeasureExpression | undefined): Value | undefined {
    if (expression?.op !== "ref") return undefined;
    const indexed = this.queries.get(expression.queryId);
    const measure = indexed?.query.measures.find((m) => m.metric === expression.metric);
    if (indexed === undefined || measure?.combine.op !== "identity") return undefined;
    const id = measure.combine.component;
    return id in indexed.empty ? (indexed.empty[id] ?? null) : undefined;
  }

  cutTotals(
    stacked: { series: Series[]; extra: StackTotals },
    expressions: (MeasureExpression | undefined)[],
    buckets: string[],
    grain: ResolvedGrain,
    hidden: number[] = [],
  ): { series: Series[]; extra: StackTotals } {
    const { totals } = stacked.extra;
    if (totals === undefined) return stacked;
    const gone = new Set(hidden);
    const cut = expressions.reduce(
      (values, expression) => this.cut({ values }, expression, buckets, grain).values,
      totals.map((v, i) => (gone.has(i) ? null : v)),
    );
    return {
      series: stacked.series.map((s) =>
        s.share ? { ...s, share: s.share.map((v, i) => (cut[i] === null ? null : v)) } : s,
      ),
      extra: { ...stacked.extra, totals: cut },
    };
  }

  other(
    plan: BlockPlan,
    metric: string,
    rows: readonly Key[][],
    field = "other",
    expression = plan.measures[metric],
    set = 0,
  ): Value {
    this.folded.set(plan.blockId, (this.folded.get(plan.blockId) ?? new Set()).add(metric));
    this.unfolded.clear();
    const value = this.fold(expression, set, rows);
    if (this.unfolded.size === 0) return value;
    const pointer = `${plan.pointer}/${field}`;
    const message = `the Other row cannot be computed for "${metric}": its SQL gives a value over no rows, so Other needs the SQL over the folded rows, which could not run`;
    if (this.diagnostics.some((d) => d.code === "HM4063" && d.message === message)) return value;
    const file = this.project.dashboards.get(this.plan.dashboard);
    this.diagnostics.push({
      code: "HM4063",
      severity: "warning",
      message,
      ...(file ? { file: file.file, pointer, ...file.document.locationOf(pointer) } : {}),
      help: `remove "other", or give the SQL no fallback for an empty set (or 0) so "${metric}" adds up`,
      docs: docsCommand("HM4063"),
    });
    return value;
  }

  negativeShare(plan: BlockPlan, pointer: string, label: string): void {
    const message = `block "${plan.blockId}" shows shares of a total, but "${label}" has negative values, so the shares do not add up to 100%`;
    if (this.diagnostics.some((d) => d.code === "HM4061" && d.message === message)) return;
    const file = this.project.dashboards.get(this.plan.dashboard);
    this.diagnostics.push({
      code: "HM4061",
      severity: "warning",
      message,
      ...(file ? { file: file.file, pointer, ...file.document.locationOf(pointer) } : {}),
      help: "show the parts as stack: true or grouped bars, or filter the metric to values that cannot be negative",
      docs: docsCommand("HM4061"),
    });
  }

  private targetRows(planned: PlannedTarget): { date: string; keys: Key[]; value: number }[] {
    if ("inline" in planned.values) {
      return Object.entries(planned.values.inline).map(([date, value]) => ({
        date,
        keys: [],
        value,
      }));
    }
    const indexed = this.queries.get(planned.values.queryId);
    if (indexed === undefined) return [];
    const [sum, count] = indexed.query.measures[0]?.components ?? [];
    const at = indexed.components.get(sum?.id ?? "");
    const counted = indexed.components.get(count?.id ?? "");
    return (indexed.keys.get(0) ?? []).flatMap((keys) => {
      const row = indexed.rows.get(rowKey(0, keys));
      const value = row === undefined || at === undefined ? null : row[at];
      const present = row === undefined || counted === undefined ? 0 : row[counted];
      const [date, ...rest] = keys;
      return typeof date === "string" &&
        typeof value === "number" &&
        Number.isFinite(value) &&
        typeof present === "number" &&
        present > 0
        ? [{ date: date.slice(0, 10), keys: rest, value }]
        : [];
    });
  }

  /** A target's values by bucket start, over the rows whose dimensions equal select's keys. */
  private targetValues(planned: PlannedTarget, select: Record<string, Key>): Map<string, number> {
    const dims = "inline" in planned.values ? [] : planned.values.dimensions;
    const rows = this.targetRows(planned).filter((row) =>
      Object.entries(select).every(([column, key]) => {
        const i = dims.indexOf(column);
        return i < 0 || row.keys[i] === key;
      }),
    );
    return targetBuckets(rows, planned.grain);
  }

  /**
   * Why a target does not apply under this execution's filters (RFC 0001 section 7): a select
   * filter keeps some values in the metric's rows but not in the target's, or a segment is on in
   * the metric's rows that the target cannot follow.
   */
  private targetHidden(
    planned: PlannedTarget,
    expression: MeasureExpression | undefined,
  ): TargetHidden | undefined {
    const own =
      "queryId" in planned.values ? this.queries.get(planned.values.queryId)?.query : undefined;
    const { bindings } = this.context;
    for (const id of expression ? refs(expression) : []) {
      for (const p of this.queries.get(id)?.query.params ?? []) {
        if (p.kind === "select") {
          if (selectValues(p, bindings).length === 0) continue;
          if (!own?.params.some((t) => t.kind === "select" && t.id === p.id)) return "filter";
        } else if (p.kind === "segment") {
          const on = segmentValues(p, bindings).filter((n) => p.segments.some((s) => s.name === n));
          if (on.length === 0) continue;
          if (planned.segments !== undefined) {
            if (on.some((n) => !planned.segments?.includes(n))) return "segment";
            continue;
          }
          const bound = own?.params.find((t) => t.kind === "segment" && t.id === p.id);
          const follows = (n: string) =>
            bound?.kind === "segment" && bound.segments.some((s) => s.name === n);
          if (!on.every(follows)) return "segment";
        }
      }
    }
    return undefined;
  }

  /**
   * A target over a KPI's or category's window. A point-in-time target is read at the window's
   * end. A flow target covers the window's period: a to-date range's whole bucket, the window
   * itself for last N units, else the range as written. When the window ends before its period
   * does, pace is the target times the share of the period the window covers (elapsedShare), for
   * a metric that adds up over time only.
   */
  private windowTarget(
    planned: PlannedTarget,
    expression: MeasureExpression | undefined,
    select: Record<string, Key>,
  ): { value: Value; pace?: number; prorated: boolean } {
    const none = { value: null, prorated: false };
    const query = expression && this.queries.get(refs(expression)[0] ?? "")?.query;
    const bounds = this.bounds(expression);
    if (query === undefined || bounds === undefined || query.window.column === undefined) {
      return none;
    }
    const values = this.targetValues(planned, select);
    const local = (bound: string) =>
      bound.endsWith("Z")
        ? toLocal(parseInstant(bound), this.context.timezone)
        : parseInstant(bound);
    if (planned.kind === "point") {
      if (bounds.end === undefined) return none;
      return { value: pointTarget(values, planned, local(bounds.end)), prorated: false };
    }
    if (bounds.kind !== "bounded") return none;
    const param = query.params.find(
      (p): p is PlannedParam & { kind: "period" } =>
        p.kind === "period" && p.column === query.window.column,
    );
    const range = effectiveRange(query.window.range, param, this.context.bindings);
    const base =
      range === "all_time"
        ? undefined
        : resolveRange(
            range,
            "none",
            completeAsOf(
              range,
              this.context.asOf,
              pageHorizon(this.context),
              this.context.timezone,
            ),
            this.plan.anchors,
          );
    if (range === "all_time" || base?.kind !== "bounded") return none;
    const spec = typeof range === "string" ? NAMED[range] : range;
    const period =
      "to_date" in spec
        ? {
            start: base.start,
            end: bucketEnd(base.start, resolveGrain(spec.to_date, this.plan.anchors)),
          }
        : base;
    const full = flowTarget(values, planned, period.start, period.end);
    if (full.value === null) return full;
    const start = parseInstant(period.start);
    const stop = parseInstant(period.end);
    const end = local(bounds.end);
    if (end >= stop || planned.additive !== true) return full;
    return { ...full, pace: full.value * elapsedShare(start, end, start, stop) };
  }

  /**
   * A target at each bucket of a time axis. A flow target covers each bucket (flowTarget), with
   * pace in the buckets the measure's horizon or a clipped start makes partial when the metric adds
   * up over time. A point-in-time
   * target is read at each bucket's end, and at the horizon in the bucket it cuts.
   */
  private timeTarget(
    planned: PlannedTarget,
    expression: MeasureExpression | undefined,
    axis: TimeAxis,
    grain: ResolvedGrain,
    clip: string | undefined,
    select: Record<string, Key>,
  ): { target: SeriesTarget; prorated: boolean } {
    const values = this.targetValues(planned, select);
    const { buckets } = axis;
    const spans = this.spans(expression, buckets, grain, clip) ?? [];
    const horizon = this.seriesHorizon(expression);
    const at = horizon === undefined ? undefined : toLocal(horizon, this.context.timezone);
    let prorated = false;
    const cells = buckets.map((bucket, i) => {
      const end = bucketEnd(bucket, grain);
      if (planned.kind === "point") {
        const stop = parseInstant(end);
        const read = at !== undefined && at > parseInstant(bucket) && at < stop ? at : stop;
        return { value: pointTarget(values, planned, read), pace: null };
      }
      const flow = flowTarget(values, planned, bucket, end);
      prorated ||= flow.prorated;
      const span = spans[i];
      const partial = span && (span.from > span.start || span.to < span.end);
      return {
        value: flow.value,
        pace:
          !partial || flow.value === null || planned.additive !== true
            ? null
            : flow.value * elapsedShare(span.from, span.to, span.start, span.end),
      };
    });
    const pace = cells.map((c) => c.pace);
    return {
      target: {
        values: cells.map((c) => c.value),
        ...(pace.some((v) => v !== null) ? { pace } : {}),
      },
      prorated,
    };
  }

  /** A target at each category: the target over the window of the category's rows. */
  private categoryTarget(
    planned: PlannedTarget,
    expression: MeasureExpression | undefined,
    column: string,
    categories: Key[],
    select: Record<string, Key>,
  ): { target: SeriesTarget; prorated: boolean } {
    const cells = categories.map((c) =>
      this.windowTarget(planned, expression, { ...select, [column]: c }),
    );
    const pace = cells.map((c) => c.pace ?? null);
    return {
      target: {
        values: cells.map((c) => c.value),
        ...(pace.some((v) => v !== null) ? { pace } : {}),
      },
      prorated: cells.some((c) => c.prorated),
    };
  }

  /**
   * A chart's target (BlockTarget): on the metric's series when the block doesn't split, on each
   * split series when the target's table has the split column, and over every split value on the
   * block when it splits; over the window when a category chart's target has no by column.
   */
  chartTarget(
    block: Block & { type: "line" | "area" | "bar" },
    plan: BlockPlan,
    series: Series[],
    axis: TimeAxis | CategoryAxis,
    grain: ResolvedGrain | undefined,
    actual: {
      total?: (metric: string, i: number) => Value;
      window?: (metric: string) => Value;
    } = {},
  ): { series: Series[]; target?: BlockTarget } {
    const [entry] = Object.entries(plan.targets ?? {});
    if (entry === undefined) return { series };
    const [metric, planned] = entry;
    const expression = plan.measures[metric];
    const head: BlockTarget = { id: planned.id, label: planned.label, metric };
    const finer =
      axis.kind === "time" &&
      grain !== undefined &&
      planned.kind === "flow" &&
      planned.prorate === "none" &&
      GRAIN_RANK[grain.unit] < GRAIN_RANK[planned.grain.unit];
    const hidden = this.targetHidden(planned, expression) ?? (finer ? "grain" : undefined);
    if (hidden !== undefined) return { series, target: { ...head, hidden } };
    const dims = "inline" in planned.values ? [] : planned.values.dimensions;
    const by = axis.kind === "category" ? axis.column : undefined;
    const positional = by === undefined || dims.includes(by);
    const clip = axis.kind === "time" && block.edges === "clip" ? axis.window.start : undefined;
    let prorated = false;
    const cells: Value[] = [];
    const attained = (target: SeriesTarget, value: (i: number) => Value): SeriesTarget => ({
      ...target,
      attainment: target.values.map((t, i) => attainment(value(i), target.pace?.[i] ?? t)),
      actual: target.values.map((_, i) => value(i)),
    });
    const at = (select: Record<string, Key>): SeriesTarget => {
      const found =
        axis.kind === "time" && grain !== undefined
          ? this.timeTarget(planned, expression, axis, grain, clip, select)
          : this.categoryTarget(
              planned,
              expression,
              by ?? "",
              axis.kind === "category" ? axis.categories : [],
              select,
            );
      prorated ||= found.prorated;
      cells.push(...found.target.values);
      return found.target;
    };
    const split = block.split;
    const own = split === undefined || dims.includes(split);
    const targeted = series.map((s) => {
      if (!positional || !own || s.metric !== metric) return s;
      const found = at(split === undefined ? {} : { [split]: s.splitValue ?? null });
      return { ...s, target: attained(found, (i) => s.values[i] ?? null) };
    });
    const target: BlockTarget = { ...head };
    if (positional && split !== undefined) {
      const total = attained(at({}), (i) =>
        series.some((s) => s.metric === metric && s.values[i] !== null)
          ? (actual.total?.(metric, i) ?? null)
          : null,
      );
      target.values = total.values;
      if (total.pace) target.pace = total.pace;
      if (total.attainment) target.attainment = total.attainment;
      if (total.actual) target.actual = total.actual;
    }
    if (!positional) {
      const window = this.windowTarget(planned, expression, {});
      prorated ||= window.prorated;
      cells.push(window.value);
      target.window = {
        value: window.value,
        ...(window.pace === undefined ? {} : { pace: window.pace }),
        attainment: attainment(actual.window?.(metric) ?? null, window.pace ?? window.value),
        actual: actual.window?.(metric) ?? null,
      };
    }
    this.targetNotes(plan, planned, metric, prorated, cells, axis.kind === "time");
    return { series: targeted, target };
  }

  kpiTarget(plan: BlockPlan, name: string, value: Value): KpiTarget | undefined {
    const planned = plan.targets?.[name];
    if (planned === undefined) return undefined;
    const expression = plan.measures[name];
    const head = { id: planned.id, label: planned.label };
    const hidden = this.targetHidden(planned, expression);
    if (hidden !== undefined) return { ...head, value: null, attainment: null, hidden };
    const found = this.windowTarget(planned, expression, {});
    this.targetNotes(plan, planned, name, found.prorated, [found.value], false);
    return {
      ...head,
      value: found.value,
      ...(found.pace === undefined ? {} : { pace: found.pace }),
      attainment: attainment(value, found.pace ?? found.value),
    };
  }

  /** HM4020 when a target misses some of what a block reads, HM4022 when it was split by days. */
  private targetNotes(
    plan: BlockPlan,
    planned: PlannedTarget,
    metric: string,
    prorated: boolean,
    cells: Value[],
    buckets: boolean,
  ): void {
    const file = this.project.dashboards.get(this.plan.dashboard);
    const pointer = `${plan.pointer}/target`;
    const push = (code: "HM4020" | "HM4022", message: string, help: string) => {
      if (this.diagnostics.some((d) => d.code === code && d.message === message)) return;
      this.diagnostics.push({
        code,
        severity: code === "HM4020" ? "warning" : "note",
        message,
        ...(file ? { file: file.file, pointer, ...file.document.locationOf(pointer) } : {}),
        help,
        docs: docsCommand(code),
      });
    };
    const owner = `target "${planned.id}" of "${metric}"`;
    const missing = cells.filter((v) => v === null).length;
    if (missing > 0) {
      const what = buckets ? "buckets" : "window";
      push(
        "HM4020",
        `block "${plan.blockId}" shows ${owner}, which covers ${missing === cells.length ? "none" : "only part"} of its ${what}; it shows no target where the target does not cover`,
        planned.kind === "point"
          ? "a point-in-time target has values only from its first value's period end through its last one's; add values, or pick a range they cover"
          : "add target values for the periods the block reads, or pick a range the target covers",
      );
    }
    if (prorated) {
      const note = proratedTargetNote(plan.blockId, planned.id, metric, planned.grain.unit);
      push("HM4022", note.message, note.help);
    }
  }

  /** A metric's value over a block's one-row reading, and its change against the previous one. */
  comparison(
    name: string,
    plan: Pick<BlockPlan, "measures" | "previous">,
  ): { value: Value; empty?: EmptyWindow; previous?: TextValue & { previousValue: Value } } {
    const empty = this.empty(plan.measures[name]);
    const value = empty ? null : this.evaluate(plan.measures[name], 0, []);
    const expression = plan.previous?.[name];
    if (expression === undefined || this.bounds(expression) === undefined) {
      return { value, ...(empty ? { empty } : {}) };
    }
    const previousValue = this.empty(expression) ? null : this.evaluate(expression, 0, []);
    const change = value === null || previousValue === null ? null : value - previousValue;
    const points = this.metric(name)?.format.type === "percent";
    return {
      value,
      ...(empty ? { empty } : {}),
      previous: {
        value,
        previousValue,
        change,
        changePct: points
          ? change
          : change === null || previousValue === null || previousValue === 0
            ? null
            : change / Math.abs(previousValue),
        changeKind: points ? "points" : "relative",
      },
    };
  }

  /**
   * HM5054 for a plain number in a text block that equals, at the precision written, the value or
   * previous value of a metric a KPI or text block on the page shows.
   */
  literalNumbers(specs: readonly PlacedBlock[], blocks: readonly BlockData[]): void {
    const shown = blocks.flatMap((b): { metric: string; value: Value }[] =>
      b.type === "kpi"
        ? [
            { metric: b.metric, value: b.value },
            { metric: b.metric, value: b.previousValue ?? null },
          ]
        : b.type === "text"
          ? textReferences(b.markdown).flatMap(({ name, field = "value" }) => {
              const v = name === undefined ? undefined : b.values[name];
              if (name === undefined || v === undefined) return [];
              if (field === "value") return [{ metric: name, value: v.value }];
              if (field === "previous") return [{ metric: name, value: v.previousValue ?? null }];
              return [];
            })
          : [],
    );
    const file = this.project.dashboards.get(this.plan.dashboard);
    for (const { block, pointer: at } of specs) {
      if (block.type !== "text") continue;
      for (const part of proseText(block.markdown, () => "")) {
        for (const literal of plainNumbers(part)) {
          const same = shown.find(
            (s) =>
              s.value !== null &&
              this.metric(s.metric)?.format.type !== "percent" &&
              Math.round(s.value / literal.step) === Math.round(literal.value / literal.step),
          );
          if (same === undefined) continue;
          const pointer = `${at}/markdown`;
          this.diagnostics.push({
            code: "HM5054",
            severity: "warning",
            message: `"${literal.text.trim()}" is typed into the text and equals ${same.metric} on this page, so it will not follow the data or the filters`,
            ...(file ? { file: file.file, pointer, ...file.document.locationOf(pointer) } : {}),
            help: `insert the value with {{${same.metric}}}, or {{${same.metric}.previous}} for the previous period`,
            docs: docsCommand("HM5054"),
          });
        }
      }
    }
  }

  textFits(data: DashboardData, split: ReadonlySet<string>, groups: readonly GroupLayout[]): void {
    const file = this.project.dashboards.get(this.plan.dashboard);
    const theme = DEFAULT_THEME;
    const tier = fitTier(hasNav(this.project));
    const blocks = data.blocks;
    for (const fit of textFits(data, split, groups, theme, tier.layout)) {
      const at = this.plan.blocks.find((b) => b.blockId === blocks[fit.index]?.id);
      if (at === undefined) continue;
      const pointer = `${at.pointer}/markdown`;
      this.diagnostics.push({
        code: "HM5051",
        severity: "warning",
        message: `this text card is about ${Math.round(fit.height)} px tall at ${tier.at}, taller than the ${Math.round(fit.tallest)} px cards in its row, so it stretches the row`,
        ...(file ? { file: file.file, pointer, ...file.document.locationOf(pointer) } : {}),
        help: `shorten it, widen it (span ${blocks[fit.index]?.span} now), or move it to its own row with span: 12`,
        docs: docsCommand("HM5051"),
      });
    }
  }

  /** The values {{metric}} references draw, from a text block's or a title's readings. */
  referenceValues(plan: Pick<BlockPlan, "measures" | "previous">): Record<string, TextValue> {
    const values: Record<string, TextValue> = {};
    for (const name of Object.keys(plan.measures)) {
      const { value, previous } = this.comparison(name, plan);
      values[name] = previous ?? { value };
    }
    return values;
  }

  text(block: Block & { type: "text" }, plan: BlockPlan, common: Common): TextData {
    return {
      ...common,
      type: "text",
      markdown: block.markdown,
      style: block.style ?? "note",
      values: this.referenceValues(plan),
    };
  }

  kpi(block: Block & { type: "kpi" }, plan: BlockPlan, common: Common): KpiData {
    const name = block.metric;
    const compare = block.compare ?? this.plan.period.compare;
    const { value: current, empty, previous } = this.comparison(name, plan);
    const data: KpiData = {
      ...common,
      type: "kpi",
      metric: name,
      value: current,
      ...(empty ? { empty } : {}),
      compare,
    };
    const bounds = this.bounds(plan.measures[name]);
    const currentSpan = span(bounds, this.context.timezone);
    if (currentSpan) data.current = currentSpan;
    else if (bounds?.kind === "unbounded") {
      const throughAt = throughOf(bounds.end, this.context.timezone)?.throughAt;
      if (throughAt !== undefined) data.throughAt = throughAt;
    }
    const previousExpression = plan.previous?.[name];
    if (previous && previousExpression) {
      const previousSpan = span(this.bounds(previousExpression), this.context.timezone);
      if (previousSpan) data.previous = previousSpan;
      data.previousValue = previous.previousValue;
      data.change = previous.change ?? null;
      data.changePct = previous.changePct ?? null;
      data.changeKind = previous.changeKind ?? "relative";
    }
    const sparkline = plan.sparkline?.[name];
    if (sparkline) {
      const axis = this.timeAxis([sparkline], { unit: "month" });
      data.sparkline = this.cut(
        {
          grain: "month",
          buckets: axis.buckets,
          values: axis.buckets.map((b) => this.evaluate(sparkline, 0, [b])),
        },
        sparkline,
        axis.buckets,
        { unit: "month" },
      );
    }
    const target = this.kpiTarget(plan, name, current);
    if (target) data.target = target;
    return data;
  }

  line(block: Block & { type: "line" | "area" }, plan: BlockPlan, common: Common): LineData {
    const clip = (axis: TimeAxis) => (block.edges === "clip" ? axis.window.start : undefined);
    const expressions = block.metrics.map((m) => plan.measures[m]);
    const axis = this.timeAxis(
      expressions,
      plan.grain ?? resolveGrain(block.grain, this.plan.anchors),
    );
    const [first = ""] = block.metrics;
    const stack = block.type === "area" ? block.stack : undefined;
    const grain = plan.grain ?? resolveGrain(block.grain, this.plan.anchors);
    const series = this.tagGroups(
      block,
      plan,
      block.split === undefined
        ? this.metricSeries(block.metrics, plan.measures, axis.buckets)
        : this.splitSeries(
            first,
            plan.measures[first],
            axis.buckets,
            stack || block.target !== undefined ? 2 : 1,
            2,
            Boolean(stack),
          ),
    ).map((one) => this.cut(one, plan.measures[one.metric], axis.buckets, grain, clip(axis)));
    const shown = this.incomplete(block, plan, axis, series);
    const targeted = this.chartTarget(block, plan, shown.series, shown.axis, grain, {
      total: (metric, i) =>
        this.evaluate(plan.measures[metric], 1, [shown.axis.buckets[i] ?? null, null]),
    });
    const stacked = this.cutTotals(
      this.stacked(
        stack,
        targeted.series,
        block.split === undefined
          ? undefined
          : (i) => this.evaluate(plan.measures[first], 1, [shown.axis.buckets[i] ?? null, null]),
        plan,
      ),
      expressions,
      shown.axis.buckets,
      grain,
      shown.hidden,
    );
    return {
      ...common,
      type: block.type,
      ...(block.type === "area" ? { stack: Boolean(stack) } : {}),
      axis: shown.axis,
      series: groupOrder(stacked.series),
      ...groupLabels(block),
      ...stacked.extra,
      ...(targeted.target ? { target: targeted.target } : {}),
    };
  }

  bar(block: Block & { type: "bar" }, plan: BlockPlan, common: Common): BarData {
    const clip = (axis: TimeAxis) => (block.edges === "clip" ? axis.window.start : undefined);
    const expressions = block.metrics.map((m) => plan.measures[m]);
    const [first = ""] = block.metrics;
    const split = block.split !== undefined;
    const base = {
      ...common,
      type: "bar" as const,
      orientation: block.orientation ?? "vertical",
      stack: Boolean(block.stack),
      ...groupLabels(block),
    };
    const stacked = (series: Series[], positions: Key[]) =>
      this.stacked(
        block.stack,
        this.tagGroups(block, plan, series),
        split
          ? (i) => this.evaluate(plan.measures[first], 1, [positions[i] ?? null, null])
          : undefined,
        plan,
      );
    if (block.grain !== undefined) {
      const axis = this.timeAxis(
        expressions,
        plan.grain ?? resolveGrain(block.grain, this.plan.anchors),
      );
      const grain = plan.grain ?? resolveGrain(block.grain, this.plan.anchors);
      const shown = this.incomplete(
        block,
        plan,
        axis,
        (split
          ? this.splitSeries(first, plan.measures[first], axis.buckets, 2, 2, Boolean(block.stack))
          : this.metricSeries(block.metrics, plan.measures, axis.buckets)
        ).map((one) => this.cut(one, plan.measures[one.metric], axis.buckets, grain, clip(axis))),
      );
      const targeted = this.chartTarget(block, plan, shown.series, shown.axis, grain, {
        total: (metric, i) =>
          this.evaluate(plan.measures[metric], 1, [shown.axis.buckets[i] ?? null, null]),
      });
      const { series, extra } = this.cutTotals(
        stacked(targeted.series, shown.axis.buckets),
        expressions,
        shown.axis.buckets,
        grain,
        shown.hidden,
      );
      return {
        ...base,
        axis: shown.axis,
        series: groupOrder(series),
        ...extra,
        ...(targeted.target ? { target: targeted.target } : {}),
      };
    }
    if (block.by === undefined) {
      const parts = this.splitSeries(first, plan.measures[first], [null], 0, 1, true);
      const rest = parts.slice(PIE_DEFAULT_LIMIT);
      const shown = groupOrder(this.tagGroups(block, plan, parts.slice(0, PIE_DEFAULT_LIMIT)));
      if (rest.length > 0) {
        shown.push({
          key: `${first}~other`,
          metric: first,
          label: `Other (${rest.length} more)`,
          values: [
            this.other(
              plan,
              first,
              rest.map((s) => [s.splitValue ?? null]),
              "split",
            ),
          ],
        });
      }
      const whole = this.stacked(
        "percent",
        shown,
        () => this.evaluate(plan.measures[first], 1, [null]),
        plan,
        parts,
      );
      if (whole.series.length === 0) this.fallbackShares(plan, [first]);
      return {
        ...base,
        orientation: "horizontal",
        stack: true,
        axis: { kind: "whole", column: block.split ?? "" },
        series: whole.series,
        ...whole.extra,
        totals: whole.extra.totals?.length
          ? whole.extra.totals
          : [this.evaluate(plan.measures[first], 1, [null])],
        percent: true,
        ...(rest.length > 0 ? { otherParts: rest.length } : {}),
        reads: this.reads([first], plan.measures),
      };
    }
    const column = block.by;
    const all = this.keys(expressions, 0).map((keys) => keys[0] ?? null);
    const categories = [...new Map(all.map((v) => [JSON.stringify(v), v])).values()];
    const sort = block.sort ?? { by: first, order: "desc" as const };
    const value = (c: Key): Value =>
      split
        ? this.evaluate(plan.measures[sort.by], 1, [c, null])
        : this.evaluate(plan.measures[sort.by], 0, [c]);
    const numeric = this.numeric(expressions)[0];
    const sorted =
      sort.by === column || plan.measures[sort.by] === undefined
        ? categories.sort((a, b) => compareKeyOrdered(a, b, sort.order, this.compareText, numeric))
        : categories
            .map((c) => ({ c, v: value(c) }))
            .sort(
              (a, b) =>
                compareValues(a.v, b.v, sort.order) ||
                compareKey(a.c, b.c, this.compareText, numeric),
            )
            .map(({ c }) => c);
    const shown = block.limit === undefined ? sorted : sorted.slice(0, block.limit);
    this.hidden.set(plan.blockId, sorted.slice(shown.length));
    const axis: CategoryAxis = { kind: "category", column, categories: shown };
    const targeted = this.chartTarget(
      block,
      plan,
      split
        ? this.splitSeries(first, plan.measures[first], shown, 2, 2, Boolean(block.stack))
        : this.metricSeries(block.metrics, plan.measures, shown),
      axis,
      undefined,
      {
        total: (metric, i) => this.evaluate(plan.measures[metric], 1, [shown[i] ?? null, null]),
        window: (metric) =>
          this.evaluate(plan.measures[metric], split ? 3 : 1, split ? [null, null] : [null]),
      },
    );
    const { series, extra } = stacked(targeted.series, shown);
    const omitted = sorted.length - shown.length;
    return {
      ...base,
      axis,
      series: groupOrder(series),
      ...extra,
      ...(omitted > 0 ? { omittedCategories: omitted } : {}),
      ...(targeted.target ? { target: targeted.target } : {}),
      reads: this.reads(split ? [first] : block.metrics, plan.measures),
    };
  }

  /**
   * A faceted chart's panels: the facet values largest first by the first metric over the window,
   * at most FACET_PANELS, the rest folded into one Other panel recomputed from their rows when every
   * metric can be, else left out and counted. Each panel repeats the block's series at the block's
   * positions from the facet reading, whose grouping sets are the block's with the facet appended.
   */
  facet(
    block: Block & { type: "line" | "area" | "bar" },
    plan: BlockPlan,
    data: LineData | BarData,
  ): Facet | undefined {
    const reading = plan.facet;
    if (reading === undefined || data.axis.kind === "whole") return undefined;
    const measures = reading.measures;
    const [first = ""] = block.metrics;
    const query = this.queries.get(
      refs(measures[first] ?? { op: "ref", queryId: "", metric: "" })[0] ?? "",
    )?.query;
    if (query === undefined) return undefined;
    const dims = query.dimensions.length - 1;
    const alone = query.groupingSets.length - 1;
    const blank = (): Key[] => Array.from({ length: dims }, () => null);
    const expressions = block.metrics.map((m) => measures[m]);
    const found = this.keys(expressions, alone).map((keys) => keys[dims] ?? null);
    const drawn = new Set(
      (data.axis.kind === "time" ? data.axis.buckets : data.axis.categories).map((p) =>
        JSON.stringify(p),
      ),
    );
    const rowsAll = this.keys([measures[first]], 0);
    const detail = rowsAll.filter((k) => drawn.has(JSON.stringify(k[0] ?? null)));
    const hides = data.axis.kind === "time" && (block.incomplete ?? "mark") === "hide";
    const shown = data.axis.kind === "time" ? data.axis.buckets : [];
    const [start] = shown;
    const last = shown.at(-1);
    const bounds = span(this.bounds(measures[first]), this.context.timezone);
    const unit =
      plan.grain ?? (block.grain ? resolveGrain(block.grain, this.plan.anchors) : undefined);
    const window =
      hides && start !== undefined && last !== undefined && unit !== undefined
        ? {
            start: bounds !== undefined && bounds.start > start ? bounds.start : start,
            end:
              bounds !== undefined && bounds.end < bucketEnd(last, unit)
                ? bounds.end
                : bucketEnd(last, unit),
          }
        : undefined;
    const narrowed = hides || detail.length < rowsAll.length;
    const over = (value: Key): Value => {
      if (!narrowed) return this.evaluate(measures[first], alone, [...blank(), value]);
      const id = JSON.stringify(value);
      const rows = detail.filter((k) => JSON.stringify(k[dims] ?? null) === id);
      if (rows.length === 0) return null;
      const before = this.pending;
      const exact = this.fold(measures[first], 0, rows, window === undefined ? {} : { window });
      return this.queried || this.pending === before ? exact : this.fold(measures[first], 0, rows);
    };
    const values = [...new Map(found.map((v) => [JSON.stringify(v), v])).values()]
      .map((value) => ({ value, total: over(value) }))
      .sort(
        (x, y) =>
          compareValues(x.total, y.total, "desc") ||
          compareKey(x.value, y.value, this.compareText, this.numeric(expressions)[dims]),
      )
      .map(({ value }) => value);
    const leaves = (e: MeasureExpression | undefined) => (e === undefined ? [] : expressionRefs(e));
    const foldable = expressions.every((e) =>
      leaves(e).every(({ queryId, metric }) =>
        (
          this.queries.get(queryId)?.query.measures.find((m) => m.metric === metric)?.components ??
          []
        ).every((c) => c.reaggregate !== "none"),
      ),
    );
    const cut = values.length > FACET_PANELS ? FACET_PANELS - 1 : values.length;
    const rest = values.slice(cut);
    const groups: Key[][] = [
      ...values.slice(0, cut).map((v) => [v]),
      ...(rest.length > 0 && foldable ? [rest] : []),
    ];
    const positions: Key[] = data.axis.kind === "time" ? data.axis.buckets : data.axis.categories;
    const time = data.axis.kind === "time" ? data.axis : undefined;
    const grain = unit;
    const clip = time && block.edges === "clip" ? time.window.start : undefined;
    const split = block.split !== undefined;
    const stack = block.type === "line" ? undefined : block.stack;
    const parts = split && Boolean(stack);
    const mode = block.incomplete ?? "mark";
    const panels = groups.map((group): FacetPanel => {
      const folded = group.length > 1;
      const at = (metric: string, set: number, keys: Key[], whole = false): Value => {
        const expression = measures[metric];
        return folded
          ? this.other(
              plan,
              metric,
              group.map((v) => [...keys, v]),
              "facet",
              expression,
              set,
            )
          : this.evaluate(expression, set, [...keys, group[0] ?? null], whole ? false : parts);
      };
      const hidden = new Set<number>();
      const series = data.series.map((s): Series => {
        const { partial: _, share: __, target: ___, ...rest } = s;
        const values = positions.map((p) =>
          at(s.metric, 0, split ? [p, s.splitValue ?? null] : [p]),
        );
        if (time === undefined || grain === undefined) return { ...rest, values };
        const marked = this.cut({ ...rest, values }, measures[s.metric], time.buckets, grain, clip);
        if (mode === "mark") return marked;
        const { partial, ...plain } = marked;
        if (mode === "show") return plain;
        const gone = new Set((partial ?? []).map((p) => p.index));
        for (const i of gone) hidden.add(i);
        return { ...plain, values: plain.values.map((v, i) => (gone.has(i) ? null : v)) };
      });
      const stacked = this.stacked(
        data.percent ? "percent" : stack,
        series,
        split ? (i) => at(first, 1, [positions[i] ?? null, null], true) : undefined,
        plan,
      );
      const shown =
        time === undefined || grain === undefined
          ? stacked
          : this.cutTotals(stacked, expressions, time.buckets, grain, [...hidden]);
      return {
        ...(folded
          ? { label: `Other (${group.length} more)`, other: group.length }
          : { key: group[0] ?? null, label: group[0] === null ? "(empty)" : String(group[0]) }),
        series: shown.series,
        ...(shown.extra.totals === undefined ? {} : { totals: shown.extra.totals }),
      };
    });
    return {
      column: reading.column,
      panels,
      ...(rest.length > 0 && !foldable ? { omitted: rest.length } : {}),
    };
  }

  series<T extends LineData | BarData>(
    block: Block & { type: "line" | "area" | "bar" },
    plan: BlockPlan,
    build: (block: Block & { type: "line" | "area" | "bar" }, plan: BlockPlan) => T,
  ): T {
    const built = build(block, plan);
    const facet = this.facet(block, plan, built);
    const notes = block.annotations?.map(({ date, from, to, label, description }) => ({
      label,
      ...(description === undefined ? {} : { description }),
      from: (date ?? from) as string,
      to: (date ?? to) as string,
    }));
    const data = {
      ...built,
      ...(facet === undefined ? {} : { facet }),
      ...(notes === undefined || built.axis.kind !== "time" ? {} : { annotations: notes }),
    };
    const variants = (plan.grains ?? []).map((g) => {
      const { axis, series, totals, target } = build(
        { ...block, grain: g.grain },
        { ...plan, grain: g.grain, measures: g.measures },
      );
      return { grain: g.grain, axis: axis as TimeAxis, series, totals, target };
    });
    const axes =
      variants.length > 0
        ? variants.map((v) => v.axis)
        : data.axis.kind === "time"
          ? [data.axis]
          : [];
    for (const axis of axes) {
      if (axis.buckets.length <= MAX_POINTS) continue;
      const file = this.project.dashboards.get(this.plan.dashboard);
      const pointer = `${plan.pointer}/${plan.grains === undefined ? "grain" : "grains"}`;
      this.diagnostics.push({
        code: "HM5001",
        severity: "warning",
        message: `block "${plan.blockId}" draws ${axis.buckets.length} ${axis.grain} points per series, more than ${MAX_POINTS}`,
        ...(file ? { file: file.file, pointer, ...file.document.locationOf(pointer) } : {}),
        help: "use a coarser grain or a shorter range",
        docs: docsCommand("HM5001"),
      });
    }
    if (plan.grains === undefined || plan.grain === undefined) return data;
    const labels = grainLabels(variants.map((v) => v.grain));
    const selected = grainKey(plan.grain);
    return {
      ...data,
      grains: {
        selected,
        options: variants.map((v, i) => ({
          key: grainKey(v.grain),
          label: labels[i] ?? v.grain.unit,
          axis: v.axis,
          series: v.series,
          ...(v.totals === undefined ? {} : { totals: v.totals }),
          ...(v.target === undefined ? {} : { target: v.target }),
        })),
      },
    };
  }

  pie(block: Block & { type: "pie" | "donut" }, plan: BlockPlan, common: Common): PieData {
    const expression = plan.measures[block.metric];
    const limit = block.limit ?? PIE_DEFAULT_LIMIT;
    const emptyWindow = this.empty(expression);
    const rows = (emptyWindow ? [] : this.keys([expression], 0)).map((keys) => {
      const key = keys[0] ?? null;
      return {
        key,
        label: key === null ? "(empty)" : String(key),
        value: this.evaluate(expression, 0, [key]),
      };
    });
    const positive = rows
      .filter((r): r is typeof r & { value: number } => r.value !== null && r.value > 0)
      .sort((a, b) => b.value - a.value || compareKey(a.key, b.key, this.compareText));
    const negative = rows
      .filter((r): r is typeof r & { value: number } => r.value !== null && r.value < 0)
      .sort((a, b) => a.value - b.value || compareKey(a.key, b.key, this.compareText));
    const empty = rows.length - positive.length - negative.length;
    const rest = positive.slice(limit);
    const drawn = new Set(positive.slice(0, limit).map((r) => JSON.stringify(r.key)));
    this.hidden.set(
      plan.blockId,
      rows.filter((r) => !drawn.has(JSON.stringify(r.key))).map((r) => r.key),
    );
    const summed = rest.reduce((sum, r) => sum + r.value, 0);
    const folded =
      rest.length === 0
        ? null
        : this.other(
            plan,
            block.metric,
            rest.map((r) => [r.key]),
            block.limit === undefined ? "by" : "limit",
          );
    const otherValue = folded ?? summed;
    const sum = positive.reduce((total, r) => total + r.value, 0);
    const whole = otherValue === summed ? sum : sum - summed + otherValue;
    const share = (v: number) => (whole === 0 ? 0 : v / whole);
    const slices: PieSlice[] = positive
      .slice(0, limit)
      .map((r) => ({ key: r.key, label: r.label, value: r.value, share: share(r.value) }));
    if (negative.length > 0) {
      const file = this.project.dashboards.get(this.plan.dashboard);
      const pointer = `${plan.pointer}/metric`;
      const names = negative.map((r) => `"${r.label}"`).join(", ");
      this.diagnostics.push({
        code: "HM4061",
        severity: "warning",
        message: `block "${plan.blockId}" leaves out ${negative.length === 1 ? "a negative category" : `${negative.length} negative categories`} (${names}): a ${block.type} shows parts of a whole, so its shares divide the positive categories only and the stated total still includes them`,
        ...(file ? { file: file.file, pointer, ...file.document.locationOf(pointer) } : {}),
        help: "show the categories as a bar chart, which draws negative values, or use a metric that cannot be negative",
        docs: docsCommand("HM4061"),
      });
    }
    if (rest.length > 0 && slices.every((s) => s.value < otherValue)) {
      const file = this.project.dashboards.get(this.plan.dashboard);
      const pointer = `${plan.pointer}/${block.limit === undefined ? "by" : "limit"}`;
      this.diagnostics.push({
        code: "HM5011",
        severity: "warning",
        message: `block "${plan.blockId}" groups ${rest.length} categories into "Other", which is larger than every slice shown (${Math.round(share(otherValue) * 100)}% of the whole)`,
        ...(file ? { file: file.file, pointer, ...file.document.locationOf(pointer) } : {}),
        help: 'show the categories as a horizontal bar chart with "limit", or group them into fewer categories',
        docs: docsCommand("HM5011"),
      });
    }
    const window = span(this.bounds(expression), this.context.timezone);
    return {
      ...common,
      type: block.type,
      metric: block.metric,
      column: block.by,
      slices,
      ...(rest.length > 0
        ? { other: { count: rest.length, value: otherValue, share: share(otherValue) } }
        : {}),
      total: emptyWindow ? null : this.evaluate(expression, 1, [null]),
      whole,
      ...(negative.length > 0 || empty > 0
        ? {
            excluded: {
              negative: negative.map((r) => ({ key: r.key, label: r.label, value: r.value })),
              empty,
            },
          }
        : {}),
      ...(window && !emptyWindow ? { window } : {}),
      ...(emptyWindow ? { empty: emptyWindow } : {}),
    };
  }

  private waterfallGap(
    terms: [number, MeasureExpression | undefined, Exact | undefined][],
    magnitude: number,
  ): number | undefined {
    const exact = terms.map(([value, expression, known]) => {
      if (known !== undefined) return known;
      if (expression !== undefined) {
        if (expression.op !== "ref") return undefined;
        const indexed = this.queries.get(expression.queryId);
        const measure = indexed?.query.measures.find((m) => m.metric === expression.metric);
        if (measure?.combine.op !== "identity" || indexed?.floats.has(measure.combine.component)) {
          return undefined;
        }
      }
      return exactDecimal(value);
    });
    if (exact.every((e) => e !== undefined)) {
      const scale = Math.max(...exact.map((e) => e.scale));
      const gap = exact.reduce((sum, e) => sum + e.unscaled * 10n ** BigInt(scale - e.scale), 0n);
      return gap === 0n ? undefined : decimalNumber(gap, scale);
    }
    const gap = terms.reduce((sum, [value]) => sum + value, 0);
    const gross = terms.reduce((sum, [value]) => sum + Math.abs(value), magnitude);
    return Math.abs(gap) > gross * 1e-12 ? gap : undefined;
  }

  private exactCell(
    expression: MeasureExpression | undefined,
    keys: readonly Key[],
  ): Exact | undefined {
    const cell = this.componentCell(expression, keys);
    return cell?.indexed.exact.get(cell.id);
  }

  private unroundedCell(
    expression: MeasureExpression | undefined,
    keys: readonly Key[],
  ): number | undefined {
    const cell = this.componentCell(expression, keys);
    return cell?.indexed.unrounded.get(cell.id);
  }

  private magnitudeCell(expression: MeasureExpression | undefined): number {
    const cell = this.componentCell(expression, []);
    return cell?.indexed.magnitudes.get(cell.id) ?? 0;
  }

  private componentCell(
    expression: MeasureExpression | undefined,
    keys: readonly Key[],
  ): { indexed: IndexedQuery; id: string } | undefined {
    if (expression?.op !== "ref") return undefined;
    const indexed = this.queries.get(expression.queryId);
    const measure = indexed?.query.measures.find((m) => m.metric === expression.metric);
    if (indexed === undefined || measure?.combine.op !== "identity") return undefined;
    return { indexed, id: JSON.stringify([rowKey(0, keys), measure.combine.component]) };
  }

  private firstDay(
    block: Block & { type: "waterfall" },
    daily: BlockPlan["daily"],
  ):
    | {
        opening: number;
        openingExact: Exact | undefined;
        start: string;
        steps: { value: number; exact: Exact | undefined; magnitude: number }[];
      }
    | undefined {
    const balance = daily?.[block.metric];
    const rows = daily?.[waterfallRows(block.metric)];
    if (daily === undefined || balance === undefined || rows === undefined) return undefined;
    const days = this.timeAxis([balance], { unit: "day" }).buckets;
    const at = days.findIndex((d) => (this.evaluate(rows, 0, [d]) ?? 0) > 0);
    const day = days[at];
    const opening = day === undefined ? null : this.evaluate(balance, 0, [day]);
    if (day === undefined || opening === null) return undefined;
    const after = days.slice(at + 1);
    return {
      opening,
      openingExact: this.exactCell(balance, [day]),
      start: after[0] ?? day,
      steps: block.steps.map((metric) =>
        exactSum(
          after.map((d) => ({
            value: this.evaluate(daily[metric], 0, [d]),
            exact: this.exactCell(daily[metric], [d]),
            unrounded: this.unroundedCell(daily[metric], [d]),
          })),
        ),
      ),
    };
  }

  waterfall(block: Block & { type: "waterfall" }, plan: BlockPlan, common: Common): WaterfallData {
    const closingExpression = plan.measures[block.metric];
    const openingExpression = plan.previous?.[block.metric];
    const bounds = this.bounds(closingExpression);
    const emptyWindow = this.empty(closingExpression);
    const read = (expression: MeasureExpression | undefined) =>
      emptyWindow || this.empty(expression) ? null : this.evaluate(expression, 0, []);
    const closing = read(closingExpression);
    const whole = block.steps.map((metric) => ({ metric, value: read(plan.measures[metric]) }));
    const openingRows = plan.previous?.[waterfallRows(block.metric)];
    const late =
      bounds?.kind === "bounded" &&
      closing !== null &&
      openingRows !== undefined &&
      (read(openingRows) ?? 0) === 0
        ? this.firstDay(block, plan.daily)
        : undefined;
    const opening = bounds?.kind === "unbounded" ? 0 : (late?.opening ?? read(openingExpression));
    const startExpression = late ? plan.daily?.[block.metric] : openingExpression;
    const steps = whole.map((s, i) => ({
      metric: s.metric,
      value: late && s.value !== null ? (late.steps[i]?.value ?? null) : s.value,
    }));
    const negate = (e: Exact | undefined) => e && { unscaled: -e.unscaled, scale: e.scale };
    const moved = steps.reduce((sum, s) => sum + (s.value ?? 0), 0);
    const unexplained =
      opening === null || closing === null
        ? undefined
        : this.waterfallGap(
            [
              [closing, closingExpression, this.exactCell(closingExpression, [])],
              bounds?.kind === "unbounded"
                ? [-opening, undefined, { unscaled: 0n, scale: 0 }]
                : [
                    -opening,
                    startExpression,
                    negate(late ? late.openingExact : this.exactCell(openingExpression, [])),
                  ],
              ...steps.map((s, i): [number, MeasureExpression | undefined, Exact | undefined] => {
                const expression = plan.measures[block.steps[i] as string];
                return [
                  -(s.value ?? 0),
                  expression,
                  s.value === null
                    ? { unscaled: 0n, scale: 0 }
                    : negate(late ? late.steps[i]?.exact : this.exactCell(expression, [])),
                ];
              }),
            ],
            late
              ? late.steps.reduce((total, s) => total + s.magnitude, 0)
              : block.steps.reduce(
                  (total, metric) => total + this.magnitudeCell(plan.measures[metric]),
                  0,
                ),
          );
    if (unexplained !== undefined && opening !== null && closing !== null) {
      const file = this.project.dashboards.get(this.plan.dashboard);
      const pointer = `${plan.pointer}/steps`;
      const spec = this.metric(block.metric);
      const config = this.project.config.spec;
      const shown = (v: number) => {
        if (spec === undefined || config === undefined) return String(Number(v.toPrecision(12)));
        const metric = { format: shownFormat(spec, config.currency) };
        const text = formatValue(v, metric, config.locale, "full");
        return v !== 0 && text === formatValue(0, metric, config.locale, "full")
          ? String(Number(v.toPrecision(12)))
          : text;
      };
      this.diagnostics.push({
        code: "HM4092",
        severity: "warning",
        message: `block "${plan.blockId}": "${block.metric}" moves by ${shown(closing - opening)} from the start of the period to its end, but its steps add up to ${shown(moved)}; the chart draws the other ${shown(unexplained)} as "Unexplained"`,
        ...(file ? { file: file.file, pointer, ...file.document.locationOf(pointer) } : {}),
        help: "add a step for the change the steps miss, or align the filters and sources of the metric and its steps",
        docs: docsCommand("HM4092"),
      });
    }
    const spanned = span(bounds, this.context.timezone);
    const window = spanned && late ? { ...spanned, start: late.start } : spanned;
    return {
      ...common,
      type: "waterfall",
      metric: block.metric,
      opening,
      steps,
      closing,
      ...(unexplained === undefined ? {} : { unexplained }),
      ...(window && !emptyWindow ? { window } : {}),
      ...(emptyWindow ? { empty: emptyWindow } : {}),
    };
  }

  funnel(block: Block & { type: "funnel" }, plan: BlockPlan, common: Common): FunnelData {
    const first = plan.measures[block.steps[0] as string];
    const emptyWindow = this.empty(first);
    const values = block.steps.map((metric) => {
      const expression = plan.measures[metric];
      return emptyWindow || this.empty(expression) ? null : this.evaluate(expression, 0, []);
    });
    const steps: FunnelStep[] = block.steps.map((metric, i) => ({
      metric,
      value: values[i] ?? null,
      ...(i === 0 ? {} : { fromPrevious: divide(values[i] ?? null, values[i - 1] ?? null) }),
    }));
    const window = span(this.bounds(first), this.context.timezone);
    const horizons = block.steps.map((metric) => {
      const expression = plan.measures[metric];
      const all = this.context.horizons ?? [];
      return (expression ? refs(expression) : [])
        .map((id) => {
          const query = this.queries.get(id)?.query;
          const h =
            all.find((x) => x.source === query?.source && x.column === query.window.column) ??
            all.find((x) => x.source === query?.source);
          return h === undefined ? undefined : parseInstant(h.through);
        })
        .reduce<bigint | undefined>(
          (low, h) => (h !== undefined && (low === undefined || h < low) ? h : low),
          undefined,
        );
    });
    const earliest = horizons.reduce<bigint | undefined>(
      (low, h) => (h !== undefined && (low === undefined || h < low) ? h : low),
      undefined,
    );
    const lagging =
      emptyWindow === "no_data" && horizons.some((h) => h !== earliest)
        ? block.steps[horizons.indexOf(earliest)]
        : undefined;
    return {
      ...common,
      type: "funnel",
      steps,
      overall: divide(values.at(-1) ?? null, values[0] ?? null),
      ...(lagging === undefined ? {} : { lagging }),
      ...(window && !emptyWindow ? { window } : {}),
      ...(emptyWindow ? { empty: emptyWindow } : {}),
    };
  }

  heatmap(block: Block & { type: "heatmap" }, plan: BlockPlan, common: Common): HeatmapData {
    const expression = plan.measures[block.value];
    const query = expression && this.queries.get(refs(expression)[0] ?? "")?.query;
    const kind = query?.dimensions.length === 3 ? "category" : "metric";
    const emptyWindow = kind === "metric" ? this.empty(expression) : undefined;
    const label = (key: Key) => (key === null ? "(empty)" : String(key));
    const id = (key: Key) => JSON.stringify(key);
    const cellsAt = new Map<string, HeatmapCell>();
    const xs = new Map<string, Key>();
    const ys = new Map<string, Key>();
    const at = (x: Key, y: Key) => JSON.stringify([x, y]);
    let categories: HeatmapCategory[] | undefined;
    if (emptyWindow === undefined && kind === "metric") {
      for (const [x = null, y = null] of this.keys([expression], 0)) {
        xs.set(id(x), x);
        ys.set(id(y), y);
        cellsAt.set(at(x, y), { value: this.evaluate(expression, 0, [x, y]) });
      }
    } else if (kind === "category") {
      const tallies = new Map<string, { x: Key; y: Key; counts: Map<string, number> }>();
      const reach = new Map<string, { key: Key; cells: number }>();
      for (const [x = null, y = null, c = null] of this.keys([expression], 0)) {
        const rows = this.evaluate(expression, 0, [x, y, c]) ?? 0;
        if (rows <= 0) continue;
        xs.set(id(x), x);
        ys.set(id(y), y);
        const tally = tallies.get(at(x, y)) ?? { x, y, counts: new Map<string, number>() };
        tally.counts.set(id(c), (tally.counts.get(id(c)) ?? 0) + rows);
        tallies.set(at(x, y), tally);
        if (c === null) continue;
        const r = reach.get(id(c)) ?? { key: c, cells: 0 };
        reach.set(id(c), { ...r, cells: r.cells + 1 });
      }
      const ranked = [...reach.values()].sort(
        (a, b) => b.cells - a.cells || compareKey(a.key, b.key, this.compareText),
      );
      const rank = new Map(ranked.map((r, i) => [id(r.key), i]));
      const winners: Key[] = [];
      const split: string[] = [];
      for (const [cell, { x, y, counts }] of tallies) {
        const total = [...counts.values()].reduce((s, n) => s + n, 0);
        const best = [...counts.entries()]
          .filter(([c]) => rank.has(c))
          .sort(([a, n], [b, m]) => m - n || (rank.get(a) ?? 0) - (rank.get(b) ?? 0))[0];
        if (best === undefined) {
          cellsAt.set(cell, { rows: total });
          continue;
        }
        const [c, rows] = best;
        winners.push(ranked[rank.get(c) ?? 0]?.key ?? null);
        if (total > rows) split.push(`${label(y)} · ${label(x)}`);
        cellsAt.set(cell, {
          category: rank.get(c) ?? 0,
          rows,
          ...(total > rows ? { others: total - rows } : {}),
        });
      }
      const key = this.colorKey(winners, (a, b) => (rank.get(id(a)) ?? 0) - (rank.get(id(b)) ?? 0));
      const index = new Map(key.ranked.map((r, i) => [id(r.key), i]));
      const old = ranked.map((r) => index.get(id(r.key)));
      for (const cell of cellsAt.values()) {
        if (cell.category === undefined) continue;
        const next = old[cell.category];
        if (next === undefined) delete cell.category;
        else cell.category = next;
      }
      categories = key.ranked.map((r, i) => ({
        key: r.key as string | number | boolean,
        label: label(r.key),
        slot: i < key.own ? i + 1 : 0,
        cells: r.points,
      }));
      const file = this.project.dashboards.get(this.plan.dashboard);
      const pointer = `${plan.pointer}/value`;
      const typed = this.project.columnTypes
        ?.get(query?.source ?? "")
        ?.some((c) => c.name.toLowerCase() === block.value.toLowerCase());
      if (!typed && ranked.some((r) => typeof r.key === "number")) {
        this.diagnostics.push({
          code: "HM2073",
          severity: "warning",
          message: `column "${block.value}" of block "${plan.blockId}" holds numbers, so each number is its own colour`,
          ...(file ? { file: file.file, pointer, ...file.document.locationOf(pointer) } : {}),
          help: `define a metric over "${block.value}", such as its sum or average, and name the metric in value`,
          docs: docsCommand("HM2073"),
        });
      }
      if (split.length > 0) {
        this.diagnostics.push({
          code: "HM4097",
          severity: "warning",
          message: `block "${plan.blockId}" has ${split.length} ${split.length === 1 ? "cell" : "cells"} whose rows hold several values of "${block.value}", such as ${split[0]}; each takes the value with the most rows`,
          ...(file ? { file: file.file, pointer, ...file.document.locationOf(pointer) } : {}),
          help: `colour by a column with one value per ${block.x} and ${block.y}, or put a finer column on an axis`,
          docs: docsCommand("HM4097"),
        });
      }
    }
    const metric = this.metric(block.value);
    const extreme =
      metric?.type === "aggregate" &&
      (metric.aggregate === "min" || metric.aggregate === "max") &&
      metric.format.type === "number" &&
      !metric.format.decimals &&
      !metric.format.compact
        ? metric.aggregate
        : undefined;
    const allValues = [...cellsAt.values()].flatMap((c) =>
      typeof c.value === "number" && Number.isFinite(c.value) ? [c.value] : [],
    );
    const years = extreme !== undefined && allYears(allValues);
    const reversed = years && extreme === "min";
    const darker = (a: Value, b: Value) =>
      kind === "category" ? 0 : compareValues(a, b, reversed ? "asc" : "desc");
    const order = (axis: Map<string, Key>, set: number, slot: 0 | 1, among: string[]) => {
      const keys = [...axis.values()];
      const natural = naturalOrder(keys);
      if (natural) return keys.sort(natural);
      const filled = new Map<string, number>();
      for (const k of among) {
        const pair = JSON.parse(k) as Key[];
        const key = id(pair[slot] ?? null);
        filled.set(key, (filled.get(key) ?? 0) + 1);
      }
      const own = (k: Key) =>
        kind === "metric"
          ? this.evaluate(expression, set, slot === 0 ? [k, null] : [null, k])
          : null;
      return keys
        .map((k) => ({ k, filled: filled.get(id(k)) ?? 0, value: own(k) }))
        .sort(
          (a, b) =>
            b.filled - a.filled ||
            darker(a.value, b.value) ||
            compareKey(a.k, b.k, this.compareText),
        )
        .map((r) => r.k);
    };
    const allRows = order(ys, 1, 1, [...cellsAt.keys()]);
    const limit = block.limit ?? HEATMAP_DEFAULT_LIMIT;
    const rows = allRows.slice(0, limit);
    const kept = new Set(rows.map(id));
    const shown = [...cellsAt.keys()].filter((k) =>
      kept.has(id((JSON.parse(k) as Key[])[1] ?? null)),
    );
    const shownColumns = new Set(shown.map((k) => id((JSON.parse(k) as Key[])[0] ?? null)));
    const columns = order(new Map([...xs].filter(([k]) => shownColumns.has(k))), 2, 0, shown);
    const values = shown.flatMap((k) => {
      const v = cellsAt.get(k)?.value;
      return typeof v === "number" && Number.isFinite(v) ? [v] : [];
    });
    this.hidden.set(plan.blockId, allRows.slice(limit));
    const window =
      kind === "metric" ? span(this.bounds(expression), this.context.timezone) : undefined;
    return {
      ...common,
      type: "heatmap",
      kind,
      x: block.x,
      y: block.y,
      value: block.value,
      columns: columns.map((key) => ({ key, label: label(key) })),
      rows: rows.map((key) => ({ key, label: label(key) })),
      cells: rows.map((y) => columns.map((x) => cellsAt.get(at(x, y)) ?? null)),
      more: allRows.length - rows.length,
      ...(kind === "metric" ? { scale: heatmapScale(values) } : {}),
      ...(reversed ? { reversed: true as const } : {}),
      ...(years ? { years: true as const } : {}),
      ...(categories === undefined ? {} : { categories }),
      ...(window && !emptyWindow ? { window } : {}),
      ...(emptyWindow ? { empty: emptyWindow } : {}),
    };
  }

  barList(block: Block & { type: "bar_list" }, plan: BlockPlan, common: Common): BarListData {
    const expression = plan.measures[block.metric];
    const order = block.order ?? "desc";
    const limit = block.limit ?? BAR_LIST_DEFAULT_LIMIT;
    const emptyWindow = this.empty(expression);
    const members = plan.members?.[block.metric] ?? expression;
    const found = (emptyWindow ? [] : this.keys([members], 0)).map((keys) => {
      const key = keys[0] ?? null;
      return {
        key,
        label: key === null ? "(empty)" : String(key),
        value: this.evaluate(expression, 0, [key]),
      };
    });
    const sign = order === "desc" ? -1 : 1;
    found.sort(
      (a, b) =>
        (a.value === null ? 1 : 0) - (b.value === null ? 1 : 0) ||
        sign * ((a.value ?? 0) - (b.value ?? 0)) ||
        compareKey(a.key, b.key, this.compareText),
    );
    let rank = 0;
    this.hidden.set(
      plan.blockId,
      found.slice(limit).map((r) => r.key),
    );
    const rows: BarListRow[] = found.slice(0, limit).map((r, i) => {
      if (r.value === null) return r;
      if (i === 0 || found[i - 1]?.value !== r.value) rank = i + 1;
      return { ...r, rank };
    });
    const window = span(this.bounds(expression), this.context.timezone);
    return {
      ...common,
      type: "bar_list",
      metric: block.metric,
      column: block.by,
      order,
      rows,
      more: found.length - rows.length,
      ...(window && !emptyWindow ? { window } : {}),
      ...(emptyWindow ? { empty: emptyWindow } : {}),
    };
  }

  private additive(expression: MeasureExpression | undefined): boolean {
    if (expression?.op !== "ref") return false;
    const measure = this.queries
      .get(expression.queryId)
      ?.query.measures.find((m) => m.metric === expression.metric);
    if (measure?.combine.op !== "identity") return false;
    const id = measure.combine.component;
    return measure.components.find((c) => c.id === id)?.reaggregate === "sum";
  }

  map(block: Block & { type: "map" }, plan: BlockPlan, common: Common): MapData {
    const category = mapCategory(this.project, block);
    if (category !== undefined) return this.categoryMap(block, plan, common, category.column);
    const values = mapValues(block).map((name) => {
      const value = this.mapValue(block, name, plan.measures[name]);
      return { ...value, match: this.mapMatch(plan, name, value, mapFocus(block)) };
    });
    const first = values[0] as MapValue;
    const focus = mapFocus(block);
    const hidden = this.hiddenInsets(block.geo, plan);
    return {
      ...common,
      type: "map",
      geo: block.geo,
      ...(focus === undefined ? {} : { focus }),
      ...(block.shape === "tiles" ? { shape: "tiles", tile: block.tile ?? "square" } : {}),
      ...(block.shape === "symbols" ? { shape: "symbols" } : {}),
      metric: first.metric,
      column: block.region,
      pair: block.pair ?? "bars",
      regions: first.regions,
      total: first.total,
      additive: first.additive,
      scale: first.scale,
      match: first.match,
      ...(block.values === undefined ? {} : { values }),
      ...(first.window === undefined ? {} : { window: first.window }),
      ...(first.empty === undefined ? {} : { empty: first.empty }),
      ...(hidden.length === 0 ? {} : { hiddenInsets: hidden }),
    };
  }

  /**
   * A map coloured by a column's value: each drawn region takes the value most of its rows with a
   * value have (on a tie, the first in sort order), and the key lists the values most regions
   * first. A region whose rows have no value is no data. Regions follow the key's order, then id.
   */
  private categoryMap(
    block: Block & { type: "map" },
    plan: BlockPlan,
    common: Common,
    column: string,
  ): MapData {
    const expression = plan.measures[column];
    const byRegion = new Map<string, { key: Key; rows: number }[]>();
    for (const keys of this.keys([expression], 0)) {
      const [id, raw = null] = keys;
      if (typeof id !== "string") continue;
      const key = typeof raw === "string" && raw.trim() === "" ? null : raw;
      const rows = this.evaluate(expression, 0, keys) ?? 0;
      if (rows === 0) continue;
      byRegion.set(id, [...(byRegion.get(id) ?? []), { key, rows }]);
    }
    const chosen = [...byRegion].map(([id, found]) => {
      const values = found.filter((f) => f.key !== null);
      const [top] = values.sort(
        (a, b) => b.rows - a.rows || compareKey(a.key, b.key, this.compareText),
      );
      return { id, key: top?.key ?? null, values: values.length };
    });
    const split = chosen.filter((c) => c.values > 1);
    if (split.length > 0) {
      const file = this.project.dashboards.get(this.plan.dashboard);
      const pointer = `${plan.pointer}/value`;
      this.diagnostics.push({
        code: "HM4096",
        severity: "warning",
        message: `block "${plan.blockId}" has ${split.length} ${split.length === 1 ? "region" : "regions"} with rows under several values of "${column}", such as ${split[0]?.id}; each is drawn in the value most of its rows have`,
        ...(file ? { file: file.file, pointer, ...file.document.locationOf(pointer) } : {}),
        help: `give each ${block.region} one value of "${column}"`,
        docs: docsCommand("HM4096"),
      });
    }
    const key = this.colorKey(chosen.flatMap((c) => (c.key === null ? [] : [c.key])));
    const categories: MapCategory[] = key.entries.map(({ count, key: value, ...entry }) => ({
      ...(value === undefined || value === null ? {} : { key: value }),
      ...entry,
      regions: count,
    }));
    const regions: MapRegion[] = chosen
      .map((c): MapRegion => {
        if (c.key === null) return { id: c.id, value: null };
        const slot = key.slots.get(JSON.stringify(c.key));
        return slot === undefined
          ? { id: c.id, value: null, category: key.own, label: String(c.key) }
          : { id: c.id, value: null, category: slot };
      })
      .sort(
        (a, b) =>
          (a.category ?? categories.length) - (b.category ?? categories.length) ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      );
    const focus = mapFocus(block);
    const hidden = this.hiddenInsets(block.geo, plan);
    const drawn = new Set(regions.map((r) => r.id));
    const rowRefs: MeasureExpression[] = (plan.report?.rows ?? []).map((queryId) => ({
      op: "ref",
      queryId,
      metric: "__rows",
    }));
    const match: MapMatch[] = this.keys(rowRefs, 0).flatMap((keys) => {
      const [value = null, region = null] = keys;
      const rows = rowRefs.reduce((sum, ref) => sum + (this.evaluate(ref, 0, keys) ?? 0), 0);
      if (rows === 0) return [];
      return [
        {
          key: value,
          region: typeof region === "string" && drawn.has(region) ? region : null,
          ...(focus !== undefined && typeof region === "string" && !focus.ids.includes(region)
            ? { outside: true as const }
            : {}),
          rows,
          value: null,
        },
      ];
    });
    return {
      ...common,
      type: "map",
      geo: block.geo,
      ...(focus === undefined ? {} : { focus }),
      ...(block.shape === "tiles" ? { shape: "tiles", tile: block.tile ?? "square" } : {}),
      metric: column,
      column: block.region,
      pair: block.pair ?? "bars",
      regions,
      total: null,
      additive: false,
      scale: { type: "quantile", classes: 1, breaks: [] },
      match,
      ...(hidden.length === 0 ? {} : { hiddenInsets: hidden }),
      categories,
    };
  }

  private hiddenInsets(geo: MapData["geo"], plan: BlockPlan): string[] {
    const ids = plan.insetRows;
    if (ids === undefined || ids.some((id) => !this.queries.has(id))) return [];
    const named = this.keys(
      ids.map((queryId): MeasureExpression => ({ op: "ref", queryId, metric: "__rows" })),
      0,
    ).flatMap((keys) => (typeof keys[0] === "string" ? [keys[0]] : []));
    const notDrawn = new Set(notDrawnIds(geo));
    if (named.every((id) => notDrawn.has(id))) return [];
    const used = new Set(named.map((id) => insetOf(geo, id)));
    return (INSETS[geo] ?? []).filter((inset) => !used.has(inset));
  }

  private mapMatch(
    plan: BlockPlan,
    metric: string,
    value: Omit<MapValue, "match">,
    focus: Focus | undefined,
  ): MapMatch[] {
    if (value.empty !== undefined) return [];
    const report = plan.report?.measures[metric];
    const rowRefs: MeasureExpression[] = (
      plan.report?.rowsOf?.[metric] ??
      plan.report?.rows ??
      []
    ).map((queryId) => ({ op: "ref", queryId, metric: "__rows" }));
    const drawn = new Set(value.regions.map((r) => r.id));
    return this.keys(rowRefs, 0).flatMap((keys) => {
      const key = keys[0] ?? null;
      const region = keys[1] ?? null;
      const rows = rowRefs.reduce((sum, ref) => sum + (this.evaluate(ref, 0, keys) ?? 0), 0);
      if (rows === 0) return [];
      return [
        {
          key,
          region: typeof region === "string" && drawn.has(region) ? region : null,
          ...(focus !== undefined && typeof region === "string" && !focus.ids.includes(region)
            ? { outside: true as const }
            : {}),
          rows,
          value: this.evaluate(report, 0, keys),
        },
      ];
    });
  }

  private mapValue(
    block: Block & { type: "map" },
    metric: string,
    expression: MeasureExpression | undefined,
  ): Omit<MapValue, "match"> {
    const emptyWindow = this.empty(expression);
    const window = span(this.bounds(expression), this.context.timezone);
    const additive = this.additive(expression);
    const total = emptyWindow ? null : this.evaluate(expression, 1, [null]);
    const found = (emptyWindow ? [] : this.keys([expression], 0)).flatMap((keys) => {
      const id = keys[0];
      return typeof id === "string" ? [{ id, value: this.evaluate(expression, 0, [id]) }] : [];
    });
    found.sort(
      (a, b) =>
        (a.value === null ? 1 : 0) - (b.value === null ? 1 : 0) ||
        (b.value ?? 0) - (a.value ?? 0) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    const scale = mapScale(
      found.flatMap((r) => (r.value === null ? [] : [r.value])),
      block.scale,
    );
    let rank = 0;
    const regions: MapRegion[] = found.map((r, i) => {
      if (r.value === null) return { id: r.id, value: null };
      if (i === 0 || found[i - 1]?.value !== r.value) rank = i + 1;
      return {
        id: r.id,
        value: r.value,
        rank,
        ...(additive && total !== null && total !== 0 ? { share: r.value / total } : {}),
        class: classOf(r.value, scale.breaks),
      };
    });
    return {
      metric,
      regions,
      total,
      additive,
      scale,
      ...(window && !emptyWindow ? { window } : {}),
      ...(emptyWindow ? { empty: emptyWindow } : {}),
    };
  }

  table(block: Block & { type: "table" }, plan: BlockPlan, common: Common): TableData {
    const percent = block.percentOfTotal ?? [];
    const width = block.by.length;
    const sets = tableGroupingSets(block);
    const setOf = (length: number) => sets.findIndex((s) => s.length === length);
    const pad = (keys: readonly Key[]): Key[] => [
      ...keys,
      ...Array.from({ length: width - keys.length }, () => null),
    ];
    const emptyOf = new Map(block.metrics.map((m) => [m, this.empty(plan.measures[m])]));
    const filled = block.metrics.filter((m) => emptyOf.get(m) === undefined);
    const empty = filled.length === 0 ? emptyOf.get(block.metrics[0] ?? "") : undefined;
    const value = (m: string, set: number, keys: Key[]) =>
      emptyOf.get(m) === undefined ? this.evaluate(plan.measures[m], set, keys) : null;
    const totalSet = setOf(0);
    const totals: Record<string, Value> = {};
    if (totalSet >= 0) for (const m of block.metrics) totals[m] = value(m, totalSet, pad([]));
    const shares = (values: Record<string, Value>): Record<string, Value> =>
      Object.fromEntries(percent.map((m) => [m, divide(values[m] ?? null, totals[m] ?? null)]));
    const row = (
      keys: Key[],
      get: (m: string) => Value,
      extra: Pick<TableRow, "kind" | "level" | "count"> = {},
    ): TableRow => {
      const values: Record<string, Value> = {};
      for (const m of block.metrics) values[m] = get(m);
      return { keys, ...extra, values, ...(percent.length > 0 ? { share: shares(values) } : {}) };
    };
    const sort = block.sort ?? { by: block.metrics[0] ?? "", order: "desc" as const };
    const column = block.by.indexOf(sort.by);
    const additive =
      totalSet >= 0 ? block.metrics.filter((m) => this.additiveSql(m) !== undefined) : [];
    const ranked = [
      ...new Set([
        ...(column < 0 && block.metrics.includes(sort.by) ? [sort.by] : []),
        ...additive,
      ]),
    ];
    const leaves: TableRow[] = this.keys(
      filled.map((m) => plan.measures[m]),
      0,
    ).map((keys) => ({
      keys,
      values: Object.fromEntries(ranked.map((m) => [m, value(m, 0, keys)])),
    }));
    if (totalSet >= 0) this.checkAdditive(block, common.id, leaves, totals);

    const numeric = this.numeric(filled.map((m) => plan.measures[m]));
    const order = (a: TableRow, b: TableRow): number =>
      (column >= 0
        ? compareKeyOrdered(
            a.keys[column] ?? null,
            b.keys[column] ?? null,
            sort.order,
            this.compareText,
            numeric[column],
          )
        : compareValues(a.values[sort.by] ?? null, b.values[sort.by] ?? null, sort.order)) ||
      compareKeys(a.keys, b.keys, this.compareText, numeric);
    const cut = (members: TableRow[], parent: readonly Key[]): TableRow[] => {
      const sorted = members.sort(order);
      if (block.limit === undefined || sorted.length <= block.limit) return sorted;
      const rest = sorted.slice(block.limit);
      const folded = rest.map((r) => r.keys);
      if (width === 1)
        this.hidden.set(
          plan.blockId,
          folded.map((k) => k[0] ?? null),
        );
      return [
        ...sorted.slice(0, block.limit),
        ...(block.other === true
          ? [
              row(
                pad(parent),
                (m) => (emptyOf.get(m) === undefined ? this.other(plan, m, folded) : null),
                {
                  kind: "other",
                  count: rest.length,
                },
              ),
            ]
          : []),
      ];
    };
    const nest = (members: TableRow[], parent: Key[]): TableRow[] => {
      const level = parent.length + 1;
      if (level === width) return cut(members, parent);
      const groups = new Map<string, { keys: Key[]; members: TableRow[] }>();
      for (const m of members) {
        const keys = m.keys.slice(0, level);
        const id = JSON.stringify(keys);
        const group = groups.get(id) ?? { keys, members: [] };
        group.members.push(m);
        groups.set(id, group);
      }
      const set = setOf(level);
      return [...groups.values()]
        .map((g) => ({
          ...g,
          subtotal: row(pad(g.keys), (m) => value(m, set, pad(g.keys)), {
            kind: "subtotal",
            level,
            count: g.members.length,
          }),
        }))
        .sort((a, b) => order(a.subtotal, b.subtotal))
        .flatMap((g) => [g.subtotal, ...nest(g.members, g.keys)]);
    };
    const subtotals = block.subtotals === true && width > 1;
    const rows = (subtotals ? nest(leaves, []) : cut(leaves, [])).map((r) =>
      r.kind === undefined ? row(r.keys, (m) => value(m, 0, r.keys)) : r,
    );
    const scopes = block.metrics.map((m) => {
      const bounds = this.bounds(plan.measures[m]);
      const end =
        bounds?.kind === "bounded" || bounds?.kind === "unbounded" ? bounds.end : undefined;
      const last = throughOf(end, this.context.timezone);
      return {
        m,
        window: span(bounds, this.context.timezone),
        through: last?.through,
        throughAt: last?.throughAt,
      };
    });
    const read = scopes.filter(({ m }) => emptyOf.get(m) === undefined);
    const mostRead = <T>(values: T[]): T | undefined => {
      const counts = new Map<string, { value: T; count: number }>();
      for (const value of values) {
        const id = JSON.stringify(value);
        counts.set(id, { value, count: (counts.get(id)?.count ?? 0) + 1 });
      }
      let best: { value: T; count: number } | undefined;
      for (const entry of counts.values()) if (!best || entry.count > best.count) best = entry;
      return best?.value;
    };
    const window = mostRead(read.flatMap((s) => (s.window ? [s.window] : [])));
    const last = window
      ? undefined
      : mostRead(
          read.flatMap((s) =>
            s.window === undefined && s.through
              ? [{ through: s.through, throughAt: s.throughAt }]
              : [],
          ),
        );
    const through = last?.through;
    const windows = Object.fromEntries(
      read.flatMap((s) =>
        window && s.window && JSON.stringify(s.window) !== JSON.stringify(window)
          ? [[s.m, s.window]]
          : [],
      ),
    );
    const differs = (s: (typeof read)[number]) =>
      through !== undefined &&
      s.window === undefined &&
      s.through !== undefined &&
      (s.through !== through || s.throughAt !== last?.throughAt);
    const throughs = Object.fromEntries(
      read.flatMap((s) => (differs(s) && s.through ? [[s.m, s.through]] : [])),
    );
    const throughsAt = Object.fromEntries(
      read.flatMap((s) => (differs(s) && s.throughAt ? [[s.m, s.throughAt]] : [])),
    );
    const allTime =
      window || through
        ? read.filter((s) => s.window === undefined && s.through === undefined).map((s) => s.m)
        : [];
    const emptyMetrics: Record<string, EmptyWindow> = {};
    for (const [m, why] of emptyOf) if (why && !empty) emptyMetrics[m] = why;
    const texts = [
      ...new Set(rows.flatMap((r) => r.keys.filter((k): k is string => typeof k === "string"))),
    ].sort((a, b) => compareKey(a, b, this.compareText));
    return {
      ...common,
      type: "table",
      by: block.by.map((c) => ({ column: c, label: columnLabel(c) })),
      metrics: block.metrics,
      percentOfTotal: percent,
      sort,
      ...(block.bars !== undefined && block.bars.length > 0 ? { bars: block.bars } : {}),
      ...(block.overflow !== undefined ? { overflow: block.overflow } : {}),
      ...(block.rowsPerPage !== undefined ? { rowsPerPage: block.rowsPerPage } : {}),
      ...(block.search === true ? { search: true } : {}),
      rows,
      ...(texts.length > 0 ? { textOrder: texts } : {}),
      rowCount: leaves.length,
      ...(subtotals ? { subtotals: true } : {}),
      ...(block.totals !== false
        ? { total: { values: totals, ...(percent.length > 0 ? { share: shares(totals) } : {}) } }
        : {}),
      ...(window ? { window } : {}),
      ...(Object.keys(windows).length > 0 ? { windows } : {}),
      ...(through ? { through } : {}),
      ...(last?.throughAt ? { throughAt: last.throughAt } : {}),
      ...(Object.keys(throughs).length > 0 ? { throughs } : {}),
      ...(Object.keys(throughsAt).length > 0 ? { throughsAt } : {}),
      ...(allTime.length > 0 ? { allTime } : {}),
      ...(Object.keys(emptyMetrics).length > 0 ? { emptyMetrics } : {}),
      ...(empty ? { empty } : {}),
    };
  }

  scatter(block: Block & { type: "scatter" }, plan: BlockPlan, common: Common): ScatterData {
    const expressions = [block.x, block.y, block.size].flatMap((m) =>
      m === undefined ? [] : [plan.measures[m]],
    );
    const emptyOf = new Map(
      [block.x, block.y, block.size].flatMap((m) =>
        m === undefined ? [] : [[m, this.empty(plan.measures[m])] as const],
      ),
    );
    const value = (metric: string, keys: Key[]) =>
      emptyOf.get(metric) === undefined ? this.evaluate(plan.measures[metric], 0, keys) : null;
    const empty = emptyOf.get(block.x) ?? emptyOf.get(block.y);
    const all: ScatterPoint[] = this.keys(expressions, 0).map((keys) => {
      const key = keys[0] ?? null;
      return {
        key,
        label: key === null ? "(empty)" : String(key),
        x: value(block.x, keys),
        y: value(block.y, keys),
        ...(block.size === undefined ? {} : { size: value(block.size, keys) }),
        ...(block.color === undefined ? {} : { color: keys[1] ?? null }),
      };
    });
    const placed = all.filter((p) => p.x !== null && p.y !== null);
    const rank = (p: ScatterPoint) => (block.size === undefined ? p.y : (p.size ?? null));
    placed.sort(
      (a, b) =>
        compareValues(rank(a), rank(b), "desc") ||
        compareKey(a.key, b.key, this.compareText) ||
        compareKey(a.color ?? null, b.color ?? null, this.compareText),
    );
    const limit = block.limit ?? MAX_SCATTER_POINTS;
    const points = placed.slice(0, limit);
    const omittedPoints = all.length - placed.length;
    const omittedCategories = placed.length - points.length;
    const warn = (
      code: "HM4070" | "HM4071" | "HM4072" | "HM5022",
      key: string,
      message: string,
      help: string,
    ) => {
      const file = this.project.dashboards.get(this.plan.dashboard);
      const pointer = `${plan.pointer}${key}`;
      this.diagnostics.push({
        code,
        severity: "warning",
        message,
        ...(file ? { file: file.file, pointer, ...file.document.locationOf(pointer) } : {}),
        help,
        docs: docsCommand(code),
      });
    };
    if (omittedPoints > 0) {
      warn(
        "HM4070",
        "",
        `block "${plan.blockId}" leaves out ${omittedPoints} of ${all.length} ${block.color === undefined ? (all.length === 1 ? "category" : "categories") : all.length === 1 ? "point" : "points"}, whose x or y has no value`,
        "pick metrics defined for every category, or narrow by to categories with data",
      );
    }
    if (
      block.size !== undefined &&
      points.some((p) => p.size !== undefined && p.size !== null && p.size < 0)
    ) {
      warn(
        "HM4071",
        "/size",
        `block "${plan.blockId}" sizes points by "${block.size}", which has negative values; they are drawn at the smallest size`,
        "size by a metric that is zero or more, or show the signed metric on an axis",
      );
    }
    if (block.limit === undefined && omittedCategories > 0) {
      warn(
        "HM5022",
        "/by",
        `block "${plan.blockId}" has ${placed.length} points; the ${MAX_SCATTER_POINTS} largest are drawn and ${omittedCategories} left out`,
        'set "limit" to keep fewer, or plot a coarser column',
      );
    }
    const colored = block.color === undefined ? undefined : this.scatterColors(points);
    if (block.color !== undefined) {
      const colorsOf = new Map<string, { label: string; colors: Set<string> }>();
      for (const p of points) {
        const id = JSON.stringify(p.key);
        const found = colorsOf.get(id) ?? { label: p.label, colors: new Set<string>() };
        colorsOf.set(id, { ...found, colors: found.colors.add(JSON.stringify(p.color ?? null)) });
      }
      const split = [...colorsOf.values()].filter((c) => c.colors.size > 1);
      if (split.length > 0) {
        warn(
          "HM4072",
          "/color",
          `block "${plan.blockId}" draws ${split.length} ${split.length === 1 ? "category" : "categories"} of "${block.by}" as several points, one per value of "${block.color}", such as ${split[0]?.label}`,
          `colour by a column with one value per ${block.by}, such as a region for a country, or plot by a finer column`,
        );
      }
    }
    const bounds = [block.x, block.y, block.size].flatMap((m) =>
      m === undefined ? [] : [[m, this.bounds(plan.measures[m])] as const],
    );
    const endOf = (b: WindowBounds | undefined) =>
      b?.kind === "bounded" ? b.end : b?.kind === "unbounded" ? b.end : undefined;
    const window = bounds
      .map(([, b]) => span(b, this.context.timezone))
      .find((s) => s !== undefined);
    const openEnd = window
      ? undefined
      : bounds.map(([, b]) => endOf(b)).find((e) => e !== undefined);
    const last = throughOf(openEnd, this.context.timezone);
    const through = last?.through;
    const allTime =
      window || through ? bounds.filter(([, b]) => endOf(b) === undefined).map(([m]) => m) : [];
    return {
      ...common,
      type: "scatter",
      x: block.x,
      y: block.y,
      ...(block.size === undefined ? {} : { size: block.size }),
      column: block.by,
      ...(block.color === undefined ? {} : { color: block.color }),
      ...(colored === undefined ? { points } : colored),
      ...(omittedPoints > 0 ? { omittedPoints } : {}),
      ...(omittedCategories > 0 ? { omittedCategories } : {}),
      ...(window && !empty ? { window } : {}),
      ...(through && !empty ? { through } : {}),
      ...(last?.throughAt && !empty ? { throughAt: last.throughAt } : {}),
      ...(allTime.length > 0 && !empty ? { allTime } : {}),
      ...(empty ? { empty } : {}),
    };
  }

  cohort(block: Block & { type: "cohort" }, plan: BlockPlan, common: Common): CohortData {
    const expression = plan.measures[block.metric];
    const query = expression && this.queries.get(refs(expression)[0] ?? "")?.query;
    const dimension = query?.dimensions.find((d) => d.kind === "cohort");
    const component = query?.measures.find((m) => m.metric === block.metric)?.components[0];
    const grain =
      dimension?.kind === "cohort"
        ? dimension.grain
        : resolveGrain(block.grain ?? "month", this.plan.anchors);
    const base = {
      ...common,
      type: "cohort" as const,
      metric: block.metric,
      entity: dimension?.kind === "cohort" ? dimension.entity : (block.entity ?? ""),
      grain: grain.unit,
      measure:
        component?.aggregate === "count_distinct" &&
        dimension?.kind === "cohort" &&
        component.column === dimension.entity
          ? ("active" as const)
          : ("value" as const),
    };
    const empty = this.empty(expression);
    if (expression === undefined || empty !== undefined) {
      return { ...base, cohorts: [], average: [], ...(empty ? { empty } : {}) };
    }
    const axis = this.timeAxis([expression], grain);
    const opens = parseInstant(axis.window.startAt ?? axis.window.start);
    const closes = parseInstant(axis.window.endAt ?? axis.window.end);
    const buckets = axis.buckets.filter((b) => parseInstant(b) >= opens);
    const ended = (bucket: string): CohortCell["partial"] => {
      const start = parseInstant(bucket);
      const end = parseInstant(bucketEnd(bucket, grain));
      if (closes >= end) return undefined;
      return {
        elapsed: Number(((closes - start) * 1_000_000n) / (end - start)) / 1e6,
        through: formatWall(closes).slice(0, 19),
      };
    };
    const all: CohortRow[] = buckets.flatMap((start, i) => {
      const later = buckets.slice(i);
      const cut = this.cut({ values: later.map(() => 0) }, expression, later, grain);
      const partial = new Map((cut.partial ?? []).map((p) => [p.index, p]));
      const reached = cut.values.filter((v) => v !== null).length;
      const read = later
        .slice(0, reached)
        .map((bucket) => this.evaluate(expression, 0, [start, bucket]));
      if (read[0] === null || read[0] === undefined) return [];
      const first = read[0];
      const cells = read.map((raw, k): CohortCell => {
        const value = raw ?? 0;
        const p = partial.get(k);
        const bucket = later[k] as string;
        const cutoff = p
          ? { elapsed: p.elapsed, ...(p.through ? { through: p.through } : {}) }
          : ended(bucket);
        const period = { start: bucket.slice(0, 10), end: bucketEnd(bucket, grain).slice(0, 10) };
        return {
          value,
          share: divide(value, first),
          ...(cutoff ? { partial: { ...cutoff, period } } : {}),
        };
      });
      return [{ start, cells }];
    });
    const omitted = Math.max(0, all.length - MAX_COHORTS);
    const cohorts = all.slice(omitted);
    if (omitted > 0) {
      const file = this.project.dashboards.get(this.plan.dashboard);
      this.diagnostics.push({
        code: "HM5070",
        severity: "warning",
        message: `block "${plan.blockId}" has ${all.length} cohorts; the latest ${MAX_COHORTS} are drawn and ${omitted} left out`,
        ...(file
          ? { file: file.file, pointer: plan.pointer, ...file.document.locationOf(plan.pointer) }
          : {}),
        help: "use a coarser grain, such as month instead of week, or a shorter dashboard period",
        docs: docsCommand("HM5070"),
      });
    }
    const longest = Math.max(0, ...cohorts.map((c) => c.cells.length));
    const average: CohortCell[] = [];
    for (let k = 0; k < longest; k++) {
      const complete = cohorts.filter((c) => {
        const cell = c.cells[k];
        return cell !== undefined && cell.partial === undefined && cell.value !== null;
      });
      if (complete.length === 0) break;
      const value = complete.reduce((s, c) => s + (c.cells[k]?.value ?? 0), 0);
      const whole = complete.reduce((s, c) => s + (c.cells[0]?.value ?? 0), 0);
      average.push({ value, share: divide(value, whole) });
    }
    return {
      ...base,
      cohorts,
      average,
      ...(omitted > 0 ? { omitted } : {}),
      window:
        buckets[0] !== undefined && buckets[0] !== axis.buckets[0]
          ? {
              start: buckets[0],
              end: axis.window.end,
              ...(axis.window.endAt ? { endAt: axis.window.endAt } : {}),
            }
          : axis.window,
    };
  }

  private scatterColors(points: ScatterPoint[]): {
    colors: ScatterColor[];
    points: ScatterPoint[];
  } {
    const key = this.colorKey(points.map((p) => p.color ?? null));
    return {
      colors: key.entries.map(({ count, ...entry }) => ({ ...entry, points: count })),
      points: points.map((p) => ({
        ...p,
        group: key.slots.get(JSON.stringify(p.color ?? null)) ?? key.own,
      })),
    };
  }

  /**
   * The key of a column's values coloured one per value: the values most frequent first, then by
   * tie, then by key, each in palette slot 1 to 8 with a unique label; past eight, the seventh on
   * share one grey Other in slot 0. slots maps a value's JSON to its entry; values in Other have
   * none, and own is Other's index. ranked lists every value in that order with its count.
   */
  private colorKey(
    values: Key[],
    tie: (a: Key, b: Key) => number = () => 0,
  ): {
    entries: { key?: Key; label: string; slot: number; count: number }[];
    slots: Map<string, number>;
    own: number;
    ranked: { key: Key; points: number }[];
  } {
    const counts = new Map<string, { key: Key; points: number }>();
    for (const value of values) {
      const id = JSON.stringify(value);
      const found = counts.get(id) ?? { key: value, points: 0 };
      found.points++;
      counts.set(id, found);
    }
    const ranked = [...counts.values()].sort(
      (a, b) =>
        b.points - a.points || tie(a.key, b.key) || compareKey(a.key, b.key, this.compareText),
    );
    const own = ranked.length > SCATTER_COLORS ? ranked.slice(0, SCATTER_COLORS - 1) : ranked;
    const rest = ranked.slice(own.length);
    const slots = new Map(own.map((c, i) => [JSON.stringify(c.key), i]));
    const taken = new Set(
      own.flatMap((c) => (c.key === null || String(c.key) === "(empty)" ? [] : [String(c.key)])),
    );
    const unique = (...candidates: string[]) => {
      const [first] = candidates;
      let label = candidates.find((c) => !taken.has(c));
      for (let n = 2; label === undefined; n++) {
        if (!taken.has(`${first} #${n}`)) label = `${first} #${n}`;
      }
      taken.add(label);
      return label;
    };
    const labels = own.map((c) =>
      c.key === null
        ? undefined
        : String(c.key) === "(empty)"
          ? unique('"(empty)"')
          : String(c.key),
    );
    return {
      entries: [
        ...own.map((c, i) => ({
          key: c.key,
          label: labels[i] ?? unique("(empty)"),
          slot: i + 1,
          count: c.points,
        })),
        ...(rest.length === 0
          ? []
          : [
              {
                label: unique(`Other (${rest.length} more)`, `Other (${rest.length} more values)`),
                slot: 0,
                count: rest.reduce((n, c) => n + c.points, 0),
              },
            ]),
      ],
      slots,
      own: own.length,
      ranked,
    };
  }

  private additiveSql(name: string) {
    const file = this.project.metrics.get(name);
    return file?.spec?.type === "sql" && file.spec.additive ? file : undefined;
  }

  private checkAdditive(
    block: Block & { type: "table" },
    id: string,
    rows: TableRow[],
    totals: Record<string, Value>,
  ): void {
    for (const name of block.metrics) {
      const file = this.additiveSql(name);
      if (file === undefined) continue;
      const total = totals[name] ?? null;
      const sum = rows.reduce((acc, row) => acc + (row.values[name] ?? 0), 0);
      if (total === null || Math.abs(sum - total) <= 1e-9 * Math.max(1, Math.abs(total))) continue;
      const pointer = "/additive";
      this.diagnostics.push({
        code: "HM4003",
        severity: "warning",
        message: `metric "${name}" is declared additive, but the rows of table "${id}" add up to ${sum}, not the total ${total}`,
        file: file.file,
        pointer,
        ...file.document.locationOf(pointer),
        help: "set additive: false unless the SQL is a sum or a count",
        docs: docsCommand("HM4003"),
      });
    }
  }

  dashboardPeriod(): { range: RangeSpec; compare: QueryPlan["period"]["compare"] } {
    const param = this.plan.params.find((p) => p.kind === "period");
    const range = effectiveRange(
      this.plan.period.range,
      param?.kind === "period" ? param : undefined,
      this.context.bindings,
    );
    return { range, compare: this.plan.period.compare };
  }
}

type Common = Pick<BlockCommon, "id" | "title" | "titleValues" | "span" | "height">;

const MAX_POINTS = 1000;

function floatSumNoise(sum: Value, parts: Value[]): boolean {
  if (sum === null) return false;
  const values = parts.filter((v) => v !== null);
  const magnitude = values.reduce((a, b) => a + Math.abs(b), 0);
  return Math.abs(sum) <= values.length * Number.EPSILON * magnitude;
}
const GRAIN_RANK = { day: 0, week: 1, month: 2, quarter: 3, year: 4 } as const;
const MAX_SCATTER_POINTS = 5000;
const SCATTER_COLORS = 8;

const UNIT_LABELS = { day: "Day", week: "Week", month: "Month", quarter: "Quarter", year: "Year" };
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Control text per grain: the unit, with its anchor ("Year from Jul 1") when two share a unit. */
export function grainLabels(grains: ResolvedGrain[]): string[] {
  return grains.map((g) => {
    const unit = UNIT_LABELS[g.unit];
    if (!("anchor" in g) || grains.filter((o) => o.unit === g.unit).length < 2) return unit;
    const anchor =
      g.unit === "week"
        ? `${g.anchor.charAt(0).toUpperCase()}${g.anchor.slice(1, 3)}`
        : `${MONTHS[Number(g.anchor.slice(0, 2)) - 1]} ${Number(g.anchor.slice(3))}`;
    return `${unit} from ${anchor}`;
  });
}

function namedWindows(
  range: RangeSpec,
  compare: Comparison,
  context: ExecutionContext,
): ReturnType<typeof periodWindows> {
  const ended = periodWindows(range, compare, context, pageHorizon(context));
  return ended.current?.kind === "bounded" && ended.current.start === ended.current.end
    ? periodWindows(range, compare, context, undefined)
    : ended;
}

function periodFilter(
  filters: DashboardFilter[] | undefined,
  plan: QueryPlan,
  context: ExecutionContext,
  range: RangeSpec,
): { periodFilter: PeriodFilter } | Record<string, never> {
  const filter = filters?.find((f) => f.type === "period");
  if (filter === undefined) return {};
  const options = filter.options.map((option): PeriodOption => {
    const label = rangeName(option);
    let current: DateSpan | undefined;
    try {
      current = span(namedWindows(option, "none", context).current, context.timezone);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
    return {
      key: rangeKey(option),
      ...(label === undefined ? {} : { label }),
      ...(current ? { current } : {}),
    };
  });
  return {
    periodFilter: {
      id: filter.id,
      label: filter.label ?? "Period",
      options,
      selected: rangeKey(range),
    },
  };
}

function grainFilter(
  filters: DashboardFilter[] | undefined,
  plan: QueryPlan,
): { grainFilter: NonNullable<DashboardData["grainFilter"]> } | Record<string, never> {
  const filter = filters?.find((f) => f.type === "grain");
  if (filter === undefined) return {};
  const options = filter.options.map((g) => resolveGrain(g, plan.anchors));
  const labels = grainLabels(options);
  return {
    grainFilter: {
      id: filter.id,
      label: filter.label ?? "Grain",
      options: options.map(
        (g, i): GrainOption => ({ key: grainKey(g), label: labels[i] ?? g.unit }),
      ),
      selected: grainKey(resolveGrain(filter.default, plan.anchors)),
    },
  };
}

function segmentFilter(
  plan: QueryPlan,
  context: ExecutionContext,
): { segmentFilter: NonNullable<DashboardData["segmentFilter"]> } | Record<string, never> {
  const param = plan.params.find((p) => p.kind === "segment");
  if (param?.kind !== "segment") return {};
  const on = segmentValues(
    { ...param, names: param.segments.map((s) => s.name) },
    context.bindings,
  );
  return {
    segmentFilter: {
      id: param.id,
      label: param.label,
      options: param.segments.map(({ name, label }) => ({ name, label })),
      selected: param.segments.map((s) => s.name).filter((name) => on.includes(name)),
    },
  };
}

function selectFilters(
  filters: DashboardFilter[] | undefined,
  plan: QueryPlan,
  context: ExecutionContext,
  report: boolean,
): { selectFilters: NonNullable<DashboardData["selectFilters"]> } | Record<string, never> {
  const queries = new Map(plan.queries.map((q) => [q.id, q]));
  const shown = plan.params.flatMap((param) => {
    if (param.kind !== "select" || param.crossfilter || !bindsSelect(plan, param.id)) return [];
    const filter = filters?.find((f) => f.type === "select" && f.id === param.id);
    const values = selectValues({ ...param, source: "" }, context.bindings);
    const blocks = plan.blocks
      .filter((b) =>
        b.queryIds.some((id) => queries.get(id)?.params.some((p) => p.id === param.id)),
      )
      .map((b) => b.blockId);
    return [
      {
        id: param.id,
        label: filter?.label ?? columnLabel(param.column),
        multiple: param.multiple,
        selected: [...new Set(values.map((v) => optionKey(v, param.geos)))],
        ...(report ? { blocks } : {}),
      },
    ];
  });
  return shown.length === 0 ? {} : { selectFilters: shown };
}

/**
 * The labels of the select filters a page shows that leave a block as it is, because none of the
 * block's queries reads the filter's column (BlockCommon.unfiltered). Empty for a block with no
 * queries.
 */
export function unboundSelects(
  filters: DashboardFilter[] | undefined,
  plan: QueryPlan,
): (block: BlockPlan) => string[] {
  const queries = new Map(plan.queries.map((q) => [q.id, q]));
  const shown = plan.params.flatMap((param) =>
    param.kind === "select" && !param.crossfilter && bindsSelect(plan, param.id)
      ? [
          {
            id: param.id,
            label:
              filters?.find((f) => f.type === "select" && f.id === param.id)?.label ??
              columnLabel(param.column),
          },
        ]
      : [],
  );
  return (block) => {
    if (block.queryIds.length === 0) return [];
    const reads = { queries: block.queryIds.flatMap((q) => queries.get(q) ?? []) };
    return shown.filter(({ id }) => !bindsSelect(reads, id)).map(({ label }) => label);
  };
}

/**
 * The values of the categories a block draws, in drawing order (BlockCommon.pick), null where a
 * category holds none or is an Other or subtotal row. Undefined for a block without categories.
 */
export function pickValues(block: BlockData): (string | number | boolean | null)[] | undefined {
  const value = (v: string | number | boolean | null | undefined) =>
    v === undefined || v === "" ? null : v;
  if (block.type === "bar") {
    return block.axis.kind === "category" ? block.axis.categories.map(value) : undefined;
  }
  if (block.type === "pie" || block.type === "donut") {
    return [...block.slices.map((s) => value(s.key)), ...(block.other ? [null] : [])];
  }
  if (block.type === "bar_list" || block.type === "heatmap") {
    return block.rows.map((r) => value(r.key));
  }
  if (block.type === "table") {
    return block.rows.map((r) => (r.kind === undefined ? value(r.keys[0]) : null));
  }
  if (block.type === "map") {
    return block.regions.map((r) => value(block.match.find((m) => m.region === r.id)?.key));
  }
  return undefined;
}

/** Each block a crossfilter filter names, with the key each of its categories binds. */
function withPicks(
  blocks: BlockData[],
  plan: QueryPlan,
  hidden: ReadonlyMap<string, Key[]>,
): BlockData[] {
  return blocks.map((block) => {
    const param = plan.params.find(
      (p) => p.kind === "select" && p.crossfilter?.includes(block.id) === true,
    );
    const values = pickValues(block);
    if (param?.kind !== "select" || values === undefined) return block;
    const keys = values.map((v) => (v === null ? null : optionKey(v, param.geos)));
    const more = (hidden.get(block.id) ?? []).filter(
      (v): v is string | number | boolean => v !== null && v !== "",
    );
    return { ...block, pick: { id: param.id, keys, ...(more.length === 0 ? {} : { more }) } };
  });
}

export function columnLabel(column: string): string {
  const text = column.replaceAll("_", " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * assemble with the point-in-time metrics given rather than derived from the metric specs, for
 * callers whose project carries portable metrics instead of full specs.
 */
export function assembleWith(
  project: Project,
  plan: QueryPlan,
  results: ReadonlyMap<string, QueryResult>,
  context: ExecutionContext,
  pointMetrics: ReadonlySet<string>,
  textOrder?: readonly string[],
  queried = true,
  textFit = true,
): {
  data?: DashboardData;
  diagnostics: Diagnostic[];
  others?: OtherRequest[];
  /** By block id, the metrics an Other row folds. */
  folded: ReadonlyMap<string, ReadonlySet<string>>;
} {
  const file = project.dashboards.get(plan.dashboard);
  const spec = file?.spec;
  const config = project.config.spec;
  if (spec === undefined || config === undefined) return { diagnostics: [], folded: new Map() };
  const assembler = new Assembler(
    project,
    plan,
    results,
    context,
    textComparer(config.locale, textOrder),
    queried,
  );
  const period = assembler.dashboardPeriod();
  const blocks: BlockData[] = [];
  const shown = new Set<string>();
  const changesOnly = new Set<string>();
  const leaves = leafBlocks(spec.blocks);
  const unbound = file?.report === undefined ? unboundSelects(spec.filters, plan) : () => [];
  for (const blockPlan of plan.blocks) {
    const block = leaves.find((p) => blockId(p.block, p.index) === blockPlan.blockId)?.block;
    if (block === undefined) continue;
    const unfiltered = block.type === "text" ? [] : unbound(blockPlan);
    const common: Common = {
      id: blockPlan.blockId,
      ...(block.title === undefined ? {} : { title: block.title }),
      ...("subtitle" in block && block.subtitle !== undefined ? { subtitle: block.subtitle } : {}),
      ...(blockPlan.title ? { titleValues: assembler.referenceValues(blockPlan.title) } : {}),
      span: block.span ?? (block.type === "kpi" ? 3 : 12),
      ...("height" in block && block.height !== undefined ? { height: block.height } : {}),
      ...(unfiltered.length > 0 ? { unfiltered } : {}),
    };
    for (const { name, field } of titleReferences(block.title)) {
      if (name !== undefined) (field === "change_pct" ? changesOnly : shown).add(name);
    }
    if (block.type === "kpi") {
      shown.add(block.metric);
      blocks.push(assembler.kpi(block, blockPlan, common));
    } else if (block.type === "line" || block.type === "area") {
      for (const m of block.metrics) shown.add(m);
      blocks.push(
        assembler.series(block, blockPlan, (b, p) => assembler.line(b as typeof block, p, common)),
      );
    } else if (block.type === "bar") {
      for (const m of block.metrics) shown.add(m);
      blocks.push(
        assembler.series(block, blockPlan, (b, p) => assembler.bar(b as typeof block, p, common)),
      );
    } else if (block.type === "pie" || block.type === "donut") {
      shown.add(block.metric);
      blocks.push(assembler.pie(block, blockPlan, common));
    } else if (block.type === "bar_list") {
      shown.add(block.metric);
      blocks.push(assembler.barList(block, blockPlan, common));
    } else if (block.type === "table") {
      for (const m of block.metrics) shown.add(m);
      blocks.push(assembler.table(block, blockPlan, common));
    } else if (block.type === "map") {
      if (mapCategory(project, block) === undefined) for (const m of mapValues(block)) shown.add(m);
      blocks.push(assembler.map(block, blockPlan, common));
    } else if (block.type === "scatter") {
      shown.add(block.x).add(block.y);
      if (block.size !== undefined) shown.add(block.size);
      blocks.push(assembler.scatter(block, blockPlan, common));
    } else if (block.type === "cohort") {
      shown.add(block.metric);
      blocks.push(assembler.cohort(block, blockPlan, common));
    } else if (block.type === "text") {
      for (const { name, field } of textReferences(block.markdown)) {
        if (name !== undefined) (field === "change_pct" ? changesOnly : shown).add(name);
      }
      blocks.push(assembler.text(block, blockPlan, common));
    } else if (block.type === "waterfall") {
      shown.add(block.metric);
      for (const m of block.steps) shown.add(m);
      blocks.push(assembler.waterfall(block, blockPlan, common));
    } else if (block.type === "funnel") {
      for (const m of block.steps) shown.add(m);
      blocks.push(assembler.funnel(block, blockPlan, common));
    } else if (block.type === "heatmap") {
      if (assembler.metric(block.value) !== undefined) shown.add(block.value);
      blocks.push(assembler.heatmap(block, blockPlan, common));
    }
  }

  assembler.literalNumbers(leaves, blocks);
  const layoutGroups = groupLayouts(spec.blocks);
  const metrics: Record<string, MetricInfo> = {};
  for (const name of [...new Set([...shown, ...changesOnly])].sort()) {
    const metric = assembler.metric(name);
    if (metric === undefined) continue;
    metrics[name] = {
      name,
      label: metric.label,
      ...(metric.description === undefined ? {} : { description: metric.description }),
      format: shownFormat(metric, config.currency),
      better: metric.better,
      ...(pointMetrics.has(name) ? { nature: "point" as const } : {}),
    };
  }

  const currencies = new Set(
    [...shown].flatMap((name) => {
      const format = metrics[name]?.format;
      return format?.type === "currency" && format.currency !== undefined ? [format.currency] : [];
    }),
  );

  const dated = context.undated !== true;
  const named = dated ? namedWindows(period.range, period.compare, context) : undefined;
  const current = span(named?.current, context.timezone);
  const previous = span(named?.previous, context.timezone);
  const through = asOfTime(context, plan);
  const data: DashboardData = {
    version: DASHBOARD_DATA_VERSION,
    name: plan.dashboard,
    title: spec.title,
    ...(spec.description === undefined ? {} : { description: spec.description }),
    project: config.name ?? "",
    ...(dated ? { asOf: context.asOf } : {}),
    ...(through === undefined ? {} : { asOfTime: through }),
    horizons: context.horizons ?? [],
    period: {
      range: period.range,
      compare: period.compare,
      ...(current ? { current } : {}),
      ...(previous ? { previous } : {}),
    },
    locale: config.locale,
    currency: config.currency,
    ...(currencies.size > 0 ? { currencies: [...currencies] } : {}),
    timezone: plan.timezone,
    anchors: plan.anchors,
    ...grainFilter(spec.filters, plan),
    ...(dated ? periodFilter(spec.filters, plan, context, period.range) : {}),
    ...segmentFilter(plan, context),
    ...selectFilters(spec.filters, plan, context, file?.report !== undefined),
    metrics,
    blocks: withPicks(blocks, plan, assembler.hidden),
    ...(layoutGroups.length > 0 ? { layoutGroups } : {}),
    ...(file?.report === undefined
      ? {}
      : { report: { breaks: pageBreaks(file.report.breaks, leaves) } }),
  };
  if (queried && textFit) {
    assembler.textFits(
      data,
      new Set(
        leaves.flatMap(({ block: b, index: i }) =>
          "split" in b && b.split !== undefined ? [blockId(b, i)] : [],
        ),
      ),
      layoutGroups,
    );
  }
  const others = [...assembler.requests.values()];
  return {
    data,
    diagnostics: assembler.diagnostics,
    ...(others.length > 0 ? { others } : {}),
    folded: assembler.folded,
  };
}

function shownFormat(metric: Metric, currency: string | undefined): MetricInfo["format"] {
  return metric.format.type === "currency"
    ? { ...metric.format, currency: metric.format.currency ?? currency }
    : metric.format;
}

function pageBreaks(breaks: readonly number[], leaves: readonly PlacedBlock[]): string[] {
  return breaks.flatMap((top) => {
    const first = leaves.find(
      ({ pointer }) => pointer === `/blocks/${top}` || pointer.startsWith(`/blocks/${top}/`),
    );
    return first === undefined ? [] : [blockId(first.block, first.index)];
  });
}

function groupLabels(block: Block & { type: "line" | "area" | "bar" }): {
  groups?: SeriesGroup[];
  ordered?: true;
} {
  return {
    ...(block.groups === undefined
      ? {}
      : { groups: block.groups.map((g) => ({ label: g.label })) }),
    ...(block.split_order === undefined ? {} : { ordered: true as const }),
  };
}

function splitOrder(
  order: readonly (string | number | boolean)[] | undefined,
  series: Series[],
): Series[] {
  if (order === undefined) return series;
  const labels = order.map(String);
  const rank = (s: Series) => {
    const at = labels.indexOf(s.label);
    return at < 0 ? labels.length : at;
  };
  return series
    .map((s, at) => ({ s, at, rank: rank(s) }))
    .sort((a, b) => a.rank - b.rank || a.at - b.at)
    .map(({ s }) => s);
}

function groupOrder(series: Series[]): Series[] {
  if (!series.some((s) => s.group !== undefined)) return series;
  const out: Series[] = [];
  const placed = new Set<number>();
  for (const s of series) {
    if (s.group === undefined) {
      out.push(s);
      continue;
    }
    const index = s.group.index;
    if (placed.has(index)) continue;
    placed.add(index);
    out.push(
      ...series
        .filter((t) => t.group?.index === index)
        .sort((a, b) => (a.group?.step ?? 0) - (b.group?.step ?? 0)),
    );
  }
  return out;
}
