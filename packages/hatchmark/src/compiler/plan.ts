import type { Diagnostic } from "../diagnostics/index.js";
import type {
  Aggregate,
  Anchors,
  Comparison,
  Filter,
  GeographyId,
  Project,
  RangeSpec,
  ResolvedGrain,
  TableSource,
} from "../spec/index.js";
import type { ContextHorizon, PlannedHorizon, TimeColumn } from "./horizons.js";

/**
 * The query plan: the one logical description of what a dashboard needs from its data, shared by
 * both ways of running it.
 *
 * - Build (`hatchmark build`, phase 1) runs every query once at build time and embeds the results
 *   in the page. Dashboard filters become extra grouping columns when every measure can be
 *   re-aggregated in the browser, and one result per filter value otherwise (see materialization).
 * - Serve (`hatchmark serve`, phase 2) runs the same queries per request with the filter values
 *   the browser sent bound as parameters. The SQL is compiled from the plan ahead of time; the
 *   browser never sends SQL.
 *
 * A plan is plain JSON-serializable data and is deterministic: the same project gives the same
 * plan, byte for byte, so plans can be cached and diffed. planHash() in hash.ts keys caches by it.
 */
export const PLAN_VERSION = 2;

/** One aggregate over rows, the unit the executor computes and the browser may re-aggregate. */
export interface MeasureComponent {
  /** Stable within the query, such as "net_revenue__sum". */
  id: string;
  aggregate: Aggregate | "sql";
  column?: string;
  /** Raw SQL aggregate expression, for metrics of type "sql". */
  sql?: string;
  filters: Filter[];
  /**
   * Counts rows that pass any of these sets: the set's filters and the query's window on the set's
   * time column. Replaces filters and the query's own window.
   */
  anyOf?: { time?: string; filters: Filter[] }[];
  /**
   * How a browser or a total row may combine this component across groups: "sum" for sum and
   * count, "min"/"max" for those, and "none" when it must be recomputed from rows (count_distinct,
   * median, non-additive SQL).
   */
  reaggregate: "sum" | "min" | "max" | "none";
}

/**
 * An aggregate or SQL metric as one query computes it: components plus how to combine them. avg
 * becomes sum(column) / count(column), both skipping nulls like avg does, so it stays correct after
 * the browser re-aggregates a filter. count with a column is count(column), non-null values only;
 * count without a column is count(*).
 */
export interface PlannedMeasure {
  metric: string;
  components: MeasureComponent[];
  combine:
    | { op: "identity"; component: string }
    | { op: "divide"; numerator: string; denominator: string };
  /** The component counting the rows a group has, so an additive SQL metric over none is 0. */
  rows?: string;
}

/**
 * How a block gets a metric's value from query results. Ratio and formula metrics combine measures
 * from queries on different sources after each is aggregated; rows are matched on equal dimension
 * values, and a total row combines the operands' totals, never the per-row results. Division by
 * zero and any null operand give null, except that coalesce takes its first non-null argument. A
 * number keeps its written digits in text when value cannot hold them all.
 */
export type MeasureExpression =
  | { op: "ref"; queryId: string; metric: string }
  | { op: "divide"; numerator: MeasureExpression; denominator: MeasureExpression }
  | { op: "number"; value: number; text?: string }
  | { op: FormulaOp; args: MeasureExpression[] };

/** The formula operations besides division, which is a divide node like a ratio's. */
export type FormulaOp =
  | "add"
  | "subtract"
  | "multiply"
  | "negate"
  | "abs"
  | "coalesce"
  | "min"
  | "max";

/**
 * A region dimension groups rows by the map region their column names (regionKeySql in geo/), so
 * "CA" and "California" are one group and a non-additive metric is computed once over both. Rows
 * whose value matches no region are dropped, unless unmatched is "keep", where they group under
 * null: the match report reads them.
 */
export type PlannedDimension =
  | { kind: "column"; column: string }
  | {
      kind: "time";
      column: string;
      grain: ResolvedGrain;
      /** Only rows passing these filters get a bucket; the others get null. */
      filters?: Filter[];
    }
  | {
      kind: "region";
      column: string;
      geo: GeographyId;
      unmatched?: "keep";
      /** Only rows naming one of these region ids; ignored with unmatched: "keep". */
      within?: string[];
    }
  /**
   * The cohort a row belongs to: the bucket, at grain, of the first local date on which its entity
   * has a row that passes filters and the query's params, over all of the source's rows whatever
   * the window. Rows whose entity is null, or whose entity has no such row, get null and are left
   * out of the query.
   */
  | {
      kind: "cohort";
      column: string;
      entity: string;
      grain: ResolvedGrain;
      filters: Filter[];
    }
  /**
   * The snapshot a row belongs to: its time column's value, as "YYYY-MM-DD" for a DATE column and
   * as the UTC instant "YYYY-MM-DDTHH:MM:SS.ffffffZ" for a timestamp, with nine fraction digits for
   * a TIMESTAMP_NS column, so values a nanosecond apart stay apart. Only in a snapshot query's day
   * cube, where it makes each snapshot its own bucket.
   */
  | { kind: "snapshot"; column: string };

/** Which snapshots of a bucket a snapshot query reads (RFC 0001 section 3.2). */
export type SnapshotPick = "last" | "first" | "avg" | "min" | "max";

/**
 * How a snapshot query places rows in time (RFC 0001 section 3.2). A snapshot is the set of rows
 * that share one value of the time column. In each bucket (a time bucket of a grouping set, or the
 * whole window for a set without a time dimension) the snapshots are chosen from every row in the
 * window, before any filter or segment: the latest for "last", the earliest for "first", all of
 * them for "avg", "min" and "max". Each group's value at a snapshot is the aggregate of its
 * filtered rows there, 0 for sum, count and count_distinct when it has none and null otherwise.
 * "last" and "first" read that value at their snapshot; "avg", "min" and "max" take it over the
 * bucket's snapshots, skipping nulls. A bucket with no snapshot has no row. The groups of a grouping
 * set are those with rows passing the query's params anywhere in the window (component filters only
 * decide values), so each has a row in every bucket that has a snapshot.
 */
export interface SnapshotEvaluation {
  kind: "snapshot";
  column: string;
  pick: SnapshotPick;
}

/**
 * The time window a query reads, explicit enough that the executor needs nothing else from the
 * spec: two queries that read different spans always differ here, and so do their ids.
 */
export interface PlannedWindow {
  /** The span as written (dates or a shorthand resolved at the plan's asOf), or "all_time". */
  range: RangeSpec;
  /**
   * "none" reads the range itself. "previous_period" reads the previous calendar unit for calendar
   * ranges (October vs September, Q3 vs Q2; to-date ranges compare the same elapsed span of the
   * previous unit) and shifts rolling ranges (last N days, last 12 months) back by their own
   * length. "previous_year" and {shift} move the span by whole units. resolveRange() in windows.ts is
   * the executable definition; KPI and text comparisons use it with each block's compare override.
   * "opening" reads the window that ends where the range's own window starts, as many days long, so
   * a point-in-time metric over it is its value when the range starts (a waterfall's first bar);
   * all_time has none. "before" reads every row before the range's own window starts (a
   * waterfall's test for whether a group has any row before the period).
   */
  shift: Comparison | "opening" | "before";
  /** The metric's time column that places rows in the window. Absent only for "all_time". */
  column?: string;
  /**
   * The time columns whose horizons bound this window (RFC 0001 section 6.1): those of every
   * metric the measure reads, so a ratio is as complete as its laggiest operand. Sorted; present
   * with column.
   */
  horizons?: TimeColumn[];
  /**
   * "clip" keeps a time series' window start (RFC 0001 section 6.5); absent, the start snaps back to
   * the start of its first bucket. Only on a query with a time dimension.
   */
  edges?: "clip";
}

/**
 * A dimension value as the data holds it: a result key, or a DOUBLE that is not finite, which a
 * result shows as null (QueryResult.nonFinite).
 */
export type AmongKey = string | number | boolean | null | { double: NonFinite };

export type NonFinite = "Infinity" | "-Infinity" | "NaN";

export interface PlannedQuery {
  /** Content hash of the query shape. Identical queries from different blocks share one id. */
  id: string;
  source: string;
  /**
   * The source's file and reader options as hatchmark.yaml declares them. They decide what rows
   * the query reads, so they are part of its id and of the plan hash.
   */
  input: TableSource;
  /**
   * The sources that in_table and not_in_table filters read, by name, as hatchmark.yaml declares
   * them; absent when the query has no such filter.
   */
  tables?: Record<string, TableSource>;
  /** Aggregate and SQL metrics on this source; ratios combine measures in BlockPlan.measures. */
  measures: PlannedMeasure[];
  dimensions: PlannedDimension[];
  /**
   * Grouping sets, as indexes into dimensions. [[0, 1], [0], []] is ROLLUP(0, 1): rows, subtotals
   * and the grand total, each recomputed from rows rather than summed.
   */
  groupingSets: number[][];
  window: PlannedWindow;
  /**
   * Dashboard filters that bind into this query, with the column each one filters. A filter binds
   * to a block only when every source the block reads has its column; check rejects blocks where
   * only some do (HM2013), so a ratio never divides filtered rows by unfiltered ones. The column is
   * part of the query's identity, so the same filter id on another column is another query.
   */
  params: PlannedParam[];
  /** Set for a snapshot read; absent, a timed query sums its rows over each bucket (a flow). */
  evaluation?: SnapshotEvaluation;
  /**
   * Reads no rows at all, so each measure is what its SQL gives over an empty set: the value an
   * SQL metric shows for a group, bucket or range without rows (emptyValues in run.ts).
   */
  noRows?: true;
  /**
   * Asks the executor for QueryResult.unrounded: a waterfall's readings, whose steps add days (the
   * days after a late bridge opens, or a custom range's days) and apply the 15-digit rule once.
   */
  unrounded?: true;
  /**
   * Reads only the rows passing these filters, so a group none of them pass has no row. Set only
   * where every component already carries exactly these filters, so the values of the groups that
   * remain are the same as without it.
   */
  where?: Filter[];
  /**
   * Reads only the rows whose values of these dimensions are one of rows (null matches null): the
   * rows an Other row folds, so a SQL metric's Other is its SQL over exactly those rows.
   */
  among?: { dimensions: PlannedDimension[]; rows: AmongKey[][] };
  orderBy?: { key: string; order: "asc" | "desc" }[];
  limit?: number;
}

/**
 * A dashboard filter as one query applies it, default included, so the query alone decides what an
 * execution without a binding reads. A select filter keeps rows whose column equals one of the
 * bound values, or of the default when nothing is bound; an empty default means no filter. A
 * period filter replaces the window's range with the bound range, or with the default, on the
 * query's time column. paramsForQuery() in params.ts derives these from QueryPlan.params.
 */
export type PlannedParam =
  | {
      id: string;
      kind: "select";
      source: string;
      column: string;
      operator: "in";
      multiple: boolean;
      default: (string | number | boolean)[];
      geos?: GeographyId[];
    }
  | { id: string; kind: "period"; source: string; column: string; default: RangeSpec }
  | {
      id: string;
      kind: "segment";
      source: string;
      /** The filter's segments whose columns this source has, with their filters, in spec order. */
      segments: { name: string; filters: Filter[] }[];
      /** Every segment of the filter, bound to this source or not: the names a binding may use. */
      names: string[];
      /** Segments on when nothing is bound. */
      default: string[];
    };

/** How build mode stores a query's result for in-browser filtering. */
export type Materialization =
  /** Filter columns added as dimensions; the browser filters rows and re-aggregates components. */
  | { kind: "grouped"; filterColumns: string[] }
  /** Some component cannot be re-aggregated: one result per combination of filter values. */
  | { kind: "per_filter_value" };

/**
 * A dashboard filter, resolved: which sources it binds to, on which column, with which operator and
 * default. The executor needs nothing from the spec; two specs whose filters mean different
 * things give plans that differ when serialized.
 */
export type PlanParam =
  | {
      id: string;
      kind: "select";
      column: string;
      /** "in": keep rows whose column equals one of the bound values. */
      operator: "in";
      multiple: boolean;
      /** Values used when nothing is bound; empty means no filter (all rows). */
      default: (string | number | boolean)[];
      /** The filter's own list of values, in its order: the only choices, with no "All". */
      options?: (string | number | boolean)[];
      /** Sources this filter binds to, sorted. */
      sources: string[];
      /**
       * The geographies of the maps on the dashboard that read their regions from this column,
       * sorted. A value naming a region in any of them keeps every spelling of that region in that
       * geography, as each map groups them; a value no geography matches matches exactly.
       */
      geos?: GeographyId[];
      /**
       * Set on the filter a page adds for choosing a category in a block (a bar, a slice, a row, a
       * region): the ids of the blocks that group by the column. They keep every category, so the
       * filter never binds to their queries; every other block whose source has the column follows.
       */
      crossfilter?: string[];
    }
  | {
      id: string;
      kind: "period";
      /** The presets, as written; a custom range binds a {start, end} range instead. */
      options: RangeSpec[];
      default: RangeSpec;
      /** Time columns this filter windows, by source. */
      columns: Record<string, string[]>;
    }
  | {
      id: string;
      kind: "segment";
      label: string;
      /** Each segment the reader can turn on, with its filters and the sources it binds to, sorted. */
      segments: { name: string; label: string; filters: Filter[]; sources: string[] }[];
      /** Segments on when nothing is bound; empty means none (every row). */
      default: string[];
    };

/**
 * A metric target as a block shows it (RFC 0001 section 7), resolved so assembly needs nothing from
 * the spec. A target is a set of values at one grain, keyed by bucket start at the project anchors:
 * inline, or read from a table by a planned query that sums the value column by the date column and
 * the dimensions. dimensions are the block's by and split columns that the target's table has.
 */
export interface PlannedTarget {
  id: string;
  label: string;
  /** "flow": an amount per period; "point": the value at a period's end. */
  kind: "flow" | "point";
  /** Flow only: whether the metric adds up over time, so target values sum and split by days. */
  additive?: boolean;
  /** Flow only: "days" splits a bucket by its days inside a finer bucket or window; "none" never does. */
  prorate?: "days" | "none";
  /** Point only: how the target moves between two values. */
  path?: "linear" | "compound";
  grain: ResolvedGrain;
  values:
    | { queryId: string; source: string; date: string; column: string; dimensions: string[] }
    | { inline: Record<string, number> };
  /** The segments the target was set for, when it lists them. */
  segments?: string[];
}

/**
 * The measure name under which a waterfall's plan reads the rows of its metric (a count with the
 * metric's own filters), in BlockPlan.previous and BlockPlan.daily. Never a metric file name.
 */
export function waterfallRows(metric: string): string {
  return `${metric} rows`;
}

export interface BlockPlan {
  /** blockId(block, index) from the spec. */
  blockId: string;
  /** JSON Pointer to the block in the dashboard file, for diagnostics. */
  pointer: string;
  queryIds: string[];
  /** Every metric the block shows, by name, resolved to query results. */
  measures: Record<string, MeasureExpression>;
  /**
   * A KPI's metric over the comparison window, when the block compares; a waterfall's metric over
   * the opening window (PlannedWindow.shift), its value when the period starts.
   */
  previous?: Record<string, MeasureExpression>;
  /** A KPI's metric by month over the current window, when the block asks for a sparkline. */
  sparkline?: Record<string, MeasureExpression>;
  /**
   * A waterfall's metric, its row count (waterfallRows) and its steps by local day over its window.
   * When the metric's own rows hold none before the window starts, the bridge opens at the first
   * day that has them and the steps cover the days after it.
   */
  daily?: Record<string, MeasureExpression>;
  /**
   * The metrics the block's title references, as a text block reads them: one row under the page's
   * filters, and over the comparison window for those a field compares: a KPI's own compare when it
   * sets one, else the page's.
   */
  title?: {
    measures: Record<string, MeasureExpression>;
    previous?: Record<string, MeasureExpression>;
  };
  /**
   * A grouped split block's metrics by split value under its filters, over every period up to the
   * horizon instant: every value the page can show, so each keeps its colour whichever period is
   * shown.
   */
  domain?: Record<string, MeasureExpression>;
  /**
   * The grain a time-series block shows first, when it switches grains: the grain filter's default
   * when the block lists it, else the block's grain. measures are this grain's.
   */
  grain?: ResolvedGrain;
  /**
   * A map block's match report reading: its value and a row count by the raw region column and the
   * region each value matched (null when none), over the same window and filters as measures. rows
   * names one query per source the value reads, each counting that source's rows once: a row counts
   * when it passes an operand's filters inside that operand's window on its own time column.
   */
  report?: {
    queryIds: string[];
    measures: Record<string, MeasureExpression>;
    rows: string[];
    /**
     * With values: the row queries of each metric's own report, so each metric's rows are counted
     * in that metric's own window, as on a one-metric map.
     */
    rowsOf?: Record<string, string[]>;
  };
  /**
   * A map block drawn with inset frames: one query per source its metrics read, grouping every row
   * of the source by region over all time with no filter, so the map can leave out the insets its
   * data never names (MapData.hiddenInsets).
   */
  insetRows?: string[];
  /**
   * A bar list of a ratio: its metric with each operand reading only the rows its own filters keep.
   * The list shows the categories these give a row, with values from measures.
   */
  members?: Record<string, MeasureExpression>;
  /** The target the block names, by the metric it belongs to. */
  targets?: Record<string, PlannedTarget>;
  /**
   * A faceted chart's metrics with the facet column appended to its axes: the measures' grouping
   * sets, each with the facet dimension last and in the same order, then the facet dimension alone
   * (each value's total over the window, which orders the panels).
   */
  facet?: {
    column: string;
    queryIds: string[];
    measures: Record<string, MeasureExpression>;
  };
  /** One reading per grain a block switches between (its grains, in spec order), all built ahead. */
  grains?: {
    grain: ResolvedGrain;
    queryIds: string[];
    measures: Record<string, MeasureExpression>;
  }[];
}

export interface QueryPlan {
  version: typeof PLAN_VERSION;
  dashboard: string;
  period: { asOf: string; range: RangeSpec; compare: Comparison };
  /** IANA time zone that dates are bucketed and windowed in, from hatchmark.yaml. */
  timezone: string;
  /** Where week, quarter and year buckets begin, from hatchmark.yaml (projectAnchors). */
  anchors: Anchors;
  params: PlanParam[];
  /** The source horizons the plan needs, to resolve the as-of instant (planHorizons). */
  horizons: PlannedHorizon[];
  blocks: BlockPlan[];
  queries: PlannedQuery[];
  materialization: Record<string, Materialization>;
}

export interface PlanResult<T> {
  plan?: T;
  diagnostics: Diagnostic[];
}

/**
 * Turns a checked project into plans. Implementations are pure (no I/O) so a dev server can call
 * them on every edit. planBlock exists so the Vite dev plugin can recompile one block and push
 * only its result over HMR; its queries carry the same ids as in the full plan.
 */
export interface Compiler {
  planDashboard(project: Project, dashboard: string): PlanResult<QueryPlan>;
  planBlock(
    project: Project,
    dashboard: string,
    blockId: string,
  ): PlanResult<{ block: BlockPlan; queries: PlannedQuery[] }>;
}

/**
 * What an execution needs besides the query. asOf is resolved once per plan before execution
 * ("latest_data" becomes the last date in the data), so every query of one build or request reads
 * the same end date; timezone and anchors are copied from the QueryPlan.
 */
export interface ExecutionContext {
  asOf: string;
  timezone: string;
  anchors: Anchors;
  bindings: ParamBindings;
  materialization?: Materialization;
  /** The as-of instant T as UTC ISO 8601; with horizons, windows end at each measure's horizon. */
  asOfInstant?: string;
  /** The local date T starts, when T is the end of a calendar date rather than a measured instant. */
  asOfDate?: string;
  /** The plan's measured horizons, in plan order; absent when the caller measured none. */
  horizons?: ContextHorizon[];
  /**
   * The page horizon as UTC ISO 8601: the earliest of T and the newest horizon that votes. Every
   * window on the page takes its dates from it, and each measure's window then ends at its own
   * horizon.
   */
  pageThrough?: string;
  /** The local date pageThrough starts, when it is the end of a calendar date rather than a measured instant. */
  pageDate?: string;
  /** Set when no as-of date applies: the plan reads no data, nor does a page it stands for. */
  undated?: true;
}

/**
 * Filter values bound for one execution, by filter id. A filter with no binding reads the default
 * its PlannedParam carries; the executor never looks a default up anywhere else.
 */
export type ParamBindings = Readonly<Record<string, unknown>>;

/**
 * One query's rows. Columns are the query's dimensions in order, each named by its column, then
 * every measure component, named by its id. Time dimensions hold bucket start dates and date
 * columns hold dates, both as YYYY-MM-DD strings in the plan's time zone; components are numbers
 * or null. Rows are sorted by grouping set, then by dimension values.
 */
export interface QueryResult {
  columns: {
    name: string;
    type: "string" | "number" | "boolean" | "date" | "timestamp" | "null";
  }[];
  rows: unknown[][];
  /** Index of the grouping set each row belongs to, when the query has more than one. */
  groupingSet?: number[];
  /**
   * Floating columns this query sums whose largest finite magnitude is above ±1e15, the range within
   * which Hatchmark promises accurate float sums; run reports each as an HM4004 warning.
   */
  imprecise?: { column: string; maxAbs: number }[];
  /**
   * Metrics of this query that sum or average a floating column, or SQL metrics with a floating
   * result, and whose displayed value reaches
   * ±1e13 in some row (a group, a time bucket or a total), ignoring NaN and ±Infinity: shown with
   * 15 significant digits, such values lose their cents. Run reports each metric and block that
   * shows one as an HM4004 warning.
   */
  large?: { metric: string; maxAbs: number }[];
  /** Measure columns of a floating SQL type, which the executor keeps to 15 significant digits. */
  floats?: string[];
  /** Measure columns of an integer or DECIMAL SQL type, by name, with the number of digits after the point (0 for an integer). */
  decimals?: Record<string, number>;
  /**
   * Integer or DECIMAL measure columns whose numbers do not all spell their exact value: each
   * cell's unscaled integer (value × 10^scale) in text, aligned with rows, null where the cell's
   * number spells it exactly (cellUnscaled) or the cell is null.
   */
  scaled?: Record<string, (string | null)[]>;
  /**
   * Floating measure columns whose 15-digit cells differ from the sum DuckDB returned: that sum,
   * aligned with rows, null where the cell already equals it or is null. Sums over several cells
   * add these and apply the 15-digit rule once.
   */
  unrounded?: Record<string, (number | null)[]>;
  /**
   * Floating measure columns added up from smaller sums, such as a custom range's days, where the
   * 15-digit rule moved at least one of those sums: the sum of their absolute values before the
   * rule, aligned with rows, null where none was moved.
   */
  magnitudes?: Record<string, (number | null)[]>;
  /**
   * The cells (row and column indexes) whose DOUBLE value is not finite, which rows hold as null: a
   * dimension keeps its value for PlannedQuery.among, and a measure marks a group whose value is
   * not a number, so nothing folded with it is one either.
   */
  nonFinite?: { row: number; column: number; value: NonFinite }[];
  /**
   * For SQL components that add up across groups: the number the metric's SQL gives over no rows,
   * such as 0 for coalesce(sum(x), 0); absent when it gives null; null when it could not be
   * computed. A group or bucket without rows shows it instead of 0, and no value for null.
   */
  empty?: Record<string, number | null>;
  /**
   * Each component's value over the rows of a set of key tuples (PlannedQuery.among), for the Other
   * rows whose SQL metrics cannot be added up from their groups.
   */
  others?: {
    /** The query's grouping set the rows read; 0 when absent. */
    set?: number;
    /** The dates [start, end) the rows were read over, when narrower than the query's window. */
    window?: { start: string; end: string };
    rows: (string | number | boolean | null)[][];
    values: Record<string, number | null>;
  }[];
}

/**
 * Runs planned queries. The DuckDB executor (build and serve) and any warehouse executor implement
 * this; the plan is the only input that decides what SQL runs.
 */
export interface QueryExecutor {
  execute(query: PlannedQuery, context: ExecutionContext): Promise<QueryResult>;
  /**
   * The query in each context, in context order, each result equal to execute's for that context.
   * Optional: an executor that has it can run the contexts as one statement.
   */
  executeMany?(query: PlannedQuery, contexts: ExecutionContext[]): Promise<QueryResult[]>;
}

/**
 * Whether a plan reads no data: no query, and no horizon another plan lends it to vote on an
 * as-of date. Such a plan has no as-of date, and its DashboardData leaves asOf out.
 */
export function readsNoData(plan: Pick<QueryPlan, "queries" | "horizons">): boolean {
  return plan.queries.length === 0 && plan.horizons.length === 0;
}

/** Whether a query of the plan binds the select filter id, so the page applies it. */
export function bindsSelect(plan: Pick<QueryPlan, "queries">, id: string): boolean {
  return plan.queries.some((q) => q.params.some((p) => p.kind === "select" && p.id === id));
}

/** True when a measure of the query runs raw SQL, which may read the statement it runs in. */
export function readsRawSql(query: PlannedQuery): boolean {
  return query.measures.some((m) =>
    m.components.some((c) => c.aggregate === "sql" || c.sql !== undefined),
  );
}
