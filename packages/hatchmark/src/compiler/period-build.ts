import { type Diagnostic, docsCommand } from "../diagnostics/index.js";
import type { Project, RangeSpec } from "../spec/index.js";
import { textComparer } from "./assemble.js";
import type { DashboardData } from "./dashboard-data.js";
import { formatWall, parseInstant, toLocal } from "./instants.js";
import { optionKey, type SelectValue } from "./params.js";
import {
  type CustomRangeData,
  type DayCube,
  dayNumber,
  dayText,
  type Key,
  type KeyedResult,
  PERIOD_DATA_VERSION,
  type PeriodData,
  type PortableMetric,
  snapshotCubeable,
} from "./period-data.js";
import { rangeKey } from "./periods.js";
import type {
  MeasureComponent,
  MeasureExpression,
  ParamBindings,
  PlannedDimension,
  PlannedQuery,
  QueryPlan,
  QueryResult,
  SnapshotEvaluation,
} from "./plan.js";
import { planDashboard, queryId } from "./planner.js";
import {
  type DashboardExecutor,
  dataFailure,
  emptyValues,
  executionContext,
  pointMetrics,
  runDashboardBindings,
} from "./run.js";
import { nextDay, queryBounds } from "./windows.js";

/** The select filters of keyed that filter query, with the column each one reads. */
function keyedParams(query: PlannedQuery, keyed: readonly string[]) {
  return query.params.flatMap((p) => (p.kind === "select" && keyed.includes(p.id) ? [p] : []));
}

/**
 * The day-grain query a custom range reads instead of a planned query: the same source, measures,
 * select filters, column and region dimensions, with every time dimension replaced by one day dimension on
 * the window column and the window opened to all time. The select filters named in keyed are left
 * unbound and their columns added as dimensions (unless the query already groups by them), so a
 * set of their values is answered by adding up its rows. Undefined when neither a period filter nor
 * a keyed select filters the query, or when it has no window column.
 */
export function dayCubeQuery(
  query: PlannedQuery,
  keyed: readonly string[] = [],
): PlannedQuery | undefined {
  const column = query.window.column;
  const keys = keyedParams(query, keyed);
  if (column === undefined) return undefined;
  if (!query.params.some((p) => p.kind === "period") && keys.length === 0) return undefined;
  const params = query.params.filter((p) => p.kind !== "period" && !keys.includes(p as never));
  const grouped = query.dimensions.filter((d) => d.kind !== "time");
  const added: PlannedDimension[] = keys
    .filter((k) => !grouped.some((d) => d.kind === "column" && d.column === k.column))
    .map((k) => ({ kind: "column", column: k.column }));
  if (query.evaluation !== undefined)
    return snapshotCubeQuery(query, query.evaluation, params, added);
  const sets = query.measures.flatMap((m) => m.components.flatMap((c) => c.anyOf ?? []));
  const split = new Set(sets.map((s) => s.time)).size > 1;
  if (split && sets.some((s) => s.time === undefined)) return undefined;
  const days: PlannedDimension[] = !split
    ? [{ kind: "time", column, grain: { unit: "day" } }]
    : sets.map((s) => ({
        kind: "time",
        column: s.time as string,
        grain: { unit: "day" },
        filters: s.filters,
      }));
  const columns = [...grouped, ...added];
  const shape: Omit<PlannedQuery, "id"> = {
    source: query.source,
    input: query.input,
    ...(query.tables === undefined ? {} : { tables: query.tables }),
    measures: query.measures,
    dimensions: [...days, ...columns],
    groupingSets: [[...days.keys(), ...columns.map((_, i) => i + days.length)]],
    window: {
      range: "all_time",
      shift: "none",
      column,
      ...(query.window.horizons ? { horizons: query.window.horizons } : {}),
    },
    params,
  };
  return { id: queryId(shape), ...shape };
}

function snapshotCubeQuery(
  query: PlannedQuery,
  evaluation: SnapshotEvaluation,
  params: PlannedQuery["params"],
  added: PlannedDimension[],
): PlannedQuery {
  const { column } = evaluation;
  const columns = [...query.dimensions.filter((d) => d.kind !== "time"), ...added];
  const lead: PlannedDimension[] = [
    { kind: "time", column, grain: { unit: "day" } },
    { kind: "snapshot", column },
  ];
  const all = [...lead, ...columns].map((_, i) => i);
  const shape: Omit<PlannedQuery, "id"> = {
    source: query.source,
    input: query.input,
    ...(query.tables === undefined ? {} : { tables: query.tables }),
    measures: query.measures,
    dimensions: [...lead, ...columns],
    groupingSets: columns.length > 0 ? [all, [0, 1]] : [all],
    window: {
      range: "all_time",
      shift: "none",
      column,
      ...(query.window.horizons ? { horizons: query.window.horizons } : {}),
    },
    params,
    evaluation: { ...evaluation, pick: "last" },
  };
  return { id: queryId(shape), ...shape };
}

function snapshotCubeFrom(
  query: PlannedQuery,
  result: QueryResult,
  start: number,
  last: number,
): DayCube {
  const components = query.measures.flatMap((m) => m.components.map((c) => c.id));
  const at = new Map(result.columns.map((c, i) => [c.name, i]));
  const width = query.dimensions.length;
  const cube: DayCube = {
    columns: query.dimensions.slice(2).map((d) => d.column),
    days: [],
    instants: [],
    keys: query.dimensions.slice(2).map(() => []),
    values: Object.fromEntries(components.map((id) => [id, []])),
    snapshots: { days: [], instants: [] },
    ...(result.floats ? { floats: result.floats } : {}),
    ...(result.decimals ? { decimals: result.decimals } : {}),
    ...(result.scaled
      ? { scaled: Object.fromEntries(Object.keys(result.scaled).map((id) => [id, []])) }
      : {}),
  };
  const markers = query.groupingSets.length - 1;
  result.rows.forEach((row, r) => {
    if (typeof row[0] !== "string" || dayNumber(row[0]) > last) return;
    const day = dayNumber(row[0]) - start;
    const instant = String(row[1]);
    const set = result.groupingSet?.[r] ?? 0;
    if (set === markers) {
      cube.snapshots?.days.push(day);
      cube.snapshots?.instants.push(instant);
    }
    if (set !== 0) return;
    cube.days.push(day);
    cube.instants?.push(instant);
    for (let i = 2; i < width; i++) cube.keys[i - 2]?.push(toKey(row[i]));
    for (const id of components) {
      const raw = row[at.get(id) ?? -1];
      cube.values[id]?.push(typeof raw === "number" ? raw : null);
      cube.scaled?.[id]?.push(result.scaled?.[id]?.[r] ?? null);
    }
  });
  return cube;
}

function cubeFrom(query: PlannedQuery, result: QueryResult, start: number, last: number): DayCube {
  if (query.evaluation !== undefined) return snapshotCubeFrom(query, result, start, last);
  const components = query.measures.flatMap((m) => m.components.map((c) => c.id));
  const at = new Map(result.columns.map((c, i) => [c.name, i]));
  const width = query.dimensions.length;
  const lead = query.dimensions.filter((d) => d.kind === "time").length;
  const cube: DayCube = {
    columns: query.dimensions.slice(lead).map((d) => d.column),
    days: [],
    ...(lead > 1 ? { sets: Array.from({ length: lead }, () => []) } : {}),
    keys: query.dimensions.slice(lead).map(() => []),
    values: Object.fromEntries(components.map((id) => [id, []])),
    ...(result.floats ? { floats: result.floats } : {}),
    ...(result.decimals ? { decimals: result.decimals } : {}),
    ...(result.scaled
      ? { scaled: Object.fromEntries(Object.keys(result.scaled).map((id) => [id, []])) }
      : {}),
  };
  for (const [r, row] of result.rows.entries()) {
    const days = row
      .slice(0, lead)
      .map((v) => (typeof v === "string" && dayNumber(v) <= last ? dayNumber(v) - start : null));
    const present = days.filter((d): d is number => d !== null);
    if (present.length === 0) continue;
    cube.days.push(Math.min(...present));
    for (const [s, d] of days.entries()) cube.sets?.[s]?.push(d);
    for (let i = lead; i < width; i++) cube.keys[i - lead]?.push(toKey(row[i]));
    for (const id of components) {
      const raw = row[at.get(id) ?? -1];
      cube.values[id]?.push(typeof raw === "number" ? raw : null);
      cube.scaled?.[id]?.push(result.scaled?.[id]?.[r] ?? null);
    }
  }
  return cube;
}

/**
 * Turns the columns of keyed select filters in a day cube into option keys (as the select lists
 * them, a map region under its name), null for rows the filter never keeps, and records where each
 * one is. A column the planned query also groups by keeps its raw values and gets a keyed copy.
 */
function keyCube(
  cube: DayCube,
  query: PlannedQuery,
  cubeQuery: PlannedQuery,
  keyed: readonly string[],
): DayCube {
  const params = keyedParams(query, keyed);
  if (params.length === 0) return cube;
  const lead = cubeQuery.dimensions.length - cube.keys.length;
  const own = query.dimensions.filter((d) => d.kind !== "time").length;
  const keys = [...cube.keys];
  const columns = [...cube.columns];
  const selects: Record<string, number> = {};
  for (const param of params) {
    const at = cubeQuery.dimensions
      .slice(lead)
      .findIndex((d) => d.kind === "column" && d.column === param.column);
    const option = (raw: Key): Key =>
      raw === null || raw === "" ? null : optionKey(raw as SelectValue, param.geo);
    const mapped = (keys[at] ?? []).map(option);
    if (at >= own) keys[at] = mapped;
    else {
      keys.push(mapped);
      columns.push(param.column);
    }
    selects[param.id] = at >= own ? at : keys.length - 1;
  }
  return { ...cube, columns, keys, selects };
}

/**
 * Each grouping set of query with the dimensions at added, once each (two sets can become one),
 * and for each planned set the index of the set that holds it.
 */
function keyedSets(query: PlannedQuery, at: readonly number[]) {
  const sets: number[][] = [];
  const of = query.groupingSets.map((set) => {
    const keyed = [...new Set([...set, ...at])].sort((a, b) => a - b);
    const found = sets.findIndex((s) => JSON.stringify(s) === JSON.stringify(keyed));
    if (found >= 0) return found;
    sets.push(keyed);
    return sets.length - 1;
  });
  return { sets, of };
}

/** query with its keyed select filters unbound and its rows also grouped by their columns. */
function groupedByKeys(query: PlannedQuery, keyed: readonly string[]): PlannedQuery {
  const params = keyedParams(query, keyed);
  const dimensions = [...query.dimensions];
  const at = params.map((param) => {
    const found = dimensions.findIndex((d) => d.kind === "column" && d.column === param.column);
    if (found >= 0) return found;
    dimensions.push({ kind: "column", column: param.column });
    return dimensions.length - 1;
  });
  const { id: _, ...rest } = query;
  const shape: Omit<PlannedQuery, "id"> = {
    ...rest,
    dimensions,
    groupingSets: keyedSets(query, at).sets,
    params: query.params.filter((p) => !params.includes(p as never)),
  };
  return { id: queryId(shape), ...shape };
}

/**
 * A keyed query's result as a KeyedResult of the planned query: each row keeps the planned
 * dimensions and the measures, with each keyed filter's option key appended.
 */
function keyResult(
  query: PlannedQuery,
  keyedQuery: PlannedQuery,
  result: QueryResult,
  keyed: readonly string[],
): KeyedResult {
  const params = keyedParams(query, keyed);
  const width = query.dimensions.length;
  const extra = keyedQuery.dimensions.length - width;
  const columns = result.columns.filter((_, i) => i < width || i >= width + extra);
  const keys: Record<string, number> = {};
  params.forEach((param, i) => {
    keys[param.id] = columns.length + i;
  });
  const rows = result.rows.map((row) => [
    ...row.filter((_, i) => i < width || i >= width + extra),
    ...params.map((param) => {
      const at = keyedQuery.dimensions.findIndex(
        (d) => d.kind === "column" && d.column === param.column,
      );
      const raw = toKey(row[at]);
      return raw === null || raw === "" ? null : optionKey(raw as SelectValue, param.geo);
    }),
  ]);
  const at = keyedQuery.dimensions.flatMap((d, i) =>
    i < width && !params.some((p) => d.kind === "column" && d.column === p.column) ? [] : [i],
  );
  return {
    ...result,
    columns,
    rows,
    keys,
    sets: keyedSets(query, at).of,
  };
}

function expressionQueries(e: MeasureExpression): string[] {
  return e.op === "ref"
    ? [e.queryId]
    : [...expressionQueries(e.numerator), ...expressionQueries(e.denominator)];
}

function keysOnly(query: PlannedQuery, result: QueryResult): QueryResult {
  const dims = query.dimensions.length;
  return {
    columns: result.columns,
    rows: result.rows.map((row) => row.map((value, i) => (i < dims ? value : null))),
    ...(result.groupingSet ? { groupingSet: result.groupingSet } : {}),
  };
}

function toKey(value: unknown): Key {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? value
    : null;
}

function addsUp(empty: Record<string, number | null> | undefined, id: string): boolean {
  return empty === undefined || !(id in empty) || empty[id] === 0;
}

function presetOnlyMetrics(
  plan: QueryPlan,
  empty: (query: PlannedQuery) => Record<string, number | null> | undefined,
  keyed: readonly string[] = [],
): string[] {
  const names = new Set<string>();
  for (const query of plan.queries) {
    if (dayCubeQuery(query, keyed) === undefined) continue;
    for (const measure of query.measures) {
      const cubeable = (c: MeasureComponent) =>
        query.evaluation === undefined
          ? c.reaggregate !== "none" && addsUp(empty(query), c.id)
          : snapshotCubeable(c);
      if (!measure.components.every(cubeable)) names.add(measure.metric);
    }
  }
  return [...names].sort();
}

function portablePlan(
  plan: QueryPlan,
  empty: (query: PlannedQuery) => Record<string, number | null> | undefined,
): QueryPlan {
  return {
    ...plan,
    queries: plan.queries.map((q) => ({
      ...q,
      measures: q.measures.map((m) => ({
        ...m,
        components: m.components.map(
          ({ sql: _, anyOf: __, ...c }): MeasureComponent => ({
            ...c,
            filters: [],
            ...(addsUp(empty(q), c.id) ? {} : { reaggregate: "none" as const }),
          }),
        ),
      })),
    })),
  };
}

/**
 * Runs everything a page's period filter needs (see PeriodData): each preset, and the day cubes
 * when the filter offers custom ranges. base is the page's own data, reused for the default preset.
 * Undefined data when the dashboard has no period filter. Errors are HM2015, as in runDashboard;
 * warnings of non-default presets are left out, since the page shows the default first. bindings
 * are the other filters' values (a segment filter's), applied to every preset and to the day cubes;
 * base must have been run with them. spanStart fixes the first day of the custom-range span instead
 * of the first day with rows, so every segment combination offers the same span.
 */
export async function runPeriodData(
  project: Project,
  dashboard: string,
  executor: DashboardExecutor,
  base: DashboardData,
  now?: Date,
  bindings: ParamBindings = {},
  spanStart?: string,
): Promise<{ data?: PeriodData; diagnostics: Diagnostic[] }> {
  const spec = project.dashboards.get(dashboard)?.spec;
  const filter = spec?.filters?.find((f) => f.type === "period");
  const config = project.config.spec;
  if (spec === undefined || filter === undefined || config === undefined)
    return { diagnostics: [] };
  const diagnostics: Diagnostic[] = [];
  const pending = new Map<string, RangeSpec>();
  for (const option of filter.options) {
    const key = rangeKey(option);
    if (key !== base.periodFilter?.selected && !pending.has(key)) pending.set(key, option);
  }
  const presetRuns =
    pending.size === 0
      ? []
      : await runDashboardBindings(
          project,
          dashboard,
          executor,
          [...pending.values()].map((option) => ({ ...bindings, [filter.id]: option })),
          now,
        );
  const ran = new Map([...pending.keys()].map((key, i) => [key, presetRuns[i]]));
  const presets: Record<string, DashboardData> = {};
  for (const option of filter.options) {
    const key = rangeKey(option);
    if (key in presets) continue;
    if (key === base.periodFilter?.selected) {
      presets[key] = base;
      continue;
    }
    const run = ran.get(key);
    if (run === undefined) continue;
    diagnostics.push(...run.diagnostics.filter((d) => d.severity === "error"));
    if (run.data) presets[key] = run.data;
  }
  if (diagnostics.length > 0) return { diagnostics };
  const data: PeriodData = { version: PERIOD_DATA_VERSION, filter: filter.id, presets };
  if (filter.custom === false) return { data, diagnostics };

  const cubes = await runCubeData(project, dashboard, executor, base, now, bindings, spanStart);
  if (cubes.failed) return { diagnostics: cubes.diagnostics };
  diagnostics.push(...cubes.diagnostics);
  if (cubes.data) data.custom = cubes.data;
  return { data, diagnostics };
}

/**
 * The day cubes of a dashboard's queries run with bindings (see CustomRangeData), for custom
 * ranges and for sets of values of the select filters named in keyed, whose columns the cubes
 * carry as option keys (DayCube.selects). Queries neither windows nor keyed filter keep their
 * result. failed with HM2015 when a query fails; undefined data when the plan or context cannot be
 * made, or (without keyed filters) when no row is in the span.
 */
export async function runCubeData(
  project: Project,
  dashboard: string,
  executor: DashboardExecutor,
  base: DashboardData,
  now: Date | undefined,
  bindings: ParamBindings,
  spanStart?: string,
  keyed: readonly string[] = [],
): Promise<{
  data?: CustomRangeData;
  exact?: Record<string, Record<string, KeyedResult>>;
  diagnostics: Diagnostic[];
  failed?: true;
}> {
  const spec = project.dashboards.get(dashboard)?.spec;
  const config = project.config.spec;
  if (spec === undefined || config === undefined) return { diagnostics: [] };
  const diagnostics: Diagnostic[] = [];
  const { plan } = planDashboard(project, dashboard);
  if (plan === undefined) return { diagnostics };
  const resolved = await executionContext(project, plan, executor, now);
  const context = resolved.context && { ...resolved.context, bindings };
  if (context === undefined) return { diagnostics };
  const last = dayNumber(context.asOf);
  const queries: CustomRangeData["queries"] = {};
  const exact: Record<string, Record<string, KeyedResult>> = {};
  const runs = new Map<
    string,
    {
      planned: PlannedQuery;
      query: PlannedQuery;
      result: QueryResult;
      empty?: Record<string, number | null>;
    }
  >();
  const shown = new Set(
    plan.blocks.flatMap((b) =>
      [b.measures, b.previous, b.sparkline, ...(b.grains ?? []).map((g) => g.measures)].flatMap(
        (m) => Object.values(m ?? {}).flatMap(expressionQueries),
      ),
    ),
  );
  const domains = new Set(
    plan.blocks
      .flatMap((b) => Object.values(b.domain ?? {}).flatMap(expressionQueries))
      .filter((id) => !shown.has(id)),
  );
  try {
    for (const query of plan.queries) {
      const cubeQuery = dayCubeQuery(query, keyed);
      if (cubeQuery === undefined) {
        if (queryBounds(query, context) !== undefined) {
          const result = await executor.execute(query, context);
          const empty = await emptyValues(executor, query, context);
          const full = empty === undefined ? result : { ...result, empty };
          queries[query.id] = { result: domains.has(query.id) ? keysOnly(query, full) : full };
        }
        continue;
      }
      queries[query.id] = { cube: cubeQuery.id };
      if (!runs.has(cubeQuery.id)) {
        const result = await executor.execute(cubeQuery, context);
        const empty = await emptyValues(executor, cubeQuery, context);
        runs.set(cubeQuery.id, {
          planned: query,
          query: cubeQuery,
          result,
          ...(empty === undefined ? {} : { empty }),
        });
      }
    }
    const period = spec.filters?.find((f) => f.type === "period");
    const windows: [string, ParamBindings][] = period
      ? period.options.map((option) => [rangeKey(option), { [period.id]: option }])
      : [["", {}]];
    for (const [key, bound] of keyed.length > 0 ? windows : []) {
      if (exact[key] !== undefined) continue;
      const within = { ...context, bindings: { ...context.bindings, ...bound } };
      const own: Record<string, KeyedResult> = {};
      for (const query of plan.queries) {
        if (query.evaluation !== undefined || keyedParams(query, keyed).length === 0) continue;
        const bounds = queryBounds(query, within);
        const aligned = (bound: string | undefined) =>
          bound === undefined ||
          !bound.endsWith("Z") ||
          formatWall(toLocal(parseInstant(bound), context.timezone)).endsWith("T00:00:00.000000");
        if (
          bounds === undefined ||
          (aligned(bounds.kind === "bounded" ? bounds.start : undefined) && aligned(bounds.end))
        )
          continue;
        const keyedQuery = groupedByKeys(query, keyed);
        const result = await executor.execute(keyedQuery, within);
        const empty = await emptyValues(executor, keyedQuery, within);
        own[query.id] = keyResult(
          query,
          keyedQuery,
          empty === undefined ? result : { ...result, empty },
          keyed,
        );
      }
      exact[key] = own;
    }
  } catch (error) {
    return {
      diagnostics: [dataFailure("day-grain query for custom ranges failed: ", error)],
      failed: true,
    };
  }
  let first = spanStart === undefined ? last + 1 : dayNumber(spanStart);
  for (const { result } of spanStart === undefined ? runs.values() : []) {
    for (const row of result.rows) {
      if (typeof row[0] === "string") first = Math.min(first, dayNumber(row[0]));
    }
  }
  const cubes: Record<string, DayCube> = {};
  if (first > last) {
    if (keyed.length === 0) return { diagnostics };
    first = last;
  }
  for (const [id, { planned, query, result, empty }] of [...runs].sort(([a], [b]) =>
    a < b ? -1 : 1,
  )) {
    cubes[id] = {
      ...keyCube(cubeFrom(query, result, first, last), planned, query, keyed),
      ...(empty === undefined ? {} : { empty }),
    };
  }
  const metrics: Record<string, PortableMetric> = {};
  const points = pointMetrics(project);
  for (const [name, file] of [...project.metrics].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const m = file.spec;
    if (m === undefined || !(name in base.metrics || referenced(plan, name))) continue;
    metrics[name] = {
      type: m.type,
      label: m.label,
      ...(m.description === undefined ? {} : { description: m.description }),
      format: m.format,
      better: m.better,
      ...(m.type === "sql" ? { additive: m.additive === true } : {}),
      ...(m.type === "ratio" ? { numerator: m.numerator, denominator: m.denominator } : {}),
      ...(points.has(name) ? { nature: "point" as const } : {}),
    };
  }
  const cubeOf = (query: PlannedQuery) => {
    const source = queries[query.id];
    return source !== undefined && "cube" in source ? cubes[source.cube] : undefined;
  };
  const presetOnly = presetOnlyMetrics(plan, (query) => cubeOf(query)?.empty, keyed);
  const unfolded = new Set(presetOnlyMetrics(plan, () => undefined, keyed));
  const dashboardFile = project.dashboards.get(dashboard);
  const at = spec.filters?.findIndex((f) => f.type === "period") ?? -1;
  const pointer = at >= 0 ? `/filters/${at}` : "";
  for (const query of plan.queries) {
    for (const measure of query.measures) {
      if (!presetOnly.includes(measure.metric) || unfolded.has(measure.metric)) continue;
      const empty = cubeOf(query)?.empty ?? {};
      const value = measure.components
        .flatMap((c) => (c.id in empty ? [empty[c.id]] : []))
        .find((v) => v !== 0);
      const unknown = value === null || value === undefined;
      unfolded.add(measure.metric);
      diagnostics.push({
        code: "HM4041",
        severity: "note",
        message: unknown
          ? `metric "${measure.metric}": what its SQL gives over no rows could not be computed, so a custom range shows it as "—" and asks for a preset`
          : `metric "${measure.metric}" gives ${value} over no rows, so days with no rows would each add it and a custom range shows it as "—" and asks for a preset`,
        ...(dashboardFile
          ? { file: dashboardFile.file, pointer, ...dashboardFile.document.locationOf(pointer) }
          : {}),
        help: unknown
          ? "every preset computes it exactly; make the SQL run over an empty set of rows to add it up from days, or set custom: false"
          : "every preset computes it exactly; give the SQL no fallback for an empty set (or 0) to add it up from days, or set custom: false",
        docs: docsCommand("HM4041"),
      });
    }
  }
  const data: CustomRangeData = {
    span: { start: dayText(first), end: nextDay(context.asOf) },
    dashboard: spec,
    metrics,
    project: { name: config.name, locale: config.locale, currency: config.currency },
    plan: portablePlan(plan, (query) => cubeOf(query)?.empty),
    context,
    queries,
    cubes,
    presetOnly,
    textOrder: textOrder(config.locale, cubes, queries),
  };
  return { data, ...(keyed.length > 0 ? { exact } : {}), diagnostics };
}

function textOrder(
  locale: string,
  cubes: Record<string, DayCube>,
  queries: CustomRangeData["queries"],
): string[] {
  const texts = new Set<string>();
  const add = (values: readonly unknown[]) => {
    for (const v of values) if (typeof v === "string") texts.add(v);
  };
  for (const cube of Object.values(cubes)) for (const keys of cube.keys) add(keys);
  for (const source of Object.values(queries)) {
    if ("result" in source) for (const row of source.result.rows) add(row);
  }
  const compare = textComparer(locale);
  return [...texts].sort((a, b) => compare(a, b) || (a < b ? -1 : 1));
}

function referenced(plan: QueryPlan, name: string): boolean {
  return plan.queries.some((q) => q.measures.some((m) => m.metric === name));
}
