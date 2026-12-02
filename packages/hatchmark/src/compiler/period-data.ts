import type {
  DashboardData,
  DateSpan,
  TextValue,
  Value,
} from "@hatchmark/render/compiler/dashboard-data.js";
import type { Dashboard, Format, Project, ReadEdge } from "../spec/index.js";
import { assembleWith } from "./assemble.js";
import { cellUnscaled, decimalNumber, floatSum, numberUnscaled } from "./decimal.js";
import { formatWall, fromLocal, parseInstant, toLocal } from "./instants.js";
import type { SelectValue } from "./params.js";
import { rangeKey } from "./periods.js";
import type {
  ExecutionContext,
  MeasureComponent,
  ParamBindings,
  PlannedQuery,
  QueryPlan,
  QueryResult,
  SnapshotEvaluation,
} from "./plan.js";
import { withReadDays } from "./reads.js";
import { bucketStart, queryBounds, type WindowBounds } from "./windows.js";

/**
 * What a static page embeds so its period filter works without a server.
 *
 * - Presets: the dashboard run once per preset, exactly as build runs it, so every metric (count
 *   distinct and median included) is computed by the executor. The browser only redraws.
 * - Custom ranges: day-grain aggregates of every query the period filter windows ("day cubes"),
 *   and the plan. The browser answers each planned query from its cube (cubeResult) and assembles
 *   DashboardData with the same assemble() build uses. Components that cannot be re-aggregated
 *   (count_distinct, median, non-additive SQL) are null for a custom range: the page shows "—"
 *   and says to pick a preset. Live arbitrary ranges come with serve (phase 2).
 *
 * Plain JSON, deterministic for identical input.
 */
export const PERIOD_DATA_VERSION = 1;

export type Key = string | number | boolean | null;

/**
 * Day-grain aggregates of one query shape, column by column: one entry per day and group that has
 * rows. Days are counted from CustomRangeData.span.start.
 */
export interface DayCube {
  /** The query's column and region dimensions, in order; the day comes first and is not listed. */
  columns: string[];
  days: number[];
  /**
   * For a match-report row count whose operands window different date columns: each operand's day
   * per entry (null when the rows fail its filters), aligned with days. An entry counts in a range
   * when any of its days falls inside; days holds the earliest.
   */
  sets?: (number | null)[][];
  /** One array per column dimension, aligned with days. */
  keys: Key[][];
  /**
   * For a cube of a dashboard whose multiple select filters combine sets of values: the index in
   * keys of each filter's option keys, by filter id (null for rows no option keeps).
   */
  selects?: Record<string, number>;
  /**
   * For a snapshot query (SnapshotEvaluation): each entry's snapshot, aligned with days. An entry
   * then holds one group's aggregate at one snapshot.
   */
  instants?: string[];
  /** For a snapshot query: every snapshot of the source in the span, whether or not rows pass. */
  snapshots?: { days: number[]; instants: string[] };
  /** One array per measure component, by component id, aligned with days. */
  values: Record<string, Value[]>;
  /** What SQL components that add up give over no rows (QueryResult.empty). */
  empty?: Record<string, number | null>;
  /** Components of a floating SQL type (QueryResult.floats). */
  floats?: string[];
  /** Components of an integer or DECIMAL SQL type, with their scale (QueryResult.decimals). */
  decimals?: Record<string, number>;
  /** Unscaled integers in text, as QueryResult.scaled, aligned with days. */
  scaled?: Record<string, (string | null)[]>;
  /** Float sums before the 15-digit rule, as QueryResult.unrounded, aligned with days. */
  unrounded?: Record<string, (number | null)[]>;
}

/** The part of a metric assembly reads: its label, format and direction. */
export interface PortableMetric {
  type: string;
  label: string;
  description?: string;
  format: Format;
  better: "up" | "down" | "neutral";
  additive?: boolean;
  /** A ratio's operands. */
  numerator?: string;
  denominator?: string;
  nature?: "point";
  edge?: ReadEdge;
}

export interface CustomRangeData {
  /** The days a custom range may cover: the first day with data through the as-of date. */
  span: DateSpan;
  dashboard: Dashboard;
  metrics: Record<string, PortableMetric>;
  project: { name: string; locale: string; currency: string };
  /** The dashboard's plan, without SQL text and metric filters (the cubes already applied them). */
  plan: QueryPlan;
  context: ExecutionContext;
  /** Each planned query's day cube, or its result when the period filter does not window it. */
  queries: Record<string, { cube: string } | { result: QueryResult }>;
  cubes: Record<string, DayCube>;
  /** Metrics a custom range cannot compute from day aggregates, sorted. */
  presetOnly: string[];
  /**
   * Every text value in the cubes and results, in the order the build sorts them in the project
   * locale, so a browser orders keys like the build whatever collation data it has.
   */
  textOrder: string[];
}

export interface PeriodData {
  version: typeof PERIOD_DATA_VERSION;
  /** The period filter's id: its query parameter in the page URL. */
  filter: string;
  /** Every preset's data, by rangeKey. */
  presets: Record<string, DashboardData>;
  custom?: CustomRangeData;
}

/** Days from 0001-01-01, for day offsets; years below 100 stay themselves. */
export function dayNumber(date: string): number {
  const [y = 1, m = 1, d = 1] = date.split("-").map(Number);
  const t = new Date(0);
  t.setUTCFullYear(y, m - 1, d);
  return Math.round(t.getTime() / 86_400_000);
}

export function dayText(day: number): string {
  const t = new Date(day * 86_400_000);
  const y = t.getUTCFullYear();
  return `${String(y).padStart(4, "0")}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(t.getUTCDate()).padStart(2, "0")}`;
}

/**
 * A planned query's result for a custom range, from its day cube: the cube's rows inside the
 * query's window, bucketed at the query's grains and grouped by its grouping sets, each component
 * re-aggregated (sum and count add up, min and max take the extreme). Matches the executor: an
 * empty grand total still has a row, sums and counts of no rows are 0, and components that cannot
 * be re-aggregated are null. Undefined when the query has no window (all_time compared).
 */
export function cubeResult(
  query: PlannedQuery,
  cube: DayCube,
  spanStart: string,
  context: ExecutionContext,
  bounds = queryBounds(query, context),
): QueryResult | undefined {
  if (bounds === undefined) return undefined;
  const origin = dayNumber(spanStart);
  const dayOf = (bound: string, up: boolean): number => {
    if (!bound.endsWith("Z")) return dayNumber(bound) - origin;
    const wall = formatWall(toLocal(parseInstant(bound), context.timezone));
    const cut = up && !wall.endsWith("T00:00:00.000000") ? 1 : 0;
    return dayNumber(wall.slice(0, 10)) - origin + cut;
  };
  const lo = bounds.kind === "bounded" ? dayOf(bounds.start, false) : -Infinity;
  const hi = bounds.end === undefined ? Infinity : dayOf(bounds.end, true);
  if (query.evaluation !== undefined) {
    const exact = (bound: string | undefined) =>
      bound?.endsWith("Z") === true ? parseInstant(bound) : undefined;
    const window = {
      lo,
      hi,
      from: bounds.kind === "bounded" ? exact(bounds.start) : undefined,
      to: exact(bounds.end),
      timezone: context.timezone,
    };
    return snapshotCubeResult(query, query.evaluation, cube, origin, window);
  }
  const components = query.measures.flatMap((m) => m.components);
  const dims = query.dimensions;
  const texts = new Map<number, string>();
  const buckets = new Map<string, string>();
  let columns = 0;
  const columnAt = dims.map((d) => (d.kind !== "time" ? columns++ : -1));
  const groups = query.groupingSets.map(() => new Map<string, { keys: Key[]; rows: number[] }>());
  for (let i = 0; i < cube.days.length; i++) {
    const day = cube.sets
      ? (cube.sets.map((s) => s[i] ?? null).find((d) => d !== null && d >= lo && d < hi) ??
        -Infinity)
      : (cube.days[i] ?? 0);
    if (day < lo || day >= hi) continue;
    let text = texts.get(day);
    if (text === undefined) {
      text = dayText(origin + day);
      texts.set(day, text);
    }
    const values = dims.map((d, k): Key => {
      if (d.kind !== "time") return cube.keys[columnAt[k] ?? -1]?.[i] ?? null;
      const memo = `${JSON.stringify(d.grain)}|${text}`;
      let start = buckets.get(memo);
      if (start === undefined) {
        start = bucketStart(text as string, d.grain);
        buckets.set(memo, start);
      }
      return start;
    });
    query.groupingSets.forEach((set, s) => {
      const keys = values.map((v, k) => (set.includes(k) ? v : null));
      const id = JSON.stringify(keys);
      const group = groups[s]?.get(id) ?? { keys, rows: [] };
      group.rows.push(i);
      groups[s]?.set(id, group);
    });
  }
  const aggregate = (c: MeasureComponent, rows: number[]) => reaggregate(cube, c, rows);
  const rows: unknown[][] = [];
  const members: number[][] = [];
  const groupingSet: number[] = [];
  query.groupingSets.forEach((set, s) => {
    const found = [...(groups[s]?.values() ?? [])];
    if (set.length === 0 && found.length === 0)
      found.push({ keys: dims.map(() => null), rows: [] });
    found.sort((a, b) => compareRow(a.keys, b.keys));
    for (const group of found) {
      rows.push([...group.keys, ...components.map((c) => aggregate(c, group.rows))]);
      members.push(group.rows);
      groupingSet.push(s);
    }
  });
  return {
    columns: [
      ...dims.map((d) => ({
        name: d.column,
        type: d.kind === "time" ? ("date" as const) : ("string" as const),
      })),
      ...components.map((c) => ({ name: c.id, type: "number" as const })),
    ],
    rows,
    ...(query.groupingSets.length > 1 ? { groupingSet } : {}),
    ...(cube.empty === undefined ? {} : { empty: cube.empty }),
    ...(cube.floats ? { floats: cube.floats } : {}),
    ...exactColumns(cube, components, members, rows, dims.length),
  };
}

type Aggregates = Pick<
  DayCube,
  "values" | "empty" | "floats" | "decimals" | "scaled" | "unrounded"
>;

/**
 * What a re-aggregated result keeps beyond its numbers, as the executor sends it: each summed
 * integer or DECIMAL cell's unscaled integer when its number cannot spell it, and each summed
 * float cell's sum before the 15-digit rule when that differs.
 */
function exactColumns(
  source: Aggregates,
  components: readonly MeasureComponent[],
  members: readonly number[][],
  rows: readonly unknown[][],
  width: number,
): Pick<QueryResult, "decimals" | "scaled" | "unrounded" | "rounding"> {
  const decimals: Record<string, number> = {};
  const scaled: Record<string, (string | null)[]> = {};
  const unrounded: Record<string, (number | null)[]> = {};
  const rounding: Record<string, (number | null)[]> = {};
  components.forEach((c, k) => {
    if (c.reaggregate !== "sum") return;
    const cell = (r: number) => rows[r]?.[width + k];
    const scale = source.decimals?.[c.id];
    if (scale !== undefined) {
      decimals[c.id] = scale;
      const texts = members.map((group, r) => {
        const total = unscaledSum(source, c, group, scale);
        const value = cell(r);
        return total === undefined ||
          (typeof value === "number" && numberUnscaled(value, scale) === total)
          ? null
          : String(total);
      });
      if (texts.some((t) => t !== null)) scaled[c.id] = texts;
      return;
    }
    if (!source.floats?.includes(c.id)) return;
    const sums = members.map((group, r) => {
      const sum = rawSum(source, c, group);
      return sum === null || sum === cell(r) ? null : sum;
    });
    if (sums.some((v) => v !== null)) unrounded[c.id] = sums;
    const values = source.values[c.id] ?? [];
    const raw = source.unrounded?.[c.id];
    const bounds = members.map((group) => {
      const bound = group.reduce((total, i) => {
        const v = values[i] ?? null;
        return (raw?.[i] ?? null) !== null || v === null ? total : total + halfDigit(v);
      }, 0);
      return bound > 0 ? bound : null;
    });
    if (bounds.some((v) => v !== null)) rounding[c.id] = bounds;
  });
  return {
    ...(Object.keys(decimals).length > 0 ? { decimals } : {}),
    ...(Object.keys(scaled).length > 0 ? { scaled } : {}),
    ...(Object.keys(unrounded).length > 0 ? { unrounded } : {}),
    ...(Object.keys(rounding).length > 0 ? { rounding } : {}),
  };
}

function halfDigit(value: number): number {
  if (value === 0 || !Number.isFinite(value)) return 0;
  return 0.5 * 10 ** (Number(value.toExponential(14).split("e")[1]) - 14);
}

function rawSum(source: Aggregates, c: MeasureComponent, rows: number[]): number | null {
  const values = source.values[c.id] ?? [];
  const raw = source.unrounded?.[c.id];
  const terms = rows.flatMap((i) => {
    const v = raw?.[i] ?? values[i] ?? null;
    return v === null ? [] : [v];
  });
  return terms.length === 0 ? null : floatSum(terms);
}

function reaggregate(source: Aggregates, c: MeasureComponent, rows: number[]): Value {
  const values = source.values[c.id] ?? [];
  if (c.reaggregate === "none") return null;
  const exact = c.reaggregate === "sum" ? exactSum(source, c, rows) : undefined;
  if (exact !== undefined) return exact;
  if (c.reaggregate === "sum") {
    const sum = rawSum(source, c, rows);
    if (sum !== null) return executorFloat(sum, source, c);
  }
  let acc: number | null = null;
  for (const i of rows) {
    const v = values[i] ?? null;
    if (v === null) continue;
    acc =
      acc === null
        ? v
        : c.reaggregate === "sum"
          ? acc + v
          : c.reaggregate === "min"
            ? Math.min(acc, v)
            : Math.max(acc, v);
  }
  if (acc !== null) return c.reaggregate === "sum" ? executorFloat(acc, source, c) : acc;
  if (rows.length === 0 && source.empty?.[c.id] !== undefined) return source.empty[c.id] ?? null;
  return c.aggregate === "sum" || c.aggregate === "count" ? 0 : null;
}

/**
 * A planned query run for one window with its keyed select filters unbound, grouped by their
 * columns too (in every grouping set): for windows that end within a day, which day cubes cannot
 * answer. keys gives, by filter id, the index in each row of the filter's option key (null for
 * rows no option keeps), appended after the result's own columns.
 */
export interface KeyedResult extends QueryResult {
  keys: Record<string, number>;
  /** For each grouping set of the planned query, the grouping set of these rows that holds it. */
  sets: number[];
  /**
   * count_distinct components that add up across keys: no value they count appears under two keys
   * of any keyed filter, anywhere in the data.
   */
  adds?: string[];
}

/**
 * A planned query's result from its KeyedResult for the chosen keys of each keyed filter ([] keeps
 * every row): the rows kept, grouped back by the query's own dimensions and grouping sets, each
 * component re-aggregated as cubeResult does.
 */
export function keyedResult(
  query: PlannedQuery,
  keyed: KeyedResult,
  chosen: Record<string, readonly string[]>,
): QueryResult {
  const width = query.dimensions.length;
  const adds = new Set(keyed.adds);
  const components = query.measures.flatMap((m) =>
    m.components.map(
      (c): MeasureComponent =>
        adds.has(c.id) ? { ...c, aggregate: "count", reaggregate: "sum" } : c,
    ),
  );
  const at = new Map(keyed.columns.map((c, i) => [c.name, i]));
  const tests = Object.entries(keyed.keys).flatMap(([id, index]) => {
    const keys = new Set(chosen[id] ?? []);
    return keys.size === 0 ? [] : [{ index, keys }];
  });
  const source: Aggregates = {
    values: Object.fromEntries(
      components.map((c) => [
        c.id,
        keyed.rows.map((row) => {
          const v = row[at.get(c.id) ?? -1];
          return typeof v === "number" ? v : null;
        }),
      ]),
    ),
    ...(keyed.empty ? { empty: keyed.empty } : {}),
    ...(keyed.floats ? { floats: keyed.floats } : {}),
    ...(keyed.decimals ? { decimals: keyed.decimals } : {}),
    ...(keyed.scaled ? { scaled: keyed.scaled } : {}),
    ...(keyed.unrounded ? { unrounded: keyed.unrounded } : {}),
  };
  const groups = query.groupingSets.map(() => new Map<string, { keys: Key[]; rows: number[] }>());
  keyed.rows.forEach((row, r) => {
    if (!tests.every((t) => typeof row[t.index] === "string" && t.keys.has(row[t.index] as string)))
      return;
    const from = keyed.groupingSet?.[r] ?? 0;
    query.groupingSets.forEach((set, s) => {
      if (keyed.sets[s] !== from) return;
      const keys = (row.slice(0, width) as Key[]).map((v, k) => (set.includes(k) ? v : null));
      const id = JSON.stringify(keys);
      const group = groups[s]?.get(id) ?? { keys, rows: [] };
      group.rows.push(r);
      groups[s]?.set(id, group);
    });
  });
  const rows: unknown[][] = [];
  const members: number[][] = [];
  const groupingSet: number[] = [];
  query.groupingSets.forEach((set, s) => {
    const found = [...(groups[s]?.values() ?? [])];
    if (set.length === 0 && found.length === 0)
      found.push({ keys: query.dimensions.map(() => null), rows: [] });
    found.sort((a, b) => compareRow(a.keys, b.keys));
    for (const group of found) {
      rows.push([...group.keys, ...components.map((c) => reaggregate(source, c, group.rows))]);
      members.push(group.rows);
      groupingSet.push(s);
    }
  });
  return {
    columns: [
      ...keyed.columns.slice(0, width),
      ...components.map(
        (c) => keyed.columns[at.get(c.id) ?? -1] ?? { name: c.id, type: "number" as const },
      ),
    ],
    rows,
    ...(query.groupingSets.length > 1 ? { groupingSet } : {}),
    ...(keyed.empty ? { empty: keyed.empty } : {}),
    ...(keyed.floats ? { floats: keyed.floats } : {}),
    ...exactColumns(source, components, members, rows, width),
  };
}

function innerCombine(c: MeasureComponent): "sum" | "min" | "max" | undefined {
  if (c.aggregate === "sum" || c.aggregate === "count") return "sum";
  return c.aggregate === "min" || c.aggregate === "max" ? c.aggregate : undefined;
}

/**
 * True when a snapshot query's component can be answered from its day cube: its aggregate combines
 * across groups at one snapshot (sum and count add up, min and max take the extreme).
 */
export function snapshotCubeable(c: MeasureComponent): boolean {
  return innerCombine(c) !== undefined;
}

function snapshotCubeResult(
  query: PlannedQuery,
  evaluation: SnapshotEvaluation,
  cube: DayCube,
  origin: number,
  window: {
    lo: number;
    hi: number;
    from: bigint | undefined;
    to: bigint | undefined;
    timezone: string;
  },
): QueryResult {
  const components = query.measures.flatMap((m) => m.components);
  const single = evaluation.pick === "last" || evaluation.pick === "first";
  const decimals: Record<string, number> = Object.fromEntries(
    components.flatMap((c) => {
      const scale = cube.decimals?.[c.id];
      return single && scale !== undefined && innerCombine(c) === "sum" ? [[c.id, scale]] : [];
    }),
  );
  const scaled: Record<string, (string | null)[]> = {};
  const dims = query.dimensions;
  let columns = 0;
  const columnAt = dims.map((d) => (d.kind !== "time" ? columns++ : -1));
  const at = (instant: string) =>
    instant.length === 10
      ? fromLocal(parseInstant(instant), window.timezone)
      : parseInstant(instant);
  const inside = (day: number | undefined, instant: string) =>
    day !== undefined &&
    (window.from === undefined ? day >= window.lo : at(instant) >= window.from) &&
    (window.to === undefined ? day < window.hi : at(instant) < window.to);
  const markers = (cube.snapshots?.days ?? []).flatMap((day, i) => {
    const instant = cube.snapshots?.instants[i] ?? "";
    return inside(day, instant) ? [{ day, instant }] : [];
  });
  const entries = cube.days.flatMap((day, i) => (inside(day, cube.instants?.[i] ?? "") ? [i] : []));
  const rows: unknown[][] = [];
  const groupingSet: number[] = [];
  query.groupingSets.forEach((set, s) => {
    const times = set.filter((d) => dims[d]?.kind === "time");
    const others = set.filter((d) => dims[d]?.kind !== "time");
    const bucketOf = (day: number): Key[] =>
      times.map((d) => {
        const dim = dims[d];
        return dim?.kind === "time" ? bucketStart(dayText(origin + day), dim.grain) : null;
      });
    const groupOf = (i: number): Key[] =>
      others.map((d) => cube.keys[columnAt[d] ?? -1]?.[i] ?? null);
    const buckets = new Map<string, { keys: Key[]; instants: Set<string> }>();
    for (const { day, instant } of markers) {
      const keys = bucketOf(day);
      const id = JSON.stringify(keys);
      const bucket = buckets.get(id) ?? { keys, instants: new Set<string>() };
      bucket.instants.add(instant);
      buckets.set(id, bucket);
    }
    const chosen = new Map<string, { keys: Key[]; instants: string[] }>();
    for (const [id, { keys, instants }] of buckets) {
      const sorted = [...instants].sort();
      const picked =
        evaluation.pick === "last"
          ? sorted.slice(-1)
          : evaluation.pick === "first"
            ? sorted.slice(0, 1)
            : sorted;
      chosen.set(id, { keys, instants: picked });
    }
    const domain = new Map<string, Key[]>();
    if (others.length === 0) domain.set("[]", []);
    for (const i of entries) {
      const keys = groupOf(i);
      domain.set(JSON.stringify(keys), keys);
    }
    const acc = new Map<string, (number | null)[]>();
    const exact = new Map<string, (bigint | null)[]>();
    for (const i of entries) {
      const instant = cube.instants?.[i] ?? "";
      const bucket = JSON.stringify(bucketOf(cube.days[i] ?? 0));
      if (!chosen.get(bucket)?.instants.includes(instant)) continue;
      const id = JSON.stringify([bucket, instant, JSON.stringify(groupOf(i))]);
      const sums = acc.get(id) ?? components.map(() => null);
      const units = exact.get(id) ?? components.map(() => null);
      components.forEach((c, j) => {
        const v = cube.values[c.id]?.[i] ?? null;
        const combine = innerCombine(c);
        const prior = sums[j] ?? null;
        if (v === null || combine === undefined) return;
        const scale = cube.decimals?.[c.id];
        const unscaled =
          scale === undefined ? null : cellUnscaled(v, cube.scaled?.[c.id]?.[i], scale);
        if (combine === "sum" && scale !== undefined && unscaled !== null) {
          const total = (units[j] ?? 0n) + unscaled;
          units[j] = total;
          sums[j] = decimalNumber(total, scale);
          return;
        }
        sums[j] =
          prior === null
            ? v
            : combine === "sum"
              ? prior + v
              : combine === "min"
                ? Math.min(prior, v)
                : Math.max(prior, v);
      });
      acc.set(id, sums);
      exact.set(id, units);
    }
    const found: Key[][] = [];
    const values: Value[][] = [];
    const texts: (string | null)[][] = [];
    for (const [bucketId, bucket] of chosen) {
      for (const [groupId, group] of domain) {
        found.push(
          dims.map((_, d) => {
            const t = times.indexOf(d);
            if (t >= 0) return bucket.keys[t] ?? null;
            const o = others.indexOf(d);
            return o >= 0 ? (group[o] ?? null) : null;
          }),
        );
        const cells = components.map((c, j) => {
          if (innerCombine(c) === undefined) return null;
          const empty = c.aggregate === "sum" || c.aggregate === "count" ? 0 : null;
          const at = bucket.instants
            .map((instant) => acc.get(JSON.stringify([bucketId, instant, groupId]))?.[j] ?? empty)
            .filter((v): v is number => v !== null);
          if (at.length === 0) return null;
          if (evaluation.pick === "avg") {
            return executorFloat(at.reduce((a, v) => a + v, 0) / at.length, cube, c, true);
          }
          if (evaluation.pick === "min") return Math.min(...at);
          if (evaluation.pick === "max") return Math.max(...at);
          return executorFloat(at[0] ?? 0, cube, c);
        });
        values.push(cells);
        texts.push(
          components.map((c, j) => {
            const scale = decimals[c.id];
            const value = cells[j];
            if (scale === undefined || typeof value !== "number") return null;
            const instant = bucket.instants[0];
            const units = exact.get(JSON.stringify([bucketId, instant, groupId]))?.[j] ?? 0n;
            return numberUnscaled(value, scale) === units ? null : String(units);
          }),
        );
      }
    }
    const order = found.map((_, i) => i).sort((a, b) => compareRow(found[a] ?? [], found[b] ?? []));
    for (const i of order) {
      components.forEach((c, j) => {
        if (decimals[c.id] === undefined) return;
        const column = scaled[c.id] ?? [];
        column[rows.length] = texts[i]?.[j] ?? null;
        scaled[c.id] = column;
      });
      rows.push([...(found[i] ?? []), ...(values[i] ?? [])]);
      groupingSet.push(s);
    }
  });
  for (const [id, column] of Object.entries(scaled)) {
    if (column.every((t) => t === null)) delete scaled[id];
    else for (let i = 0; i < rows.length; i++) column[i] ??= null;
  }
  if (dims.length === 0 && rows.length === 0) rows.push(components.map(() => null));
  for (const column of Object.values(scaled)) {
    for (let i = 0; i < rows.length; i++) column[i] ??= null;
  }
  return {
    columns: [
      ...dims.map((d) => ({
        name: d.column,
        type: d.kind === "time" ? ("date" as const) : ("string" as const),
      })),
      ...components.map((c) => ({ name: c.id, type: "number" as const })),
    ],
    rows,
    ...(query.groupingSets.length > 1 ? { groupingSet } : {}),
    ...(cube.floats ? { floats: cube.floats } : {}),
    ...(Object.keys(decimals).length > 0 ? { decimals } : {}),
    ...(Object.keys(scaled).length > 0 ? { scaled } : {}),
  };
}

// DuckDB adds integer and DECIMAL values exactly, so day sums of one add them as integers.
function exactSum(cube: Aggregates, c: MeasureComponent, rows: number[]): number | undefined {
  const scale = cube.decimals?.[c.id];
  const values = cube.values[c.id] ?? [];
  if (scale === undefined) {
    if (cube.floats?.includes(c.id)) return undefined;
    let total: bigint | undefined;
    for (const i of rows) {
      const v = values[i] ?? null;
      if (v === null) continue;
      if (!Number.isSafeInteger(v)) return undefined;
      total = (total ?? 0n) + BigInt(v);
    }
    return total === undefined ? undefined : Number(total);
  }
  const total = unscaledSum(cube, c, rows, scale);
  return total === undefined ? undefined : decimalNumber(total, scale);
}

function unscaledSum(
  cube: Aggregates,
  c: MeasureComponent,
  rows: number[],
  scale: number,
): bigint | undefined {
  const values = cube.values[c.id] ?? [];
  const texts = cube.scaled?.[c.id];
  let total: bigint | undefined;
  for (const i of rows) {
    const v = cellUnscaled(values[i] ?? null, texts?.[i], scale);
    if (v !== null) total = (total ?? 0n) + v;
  }
  return total;
}

// DuckDB adds floats in a thread-dependent order, so the executor keeps 15 significant digits of a
// floating column (and of a DECIMAL's average, which it returns as a DOUBLE).
function executorFloat(
  value: number,
  cube: Pick<DayCube, "floats" | "decimals">,
  c: MeasureComponent,
  mean = false,
): number {
  if (!Number.isFinite(value)) return value;
  const decimal = cube.decimals?.[c.id] !== undefined;
  if (!cube.floats?.includes(c.id) && !(decimal && mean)) return value;
  return Number(value.toPrecision(15));
}

function compareRow(a: Key[], b: Key[]): number {
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? null;
    const y = b[i] ?? null;
    if (x === y) continue;
    if (x === null) return 1;
    if (y === null) return -1;
    return String(x) < String(y) ? -1 : 1;
  }
  return 0;
}

/**
 * DashboardData for a custom range in the browser: every planned query answered from its day cube
 * (or its stored result), assembled by the same assemble() build uses, with the filter bound to
 * the range. Throws when the range reaches outside the custom span.
 */
export function customRangeDashboard(
  custom: CustomRangeData,
  filter: string,
  range: { start: string; end: string },
): DashboardData {
  if (range.start < custom.span.start || range.end > custom.span.end || range.start >= range.end) {
    throw new RangeError(
      `a custom range must lie within ${custom.span.start} and ${custom.span.end} (exclusive)`,
    );
  }
  return cubeDashboard(custom, { [filter]: range }, true);
}

type Chosen = {
  exact: Record<string, KeyedResult>;
  chosen: Record<string, readonly string[]>;
  adds: readonly string[];
};

function cubeDashboard(
  data: CustomRangeData,
  bound: ParamBindings,
  custom: boolean,
  values?: Chosen,
): DashboardData {
  const context: ExecutionContext = {
    ...data.context,
    bindings: { ...data.context.bindings, ...bound },
  };
  return assembleCubes(data, context, custom, values);
}

function assembleCubes(
  custom: CustomRangeData,
  context: ExecutionContext,
  withSpan: boolean,
  values: Chosen | undefined,
): DashboardData {
  const known = new Map<string, WindowBounds | undefined>();
  const boundsOf = (query: PlannedQuery) => {
    if (!known.has(query.id)) known.set(query.id, queryBounds(query, context));
    return known.get(query.id);
  };
  const results = new Map<string, QueryResult>();
  for (const query of custom.plan.queries) {
    const keyed = values?.exact[query.id];
    if (keyed !== undefined && values !== undefined) {
      results.set(query.id, keyedResult(query, keyed, values.chosen));
      continue;
    }
    const source = custom.queries[query.id];
    if (source === undefined) continue;
    if ("result" in source) {
      results.set(query.id, source.result);
      continue;
    }
    const cube = custom.cubes[source.cube];
    const result = cube && cubeResult(query, cube, custom.span.start, context, boundsOf(query));
    if (result) results.set(query.id, result);
  }
  const none = { locationOf: () => ({}) };
  const project = {
    config: { spec: custom.project },
    dashboards: new Map([
      [custom.plan.dashboard, { file: "", document: none, spec: custom.dashboard }],
    ]),
    metrics: new Map(
      Object.entries(custom.metrics).map(([name, spec]) => [
        name,
        { file: "", document: none, spec },
      ]),
    ),
  } as unknown as Project;
  const points = new Set(
    Object.entries(custom.metrics)
      .filter(([, m]) => m.nature === "point")
      .map(([name]) => name),
  );
  const { data, folded } = assembleWith(
    project,
    custom.plan,
    results,
    context,
    points,
    custom.textOrder,
    false,
  );
  if (data === undefined) throw new Error("custom range assembly produced no data");
  const edges = new Map(
    Object.entries(custom.metrics).flatMap(([name, m]) =>
      m.edge === undefined ? [] : [[name, m.edge] as const],
    ),
  );
  const read = withReadDays(data, custom.plan, context, edges, boundsOf, (query) => {
    const source = custom.queries[query.id];
    const cube = source !== undefined && "cube" in source ? custom.cubes[source.cube] : undefined;
    return cube?.snapshots?.instants;
  });
  const presetOnly = new Set(custom.presetOnly);
  const adds = new Set(values?.adds);
  const sets = Object.entries(values?.chosen ?? {}).filter(([, keys]) => keys.length > 1);
  const label = (id: string | undefined) =>
    custom.dashboard.filters?.find((f) => f.type === "select" && f.id === id)?.label;
  const named = sets.length === 1 ? label(sets[0]?.[0]) : undefined;
  const singleOnly = values === undefined ? undefined : named ? plural(named) : "values";
  const only = singleOnly === undefined ? {} : { singleOnly };
  const mark = { presetOnly: true as const, ...only };
  const marked = (values: Record<string, TextValue>) =>
    Object.fromEntries(
      Object.entries(values).map(([name, v]) => [
        name,
        dependsOn(custom, name, presetOnly) ? { value: null, ...mark } : v,
      ]),
    );
  const blocks = read.blocks.map((own) => {
    const b =
      own.titleValues === undefined ? own : { ...own, titleValues: marked(own.titleValues) };
    if (b.type === "kpi" && dependsOn(custom, b.metric, presetOnly)) return { ...b, ...mark };
    if (b.type === "line" || b.type === "area" || b.type === "bar" || b.type === "table") {
      const shown = b.type === "table" ? b.metrics : [...new Set(b.series.map((s) => s.metric))];
      const metrics = shown.filter(
        (name) =>
          dependsOn(custom, name, presetOnly) ||
          (folded.get(b.id)?.has(name) === true && dependsOn(custom, name, adds)),
      );
      return metrics.length === 0 ? b : { ...b, withheld: { metrics, ...only } };
    }
    if (b.type === "heatmap") {
      return b.kind === "metric" && dependsOn(custom, b.value, presetOnly)
        ? { ...b, withheld: { metrics: [b.value], ...only } }
        : b;
    }
    if (b.type === "funnel") {
      const metrics = b.steps
        .filter((s) => s.value === null && dependsOn(custom, s.metric, presetOnly))
        .map((s) => s.metric);
      return metrics.length === 0 ? b : { ...b, withheld: { metrics, ...only } };
    }
    return b.type === "text" ? { ...b, values: marked(b.values) } : b;
  });
  return {
    ...read,
    blocks,
    ...(data.periodFilter && withSpan
      ? { periodFilter: { ...data.periodFilter, custom: custom.span } }
      : {}),
  };
}

/** A day cube's entries whose keyed select columns hold one of the chosen keys ([] keeps all). */
export function filterCube(cube: DayCube, chosen: Record<string, readonly string[]>): DayCube {
  const tests = Object.entries(cube.selects ?? {}).flatMap(([id, at]) => {
    const keys = new Set(chosen[id] ?? []);
    return keys.size === 0 ? [] : [{ column: cube.keys[at] ?? [], keys }];
  });
  if (tests.length === 0) return cube;
  const kept = cube.days.flatMap((_, i) =>
    tests.every((t) => {
      const key = t.column[i];
      return typeof key === "string" && t.keys.has(key);
    })
      ? [i]
      : [],
  );
  const pick = <T>(list: readonly T[]) => kept.map((i) => list[i] as T);
  return {
    ...cube,
    days: pick(cube.days),
    ...(cube.sets ? { sets: cube.sets.map(pick) } : {}),
    keys: cube.keys.map(pick),
    ...(cube.instants ? { instants: pick(cube.instants) } : {}),
    values: Object.fromEntries(Object.entries(cube.values).map(([id, v]) => [id, pick(v)])),
    ...(cube.scaled
      ? { scaled: Object.fromEntries(Object.entries(cube.scaled).map(([id, v]) => [id, pick(v)])) }
      : {}),
    ...(cube.unrounded
      ? {
          unrounded: Object.fromEntries(
            Object.entries(cube.unrounded).map(([id, v]) => [id, pick(v)]),
          ),
        }
      : {}),
  };
}

/**
 * What a page embeds so sets of two or more values of its multiple select filters are computed in
 * the browser: for each combination of the other filters (by the stateKey it has with every
 * combined select at "All"), day cubes keyed by the combined selects' values. Shared fields are
 * stored once.
 */
export interface CombineData {
  /** The multiple select filters whose sets are combined, by id. */
  selects: string[];
  dashboard: Dashboard;
  metrics: Record<string, PortableMetric>;
  project: { name: string; locale: string; currency: string };
  plan: QueryPlan;
  presetOnly: string[];
  /**
   * Metrics of presetOnly that every preset shows for a set of values: their count_distinct
   * components add up across the set (KeyedResult.adds), except in an Other row.
   */
  adds?: string[];
  bases: Record<
    string,
    Pick<CustomRangeData, "span" | "context" | "queries" | "cubes" | "textOrder"> & {
      /** By rangeKey of a preset ("" without a period filter), the KeyedResult of each query whose window ends within a day. */
      exact?: Record<string, Record<string, KeyedResult>>;
    }
  >;
}

/**
 * A combination's data from CombineData: the base combination's cubes cut to the chosen values of
 * each combined select (by key; [] for All), with each period preset and custom ranges when the
 * dashboard has a period filter. values maps each combined select to the values its chosen keys
 * bind, so the page states them.
 */
export function combinedState(
  combine: CombineData,
  base: string,
  chosen: Record<string, readonly string[]>,
  values: Record<string, SelectValue[]>,
): { data: DashboardData; periods?: PeriodData } | undefined {
  const own = combine.bases[base];
  if (own === undefined) return undefined;
  const custom: CustomRangeData = {
    span: own.span,
    dashboard: combine.dashboard,
    metrics: combine.metrics,
    project: combine.project,
    plan: combine.plan,
    context: { ...own.context, bindings: { ...own.context.bindings, ...values } },
    queries: own.queries,
    cubes: Object.fromEntries(
      Object.entries(own.cubes).map(([id, cube]) => [id, filterCube(cube, chosen)]),
    ),
    presetOnly: combine.presetOnly,
    textOrder: own.textOrder,
  };
  const filter = combine.dashboard.filters?.find((f) => f.type === "period");
  const adds = combine.adds ?? [];
  const exactly = { ...custom, presetOnly: custom.presetOnly.filter((m) => !adds.includes(m)) };
  const at = (key: string) => ({ exact: own.exact?.[key] ?? {}, chosen, adds });
  if (filter === undefined) return { data: cubeDashboard(exactly, {}, false, at("")) };
  const offers = filter.custom !== false;
  const presets: Record<string, DashboardData> = {};
  for (const option of filter.options) {
    const key = rangeKey(option);
    presets[key] ??= cubeDashboard(exactly, { [filter.id]: option }, offers, at(key));
  }
  const data = presets[rangeKey(filter.default)];
  if (data === undefined) return undefined;
  return {
    data,
    periods: {
      version: PERIOD_DATA_VERSION,
      filter: filter.id,
      presets,
      ...(offers ? { custom } : {}),
    },
  };
}

function plural(label: string): string {
  const word = label.toLocaleLowerCase("en-US");
  if (/[^aeiou]y$/.test(word)) return `${word.slice(0, -1)}ies`;
  if (/(s|x|z|ch|sh)$/.test(word)) return `${word}es`;
  return `${word}s`;
}

function dependsOn(
  custom: CustomRangeData,
  name: string,
  presetOnly: ReadonlySet<string>,
): boolean {
  if (presetOnly.has(name)) return true;
  const metric = custom.metrics[name];
  if (metric?.numerator === undefined || metric.denominator === undefined) return false;
  return (
    dependsOn(custom, metric.numerator, presetOnly) ||
    dependsOn(custom, metric.denominator, presetOnly)
  );
}
