import type { Focus } from "../geo/focus.js";
import type { ReportBand } from "../report-layout.js";
import type { GroupLayout, HeightPreset } from "../spec/layout.js";
import type {
  Anchors,
  Comparison,
  Format,
  GeographyId,
  RangeSpec,
  ResolvedGrain,
  TimeGrain,
} from "../spec-types.js";

/**
 * DashboardData: everything the renderer needs to draw one dashboard, produced by the engine from a
 * QueryPlan and its query results. It is the contract between the numbers path (planner, executor,
 * assembly) and the renderer: the renderer never reads specs, plans or SQL results, and the engine
 * never decides how anything looks.
 *
 * Plain JSON-serializable data, deterministic for identical input (no timestamps, keys in a fixed
 * order), so it can be embedded in the page, snapshotted in tests, and later shipped to the iOS app.
 *
 * Values: a number, or null when the value is undefined (no rows, division by zero). The renderer
 * shows null as "—" and a real 0 as 0. Empty time buckets of additive metrics (sum, count) are
 * zero-filled by the engine; other metrics leave them null.
 */
export const DASHBOARD_DATA_VERSION = 2;

export type Value = number | null;

/**
 * A calendar span in the project time zone: start inclusive, end exclusive, YYYY-MM-DD, covering
 * every day the window touches. startAt and endAt give the exact local date-time
 * (YYYY-MM-DDTHH:MM:SS.ffffff, nine fraction digits when a TIMESTAMP_NS horizon puts it between
 * microseconds) of a bound that a horizon puts inside a day (RFC 0001 section 6.4).
 */
export interface DateSpan {
  start: string;
  end: string;
  startAt?: string;
  endAt?: string;
}

/**
 * A bucket the horizon cuts: its index on the axis and the share of it elapsed in local wall-clock
 * time, to six decimals rounded down.
 */
/**
 * Why a KPI or table shows no value although its range has dates: its window, ended at the
 * measure's horizon, is empty (RFC 0001 section 6.4). no_complete_day: the data has begun in the
 * window but no day of it is complete yet (a last complete unit or explicit range whose first day isn't complete); no_data: the data ends before
 * the window starts. An empty window is a gap, never 0.
 */
export type EmptyWindow = "no_complete_day" | "no_data";

export interface PartialBucket {
  index: number;
  elapsed: number;
  /**
   * "start" when a clipped window (block option edges: "clip") begins inside this first bucket;
   * elapsed is then the share of the bucket inside the window.
   */
  edge?: "start";
  /** Local calendar days of the bucket that hold data (a day counts once any of it is covered). */
  days?: number;
  /** For a bucket the horizon cuts: the horizon as local wall-clock time, "YYYY-MM-DDTHH:MM:SS". */
  through?: string;
}

/**
 * Why a block shows no target although it names one (RFC 0001 section 7). "filter": a select filter
 * keeps some values of a column the target has no column for; "segment": a segment is on that the
 * target cannot follow (its table lacks the segment's columns, or the target lists other segments);
 * "grain": a flow target with prorate "none" is set at a coarser grain than the block shows.
 */
export type TargetHidden = "filter" | "segment" | "grain";

/**
 * A target at each position of a block's axis (time buckets or categories), same order and length
 * as the axis, null where it has none. pace is set when a position is partial: the target times the
 * elapsed share the series' partial bucket gives (flow targets only), null at the other positions.
 * attainment is the series' own value over the pace, or over the value without pace; null when
 * either is null or the divisor is 0 or below. actual is that value at each position.
 */
export interface SeriesTarget {
  values: Value[];
  pace?: Value[];
  attainment?: Value[];
  actual?: Value[];
}

/**
 * The target a chart names. Positional values sit on the series they describe (Series.target): the
 * metric's series when the block doesn't split, each split series when the target's table has the
 * split column. values here is the target over every split value, set on split blocks, and
 * attainment the metric's value over every split value at each position against it; window is the
 * target over the block's window, set on category bars whose target's table has no by column, and
 * window.attainment the metric's value over the whole window (every category, not only those shown)
 * against it. Attainment always pairs the target with the value of the metric that owns it, and
 * actual (and window.actual) is that value.
 */
export interface BlockTarget {
  id: string;
  /** The target's label, or its id when it sets none. */
  label: string;
  metric: string;
  /** Set when the target does not apply under the active filters, segments or grain: no values. */
  hidden?: TargetHidden;
  values?: Value[];
  pace?: Value[];
  attainment?: Value[];
  actual?: Value[];
  window?: { value: Value; pace?: number; attainment?: Value; actual?: Value };
}

/**
 * A KPI's target over its window (RFC 0001 section 7). Flow: the target over the window, with pace
 * when the window ends before its period does (a to-date range at the horizon, or a range the
 * horizon trims). Point-in-time: the target at the window's end. attainment is value / pace, or
 * value / value of the target without pace; null when either is null or the divisor is 0 or below.
 */
export interface KpiTarget {
  id: string;
  label: string;
  value: Value;
  pace?: number;
  attainment: Value;
  hidden?: TargetHidden;
}

export interface MetricInfo {
  name: string;
  label: string;
  description?: string;
  /** The metric's format with the currency resolved (project currency when the metric sets none). */
  format: Format;
  better: "up" | "down" | "neutral";
  /**
   * "point" when the metric is point-in-time (RFC 0001 section 6.5): a partial bucket's value is the
   * state at the horizon, not biased low, so it is labelled "as of" rather than "in progress".
   */
  nature?: "point";
}

export interface BlockCommon {
  id: string;
  /** The title as the spec writes it, {{references}} included. */
  title?: string;
  /** Overrides the auto-generated card subtitle: false omits it, a string replaces it. */
  subtitle?: false | string;
  /** The values of the metrics the title references, as TextData.values; absent when it has none. */
  titleValues?: Record<string, TextValue>;
  /** Width in the 12-column grid, resolved (12 when the spec sets none, 3 for a KPI). */
  span: number;
  /** Height preset as the spec sets it; absent when it sets none, which draws as "default". */
  height?: HeightPreset;
  /**
   * A chart or table on a custom range or a set of several select values: the metrics it cannot add
   * up, whose values are null. singleOnly as KpiData.singleOnly.
   */
  withheld?: { metrics: string[]; singleOnly?: string };
  /**
   * A block whose categories a reader can pick to filter the page's other blocks: the filter's id
   * and the key each category binds, in the order the block draws them (a bar's categories, a pie's
   * slices then Other, a bar list's rows, a table's rows, a map's regions). null where a category
   * cannot be picked: no value, an Other or subtotal row. more holds the values that have rows but
   * that the block leaves out, past its limit or folded into Other, so keys and more together are
   * every value the block's rows have. label is the filter's label, which serve's API adds to a
   * block payload.
   */
  pick?: {
    id: string;
    keys: (string | null)[];
    more?: (string | number | boolean)[];
    label?: string;
  };
  /**
   * The labels of the select filters the page shows that leave this block as it is, because none
   * of the sources it reads has the filter's column; absent when every one filters it. Not set on
   * a report, whose filter controls sit only above the blocks they reach.
   */
  unfiltered?: string[];
}

export interface KpiData extends BlockCommon {
  type: "kpi";
  metric: string;
  value: Value;
  /** Set when the current window is empty: value, change and changePct are then null. */
  empty?: EmptyWindow;
  /** Resolved compare: the block's override or the dashboard period's compare. */
  compare: Comparison;
  /** The windows read; previous is absent when compare is "none" or the range is all_time. */
  current?: DateSpan;
  previous?: DateSpan;
  /**
   * Set instead of current when the window has no start (all time) and its data stops partway
   * through the last day: the local date-time it reads to.
   */
  throughAt?: string;
  /** Value over the previous window; absent when there is no comparison. */
  previousValue?: Value;
  /**
   * For a metric read at one instant of its window (over_time last or first, active, trailing,
   * per_entity): the local day each window's value is read at, the snapshot the source holds there
   * or the window's edge. Absent when the window has no such day or its parts read different days.
   */
  currentAt?: string;
  previousAt?: string;
  /** value - previousValue. */
  change?: Value;
  /**
   * Relative change as a fraction (0.124 = +12.4%), null when previousValue is 0 or null. For
   * percent-formatted metrics the change is in percentage points instead: changeKind says which.
   */
  changePct?: Value;
  changeKind?: "relative" | "points";
  /** Present when the block asks for a sparkline: the metric by month over the current window. */
  sparkline?: { grain: TimeGrain; buckets: string[]; values: Value[]; partial?: PartialBucket[] };
  /**
   * True on a custom range of a static page when the metric cannot be added up from day-grain
   * data (a distinct count or a median): value is null, and the reader needs a preset.
   */
  presetOnly?: true;
  /**
   * With presetOnly: the value stands for several values of a multiple select, which cannot add it
   * up. The plural of the select's label in lower case ("countries"), or "values".
   */
  singleOnly?: string;
  /** Present when the block names a target. */
  target?: KpiTarget;
}

/** One drawn series: a metric, or one value of the split column for a single metric. */
export interface Series {
  /** Stable key: the metric name, or "<metric>:<split value>". */
  key: string;
  metric: string;
  /** Legend and direct-label text: the metric label, or the split value as text. */
  label: string;
  /** The split column's value when the block splits; absent otherwise. null is a real group. */
  splitValue?: string | number | boolean | null;
  /** The block's group this series belongs to (index into the block's groups) and its place in it, lead first. */
  group?: { index: number; step: number };
  /**
   * An ungrouped split series' place among the split values no group lists, under the block's
   * filters over every period up to the as-of, so its colour does not change with the period shown.
   */
  colorRank?: number;
  /**
   * One value per x position (bucket or category), same order and length as the axis. On a time
   * axis, buckets at or after the series' horizon have no value (null).
   */
  values: Value[];
  /** On a time axis, the bucket the series' horizon falls inside, when one does. */
  partial?: PartialBucket[];
  /**
   * Stacked blocks only: each value's share of its position's total (StackTotals.totals), as a
   * fraction; null where the value or the total is null or the total is 0.
   */
  share?: Value[];
  /** The block's target for this series, when it has one (BlockTarget). */
  target?: SeriesTarget;
}

/**
 * What a stacked block adds (stack true or "percent"). totals holds one value per position: for a
 * split, the metric over every split value at that position, recomputed from rows (the query's
 * grouping set without the split column), never the sum of the segments, so a distinct count or a
 * ratio shows its real total; for several metrics, the sum of their values.
 */
export interface StackTotals {
  totals?: Value[];
  /** true when the block stacks to 100% (stack "percent"); series then carry share. */
  percent?: true;
  /**
   * true when the block shows no shares (HM4063): a part with no rows reads as the metric's value
   * over no rows, so the parts cannot be told from data.
   */
  unshared?: true;
}

export interface TimeAxis {
  kind: "time";
  grain: TimeGrain;
  /**
   * Bucket start dates (YYYY-MM-DD, project time zone, from the anchors), a complete
   * spine over the window: every bucket appears, empty ones included. The window ends at the as-of
   * instant; each series marks the bucket its own horizon cuts (Series.partial). The first bucket
   * may begin before the window, which clips it.
   */
  buckets: string[];
  window: DateSpan;
}

export interface CategoryAxis {
  kind: "category";
  column: string;
  /** Category values in display order (after sort and limit). null is a real group. */
  categories: (string | number | boolean | null)[];
}

/** One bar for the whole window: a bar with split and neither by nor grain. */
export interface WholeAxis {
  kind: "whole";
  /** The split column. */
  column: string;
}

/** One grain a block or the dashboard's grain filter switches to. */
export interface GrainOption {
  /** grainKey of the resolved grain, such as "month" or "week:sunday". */
  key: string;
  /** Control text: the unit ("Week"), with its anchor when two options share a unit. */
  label: string;
}

/**
 * A time-series block's grain switch: every option's axis and series, built ahead so switching
 * never re-derives numbers in the browser. The block's own axis and series are the selected one's.
 */
export interface GrainSwitch {
  selected: string;
  options: (GrainOption & {
    axis: TimeAxis;
    series: Series[];
    totals?: Value[];
    target?: BlockTarget;
  })[];
}

/** One panel of a faceted chart: the block's series over the rows of one facet value, or of Other. */
export interface FacetPanel {
  /** The facet column's value; absent for Other. null is a real group, shown as "(empty)". */
  key?: string | number | boolean | null;
  /** The value as text, or "Other (n more)". */
  label: string;
  /** Other only: how many values the panel folds, recomputed from their rows. */
  other?: number;
  /**
   * The block's series in the block's order, with the same keys, labels and colours, each read
   * over the panel's rows at the block's axis positions.
   */
  series: Series[];
  /** Stacked blocks: each position's total over the panel's rows, as StackTotals.totals. */
  totals?: Value[];
}

/**
 * A chart repeated per value of a column (the block's facet). The block's own axis, series and
 * totals stay the whole chart over every value; panels share that axis, so every panel has the same
 * positions, and the renderer draws them on one value scale.
 */
export interface Facet {
  column: string;
  /** Largest first by the block's first metric over the window, ties by value; Other last. */
  panels: FacetPanel[];
  /** Values past the panel limit left out because a metric cannot be recomputed for Other. */
  omitted?: number;
}

/** Related series a block colours as one hue family, in the order the spec lists them. */
export interface SeriesGroup {
  label: string;
}

/** A marked day (from equals to) or span of days on a time chart, both ends inclusive. */
export interface Annotation {
  label: string;
  description?: string;
  from: string;
  to: string;
}

export interface LineData extends BlockCommon, StackTotals {
  type: "line" | "area";
  stack?: boolean;
  axis: TimeAxis;
  /**
   * Ordered: metric order in the spec, or split values by total descending, then by value; a
   * group's members follow each other in the group's order, where its first member would be.
   */
  series: Series[];
  groups?: SeriesGroup[];
  /** Present when split_order sets the series order, which tooltips keep too. */
  ordered?: true;
  grains?: GrainSwitch;
  /** Present when the block names a target. */
  target?: BlockTarget;
  /** Present when the block sets facet. */
  facet?: Facet;
  /** As the block lists them; the renderer leaves out those outside the axis. */
  annotations?: Annotation[];
}

export interface BarData extends BlockCommon, StackTotals {
  type: "bar";
  orientation: "vertical" | "horizontal";
  stack: boolean;
  axis: TimeAxis | CategoryAxis | WholeAxis;
  series: Series[];
  groups?: SeriesGroup[];
  /** Present when split_order sets the series order, which tooltips keep too. */
  ordered?: true;
  /** With a whole axis: how many parts the last series, Other, holds past the first five. */
  otherParts?: number;
  /** Categories removed by limit, so the renderer can say "Top 10 of 51". */
  omittedCategories?: number;
  /** Only with a time axis. */
  grains?: GrainSwitch;
  /** Present when the block names a target. */
  target?: BlockTarget;
  /** Present when the block sets facet. */
  facet?: Facet;
  /** Only with a time axis; as the block lists them. */
  annotations?: Annotation[];
  /**
   * With a category or whole axis: what the bars read, one entry per distinct read with the metrics
   * that share it, in series order.
   */
  reads?: MetricRead[];
}

/**
 * The dates some metrics read: window when it has a start, through (the last day, inclusive) when
 * it has only an end, empty when it holds no day, and none of them when it reads all time.
 */
export interface MetricRead {
  metrics: string[];
  window?: DateSpan;
  through?: string;
  /** Set with through when the data stops partway through that day: the local date-time it reads to. */
  throughAt?: string;
  empty?: EmptyWindow;
}

/** One slice of a pie or donut. */
export interface PieSlice {
  /** The category value. null is a real group, shown as "(empty)". */
  key: string | number | boolean | null;
  label: string;
  value: number;
  /** value / PieData.whole, as a fraction. */
  share: number;
}

/**
 * A pie or donut: the largest positive categories as slices, the remaining positive ones grouped
 * into other, and categories whose value is zero, negative or undefined left out (excluded).
 */
export interface PieData extends BlockCommon {
  type: "pie" | "donut";
  metric: string;
  column: string;
  /** Largest first, ties by key; at most the block's limit. */
  slices: PieSlice[];
  /** The positive categories past the limit, summed. */
  other?: { count: number; value: number; share: number };
  /**
   * The metric over every row in the window, recomputed from rows (SQL ROLLUP's grand total). Equals
   * whole unless some category is negative.
   */
  total: Value;
  /** The sum of the positive categories: what the slices and other divide. */
  whole: number;
  /** Categories left out: negative values, and how many were zero or undefined. */
  excluded?: {
    negative: { key: string | number | boolean | null; label: string; value: number }[];
    empty: number;
  };
  window?: DateSpan;
  /** Set when the window is empty: no slices, and the total is null. */
  empty?: EmptyWindow;
}

/** One category of a bar list. */
export interface BarListRow {
  /** The category value. null is a real group, shown as "(empty)". */
  key: string | number | boolean | null;
  label: string;
  value: Value;
  /** 1 for the first row in the list's order; ties share a rank (1, 2, 2, 4). Absent when value is null. */
  rank?: number;
}

/**
 * A ranked list of one metric by category: the first limit categories in the block's order (highest
 * first unless order is asc), undefined values last, ties by key. Bars are drawn to the largest
 * absolute value shown.
 */
export interface BarListData extends BlockCommon {
  type: "bar_list";
  metric: string;
  column: string;
  order: "asc" | "desc";
  rows: BarListRow[];
  /** Categories in the window past the limit. */
  more: number;
  window?: DateSpan;
  /** Set when the window is empty: no rows. */
  empty?: EmptyWindow;
}

/** One step of a waterfall: a flow metric over the block's window. */
export interface WaterfallStep {
  metric: string;
  value: Value;
}

/**
 * A waterfall: its metric at the start of the window (opening), each step over the window, and the
 * metric at the end (closing). opening and closing are read from the data, never derived from the
 * steps; when they and the steps disagree, unexplained holds closing - opening - the steps' sum
 * (a step without a value counts as 0) and the renderer draws it as its own bar.
 */
export interface WaterfallData extends BlockCommon {
  type: "waterfall";
  metric: string;
  /**
   * The metric over the window just before the block's own (PlannedWindow.shift "opening"): its
   * value when the window starts. 0 for all_time, which starts before the first row; null when
   * the data holds no value then.
   */
  opening: Value;
  steps: WaterfallStep[];
  /** The metric over the block's window: its value when the window ends. */
  closing: Value;
  unexplained?: number;
  /** The window the steps cover: opening is at its start, closing at its end. */
  window?: DateSpan;
  /** Set when the window is empty: opening, closing and every step are then null. */
  empty?: EmptyWindow;
}

/** One step of a funnel: what reaches it over the block's window. */
export interface FunnelStep {
  metric: string;
  value: Value;
  /** value over the previous step's value; null when either is null or the previous is 0. Absent on the first step. */
  fromPrevious?: Value;
}

/**
 * A funnel: each step's metric over one shared window, the share of each step that reaches the
 * next, and overall, the last step over the first (null when either is null or the first is 0).
 */
export interface FunnelData extends BlockCommon {
  type: "funnel";
  steps: FunnelStep[];
  overall: Value;
  window?: DateSpan;
  /** Set when the window is empty: every value and share is then null. */
  empty?: EmptyWindow;
  /** The step whose source ends first, when it ends before the window starts and so empties it. */
  lagging?: string;
}

/** A heatmap row or column: one value of its axis column. */
export interface HeatmapAxisValue {
  /** The column's value; null is a real group, shown as "(empty)". */
  key: string | number | boolean | null;
  label: string;
}

/**
 * One cell of a heatmap with rows. A metric heatmap sets value (null when the metric has none for
 * the cell's rows); a category heatmap sets category, the index of the cell's value in
 * HeatmapData.categories, and rows, the rows that hold it, with others the rows holding another
 * value when the cell's rows disagree.
 */
export interface HeatmapCell {
  value?: Value;
  category?: number;
  rows?: number;
  others?: number;
}

/** A category of a heatmap coloured by a column, in key order: most cells first. */
export interface HeatmapCategory {
  key: string | number | boolean;
  label: string;
  /** Categorical colour slot 1 to 8; 0 for the values folded into Other. */
  slot: number;
  /** Cells drawn in this category. */
  cells: number;
}

/**
 * A heatmap: rows of y by columns of x, each cell coloured by a metric (kind "metric", on scale)
 * or by the value of a column (kind "category", one colour per category). cells[r][c] is null
 * when no row has the pair. Rows past the block's limit are left out and counted in more.
 */
export interface HeatmapData extends BlockCommon {
  type: "heatmap";
  kind: "metric" | "category";
  x: string;
  y: string;
  /** The metric, or the category column. */
  value: string;
  columns: HeatmapAxisValue[];
  rows: HeatmapAxisValue[];
  cells: (HeatmapCell | null)[][];
  more: number;
  /** Metric only: the classes the cells fall in; reversed when lower values are darker. */
  scale?: MapScale;
  /** Metric only: lower values take the darker colours (the earliest of a year metric). */
  reversed?: true;
  /** Metric only: every value is a year, printed without digit grouping. */
  years?: true;
  /** Category only: the key, most cells first. */
  categories?: HeatmapCategory[];
  window?: DateSpan;
  /** Set when the window is empty: there are then no rows or columns. */
  empty?: EmptyWindow;
}

export interface TableRow {
  /**
   * One value per by column, in order. null is a real group (shown as "(empty)"). A subtotal row
   * holds its group's keys and null after them; an Other row holds its parent group's keys and null
   * after them. kind, never a key value, tells those rows apart from real groups.
   */
  keys: (string | number | boolean | null)[];
  /**
   * Absent for a group row. "subtotal": the group of the first level keys, recomputed from rows
   * (SQL ROLLUP), listed before the rows it covers. "other": the rows the limit removed from its
   * group, folded into one, listed last in that group.
   */
  kind?: "subtotal" | "other";
  /** A subtotal row's depth: how many leading keys define its group (1 to by.length - 1). */
  level?: number;
  /** An Other row's number of folded rows; a subtotal row's number of group rows before limit. */
  count?: number;
  /** By metric name. */
  values: Record<string, Value>;
  /** Share of the grand total for metrics in percentOfTotal (a fraction), by metric name. */
  share?: Record<string, Value>;
}

export interface TableData extends BlockCommon {
  type: "table";
  by: { column: string; label: string }[];
  metrics: string[];
  percentOfTotal: string[];
  /** The order rows arrive in: the spec's sort, or the first metric descending. */
  sort?: { by: string; order: "asc" | "desc" };
  /** Metrics that draw an in-cell bar; absent when none. */
  bars?: string[];
  /** Set when the spec chose how a tall table fits; otherwise the renderer picks from the layout. */
  overflow?: "page" | "scroll";
  /** Rows per page; absent when the table shows every row at once. Subtotal rows don't count. */
  rowsPerPage?: number;
  /** True when readers can search the rows by their group values. */
  search?: boolean;
  /** The text keys in the rows, in the order the build sorts them; absent when no key is text. */
  textOrder?: string[];
  /**
   * Rows in display order after sort and limit. Limit never counts the total row. With subtotals,
   * each group's subtotal row comes first, then its groups; the limit and the Other row apply within
   * each innermost group. An Other row's values are recomputed from the folded rows' measure
   * components (sums add, min and max take the extreme, averages and ratios divide folded sums), or
   * null when a metric cannot be folded (HM4063).
   */
  rows: TableRow[];
  /** Group rows before limit, subtotal and Other rows not counted. */
  rowCount: number;
  /** True when rows contain subtotal rows. */
  subtotals?: boolean;
  /**
   * The total row, recomputed from all rows in the window (SQL ROLLUP's grand total; ratios divide
   * the totals, never sum per-row ratios). Covers every row, also those limit removed. Absent when
   * totals is false.
   */
  total?: { values: Record<string, Value>; share?: Record<string, Value> };
  /**
   * The window most dated metrics read (the first one on a tie); the others read the same unless
   * windows lists them. Each metric's window ends at its own horizon.
   */
  window?: DateSpan;
  /** Dated metrics whose window differs from window (an earlier or later horizon), by name. */
  windows?: Record<string, DateSpan>;
  /**
   * Set instead of window when the period has no start (all time): the last day, inclusive, that most
   * dated metrics read. throughs lists dated metrics that read through another day.
   */
  through?: string;
  /** Set with through when the data stops partway through that day: the local date-time it reads to. */
  throughAt?: string;
  throughs?: Record<string, string>;
  /** For a metric in throughs whose data stops partway through its day: the local date-time it reads to. */
  throughsAt?: Record<string, string>;
  /** Metrics without a time column, read over all their rows while the others read window. */
  allTime?: string[];
  /** Metrics whose own window is empty while others fill the rows, with why. */
  emptyMetrics?: Record<string, EmptyWindow>;
  /**
   * Set when every metric's window is empty: no rows, and every total is null. A metric whose own
   * window is empty is null in every row and in the total, while the others fill the rows.
   */
  empty?: EmptyWindow;
}

/** One category of a scatter block, at its x and y values. */
export interface ScatterPoint {
  /** The by column's value. null is a real group (labelled "(empty)"). */
  key: string | number | boolean | null;
  /** The key as text. */
  label: string;
  x: Value;
  y: Value;
  /** Present when the block sets size. */
  size?: Value;
  /** Present when the block sets color: the color column's value for this point's rows. */
  color?: string | number | boolean | null;
  /** Present when the block sets color: the index of the point's entry in ScatterData.colors. */
  group?: number;
}

/** One entry of a scatter block's colour key. */
export interface ScatterColor {
  /** The color column's value; absent for Other, which groups the values past the 8th colour. */
  key?: string | number | boolean | null;
  /** The key as text, or "Other". */
  label: string;
  /** Series slot 1 to 8, or 0 for Other (the context grey). */
  slot: number;
  /** Points drawn in this colour. */
  points: number;
}

export interface ScatterData extends BlockCommon {
  type: "scatter";
  /** Metric names. */
  x: string;
  y: string;
  size?: string;
  /** The by column. */
  column: string;
  /** The color column, when the block sets color. */
  color?: string;
  /**
   * With color, the key: the colour values of the points drawn, most points first, then by key.
   * Past 8 values the first 7 keep a colour and the rest share one Other entry.
   */
  colors?: ScatterColor[];
  /**
   * Points with a defined x and y, each metric evaluated per category from rows (a ratio divides
   * the category's sums). Ordered by size descending when the block sets size, else by y
   * descending, then by key; limit keeps the first ones.
   */
  points: ScatterPoint[];
  /** Points left out because x or y is null (HM4070): categories, or category and colour pairs with color. */
  omittedPoints?: number;
  /** Categories with x and y that limit (or the 5,000-point cap, HM5022) left out. */
  omittedCategories?: number;
  /** The window x, y and size all read: through the earliest horizon among them. */
  window?: DateSpan;
  /**
   * Set instead of window when the period has no start (all time): the last day, inclusive, that the
   * dated metrics read.
   */
  through?: string;
  /** Set with through when the data stops partway through that day: the local date-time it reads to. */
  throughAt?: string;
  /** Metrics without a time column, read over all their rows while the others read window. */
  allTime?: string[];
  /** Set when x's or y's window is empty (no complete day yet, or no data): no points. */
  empty?: EmptyWindow;
}

/** One region of a map with rows in the window. */
export interface MapRegion {
  /** The region id: USPS code for us-states ("CA"), 5-digit FIPS code for us-counties ("06037"), ISO 3166-1 alpha-3 for world-countries ("USA"), ITL1 code for uk-regions ("TLI"), and ISO 3166-2 code for the other country geographies ("CA-ON", "JP-13"). */
  id: string;
  /** The metric over the rows of every value that matched this region, recomputed from rows. */
  value: Value;
  /** 1 for the highest value; ties share a rank (1, 2, 2, 4). Absent when value is null. */
  rank?: number;
  /** value / MapData.total, as a fraction, for additive metrics only; absent otherwise. */
  share?: number;
  /** The colour class, 0 for the lowest; absent when value is null (drawn as no data). */
  class?: number;
  /**
   * On a category map, the index of the region's entry in MapData.categories; value is then null
   * and class is absent. Absent when the region's category is null (drawn as no data).
   */
  category?: number;
  /** On a category map, the region's own value when its colour is Other; absent otherwise. */
  label?: string;
}

/** One colour of a category map's key: a value of the category column, or Other. */
export interface MapCategory {
  /** The column's value; absent for Other, which groups the values past the 8th colour. */
  key?: string | number | boolean;
  label: string;
  /** The categorical palette slot, 1 to 8; 0 for Other. */
  slot: number;
  /** Regions drawn in this colour. */
  regions: number;
}

/** One distinct value of a map's region column, and the region it joined. */
export interface MapMatch {
  key: string | number | boolean | null;
  /** The drawn region the value matched; null when it matched none or a region the map does not draw. */
  region: string | null;
  /** Set when the value names a country outside the map's focus. */
  outside?: true;
  /** Rows in the window with this value, summed over every source the value metric reads. */
  rows: number;
  value: Value;
}

/**
 * The classes a map colours by. breaks are the lower bounds of classes 1..n-1, ascending: a value
 * equal to a break falls in the class above it. A diverging scale (midpoint set) colours classes
 * below the midpoint with one hue and above it with the other; with an odd number of classes the
 * middle class straddles the midpoint and is neutral.
 */
export interface MapScale {
  type: "quantile" | "threshold" | "linear";
  classes: number;
  breaks: number[];
  midpoint?: number;
  /** The lowest and highest region value; absent when no region has a value. */
  domain?: [number, number];
}

/** One metric of a map that switches between metrics, read and classed on its own scale. */
export interface MapValue {
  metric: string;
  /** Regions with rows, highest value first, null values last, ties by id. */
  regions: MapRegion[];
  /** The metric over every matched row (SQL ROLLUP's grand total over the drawn regions). */
  total: Value;
  /** True when the metric adds up across regions, so shares of total are meaningful. */
  additive: boolean;
  scale: MapScale;
  /** The window this metric reads; its own sources set where it ends. */
  window?: DateSpan;
  /** Set when this metric's window is empty: no regions, and the total is null. */
  empty?: EmptyWindow;
  /** This metric's match report, its rows counted in its own window, as on a one-metric map. */
  match: MapMatch[];
}

/**
 * A choropleth map: one metric by region, every region computed once from all rows that matched
 * it (values naming the same region in different ways are grouped in SQL, never summed). Rows whose
 * value matches no drawn region are left out of regions and total, and listed in match.
 */
export interface MapData extends BlockCommon {
  type: "map";
  geo: GeographyId;
  /** Set when the map shows some countries only: rows outside them are left out like unmatched rows. */
  focus?: Focus;
  /** "tiles": equal tiles instead of boundaries; "symbols": a circle per region, its area the value. */
  shape?: "tiles" | "symbols";
  tile?: "square" | "hex";
  metric: string;
  column: string;
  pair: "bars" | "none";
  /** Regions with rows, highest value first, null values last, ties by id. */
  regions: MapRegion[];
  /** The metric over every matched row (SQL ROLLUP's grand total over the drawn regions). */
  total: Value;
  /** True when the metric adds up across regions, so shares of total are meaningful. */
  additive: boolean;
  scale: MapScale;
  /**
   * Every distinct value of the region column in the window, in key order. With values, the first
   * metric's, as in its own reading; each metric's match is in values.
   */
  match: MapMatch[];
  /**
   * Set when the card switches between metrics: one reading per metric, in spec order. metric,
   * regions, total, additive, scale, window and empty above repeat the first, which the page
   * shows first.
   */
  values?: MapValue[];
  window?: DateSpan;
  /** Set when the window is empty: no regions, and the total is null. */
  empty?: EmptyWindow;
  /**
   * The geography's inset frames, by inset id, that no row of the block's sources names a region
   * of, drawn or not, over all time and before any filter, while some row names a region the map
   * draws: the map draws neither the frames nor their regions. Absent when every inset has rows.
   */
  hiddenInsets?: string[];
  /**
   * Set when value names a category column instead of a metric: the key, most regions first, then
   * by key, with Other last. metric is then the column, every region's value is null, additive is
   * false and scale has one class.
   */
  categories?: MapCategory[];
}

/** One metric a text block references, over the same windows a KPI of that metric reads. */
export interface TextValue {
  value: Value;
  /** Value over the previous window; present when the block references a comparison of it. */
  previousValue?: Value;
  change?: Value;
  /** As KpiData.changePct: a fraction, or percentage points when changeKind is "points". */
  changePct?: Value;
  changeKind?: "relative" | "points";
  /** As KpiData.presetOnly: the value cannot be added up for a custom range. */
  presetOnly?: true;
  /**
   * With presetOnly: the value stands for several values of a multiple select, which cannot add it
   * up. The plural of the select's label in lower case ("countries"), or "values".
   */
  singleOnly?: string;
}

export interface TextData extends BlockCommon {
  type: "text";
  markdown: string;
  style: "note" | "lede";
  /** Every metric the markdown references, by name. */
  values: Record<string, TextValue>;
}

/** One period of a cohort: the metric over the cohort's rows in it, and that as a share of its first period. */
export interface CohortCell {
  value: Value;
  /** value divided by the cohort's first period; null when that is zero or has no value. */
  share: Value;
  /**
   * Set when the data does not cover the whole period: the share of it read, the last instant read,
   * and the period's dates.
   */
  partial?: { elapsed: number; through?: string; period?: DateSpan };
}

/** The entities whose first row falls in one period, followed through every later period read. */
export interface CohortRow {
  /** Start date of the cohort's first period. */
  start: string;
  /** cells[k] is the k-th period after the first, cells[0] the first itself (share 1). */
  cells: CohortCell[];
}

/**
 * A retention grid: each entity joins the cohort of the first period, at grain, in which it has a
 * row that passes the metric's filters and the dashboard's filters, over all rows; rows without an
 * entity are left out. Cohorts are the periods of the dashboard period, oldest first. A cell is the
 * metric over the cohort's rows in that period (0 when it has none), computed in SQL per cohort and
 * period, never summed from other cells.
 */
export interface CohortData extends BlockCommon {
  type: "cohort";
  metric: string;
  entity: string;
  grain: ResolvedGrain["unit"];
  /** "active": a count_distinct of the entity, so a share is the part of the cohort still active. */
  measure: "active" | "value";
  cohorts: CohortRow[];
  /**
   * Per period after the first: the sum of the complete cells over the sum of the first periods of
   * the same cohorts (cohorts whose cell is partial or not reached yet are left out); value is that
   * sum of cells. Absent past the last complete cell.
   */
  average: CohortCell[];
  /** Cohorts left out before the first shown, past the most a grid draws. */
  omitted?: number;
  window?: DateSpan;
  /** Set when the window is empty: no cohorts. */
  empty?: EmptyWindow;
}

export type BlockData =
  | KpiData
  | CohortData
  | LineData
  | BarData
  | PieData
  | BarListData
  | TableData
  | ScatterData
  | MapData
  | TextData
  | WaterfallData
  | FunnelData
  | HeatmapData;

/** One preset of a period filter. */
export interface PeriodOption {
  /** rangeKey of the preset: "last_7_days", "month_to_date", or "2026-01-01..2026-03-31". */
  key: string;
  /** Control text, such as "Last 7 days"; absent for a range of dates, which shows its dates. */
  label?: string;
  /** The dates the preset covers at this page's as-of date. */
  current?: DateSpan;
}

export interface PeriodFilter {
  id: string;
  label: string;
  options: PeriodOption[];
  /** The key of the range the page shows: a preset's, or "<first>..<last>" for a custom range. */
  selected: string;
  /**
   * The days a custom range may cover, from the first day with data through the as-of date; absent
   * when the filter offers the presets only. Set by the build that embeds the day-grain data.
   */
  custom?: DateSpan;
}

export interface DashboardData {
  version: typeof DASHBOARD_DATA_VERSION;
  /** Dashboard name: the file name under dashboards/, also its output route. */
  name: string;
  title: string;
  description?: string;
  /** Project name from hatchmark.yaml. */
  project: string;
  /**
   * The resolved end date of every window (latest_data resolved once per plan). Absent when no
   * block on the page reads data, which also leaves out period.current, period.previous,
   * asOfTime and periodFilter.
   */
  asOf?: string;
  /**
   * The instant the page's data ends (UTC, YYYY-MM-DDTHH:MM:SS.ffffffZ) when it is before the end
   * of the as-of date (RFC 0001 section 6.6): partway through that date, or on an earlier date when
   * a fixed as-of is later than the data. Absent when the data is complete through the whole date.
   */
  asOfTime?: string;
  /** What each source read is complete through (RFC 0001 section 6.1), sorted by source and column. */
  horizons: SourceHorizon[];
  period: { range: RangeSpec; compare: Comparison; current?: DateSpan; previous?: DateSpan };
  locale: string;
  currency: string;
  /** The currencies of the amounts the page shows, in the order first shown; absent when it shows none. */
  currencies?: string[];
  timezone: string;
  /** Where week, quarter and year buckets begin (hatchmark.yaml anchors). */
  anchors: Anchors;
  /** The dashboard's grain filter: one control that switches every block whose grains list the choice. */
  grainFilter?: { id: string; label: string; options: GrainOption[]; selected: string };
  /** The dashboard's period filter: presets, and a calendar for any range when custom is set. */
  periodFilter?: PeriodFilter;
  /**
   * The dashboard's segment filter: segments the reader turns on and off, and those on in this
   * data. Selected segments combine with AND.
   */
  segmentFilter?: {
    id: string;
    label: string;
    options: { name: string; label: string }[];
    selected: string[];
  };
  /**
   * The dashboard's select filters that filter some source, in dashboard order, with the options
   * this data shows: each a value as text, or the name of the map region it names when the filter
   * matches regions. selected is empty for all rows.
   */
  selectFilters?: {
    id: string;
    label: string;
    multiple: boolean;
    selected: string[];
    /** On a report: the ids of the blocks the filter reaches, which its control sits above. */
    blocks?: string[];
  }[];
  /** Every metric any block shows, by name. */
  metrics: Record<string, MetricInfo>;
  /** Blocks in spec order. Block types the engine cannot produce yet are omitted with a warning. */
  blocks: BlockData[];
  /** Group blocks, holding the ids of the blocks they lay out together. */
  layoutGroups?: GroupLayout[];
  /**
   * Set for a Markdown report: the blocks that start a new printed page, by id, and, for a page
   * that may draw only some of its blocks, the whole page's filter bands (reportBandPlan).
   */
  report?: { breaks: string[]; bands?: ReportBand[] };
}

/**
 * A measured horizon: the UTC instant (YYYY-MM-DDTHH:MM:SS.ffffffZ, with nine fraction digits when a
 * TIMESTAMP_NS column puts it between microseconds) a source's column is complete through,
 * exclusive: just after its latest timestamp, at the column's own precision, or the start of the day after its latest
 * date. A source complete through the as-of ("through": "as_of") gets the as-of instant.
 */
export interface SourceHorizon {
  source: string;
  column?: string;
  through: string;
}
