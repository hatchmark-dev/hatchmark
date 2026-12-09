import { INSETS } from "@hatchmark/render/geo/insets.js";
import { type Diagnostic, docsCommand } from "../diagnostics/index.js";
import { mapFocus } from "../geo/focus-presets.js";
import {
  type Anchors,
  aggregateFoldable,
  type Block,
  blockId,
  blockTarget,
  type Comparison,
  type Dashboard,
  type DashboardFilter,
  DEFAULT_PERIOD,
  type Filter,
  type GeographyId,
  type Grain,
  grainKey,
  groupAdditive,
  hasColumn,
  heatmapCategorySources,
  type LeafBlock,
  leafBlocks,
  type Metric,
  mapCategory,
  mapValues,
  metricDeps,
  type PlacedBlock,
  type Project,
  parseExpr,
  plainAggregate,
  planningSources,
  projectAnchors,
  type ResolvedGrain,
  resolveGrain,
  type Source,
  type SpecFile,
  sameColumn,
  type TableSource,
  type TextReference,
  textMetrics,
  textReferences,
  timeNature,
  titleMetrics,
  titleReferences,
} from "../spec/index.js";
import { expressionRefs, formulaExpression } from "./expression.js";
import { canonicalJson, sha256Hex } from "./hash.js";
import { planHorizons, type TimeColumn } from "./horizons.js";
import { paramsForQuery, resolveParams } from "./params.js";
import {
  type BlockPlan,
  bindsSelect,
  type Compiler,
  type MeasureComponent,
  type MeasureExpression,
  PLAN_VERSION,
  type PlannedDimension,
  type PlannedMeasure,
  type PlannedParam,
  type PlannedQuery,
  type PlannedTarget,
  type PlannedWindow,
  type PlanParam,
  type PlanResult,
  type QueryPlan,
  readsNoData,
  type SnapshotPick,
  waterfallRows,
} from "./plan.js";

/** Block types the planner builds in phase 1; the others get an HM4002 warning and no plan. */
export const PLANNED_BLOCK_TYPES = [
  "kpi",
  "line",
  "area",
  "bar",
  "pie",
  "donut",
  "bar_list",
  "table",
  "scatter",
  "map",
  "text",
  "cohort",
  "waterfall",
  "funnel",
  "heatmap",
] as const;

type AxisDimension =
  | { kind: "column"; column: string }
  | { kind: "time"; grain: ResolvedGrain }
  | { kind: "cohort"; entity: string; grain: ResolvedGrain }
  | Extract<PlannedDimension, { kind: "region" }>;

export const ROWS_MEASURE: PlannedMeasure = {
  metric: "__rows",
  components: [{ id: "__rows__count", aggregate: "count", filters: [], reaggregate: "sum" }],
  combine: { op: "identity", component: "__rows__count" },
};

interface Context {
  file: SpecFile<"dashboard">;
  spec: Dashboard;
  metrics: Map<string, Metric>;
  sources: Record<string, Source>;
  columns: Project["columns"];
  params: PlanParam[];
  range: QueryPlan["period"]["range"];
  compare: Comparison;
  anchors: Anchors;
  columnTypes: Project["columnTypes"];
  category: (block: LeafBlock) => { source: string; column: string } | undefined;
}

interface Reading {
  queries: PlannedQuery[];
  measures: Record<string, MeasureExpression>;
  rows?: string[];
}

function mergeReadings(readings: Reading[]): Reading {
  const rows = readings.flatMap((r) => r.rows ?? []);
  return {
    queries: [...new Map(readings.flatMap((r) => r.queries).map((q) => [q.id, q])).values()],
    measures: Object.assign({}, ...readings.map((r) => r.measures)),
    ...(readings.some((r) => r.rows !== undefined) ? { rows: [...new Set(rows)] } : {}),
  };
}

function component(
  id: string,
  aggregate: MeasureComponent["aggregate"],
  metric: Metric & { type: "aggregate" | "sql" },
  extra: { column?: string; sql?: string },
  reaggregate: MeasureComponent["reaggregate"],
): MeasureComponent {
  return { id, aggregate, ...extra, filters: metric.filters ?? [], reaggregate };
}

const NUMERIC_TYPE =
  /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|FLOAT|DOUBLE|DECIMAL\(\d+,\s*\d+\))$/;

function countsRows(sql: string, types: readonly { name: string; type: string }[] | undefined) {
  const plain = plainAggregate(sql);
  if (plain?.fn === "count") return true;
  const type = types?.find((c) => plain?.column !== undefined && sameColumn(c.name, plain.column));
  return type !== undefined && NUMERIC_TYPE.test(type.type);
}

/**
 * How an aggregate metric reads a snapshot table (RFC 0001 section 3.2): its over_time, when that is
 * last, first, avg, min or max with a time column and no entity; undefined for any other metric.
 */
export function snapshotPick(metric: Metric): SnapshotPick | undefined {
  if (metric.type !== "aggregate" || metric.time === undefined || metric.entity !== undefined) {
    return undefined;
  }
  return metric.over_time === undefined || metric.over_time === "sum"
    ? undefined
    : metric.over_time;
}

/**
 * An aggregate or SQL metric as components plus how to combine them (see PlannedMeasure). A snapshot
 * read with over_time avg, min or max is one component, aggregated per snapshot before it is taken
 * over the bucket: avg of a sum or count adds up across groups, since every group is averaged over
 * the source's snapshots; min and max, and any other aggregate, do not.
 */
export function plannedMeasure(
  name: string,
  metric: Metric,
  types?: readonly { name: string; type: string }[],
): PlannedMeasure | undefined {
  if (metric.type !== "aggregate" && metric.type !== "sql") return undefined;
  if (metric.type === "sql") {
    const id = `${name}__sql`;
    const combine = { op: "identity", component: id } as const;
    if (!metric.additive) {
      const c = component(id, "sql", metric, { sql: metric.sql }, "none");
      return { metric: name, components: [c], combine };
    }
    const c = component(id, "sql", metric, { sql: metric.sql }, "sum");
    if (!countsRows(metric.sql, types)) return { metric: name, components: [c], combine };
    const rows = component(`${name}__rows`, "count", metric, {}, "sum");
    return { metric: name, components: [c, rows], combine, rows: rows.id };
  }
  const column = metric.column === undefined ? {} : { column: metric.column };
  const pick = snapshotPick(metric);
  if (pick === "avg" || pick === "min" || pick === "max") {
    const id = `${name}__${metric.aggregate}`;
    const c = component(
      id,
      metric.aggregate,
      metric,
      column,
      aggregateFoldable(metric) ? "sum" : "none",
    );
    return { metric: name, components: [c], combine: { op: "identity", component: id } };
  }
  if (metric.aggregate === "avg") {
    const sum = component(`${name}__sum`, "sum", metric, column, "sum");
    const count = component(`${name}__count`, "count", metric, column, "sum");
    return {
      metric: name,
      components: [sum, count],
      combine: { op: "divide", numerator: sum.id, denominator: count.id },
    };
  }
  const reaggregate: MeasureComponent["reaggregate"] =
    metric.aggregate === "sum" || metric.aggregate === "count"
      ? "sum"
      : metric.aggregate === "min" || metric.aggregate === "max"
        ? metric.aggregate
        : "none";
  const id = `${name}__${metric.aggregate}`;
  const c = component(id, metric.aggregate, metric, column, reaggregate);
  return { metric: name, components: [c], combine: { op: "identity", component: id } };
}

/**
 * The first metric-layer primitive of RFC 0001 that a metric uses, directly or through a ratio,
 * and the planner does not evaluate yet; undefined when the planner builds the metric. A block that
 * shows such a metric is left out with an HM4023 warning, never planned as a plain sum.
 */
export function notBuiltYet(
  name: string,
  metrics: ReadonlyMap<string, Metric>,
  sources: Readonly<Record<string, Source>>,
  seen: ReadonlySet<string> = new Set(),
): string | undefined {
  const metric = metrics.get(name);
  if (metric === undefined || seen.has(name)) return undefined;
  if (metric.type === "per_entity") return "per_entity metrics";
  if (metric.type === "ratio" || metric.type === "formula") {
    const next = new Set(seen).add(name);
    for (const dep of metricDeps(metric)) {
      const feature = notBuiltYet(dep, metrics, sources, next);
      if (feature !== undefined) return feature;
    }
    return undefined;
  }
  const source = sources[metric.table];
  if (source?.type === "lookup") return "lookup sources";
  if (source?.snapshot !== undefined && snapshotPick(metric) === undefined) {
    return 'the source option "snapshot"';
  }
  const tables = (metric.filters ?? []).flatMap((f) =>
    f.op === "in_table" || f.op === "not_in_table" ? [f.table] : [],
  );
  if (tables.some((t) => sources[t]?.type === "lookup")) return "in_table on a lookup source";
  if (metric.type === "sql") return undefined;
  for (const key of ["value", "entity", "active", "trailing", "scale"] as const) {
    if (metric[key] !== undefined) return `"${key}"`;
  }
  return undefined;
}

function filterTables(
  sources: Record<string, Source>,
  measures: PlannedMeasure[],
  params: PlanParam[],
  source: string,
): Record<string, TableSource> | undefined {
  const names = [
    ...measures
      .flatMap((m) => m.components)
      .flatMap((c) => [...c.filters, ...(c.anyOf ?? []).flatMap((s) => s.filters)]),
    ...params.flatMap((param) =>
      param.kind === "segment"
        ? param.segments.filter((s) => s.sources.includes(source)).flatMap((s) => s.filters)
        : [],
    ),
  ]
    .flatMap((f) => (f.op === "in_table" || f.op === "not_in_table" ? [f.table] : []))
    .sort();
  const tables: Record<string, TableSource> = {};
  for (const name of names) {
    const source = sources[name];
    if (source !== undefined && source.type !== "lookup") tables[name] = source;
  }
  return Object.keys(tables).length > 0 ? tables : undefined;
}

function leaves(name: string, metrics: Map<string, Metric>, seen = new Set<string>()): string[] {
  const metric = metrics.get(name);
  if (metric === undefined || seen.has(name)) return [];
  if (metric.type === "aggregate" || metric.type === "sql") return [name];
  if (metric.type !== "ratio" && metric.type !== "formula") return [];
  seen.add(name);
  return metricDeps(metric).flatMap((dep) => leaves(dep, metrics, new Set(seen)));
}

/** A content hash of everything in the query but its id, so equal shapes share one id. */
export function queryId(query: Omit<PlannedQuery, "id">): string {
  return `q_${sha256Hex(canonicalJson(query)).slice(0, 16)}`;
}

function cohortFilters(component: MeasureComponent | undefined): MeasureComponent["filters"] {
  if (component === undefined) return [];
  if (component.column === undefined) return component.filters;
  return [...component.filters, { column: component.column, op: "not_null" }];
}

function planReading(
  ctx: Context,
  names: string[],
  axes: AxisDimension[],
  groupingSets: number[][],
  shift: PlannedWindow["shift"],
  oneWindow: boolean | readonly string[] = false,
  edges?: "clip",
  allPeriods = false,
  rows = false,
  matchedRowsOnly = false,
  unrounded = false,
): Reading {
  const groups = new Map<
    string,
    {
      source: string;
      time?: string;
      pick?: SnapshotPick;
      matched?: true;
      horizons: TimeColumn[];
      metrics: string[];
    }
  >();
  const queryOf = new Map<string, string>();
  const horizonsOf = (name: string): TimeColumn[] => {
    const columns = new Map<string, TimeColumn>();
    const shared = oneWindow === true ? names : oneWindow === false ? undefined : oneWindow;
    for (const leaf of shared
      ? shared.flatMap((n) => leaves(n, ctx.metrics))
      : leaves(name, ctx.metrics)) {
      const metric = ctx.metrics.get(leaf);
      if (metric === undefined || (metric.type !== "aggregate" && metric.type !== "sql")) continue;
      if (metric.time === undefined) continue;
      const column = { source: metric.table, column: metric.time };
      columns.set(canonicalJson(column), column);
    }
    return [...columns.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, c]) => c);
  };
  const uses = names.flatMap((n) => {
    const horizons = horizonsOf(n);
    return leaves(n, ctx.metrics).map((leaf) => ({ leaf, horizons }));
  });
  for (const { leaf, horizons } of uses.sort((a, b) =>
    a.leaf < b.leaf ? -1 : a.leaf > b.leaf ? 1 : 0,
  )) {
    const metric = ctx.metrics.get(leaf);
    if (metric === undefined || (metric.type !== "aggregate" && metric.type !== "sql")) continue;
    const isolated = metric.type === "sql" && (metric.filters ?? []).length > 0;
    const pick = snapshotPick(metric);
    const matched = matchedRowsOnly && pick === undefined && (metric.filters ?? []).length > 0;
    const key = canonicalJson([
      metric.table,
      metric.time ?? null,
      isolated || matched ? leaf : null,
      horizons,
      ...(pick === undefined ? [] : [pick]),
    ]);
    const group = groups.get(key) ?? {
      source: metric.table,
      ...(metric.time === undefined ? {} : { time: metric.time }),
      ...(pick === undefined ? {} : { pick }),
      ...(matched ? { matched: true as const } : {}),
      horizons,
      metrics: [],
    };
    if (!group.metrics.includes(leaf)) group.metrics.push(leaf);
    groups.set(key, group);
    queryOf.set(canonicalJson([leaf, horizons]), key);
  }

  const ids = new Map<string, string>();
  const queries: PlannedQuery[] = [];
  for (const [key, group] of groups) {
    const input = ctx.sources[group.source];
    if (input === undefined || input.type === "lookup") continue;
    const grainAxis = axes.some((axis) => axis.kind === "time");
    const cohort = axes.some((axis) => axis.kind === "cohort");
    const measures = group.metrics.flatMap((m) => {
      const metric = ctx.metrics.get(m);
      const measure =
        metric &&
        plannedMeasure(
          m,
          metric,
          metric.type === "sql" ? ctx.columnTypes.get(metric.table) : undefined,
        );
      return measure ? [measure] : [];
    });
    const dimensions: PlannedDimension[] = axes.map((axis) =>
      axis.kind === "time"
        ? { kind: "time", column: group.time ?? "", grain: axis.grain }
        : axis.kind === "cohort"
          ? {
              kind: "cohort",
              column: group.time ?? "",
              entity: axis.entity,
              grain: axis.grain,
              filters: cohortFilters(measures[0]?.components[0]),
            }
          : axis,
    );
    const tables = filterTables(ctx.sources, measures, ctx.params, group.source);
    const where = group.matched ? measures[0]?.components[0]?.filters : undefined;
    const shape: Omit<PlannedQuery, "id"> = {
      source: group.source,
      input,
      ...(tables === undefined ? {} : { tables }),
      ...(where === undefined ? {} : { where }),
      measures,
      dimensions,
      groupingSets,
      window:
        group.time === undefined
          ? { range: "all_time", shift: "none" }
          : {
              range: allPeriods ? "all_time" : ctx.range,
              shift,
              column: group.time,
              horizons: group.horizons,
              ...(edges !== undefined && grainAxis ? { edges } : {}),
            },
      params: paramsForQuery(ctx.params, group.source, group.time).filter(
        (p) => !(allPeriods || cohort) || p.kind !== "period",
      ),
      ...(group.pick === undefined || group.time === undefined
        ? {}
        : { evaluation: { kind: "snapshot" as const, column: group.time, pick: group.pick } }),
      ...(unrounded ? { unrounded: true as const } : {}),
    };
    const id = queryId(shape);
    ids.set(key, id);
    queries.push({ id, ...shape });
  }

  const rowQueries: string[] = [];
  if (rows) {
    const bySource = new Map<
      string,
      {
        group: { time?: string; horizons: TimeColumn[] };
        byTime: Map<string, { time?: string; filters: Map<string, Filter[]> }>;
      }
    >();
    for (const group of groups.values()) {
      const input = ctx.sources[group.source];
      if (input === undefined || input.type === "lookup") continue;
      const entry = bySource.get(group.source) ?? { group, byTime: new Map() };
      const timeKey = group.time ?? "";
      const at = entry.byTime.get(timeKey) ?? {
        ...(group.time === undefined ? {} : { time: group.time }),
        filters: new Map<string, Filter[]>(),
      };
      for (const m of group.metrics) {
        const metric = ctx.metrics.get(m);
        const filters = (metric && plannedMeasure(m, metric))?.components[0]?.filters ?? [];
        at.filters.set(canonicalJson(filters), filters);
      }
      entry.byTime.set(timeKey, at);
      bySource.set(group.source, entry);
    }
    for (const [source, { group, byTime }] of bySource) {
      const sets = [...byTime.values()].flatMap(({ time, filters }) => {
        const all = [...filters.values()];
        const kept = all.some((f) => f.length === 0) ? [[]] : all;
        return kept.map((f) => ({ ...(time === undefined ? {} : { time }), filters: f }));
      });
      const only = sets.length === 1 ? sets[0] : undefined;
      const counted: MeasureComponent = {
        ...(ROWS_MEASURE.components[0] as MeasureComponent),
        ...(only === undefined ? { anyOf: sets } : { filters: only.filters }),
      };
      const measure: PlannedMeasure = { ...ROWS_MEASURE, components: [counted] };
      const tables = filterTables(ctx.sources, [measure], ctx.params, source);
      const shape: Omit<PlannedQuery, "id"> = {
        source,
        input: ctx.sources[source] as PlannedQuery["input"],
        ...(tables === undefined ? {} : { tables }),
        measures: [measure],
        dimensions: axes as PlannedDimension[],
        groupingSets,
        window:
          group.time === undefined
            ? { range: "all_time", shift: "none" }
            : { range: ctx.range, shift, column: group.time, horizons: group.horizons },
        params: paramsForQuery(ctx.params, source, group.time),
      };
      const id = queryId(shape);
      rowQueries.push(id);
      queries.push({ id, ...shape });
    }
  }

  const expression = (
    name: string,
    horizons: TimeColumn[],
    seen: ReadonlySet<string> = new Set(),
  ): MeasureExpression => {
    const metric = seen.has(name) ? undefined : ctx.metrics.get(name);
    const next = new Set(seen).add(name);
    if (metric?.type === "ratio") {
      return {
        op: "divide",
        numerator: expression(metric.numerator, horizons, next),
        denominator: expression(metric.denominator, horizons, next),
      };
    }
    if (metric?.type === "formula") {
      const parsed = parseExpr(metric.expr, "formula");
      const formula = parsed.ok
        ? formulaExpression(parsed.expr, (dep) => expression(dep, horizons, next), metric.expr)
        : undefined;
      if (formula !== undefined) return formula;
    }
    const key = queryOf.get(canonicalJson([name, horizons])) ?? "";
    return { op: "ref", queryId: ids.get(key) ?? "", metric: name };
  };
  const measures: Record<string, MeasureExpression> = {};
  for (const name of names) measures[name] = expression(name, horizonsOf(name));
  return rows ? { queries, measures, rows: rowQueries } : { queries, measures };
}

/**
 * Every row of each source the metrics read, grouped by the region its column names, over all time
 * with no dashboard filter and no metric filter: the regions the data names at all.
 */
function regionRows(
  ctx: Context,
  sources: ReadonlySet<string>,
  region: Extract<PlannedDimension, { kind: "region" }>,
): Reading {
  const queries = [...sources].sort().flatMap((source): PlannedQuery[] => {
    const input = ctx.sources[source];
    if (input === undefined || input.type === "lookup") return [];
    const shape: Omit<PlannedQuery, "id"> = {
      source,
      input,
      measures: [ROWS_MEASURE],
      dimensions: [{ ...region, unmatched: "keep" }],
      groupingSets: [[0]],
      window: { range: "all_time", shift: "none" },
      params: [],
    };
    return [{ id: queryId(shape), ...shape }];
  });
  return { queries, measures: {} };
}

interface BlockReadings {
  measures: Reading;
  previous?: Reading;
  sparkline?: Reading;
  daily?: Reading;
  domain?: Reading;
  report?: Reading;
  rowsOf?: Record<string, string[]>;
  insetRows?: Reading;
  members?: Reading;
  grain?: ResolvedGrain;
  grains?: { grain: ResolvedGrain; reading: Reading }[];
  facet?: { column: string; reading: Reading };
}

/** The table sources the metrics read, through ratios and formulas. */
function metricTables(ctx: Context, names: string[]): Set<string> {
  return new Set(
    names.flatMap((name) =>
      leaves(name, ctx.metrics).flatMap((leaf) => {
        const metric = ctx.metrics.get(leaf);
        return metric?.type === "aggregate" || metric?.type === "sql" ? [metric.table] : [];
      }),
    ),
  );
}

/**
 * A category map's readings, all over every row of its one source with the dashboard's filters:
 * rows by drawn region and category (the measure under the column's name), rows by region column
 * value and the region it joined (the match report), and, for a geography with insets, the regions
 * the source names at all.
 */
function categoryMapReadings(
  ctx: Context,
  category: { source: string; column: string },
  drawn: Extract<PlannedDimension, { kind: "region" }>,
  insets: Extract<PlannedDimension, { kind: "region" }> | undefined,
): Pick<BlockReadings, "measures" | "report" | "insetRows"> {
  const { source, column } = category;
  const input = ctx.sources[source];
  if (input === undefined || input.type === "lookup")
    return { measures: { queries: [], measures: {} } };
  const tables = filterTables(ctx.sources, [ROWS_MEASURE], ctx.params, source);
  const query = (dimensions: PlannedDimension[]): PlannedQuery => {
    const shape: Omit<PlannedQuery, "id"> = {
      source,
      input,
      ...(tables === undefined ? {} : { tables }),
      measures: [ROWS_MEASURE],
      dimensions,
      groupingSets: [[0, 1]],
      window: { range: "all_time", shift: "none" },
      params: paramsForQuery(ctx.params, source, undefined),
    };
    return { id: queryId(shape), ...shape };
  };
  const counted = query([drawn, { kind: "column", column }]);
  const matched = query([
    { kind: "column", column: drawn.column },
    { kind: drawn.kind, column: drawn.column, geo: drawn.geo, unmatched: "keep" },
  ]);
  return {
    measures: {
      queries: [counted],
      measures: { [column]: { op: "ref", queryId: counted.id, metric: ROWS_MEASURE.metric } },
    },
    report: { queries: [matched], measures: {}, rows: [matched.id] },
    ...(insets === undefined ? {} : { insetRows: regionRows(ctx, new Set([source]), insets) }),
  };
}

function seriesReading(
  ctx: Context,
  block: Block & { type: "line" | "area" | "bar" },
  grain: ResolvedGrain | undefined,
  facet?: string,
): Reading {
  if (
    block.type === "bar" &&
    block.split !== undefined &&
    grain === undefined &&
    block.by === undefined
  ) {
    return planReading(
      ctx,
      block.metrics,
      [{ kind: "column", column: block.split }],
      [[0], []],
      "none",
    );
  }
  const axes: AxisDimension[] =
    grain !== undefined
      ? [{ kind: "time", grain }]
      : [{ kind: "column", column: block.type === "bar" ? (block.by ?? "") : "" }];
  if (block.split !== undefined) axes.push({ kind: "column", column: block.split });
  const targeted = block.target !== undefined;
  const perPosition =
    block.type === "bar" || (block.type === "area" && Boolean(block.stack)) || targeted;
  const sets = block.split === undefined ? [[0]] : perPosition ? [[0, 1], [0], [1]] : [[0, 1], [1]];
  if (targeted && grain === undefined) sets.push([]);
  if (facet !== undefined) {
    const at = axes.push({ kind: "column", column: facet }) - 1;
    sets.splice(0, sets.length, ...sets.map((s) => [...s, at]), [at]);
  }
  return planReading(
    ctx,
    block.metrics,
    axes,
    sets,
    "none",
    false,
    grain !== undefined && block.edges === "clip" ? "clip" : undefined,
  );
}

/**
 * The grain a time-series block shows first: the dashboard grain filter's default when the block's
 * grains list it, else the block's grain.
 */
export function shownGrain(
  ctx: { spec: Dashboard; anchors: Anchors },
  grain: Grain,
  grains: Grain[] | undefined,
): ResolvedGrain {
  const own = resolveGrain(grain, ctx.anchors);
  const filter = ctx.spec.filters?.find((f) => f.type === "grain");
  if (filter === undefined || grains === undefined) return own;
  const chosen = resolveGrain(filter.default, ctx.anchors);
  const listed = grains.some((g) => grainKey(resolveGrain(g, ctx.anchors)) === grainKey(chosen));
  return listed ? chosen : own;
}

/**
 * The one-row readings the {{metric}} references of a text or a title draw: every metric's value,
 * and its value over the comparison window (the page's unless a KPI sets its own) for those a
 * field compares.
 */
function referenceReadings(
  ctx: Context,
  references: TextReference[],
  compare: Comparison = ctx.compare,
): { measures: Reading; previous?: Reading } {
  const names = [...new Set(references.flatMap((r) => (r.name === undefined ? [] : [r.name])))];
  const previous = names.filter((name) =>
    references.some(
      (r) => r.name === name && r.field !== undefined && r.field !== "value" && hasTime(ctx, name),
    ),
  );
  return {
    measures: planReading(ctx, names, [], [[]], "none"),
    ...(compare !== "none" && previous.length > 0
      ? { previous: planReading(ctx, previous, [], [[]], compare) }
      : {}),
  };
}

function planBlockAt(
  dashboard: Context,
  { block, index, pointer }: PlacedBlock,
): { block?: BlockPlan; queries: PlannedQuery[]; diagnostics: Diagnostic[] } {
  const id = blockId(block, index);
  if (!(PLANNED_BLOCK_TYPES as readonly string[]).includes(block.type)) {
    return {
      queries: [],
      diagnostics: [
        {
          code: "HM4002",
          severity: "warning",
          message: `${block.type} blocks are not built yet; block "${id}" is left out`,
          file: dashboard.file.file,
          pointer,
          ...dashboard.file.document.locationOf(pointer),
          help: "keep it and build without it, or use a block type this version builds",
          docs: docsCommand("HM4002"),
        },
      ],
    };
  }

  const shown = [...new Set([...shownMetrics(dashboard, block), ...titleMetrics(block.title)])];
  const category = dashboard.category(block)?.source;
  const heatmapCategory =
    block.type === "heatmap"
      ? heatmapCategorySources(block, dashboard.metrics, dashboard.sources, dashboard.columns)
      : [];
  const blockSources = [
    ...new Set([
      ...metricTables(dashboard, shown),
      ...(category === undefined ? [] : [category]),
      ...(heatmapCategory.length === 1 ? [heatmapCategory[0] as string] : []),
    ]),
  ].filter((s) => Object.hasOwn(dashboard.sources, s));
  const ctx: Context = {
    ...dashboard,
    params: dashboard.params.filter(
      (p) =>
        p.kind !== "select" ||
        p.crossfilter === undefined ||
        (!p.crossfilter.includes(id) && blockSources.every((s) => p.sources.includes(s))),
    ),
  };
  for (const name of shown) {
    const tables = new Set(
      leaves(name, ctx.metrics).flatMap((leaf) => {
        const metric = ctx.metrics.get(leaf);
        return metric?.type === "aggregate" || metric?.type === "sql" ? [metric.table] : [];
      }),
    );
    const lookupKey = ctx.params.some(
      (p) =>
        p.kind === "segment" &&
        p.segments.some(
          (s) =>
            s.sources.some((source) => tables.has(source)) &&
            s.filters.some(
              (f) =>
                (f.op === "in_table" || f.op === "not_in_table") &&
                ctx.sources[f.table]?.type === "lookup",
            ),
        ),
    );
    const feature = lookupKey
      ? "a segment filter with in_table on a lookup source"
      : notBuiltYet(name, ctx.metrics, ctx.sources);
    if (feature === undefined) continue;
    return {
      queries: [],
      diagnostics: [
        {
          code: "HM4023",
          severity: "warning",
          message: `metric "${name}" uses ${feature}, which the planner does not evaluate yet; block "${id}" is left out`,
          file: ctx.file.file,
          pointer,
          ...ctx.file.document.locationOf(pointer),
          help: "check validates the metric; the block appears once the planner evaluates it",
          docs: docsCommand("HM4023"),
        },
      ],
    };
  }

  const readings: BlockReadings = (() => {
    switch (block.type) {
      case "kpi": {
        const names = [block.metric];
        const compare = block.compare ?? ctx.compare;
        const timed = hasTime(ctx, block.metric);
        return {
          measures: planReading(ctx, names, [], [[]], "none"),
          ...(compare !== "none" && timed
            ? { previous: planReading(ctx, names, [], [[]], compare) }
            : {}),
          ...(block.sparkline === true && timed
            ? {
                sparkline: planReading(
                  ctx,
                  names,
                  [{ kind: "time", grain: { unit: "month" } }],
                  [[0]],
                  "none",
                ),
              }
            : {}),
        };
      }
      case "line":
      case "area":
      case "bar": {
        const domain =
          block.split === undefined || block.groups === undefined
            ? {}
            : {
                domain: planReading(
                  ctx,
                  block.metrics,
                  [{ kind: "column", column: block.split }],
                  [[0]],
                  "none",
                  false,
                  undefined,
                  true,
                ),
              };
        const faceted = (grain: ResolvedGrain | undefined) =>
          block.facet === undefined
            ? {}
            : {
                facet: {
                  column: block.facet,
                  reading: seriesReading(ctx, block, grain, block.facet),
                },
              };
        if (block.grain === undefined) {
          return {
            measures: seriesReading(ctx, block, undefined),
            ...domain,
            ...faceted(undefined),
          };
        }
        const grain = shownGrain(ctx, block.grain, block.grains);
        return {
          measures: seriesReading(ctx, block, grain),
          ...domain,
          ...faceted(grain),
          ...(block.grains === undefined ? {} : { grain }),
          ...(block.grains === undefined
            ? {}
            : {
                grains: block.grains.map((g) => {
                  const resolved = resolveGrain(g, ctx.anchors);
                  return { grain: resolved, reading: seriesReading(ctx, block, resolved) };
                }),
              }),
        };
      }
      case "pie":
      case "donut":
        return {
          measures: planReading(
            ctx,
            [block.metric],
            [{ kind: "column", column: block.by }],
            [[0], []],
            "none",
          ),
        };
      case "waterfall": {
        const names = [block.metric, ...block.steps];
        const balance = ctx.metrics.get(block.metric);
        const rows = waterfallRows(block.metric);
        const counted =
          balance?.type === "aggregate"
            ? {
                ...ctx,
                metrics: new Map(ctx.metrics).set(rows, {
                  ...balance,
                  aggregate: "count",
                  column: undefined,
                  over_time: undefined,
                } as Metric),
              }
            : ctx;
        const read = counted === ctx ? [block.metric] : [block.metric, rows];
        const opening = planReading(ctx, [block.metric], [], [[]], "opening", names);
        return {
          measures: planReading(
            ctx,
            names,
            [],
            [[]],
            "none",
            true,
            undefined,
            false,
            false,
            false,
            true,
          ),
          previous:
            counted === ctx
              ? opening
              : mergeReadings([opening, planReading(counted, [rows], [], [[]], "before", names)]),
          daily: planReading(
            counted,
            [...read, ...block.steps],
            [{ kind: "time", grain: { unit: "day" } }],
            [[0]],
            "none",
            names,
            undefined,
            false,
            false,
            false,
            true,
          ),
        };
      }
      case "funnel":
        return { measures: planReading(ctx, block.steps, [], [[]], "none", true) };
      case "heatmap": {
        const axes: AxisDimension[] = [
          { kind: "column", column: block.x },
          { kind: "column", column: block.y },
        ];
        const category = heatmapCategorySources(block, ctx.metrics, ctx.sources, ctx.columns);
        if (category.length === 0) {
          return { measures: planReading(ctx, [block.value], axes, [[0, 1], [1], [0]], "none") };
        }
        const source = category[0] as string;
        const input = ctx.sources[source];
        if (category.length > 1 || input === undefined || input.type === "lookup") {
          return { measures: { queries: [], measures: {} } };
        }
        const tables = filterTables(ctx.sources, [ROWS_MEASURE], ctx.params, source);
        const shape: Omit<PlannedQuery, "id"> = {
          source,
          input,
          ...(tables === undefined ? {} : { tables }),
          measures: [ROWS_MEASURE],
          dimensions: [...axes, { kind: "column", column: block.value }] as PlannedDimension[],
          groupingSets: [[0, 1, 2]],
          window: { range: "all_time", shift: "none" },
          params: paramsForQuery(ctx.params, source, undefined),
        };
        const query = { id: queryId(shape), ...shape };
        return {
          measures: {
            queries: [query],
            measures: {
              [block.value]: { op: "ref", queryId: query.id, metric: ROWS_MEASURE.metric },
            },
          },
        };
      }
      case "bar_list": {
        const reading = (matched: boolean) =>
          planReading(
            ctx,
            [block.metric],
            [{ kind: "column", column: block.by }],
            [[0]],
            "none",
            false,
            undefined,
            false,
            false,
            matched,
          );
        return combined(ctx.metrics.get(block.metric))
          ? { measures: reading(false), members: reading(true) }
          : { measures: reading(true) };
      }
      case "table": {
        const axes: AxisDimension[] = block.by.map((column) => ({ kind: "column", column }));
        return {
          measures: planReading(ctx, block.metrics, axes, tableGroupingSets(block), "none"),
        };
      }
      case "map": {
        const region = { kind: "region", column: block.region, geo: block.geo } as const;
        const focus = mapFocus(block);
        const category = ctx.category(block);
        if (category !== undefined) {
          return categoryMapReadings(
            ctx,
            category,
            focus === undefined ? region : { ...region, within: focus.ids },
            INSETS[block.geo] === undefined ? undefined : region,
          );
        }
        const names = mapValues(block);
        const reports = names.map((name) =>
          planReading(
            ctx,
            [name],
            [
              { kind: "column", column: block.region },
              { ...region, unmatched: "keep" },
            ],
            [[0, 1]],
            "none",
            false,
            undefined,
            false,
            true,
          ),
        );
        return {
          measures: planReading(
            ctx,
            names,
            [focus === undefined ? region : { ...region, within: focus.ids }],
            [[0], []],
            "none",
          ),
          report: mergeReadings(reports),
          ...(block.values === undefined
            ? {}
            : {
                rowsOf: Object.fromEntries(names.map((name, i) => [name, reports[i]?.rows ?? []])),
              }),
          ...(INSETS[block.geo] === undefined
            ? {}
            : { insetRows: regionRows(ctx, metricTables(ctx, names), region) }),
        };
      }
      case "text":
        return referenceReadings(ctx, textReferences(block.markdown));
      case "scatter":
        return {
          measures: planReading(
            ctx,
            shownMetrics(ctx, block),
            [
              { kind: "column", column: block.by },
              ...(block.color === undefined
                ? []
                : [{ kind: "column", column: block.color } as const]),
            ],
            [block.color === undefined ? [0] : [0, 1]],
            "none",
            true,
          ),
        };
      case "cohort": {
        const metric = ctx.metrics.get(block.metric);
        const entity =
          block.entity ??
          (metric?.type === "aggregate" && metric.aggregate === "count_distinct"
            ? metric.column
            : undefined);
        if (entity === undefined) return { measures: { queries: [], measures: {} } };
        const grain = resolveGrain(block.grain ?? "month", ctx.anchors);
        return {
          measures: planReading(
            ctx,
            [block.metric],
            [
              { kind: "cohort", entity, grain },
              { kind: "time", grain },
            ],
            [[0, 1]],
            "none",
            false,
            "clip",
          ),
        };
      }
      default:
        return { measures: { queries: [], measures: {} } };
    }
  })();

  const target = plannedTarget(ctx, block, index, pointer, readings.measures);
  const title =
    titleMetrics(block.title).length === 0
      ? undefined
      : referenceReadings(
          ctx,
          titleReferences(block.title),
          block.type === "kpi" ? (block.compare ?? ctx.compare) : ctx.compare,
        );
  const all = [
    readings.measures,
    readings.previous,
    title?.measures,
    title?.previous,
    readings.sparkline,
    readings.daily,
    readings.domain,
    readings.report,
    readings.insetRows,
    readings.members,
    ...(readings.grains ?? []).map((g) => g.reading),
    readings.facet?.reading,
    ...(target?.query ? [{ queries: [target.query] }] : []),
  ].flatMap((r) => (r ? r.queries : []));
  const queries = [...new Map(all.map((q) => [q.id, q])).values()];
  return {
    block: {
      blockId: id,
      pointer,
      queryIds: queries.map((q) => q.id),
      measures: readings.measures.measures,
      ...(readings.previous ? { previous: readings.previous.measures } : {}),
      ...(readings.sparkline ? { sparkline: readings.sparkline.measures } : {}),
      ...(readings.daily ? { daily: readings.daily.measures } : {}),
      ...(readings.domain ? { domain: readings.domain.measures } : {}),
      ...(readings.report
        ? {
            report: {
              queryIds: readings.report.queries.map((q) => q.id),
              measures: readings.report.measures,
              rows: readings.report.rows ?? [],
              ...(readings.rowsOf ? { rowsOf: readings.rowsOf } : {}),
            },
          }
        : {}),
      ...(readings.insetRows ? { insetRows: readings.insetRows.queries.map((q) => q.id) } : {}),
      ...(readings.members ? { members: readings.members.measures } : {}),
      ...(readings.grain ? { grain: readings.grain } : {}),
      ...(title
        ? {
            title: {
              measures: title.measures.measures,
              ...(title.previous ? { previous: title.previous.measures } : {}),
            },
          }
        : {}),
      ...(target?.planned ? { targets: { [target.metric]: target.planned } } : {}),
      ...(readings.facet
        ? {
            facet: {
              column: readings.facet.column,
              queryIds: readings.facet.reading.queries.map((q) => q.id),
              measures: readings.facet.reading.measures,
            },
          }
        : {}),
      ...(readings.grains
        ? {
            grains: readings.grains.map(({ grain, reading }) => ({
              grain,
              queryIds: reading.queries.map((q) => q.id),
              measures: reading.measures,
            })),
          }
        : {}),
    },
    queries,
    diagnostics: target?.skipped ? [target.skipped] : [],
  };
}

/**
 * The target a block names, resolved (PlannedTarget), with the query that reads a table target's
 * values: the sum and the count of non-null values of its value column by its date column and the
 * block's by and split columns that the table has, over all rows, under the dashboard filters that
 * bind both to the table and to the metric's sources: select filters and, unless the target lists
 * its segments, segment filters. A target whose table is a lookup source is skipped with an HM4023
 * warning; the block keeps its numbers.
 */
function plannedTarget(
  ctx: Context,
  block: LeafBlock,
  index: number,
  blockPointer: string,
  reading: Reading,
):
  | { metric: string; planned: PlannedTarget; query?: PlannedQuery; skipped?: undefined }
  | { metric: string; planned?: undefined; query?: undefined; skipped: Diagnostic }
  | undefined {
  const found = blockTarget(block, ctx.metrics);
  if (found === undefined) return undefined;
  const { metric, target } = found;
  const nature = timeNature(metric, ctx.metrics);
  if (nature !== "flow" && nature !== "point") return undefined;
  const additive = groupAdditive(metric, ctx.metrics);
  const base = {
    id: target.id,
    label: target.label ?? target.id,
    kind: nature,
    ...(nature === "flow"
      ? { additive, prorate: target.prorate ?? (additive ? "days" : "none") }
      : { path: target.path ?? "linear" }),
    grain: resolveGrain(target.grain, ctx.anchors),
    ...(target.segments === undefined ? {} : { segments: target.segments }),
  } satisfies Omit<PlannedTarget, "values">;
  if (target.values !== undefined) {
    const inline = Object.fromEntries(
      Object.entries(target.values).sort(([a], [b]) => (a < b ? -1 : 1)),
    );
    return { metric, planned: { ...base, values: { inline } } };
  }
  const table = target.table ?? "";
  const input = ctx.sources[table];
  if (input === undefined) return undefined;
  if (input.type === "lookup") {
    const pointer = `${blockPointer}/target`;
    return {
      metric,
      skipped: {
        code: "HM4023",
        severity: "warning",
        message: `target "${target.id}" of "${metric}" reads lookup source "${table}", which the planner does not evaluate for targets yet; block "${blockId(block, index)}" shows no target`,
        file: ctx.file.file,
        pointer,
        ...ctx.file.document.locationOf(pointer),
        help: "point the target's table at a file source; the block's numbers are unaffected",
        docs: docsCommand("HM4023"),
      },
    };
  }
  const axes = [
    ...(block.type === "bar" && block.grain === undefined && block.by !== undefined
      ? [block.by]
      : []),
    ...("split" in block && block.split !== undefined ? [block.split] : []),
  ];
  const dimensions = [...new Set(axes)].filter(
    (column) => hasColumn(ctx.columns.get(table), column) === true,
  );
  const queries = new Map(reading.queries.map((q) => [q.id, q]));
  const metricParams = refIds(reading.measures[metric]).flatMap(
    (qid) => queries.get(qid)?.params ?? [],
  );
  const params = paramsForQuery(ctx.params, table, undefined).flatMap((p): PlannedParam[] => {
    const own = metricParams.filter((m) => m.id === p.id);
    if (p.kind === "select") return own.length > 0 ? [p] : [];
    if (p.kind !== "segment" || target.segments !== undefined) return [];
    const bound = new Set(
      own.flatMap((m) => (m.kind === "segment" ? m.segments.map((s) => s.name) : [])),
    );
    const segments = p.segments.filter((s) => bound.has(s.name));
    return segments.length > 0 ? [{ ...p, segments }] : [];
  });
  const kept = new Set(
    params.flatMap((p) => (p.kind === "segment" ? p.segments.map((s) => `${p.id}/${s.name}`) : [])),
  );
  const tables = filterTables(
    ctx.sources,
    [],
    ctx.params.flatMap((p) =>
      p.kind === "segment"
        ? [{ ...p, segments: p.segments.filter((s) => kept.has(`${p.id}/${s.name}`)) }]
        : [],
    ),
    table,
  );
  const id = `${target.id}__target`;
  const count = `${target.id}__target_count`;
  const shape: Omit<PlannedQuery, "id"> = {
    source: table,
    input,
    ...(tables === undefined ? {} : { tables }),
    measures: [
      {
        metric: `${metric}.${target.id}`,
        components: [
          { id, aggregate: "sum", column: target.value ?? "", filters: [], reaggregate: "sum" },
          {
            id: count,
            aggregate: "count",
            column: target.value ?? "",
            filters: [],
            reaggregate: "sum",
          },
        ],
        combine: { op: "identity", component: id },
      },
    ],
    dimensions: [target.date ?? "", ...dimensions].map((column) => ({ kind: "column", column })),
    groupingSets: [[0, ...dimensions.map((_, i) => i + 1)]],
    window: { range: "all_time", shift: "none" },
    params,
  };
  const query = { id: queryId(shape), ...shape };
  return {
    metric,
    planned: {
      ...base,
      values: {
        queryId: query.id,
        source: table,
        date: target.date ?? "",
        column: target.value ?? "",
        dimensions,
      },
    },
    query,
  };
}

function refIds(expression: MeasureExpression | undefined): string[] {
  return expression === undefined ? [] : expressionRefs(expression).map((ref) => ref.queryId);
}

function combined(metric: Metric | undefined): boolean {
  return metric?.type === "ratio" || metric?.type === "formula";
}

/**
 * A table's grouping sets: its rows, then with subtotals each prefix of by from the longest (ROLLUP
 * order), then the grand total when the table shows totals or shares. Assembly finds each set by
 * its contents, so the order is the plan's only.
 */
export function tableGroupingSets(block: Block & { type: "table" }): number[][] {
  const leaf = block.by.map((_, i) => i);
  const prefixes =
    block.subtotals === true ? leaf.slice(1).map((_, i) => leaf.slice(0, leaf.length - 1 - i)) : [];
  const total = block.totals !== false || (block.percentOfTotal ?? []).length > 0;
  return [leaf, ...prefixes, ...(total ? [[]] : [])];
}

function shownMetrics(ctx: Context, block: LeafBlock): string[] {
  if (ctx.category(block) !== undefined) return [];
  if (block.type === "scatter") {
    return [...new Set([block.x, block.y, ...(block.size === undefined ? [] : [block.size])])];
  }
  if (block.type === "map") return mapValues(block);
  if (block.type === "text") return textMetrics(block.markdown);
  if (block.type === "waterfall") return [block.metric, ...block.steps];
  if (block.type === "funnel") return block.steps;
  if (block.type === "heatmap") return [block.value];
  return "metric" in block ? [block.metric] : "metrics" in block ? block.metrics : [];
}

function hasTime(ctx: Context, name: string): boolean {
  const found = leaves(name, ctx.metrics);
  return (
    found.length > 0 &&
    found.every((leaf) => {
      const metric = ctx.metrics.get(leaf);
      return (metric?.type === "aggregate" || metric?.type === "sql") && metric.time !== undefined;
    })
  );
}

function context(
  project: Project,
  dashboard: string,
  options: PlanOptions = {},
): { ctx?: Context; diagnostics: Diagnostic[] } {
  const file = project.dashboards.get(dashboard);
  const spec = file?.spec;
  if (file === undefined || spec === undefined) {
    return {
      diagnostics: [
        {
          code: "HM1001",
          severity: "error",
          message:
            file === undefined
              ? `no dashboard "${dashboard}" in this project`
              : `dashboard "${dashboard}" has errors; run hatchmark check`,
          ...(file === undefined ? {} : { file: file.file }),
          docs: docsCommand("HM1001"),
        },
      ],
    };
  }
  const metrics = new Map<string, Metric>();
  for (const [name, metric] of project.metrics) {
    if (metric.spec) metrics.set(name, withSegmentFilters(metric.spec, project));
  }
  const period = spec.period ?? DEFAULT_PERIOD;
  return {
    ctx: {
      file,
      spec,
      metrics,
      sources: planningSources(project.config.spec?.sources ?? {}),
      columns: project.columns,
      params: resolveParams(project, dashboard, options.geographies),
      range: period.range,
      compare: period.compare,
      anchors: projectAnchors(project.config.spec),
      columnTypes: project.columnTypes,
      category: (block) => mapCategory(project, block),
    },
    diagnostics: [],
  };
}

/**
 * A metric with the filters of its segments appended to its own, so a segment filters the rows
 * exactly like the metric's filters do (RFC 0001 section 8).
 */
function withSegmentFilters(metric: Metric, project: Project): Metric {
  if ((metric.type !== "aggregate" && metric.type !== "sql") || metric.segments === undefined) {
    return metric;
  }
  const { segments, ...rest } = metric;
  const filters = [
    ...(metric.filters ?? []),
    ...segments.flatMap((s) => project.segments.get(s)?.spec?.filters ?? []),
  ];
  return { ...rest, ...(filters.length > 0 ? { filters } : {}) };
}

/**
 * Plans every block of a dashboard. Pure and deterministic: the same project gives the same plan,
 * byte for byte. Blocks of types not built yet are left out with an HM4002 warning.
 */
export interface PlanOptions {
  /**
   * The geographies each select filter matches region aliases with, by filter id, such as another
   * dashboard's: they replace the geographies the dashboard's own map blocks would give.
   */
  geographies?: Readonly<Record<string, readonly GeographyId[]>>;
}

export function planDashboard(
  project: Project,
  dashboard: string,
  options: PlanOptions = {},
): PlanResult<QueryPlan> {
  const { ctx, diagnostics } = context(project, dashboard, options);
  if (ctx === undefined) return { diagnostics };
  const period = ctx.spec.period ?? DEFAULT_PERIOD;
  const config = project.config.spec;
  const blocks: BlockPlan[] = [];
  const queries = new Map<string, PlannedQuery>();
  leafBlocks(ctx.spec.blocks).forEach((placed) => {
    const planned = planBlockAt(ctx, placed);
    diagnostics.push(...planned.diagnostics);
    if (planned.block) blocks.push(planned.block);
    for (const query of planned.queries) if (!queries.has(query.id)) queries.set(query.id, query);
  });
  return {
    plan: {
      version: PLAN_VERSION,
      dashboard,
      period: { asOf: period.asOf, range: period.range, compare: period.compare },
      timezone: config?.timezone ?? "UTC",
      anchors: ctx.anchors,
      params: ctx.params,
      horizons: planHorizons([...queries.values()], config?.sources ?? {}),
      blocks,
      queries: [...queries.values()],
      materialization: {},
    },
    diagnostics,
  };
}

/**
 * HM4029 for the period and the period filter of a dashboard on which no block reads data
 * (readsNoData), which therefore has no as-of date.
 */
export function unusedPeriods(file: SpecFile<"dashboard">): Diagnostic[] {
  const spec = file.spec;
  if (spec === undefined) return [];
  const filters = (spec.filters ?? []).flatMap((filter, i) =>
    filter.type === "period"
      ? [{ pointer: `/filters/${i}`, what: `period filter "${filter.id}"` }]
      : [],
  );
  const periods = [
    ...(spec.period === undefined ? [] : [{ pointer: "/period", what: "period" }]),
    ...filters,
  ];
  return periods.map(({ pointer, what }) => ({
    code: "HM4029",
    severity: "warning",
    message: `the page sets a ${what}, but no block on it reads data, so the page has no as-of date and the ${what} has no effect`,
    file: file.file,
    pointer,
    ...file.document.locationOf(pointer),
    help: `remove the ${what}, or add a block that reads data`,
    docs: docsCommand("HM4029"),
  }));
}

/**
 * The filters of a dashboard that its page applies: a period filter only when a block reads data,
 * and a select only when a query of the plan binds it.
 */
export function appliedFilters(
  filters: readonly DashboardFilter[],
  plan: Pick<QueryPlan, "queries" | "horizons">,
): DashboardFilter[] {
  return filters.filter((filter) => {
    if (filter.type === "period") return !readsNoData(plan);
    if (filter.type !== "select") return true;
    return bindsSelect(plan, filter.id);
  });
}

/** Plans one block; its queries carry the same ids as in planDashboard's plan. */
export function planBlock(
  project: Project,
  dashboard: string,
  id: string,
): PlanResult<{ block: BlockPlan; queries: PlannedQuery[] }> {
  const { ctx, diagnostics } = context(project, dashboard);
  if (ctx === undefined) return { diagnostics };
  const placed = leafBlocks(ctx.spec.blocks).find((p) => blockId(p.block, p.index) === id);
  if (placed === undefined) {
    return {
      diagnostics: [
        {
          code: "HM1001",
          severity: "error",
          message: `no block "${id}" in dashboard "${dashboard}"`,
          file: ctx.file.file,
          docs: docsCommand("HM1001"),
        },
      ],
    };
  }
  const planned = planBlockAt(ctx, placed);
  return {
    ...(planned.block ? { plan: { block: planned.block, queries: planned.queries } } : {}),
    diagnostics: planned.diagnostics,
  };
}

/** The pure planner, as the Compiler interface. */
export const planner: Compiler = { planDashboard, planBlock };
