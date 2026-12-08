import type { DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import { type Diagnostic, docsCommand } from "../diagnostics/index.js";
import { metricDeps, type Project, type RangeSpec } from "../spec/index.js";
import { textComparer } from "./assemble.js";
import { expressionRefs } from "./expression.js";
import { DAY_NS, firstAtWall, isRepeated, parseInstant, toLocal } from "./instants.js";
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
  ExecutionContext,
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
  readEdges,
  runDashboardBindings,
} from "./run.js";
import { nextDay, queryBounds } from "./windows.js";

async function batchedInTaskOrder<T>(
  executor: DashboardExecutor,
  tasks: readonly ((executor: DashboardExecutor) => Promise<T>)[],
): Promise<T[]> {
  const many = executor.executeMany?.bind(executor);
  if (many === undefined) return Promise.all(tasks.map((task) => task(executor)));
  type Call = {
    task: number;
    query: PlannedQuery;
    context: ExecutionContext;
    resolve: (result: QueryResult) => void;
    reject: (error: unknown) => void;
  };
  let active = tasks.length;
  let waiting: Call[] = [];
  const flush = async (calls: Call[]) => {
    const groups = new Map<string, Call[]>();
    for (const call of calls.sort((a, b) => a.task - b.task))
      groups.set(call.query.id, [...(groups.get(call.query.id) ?? []), call]);
    const settled: (() => void)[] = [];
    for (const group of groups.values()) {
      const [first] = group;
      if (first === undefined) continue;
      const results =
        group.length > 1
          ? await many(
              first.query,
              group.map((call) => call.context),
            ).catch(() => undefined)
          : undefined;
      for (const [i, call] of group.entries()) {
        const result = results?.[i];
        if (result !== undefined) {
          settled.push(() => call.resolve(result));
          continue;
        }
        await executor.execute(call.query, call.context).then(
          (one) => settled.push(() => call.resolve(one)),
          (error) => settled.push(() => call.reject(error)),
        );
      }
    }
    for (const settle of settled) settle();
  };
  const check = () => {
    if (active === 0 || waiting.length < active) return;
    const calls = waiting;
    waiting = [];
    void flush(calls);
  };
  const shared = (task: number): DashboardExecutor => ({
    horizon: (column) => executor.horizon(column),
    execute: (query, context) =>
      new Promise((resolve, reject) => {
        waiting.push({ task, query, context, resolve, reject });
        check();
      }),
  });
  return Promise.all(
    tasks.map((task, at) =>
      task(shared(at)).finally(() => {
        active--;
        check();
      }),
    ),
  );
}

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
    ...(query.where === undefined ? {} : { where: query.where }),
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
    ...(query.unrounded ? { unrounded: true as const } : {}),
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
    ...(result.unrounded
      ? { unrounded: Object.fromEntries(Object.keys(result.unrounded).map((id) => [id, []])) }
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
      cube.unrounded?.[id]?.push(result.unrounded?.[id]?.[r] ?? null);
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
    ...(result.unrounded
      ? { unrounded: Object.fromEntries(Object.keys(result.unrounded).map((id) => [id, []])) }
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
      cube.unrounded?.[id]?.push(result.unrounded?.[id]?.[r] ?? null);
    }
  }
  return cube;
}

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
      raw === null ? null : optionKey(raw as SelectValue, param.geos);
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

// Zones that fall back at midnight (America/Havana) repeat it, and a date bound there stands for
// the later midnight while a day cube's day starts at the first.
function startsDay(bound: string, timezone: string): boolean {
  const ns = parseInstant(bound);
  if (!bound.endsWith("Z")) return ns % DAY_NS === 0n && !isRepeated(ns, timezone);
  const wall = toLocal(ns, timezone);
  return wall % DAY_NS === 0n && firstAtWall(wall, timezone) === ns;
}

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

function keyResult(
  query: PlannedQuery,
  keyedQuery: PlannedQuery,
  result: QueryResult,
  keyed: readonly string[],
  adds: readonly string[],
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
      return raw === null ? null : optionKey(raw as SelectValue, param.geos);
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
    ...(adds.length > 0 ? { adds: [...adds] } : {}),
  };
}

function expressionQueries(e: MeasureExpression): string[] {
  return expressionRefs(e).map((ref) => ref.queryId);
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
  adds: (query: PlannedQuery) => readonly string[] = () => [],
): string[] {
  const names = new Set<string>();
  for (const query of plan.queries) {
    if (dayCubeQuery(query, keyed) === undefined) continue;
    for (const measure of query.measures) {
      const cubeable = (c: MeasureComponent) =>
        query.evaluation === undefined
          ? (c.reaggregate !== "none" && addsUp(empty(query), c.id)) || adds(query).includes(c.id)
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
  const [one] = await runPeriodDataMany(
    project,
    dashboard,
    executor,
    [{ base, bindings }],
    now,
    spanStart,
  );
  return one ?? { diagnostics: [] };
}

/**
 * runPeriodData for several pages of one dashboard at once, each with its own base and bindings:
 * their presets run as one batch, so queries the bindings do not change run once.
 */
export async function runPeriodDataMany(
  project: Project,
  dashboard: string,
  executor: DashboardExecutor,
  pages: readonly { base: DashboardData; bindings: ParamBindings }[],
  now?: Date,
  spanStart?: string,
): Promise<{ data?: PeriodData; diagnostics: Diagnostic[] }[]> {
  const spec = project.dashboards.get(dashboard)?.spec;
  const filter = spec?.filters?.find((f) => f.type === "period");
  const config = project.config.spec;
  if (
    spec === undefined ||
    filter === undefined ||
    config === undefined ||
    pages.some(({ base }) => base.periodFilter === undefined)
  )
    return pages.map(() => ({ diagnostics: [] }));
  const pending = pages.map(({ base }) => {
    const options = new Map<string, RangeSpec>();
    for (const option of filter.options) {
      const key = rangeKey(option);
      if (key !== base.periodFilter?.selected && !options.has(key)) options.set(key, option);
    }
    return options;
  });
  const bindingsList = pages.flatMap(({ bindings }, i) =>
    [...(pending[i]?.values() ?? [])].map((option) => ({ ...bindings, [filter.id]: option })),
  );
  const presetRuns =
    bindingsList.length === 0
      ? []
      : await runDashboardBindings(project, dashboard, executor, bindingsList, now, {
          textFit: false,
        });
  let next = 0;
  const out: { data?: PeriodData; diagnostics: Diagnostic[] }[] = [];
  const cubesOf =
    filter.custom === false
      ? pages.map(() => undefined)
      : await batchedInTaskOrder(
          executor,
          pages.map(
            ({ base, bindings }) =>
              (shared: DashboardExecutor) =>
                runCubeData(project, dashboard, shared, base, now, bindings, spanStart),
          ),
        );
  for (const [i, { base }] of pages.entries()) {
    const keys = [...(pending[i]?.keys() ?? [])];
    const ran = new Map(keys.map((key, k) => [key, presetRuns[next + k]]));
    next += keys.length;
    const diagnostics: Diagnostic[] = [];
    const warnings: Diagnostic[] = [];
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
      warnings.push(...run.diagnostics.filter((d) => d.code === "HM4061"));
      if (run.data) presets[key] = run.data;
    }
    if (diagnostics.length > 0) {
      out.push({ diagnostics });
      continue;
    }
    diagnostics.push(...warnings);
    const data: PeriodData = { version: PERIOD_DATA_VERSION, filter: filter.id, presets };
    const cubes = cubesOf[i];
    if (cubes === undefined) {
      out.push({ data, diagnostics });
      continue;
    }
    if (cubes.failed) {
      out.push({ diagnostics: cubes.diagnostics });
      continue;
    }
    diagnostics.push(...cubes.diagnostics);
    if (cubes.data) data.custom = cubes.data;
    out.push({ data, diagnostics });
  }
  return out;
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
  distinct: DistinctChecks["adds"] = {},
): Promise<{
  data?: CustomRangeData;
  exact?: Record<string, Record<string, KeyedResult>>;
  adds?: string[];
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
  const addsOf = (query: PlannedQuery) =>
    keyed.length === 0 || query.evaluation !== undefined
      ? []
      : query.measures.flatMap((m) =>
          m.components.flatMap((c) =>
            c.aggregate === "count_distinct" &&
            keyedParams(query, keyed).every((p) => distinct[query.id]?.[p.id]?.[c.id] === true)
              ? [c.id]
              : [],
          ),
        );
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
  const spans = new Map<string, QueryResult>();
  const shown = new Set(
    plan.blocks.flatMap((b) =>
      [
        b.measures,
        b.previous,
        b.sparkline,
        b.title?.measures,
        b.title?.previous,
        ...(b.grains ?? []).map((g) => g.measures),
      ].flatMap((m) => Object.values(m ?? {}).flatMap(expressionQueries)),
    ),
  );
  const domains = new Set(
    plan.blocks
      .flatMap((b) => [
        ...Object.values(b.domain ?? {}).flatMap(expressionQueries),
        ...(b.insetRows ?? []),
      ])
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
      const { where: _where, ...unfiltered } = query;
      const spanQuery =
        query.where === undefined || spanStart !== undefined
          ? undefined
          : dayCubeQuery(unfiltered, keyed);
      if (spanQuery !== undefined && !spans.has(spanQuery.id)) {
        spans.set(spanQuery.id, await executor.execute(spanQuery, context));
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
        if (query.evaluation !== undefined) continue;
        const bounds = queryBounds(query, within);
        const aligned = (bound: string | undefined) =>
          bound === undefined || startsDay(bound, context.timezone);
        const adds = addsOf(query);
        if (
          bounds === undefined ||
          (adds.length === 0 &&
            aligned(bounds.kind === "bounded" ? bounds.start : undefined) &&
            aligned(bounds.end))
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
          adds,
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
  const extents = [...[...runs.values()].map((r) => r.result), ...spans.values()];
  for (const result of spanStart === undefined ? extents : []) {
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
  const edges = readEdges(project);
  for (const [name, file] of [...project.metrics].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const m = file.spec;
    if (m === undefined || !(name in base.metrics || referenced(plan, name))) continue;
    const edge = edges.get(name);
    metrics[name] = {
      type: m.type,
      label: m.label,
      ...(m.description === undefined ? {} : { description: m.description }),
      format: m.format,
      better: m.better,
      ...(m.type === "sql" ? { additive: m.additive === true } : {}),
      ...(m.type === "ratio" ? { numerator: m.numerator, denominator: m.denominator } : {}),
      ...(m.type === "formula" ? { operands: metricDeps(m) } : {}),
      ...(points.has(name) ? { nature: "point" as const } : {}),
      ...(edge === undefined ? {} : { edge }),
    };
  }
  const cubeOf = (query: PlannedQuery) => {
    const source = queries[query.id];
    return source !== undefined && "cube" in source ? cubes[source.cube] : undefined;
  };
  const presetOnly = presetOnlyMetrics(plan, (query) => cubeOf(query)?.empty, keyed);
  const settled = presetOnlyMetrics(plan, (query) => cubeOf(query)?.empty, keyed, addsOf);
  const adds = presetOnly.filter((m) => !settled.includes(m));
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
    project: { name: config.name ?? "", locale: config.locale, currency: config.currency },
    plan: portablePlan(plan, (query) => cubeOf(query)?.empty),
    context,
    queries,
    cubes,
    presetOnly,
    textOrder: textOrder(config.locale, cubes, queries),
  };
  return {
    data,
    ...(keyed.length > 0 ? { exact } : {}),
    ...(adds.length > 0 ? { adds } : {}),
    diagnostics,
  };
}

/**
 * Whether a multiple select filter's sets of values add up for a count_distinct metric: no value
 * the metric counts appears under two of the filter's values (rows without a value, NULL or empty
 * text, count as values of their own) anywhere in the rows the metric counts, whatever the other
 * filters and the period.
 */
export interface DistinctSet {
  dashboard: string;
  filter: string;
  metric: string;
  addsUp: boolean;
}

export interface DistinctChecks {
  sets: DistinctSet[];
  /** By planned query id, filter id and component id: whether the component adds up. */
  adds: Record<string, Record<string, Record<string, boolean>>>;
}

function overlapQuery(query: PlannedQuery, column: string): PlannedQuery {
  const shape: Omit<PlannedQuery, "id"> = {
    source: query.source,
    input: query.input,
    ...(query.tables === undefined ? {} : { tables: query.tables }),
    measures: query.measures.filter((m) =>
      m.components.some((c) => c.aggregate === "count_distinct"),
    ),
    dimensions: [{ kind: "column", column }],
    groupingSets: [[0], []],
    window: { range: "all_time", shift: "none" },
    params: [],
  };
  return { id: queryId(shape), ...shape };
}

/**
 * The DistinctSet of each multiple select filter of a dashboard and each count_distinct metric of
 * a query it filters (snapshot reads aside), from one query per distinct query shape: the metric's
 * rows over all time with no filter bound, grouped by the filter's column and in total. The values
 * are disjoint exactly when the groups' distinct counts add up to the total's.
 */
export async function distinctChecks(
  project: Project,
  dashboard: string,
  executor: DashboardExecutor,
  now?: Date,
): Promise<{ checks: DistinctChecks; diagnostics: Diagnostic[] }> {
  const checks: DistinctChecks = { sets: [], adds: {} };
  const { plan } = planDashboard(project, dashboard);
  const targets = (plan?.queries ?? []).flatMap((query) =>
    query.evaluation !== undefined
      ? []
      : query.params.flatMap((param) =>
          param.kind === "select" &&
          param.multiple &&
          query.measures.some((m) => m.components.some((c) => c.aggregate === "count_distinct"))
            ? [{ query, param }]
            : [],
        ),
  );
  if (plan === undefined || targets.length === 0) return { checks, diagnostics: [] };
  const resolved = await executionContext(project, plan, executor, now);
  if (resolved.context === undefined) return { checks, diagnostics: resolved.diagnostics };
  const context = { ...resolved.context, bindings: {} };
  const ran = new Map<string, Record<string, boolean>>();
  const metrics = new Map<string, DistinctSet>();
  try {
    for (const { query, param } of targets) {
      const check = overlapQuery(query, param.column);
      let adds = ran.get(check.id);
      if (adds === undefined) {
        const result = await executor.execute(check, context);
        const at = new Map(result.columns.map((c, i) => [c.name, i]));
        const sums = new Map<string, number>();
        const totals = new Map<string, number>();
        result.rows.forEach((row, r) => {
          for (const m of check.measures) {
            for (const c of m.components) {
              const value = Number(row[at.get(c.id) ?? -1] ?? 0);
              const into = (result.groupingSet?.[r] ?? 0) === 0 ? sums : totals;
              into.set(c.id, (into.get(c.id) ?? 0) + value);
            }
          }
        });
        adds = Object.fromEntries(
          check.measures.flatMap((m) =>
            m.components.map((c) => [c.id, (sums.get(c.id) ?? 0) === (totals.get(c.id) ?? 0)]),
          ),
        );
        ran.set(check.id, adds);
      }
      checks.adds[query.id] = { ...checks.adds[query.id], [param.id]: adds };
      for (const m of query.measures) {
        const counted = m.components.filter((c) => c.aggregate === "count_distinct");
        if (counted.length === 0) continue;
        const key = JSON.stringify([param.id, m.metric]);
        const prior = metrics.get(key)?.addsUp ?? true;
        metrics.set(key, {
          dashboard,
          filter: param.id,
          metric: m.metric,
          addsUp: prior && counted.every((c) => adds?.[c.id] === true),
        });
      }
    }
  } catch (error) {
    return {
      checks: { sets: [], adds: {} },
      diagnostics: [
        dataFailure("distinct-count check for multiple select filters failed: ", error),
      ],
    };
  }
  checks.sets = [...metrics.values()].sort(
    (a, b) => compareText(a.filter, b.filter) || compareText(a.metric, b.metric),
  );
  return { checks, diagnostics: [] };
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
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
