import type { BlockData, DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import type { PageData } from "./page-state.js";
import type {
  CombineData,
  CustomRangeData,
  DayCube,
  KeyedResult,
  PeriodData,
} from "./period-data.js";
import type { BlockPlan, PlannedQuery, QueryPlan, QueryResult } from "./plan.js";
import type { PickState, SegmentState } from "./segment-build.js";

/**
 * A built page cut into a shell and one part per block (splitPage). The shell holds everything
 * but the blocks: layout, filters and their choices, captions, the page spec and the plan's
 * parameters. A part holds one block's data in every state the page reaches, the display info and
 * definitions of the metrics in its metric set, and the query measures and day-cube columns the
 * block reads. joinPage puts any set of parts back into the shell; with every part it gives back
 * the page as built.
 */
export interface SplitPage {
  shell: PageShell;
  /** By block id, in page order. */
  parts: Map<string, PageData>;
}

/** A page without its blocks, and the order joinPage puts the parts' pieces back in. */
export interface PageShell {
  page: PageData;
  order: {
    /** Block ids in page order. */
    blocks: string[];
    /** By query id: the metric of each planned measure, and the name of each result column. */
    queries: Record<string, { measures: string[]; columns: string[] }>;
  };
}

type Readings = Pick<CustomRangeData, "queries" | "cubes">;
type Custom = Partial<CustomRangeData>;

/** How a traversal of aligned pages combines each kind of piece. */
interface PieceOps {
  data(list: DashboardData[]): DashboardData;
  blocks(list: BlockData[][]): BlockData[];
  custom<T extends Custom>(list: T[]): T;
  combine(list: CombineData[]): CombineData;
}

function at<T>(list: readonly Record<string, T>[], key: string): T[] {
  return list.flatMap((r) => (Object.hasOwn(r, key) ? [r[key] as T] : []));
}

function byKey<T>(list: readonly Record<string, T>[], merge: (items: T[]) => T): Record<string, T> {
  const first = list[0] ?? {};
  return Object.fromEntries(Object.keys(first).map((key) => [key, merge(at(list, key))]));
}

function periodsOf(list: PeriodData[], ops: PieceOps): PeriodData {
  const [first] = list as [PeriodData];
  const customs = list.flatMap((p) => (p.custom ? [p.custom] : []));
  return {
    ...first,
    presets: byKey(
      list.map((p) => p.presets),
      (d) => ops.data(d),
    ),
    ...(customs.length > 0 ? { custom: ops.custom(customs) } : {}),
  };
}

/** Rebuilds the first page from the aligned pieces of every page; all pages share its shape. */
function eachPiece(pages: readonly PageData[], ops: PieceOps): PageData {
  const [first] = pages as [PageData];
  const periods = pages.flatMap((p) => (p.periods ? [p.periods] : []));
  const segments = pages.flatMap((p) => (p.segments ? [p.segments] : []));
  const out: PageData = { data: ops.data(pages.map((p) => p.data)) };
  if (periods.length > 0) out.periods = periodsOf(periods, ops);
  if (first.segments === undefined) return out;
  const state = (list: SegmentState[]): SegmentState => {
    const own = list.flatMap((s) => (s.periods ? [s.periods] : []));
    return {
      ...(list[0] as SegmentState),
      data: ops.data(list.map((s) => s.data)),
      ...(own.length > 0 ? { periods: periodsOf(own, ops) } : {}),
    };
  };
  const pick = (list: PickState[]): PickState => {
    const customs = list.flatMap((p) => (p.custom ? [p.custom] : []));
    return {
      ...(list[0] as PickState),
      blocks: byKey(
        list.map((p) => p.blocks),
        (b) => ops.blocks(b),
      ),
      ...(customs.length > 0 ? { custom: ops.custom(customs) } : {}),
    };
  };
  const combines = segments.flatMap((s) => (s.combine ? [s.combine] : []));
  const picks = segments.flatMap((s) => (s.picks ? [s.picks] : []));
  out.segments = {
    ...first.segments,
    states: byKey(
      segments.map((s) => s.states),
      state,
    ),
    ...(combines.length > 0 ? { combine: ops.combine(combines) } : {}),
    ...(picks.length > 0 ? { picks: byKey(picks, pick) } : {}),
  };
  return out;
}

function plansOf(page: PageData): QueryPlan[] {
  const plans: QueryPlan[] = [];
  eachPiece([page], {
    data: ([d]) => d as DashboardData,
    blocks: ([b]) => b as BlockData[],
    custom: ([c]) => {
      if (c?.plan) plans.push(c.plan);
      return c as never;
    },
    combine: ([c]) => {
      plans.push((c as CombineData).plan);
      return c as CombineData;
    },
  });
  return plans;
}

function readingsOf(page: PageData): Map<string, QueryResult> {
  const results = new Map<string, QueryResult>();
  const note = (r: Partial<Readings>) => {
    for (const [id, reading] of Object.entries(r.queries ?? {}))
      if ("result" in reading && !results.has(id)) results.set(id, reading.result);
  };
  eachPiece([page], {
    data: ([d]) => d as DashboardData,
    blocks: ([b]) => b as BlockData[],
    custom: ([c]) => {
      note(c as Custom);
      return c as never;
    },
    combine: ([c]) => {
      for (const base of Object.values((c as CombineData).bases)) {
        note(base);
        for (const exact of Object.values(base.exact ?? {}))
          for (const [id, result] of Object.entries(exact))
            if (!results.has(id)) results.set(id, result);
      }
      return c as CombineData;
    },
  });
  return results;
}

const pickKeys = <T>(record: Record<string, T>, keep: (key: string) => boolean) =>
  Object.fromEntries(Object.entries(record).filter(([key]) => keep(key)));

/** The metrics each query of a block plan is read for; a query named only by id maps to none. */
function blockReads(plan: BlockPlan, into: Map<string, Set<string>>): void {
  const ids: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === "string") ids.push(value);
    else if (Array.isArray(value)) for (const item of value) walk(item);
    else if (typeof value === "object" && value !== null) {
      const node = value as Record<string, unknown>;
      if (
        node.op === "ref" &&
        typeof node.queryId === "string" &&
        typeof node.metric === "string"
      ) {
        const metrics = into.get(node.queryId) ?? new Set<string>();
        metrics.add(node.metric);
        into.set(node.queryId, metrics);
      } else for (const item of Object.values(node)) walk(item);
    }
  };
  walk(plan);
  for (const id of ids) if (!into.has(id)) into.set(id, new Set());
}

const componentsOf = (query: PlannedQuery) =>
  new Map(query.measures.flatMap((m) => m.components.map((c) => [c.id, m.metric])));

interface Cut {
  block: (id: string) => boolean;
  metric: (name: string) => boolean;
  query: (id: string) => boolean;
  measure: (queryId: string, metric: string) => boolean;
  component: (queryId: string, component: string) => boolean;
}

function cutResult<R extends QueryResult>(id: string, result: R, cut: Cut): R {
  const keep = (name: string) => cut.component(id, name);
  const kept = result.columns.flatMap((c, i) => (keep(c.name) ? [i] : []));
  const out: R = {
    ...result,
    columns: kept.map((i) => result.columns[i] as R["columns"][number]),
    rows: result.rows.map((row) => kept.map((i) => row[i])),
  };
  if (result.large) out.large = result.large.filter((l) => cut.measure(id, l.metric));
  if (result.floats) out.floats = result.floats.filter(keep);
  if (result.decimals) out.decimals = pickKeys(result.decimals, keep);
  if (result.scaled) out.scaled = pickKeys(result.scaled, keep);
  if (result.unrounded) out.unrounded = pickKeys(result.unrounded, keep);
  const keyed = out as R & Partial<KeyedResult>;
  if (keyed.adds) keyed.adds = keyed.adds.filter(keep);
  return out;
}

function cutCube(id: string, cube: DayCube, cut: Cut): DayCube {
  const keep = (name: string) => cut.component(id, name);
  const out: DayCube = { ...cube, values: pickKeys(cube.values, keep) };
  if (cube.empty) out.empty = pickKeys(cube.empty, keep);
  if (cube.floats) out.floats = cube.floats.filter(keep);
  if (cube.decimals) out.decimals = pickKeys(cube.decimals, keep);
  if (cube.scaled) out.scaled = pickKeys(cube.scaled, keep);
  if (cube.unrounded) out.unrounded = pickKeys(cube.unrounded, keep);
  return out;
}

function cutReadings(readings: Readings, cut: Cut): Readings {
  const queries: CustomRangeData["queries"] = {};
  const cubes: Record<string, DayCube> = {};
  for (const [id, reading] of Object.entries(readings.queries)) {
    if (!cut.query(id)) continue;
    if ("result" in reading) {
      queries[id] = { result: cutResult(id, reading.result, cut) };
      continue;
    }
    queries[id] = reading;
    const cube = readings.cubes[reading.cube];
    if (cube !== undefined) cubes[reading.cube] = cutCube(id, cube, cut);
  }
  return { queries, cubes };
}

function cutPlan(plan: QueryPlan, cut: Cut): QueryPlan {
  return {
    ...plan,
    blocks: plan.blocks.filter((b) => cut.block(b.blockId)),
    queries: plan.queries
      .filter((q) => cut.query(q.id))
      .map((q) => ({ ...q, measures: q.measures.filter((m) => cut.measure(q.id, m.metric)) })),
  };
}

function cutOps(cut: Cut): PieceOps {
  const metrics = <T>(record: Record<string, T>) => pickKeys(record, cut.metric);
  return {
    data: ([d]) => {
      const data = d as DashboardData;
      return {
        ...data,
        blocks: data.blocks.filter((b) => cut.block(b.id)),
        metrics: metrics(data.metrics),
      };
    },
    blocks: ([b]) => (b as BlockData[]).filter((block) => cut.block(block.id)),
    custom: <T extends Custom>([c]: T[]): T => {
      const custom = c as T;
      const out: T = { ...custom };
      if (custom.metrics) out.metrics = metrics(custom.metrics);
      if (custom.plan) out.plan = cutPlan(custom.plan, cut);
      if (custom.presetOnly) out.presetOnly = custom.presetOnly.filter(cut.metric);
      if (custom.queries) {
        const readings = cutReadings({ queries: custom.queries, cubes: custom.cubes ?? {} }, cut);
        out.queries = readings.queries;
        if (custom.cubes) out.cubes = readings.cubes;
      }
      return out;
    },
    combine: ([c]) => {
      const combine = c as CombineData;
      return {
        ...combine,
        metrics: metrics(combine.metrics),
        plan: cutPlan(combine.plan, cut),
        presetOnly: combine.presetOnly.filter(cut.metric),
        ...(combine.adds ? { adds: combine.adds.filter(cut.metric) } : {}),
        bases: Object.fromEntries(
          Object.entries(combine.bases).map(([key, base]) => {
            const exact = base.exact;
            return [
              key,
              {
                ...base,
                ...cutReadings(base, cut),
                ...(exact
                  ? {
                      exact: Object.fromEntries(
                        Object.entries(exact).map(([preset, results]) => [
                          preset,
                          Object.fromEntries(
                            Object.entries(results)
                              .filter(([id]) => cut.query(id))
                              .map(([id, r]) => [id, cutResult(id, r, cut)]),
                          ),
                        ]),
                      ),
                    }
                  : {}),
              },
            ];
          }),
        ),
      };
    },
  };
}

function blockCut(plans: readonly QueryPlan[], block: string, metrics: ReadonlySet<string>): Cut {
  const reads = new Map<string, Set<string>>();
  const components = new Map<string, Map<string, string>>();
  for (const plan of plans) {
    for (const query of plan.queries) components.set(query.id, componentsOf(query));
    for (const own of plan.blocks) if (own.blockId === block) blockReads(own, reads);
  }
  const measure = (queryId: string, metric: string) => {
    const named = reads.get(queryId);
    return named !== undefined && (named.size === 0 || named.has(metric));
  };
  return {
    block: (id) => id === block,
    metric: (name) => metrics.has(name),
    query: (id) => reads.has(id),
    measure,
    component: (queryId, name) => {
      const metric = components.get(queryId)?.get(name);
      return metric === undefined || measure(queryId, metric);
    },
  };
}

const SHELL: Cut = {
  block: () => false,
  metric: () => false,
  query: () => false,
  measure: () => false,
  component: () => false,
};

const identity: PieceOps = {
  data: ([d]) => d as DashboardData,
  blocks: ([b]) => b as BlockData[],
  custom: <T extends Custom>([c]: T[]) => c as T,
  combine: ([c]) => c as CombineData,
};

/** Every text value in a page's day cubes and query results: what its textOrder lists. */
function textsOf(page: PageData): Set<string> {
  const texts = new Set<string>();
  const add = (cells: readonly unknown[]) => {
    for (const cell of cells) if (typeof cell === "string") texts.add(cell);
  };
  const result = (r: QueryResult) => {
    for (const row of r.rows) add(row);
  };
  const readings = (r: Partial<Readings>) => {
    for (const cube of Object.values(r.cubes ?? {})) for (const keys of cube.keys) add(keys);
    for (const reading of Object.values(r.queries ?? {}))
      if ("result" in reading) result(reading.result);
  };
  eachPiece([page], {
    ...identity,
    custom: <T extends Custom>([c]: T[]) => {
      readings(c as T);
      return c as T;
    },
    combine: ([c]) => {
      for (const base of Object.values((c as CombineData).bases)) {
        readings(base);
        for (const exact of Object.values(base.exact ?? {}))
          for (const r of Object.values(exact)) result(r);
      }
      return c as CombineData;
    },
  });
  return texts;
}

/** The page with each textOrder cut to the texts its own readings hold. */
function ownTexts(page: PageData): PageData {
  const texts = textsOf(page);
  const keep = (order: string[]) => order.filter((t) => texts.has(t));
  return eachPiece([page], {
    ...identity,
    custom: <T extends Custom>([c]: T[]): T => {
      const custom = c as T;
      return custom.textOrder ? { ...custom, textOrder: keep(custom.textOrder) } : custom;
    },
    combine: ([c]) => {
      const combine = c as CombineData;
      return {
        ...combine,
        bases: Object.fromEntries(
          Object.entries(combine.bases).map(([k, base]) => [
            k,
            { ...base, textOrder: keep(base.textOrder) },
          ]),
        ),
      };
    },
  });
}

/**
 * Cuts a built page into its shell and a part per block. metrics gives each block's metric set
 * (blockMetricSets): a part keeps the display info and definitions of those metrics only.
 */
export function splitPage(
  page: PageData,
  metrics: ReadonlyMap<string, readonly string[]>,
): SplitPage {
  const plans = plansOf(page);
  const blocks = [
    ...new Set([
      ...page.data.blocks.map((b) => b.id),
      ...plans.flatMap((p) => p.blocks.map((b) => b.blockId)),
    ]),
  ];
  const queries: PageShell["order"]["queries"] = {};
  for (const plan of plans)
    for (const q of plan.queries)
      queries[q.id] ??= { measures: q.measures.map((m) => m.metric), columns: [] };
  for (const [id, result] of readingsOf(page)) {
    const order = queries[id] ?? { measures: [], columns: [] };
    queries[id] = { ...order, columns: result.columns.map((c) => c.name) };
  }
  return {
    shell: { page: ownTexts(eachPiece([page], cutOps(SHELL))), order: { blocks, queries } },
    parts: new Map(
      blocks.map((id) => [
        id,
        ownTexts(eachPiece([page], cutOps(blockCut(plans, id, new Set(metrics.get(id) ?? []))))),
      ]),
    ),
  };
}

/**
 * One list holding every item of the lists, in an order each of them keeps: the parts' textOrder
 * lists are cuts of one sorted list.
 */
function mergeOrders(lists: readonly (readonly string[])[]): string[] {
  return lists.reduce<string[]>((merged, next) => {
    const out: string[] = [];
    const seen = new Set<string>();
    const push = (item: string) => {
      if (seen.has(item)) return;
      seen.add(item);
      out.push(item);
    };
    let from = 0;
    for (const item of merged) {
      const at = next.indexOf(item, from);
      if (at >= from) {
        for (const before of next.slice(from, at)) push(before);
        from = at + 1;
      }
      push(item);
    }
    for (const rest of next.slice(from)) push(rest);
    return out;
  }, []);
}

function ordered<T>(items: T[], key: (item: T) => string, order: readonly string[]): T[] {
  const rank = new Map(order.map((k, i) => [k, i]));
  const seen = new Set<string>();
  return items
    .filter((item) => {
      const k = key(item);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => (rank.get(key(a)) ?? Infinity) - (rank.get(key(b)) ?? Infinity));
}

const union = <T>(list: readonly (Record<string, T> | undefined)[]) =>
  Object.assign({}, ...list.filter((r) => r !== undefined)) as Record<string, T>;

function joinResult<R extends QueryResult>(list: R[], columns: readonly string[]): R {
  const [first] = list as [R];
  const sources = columns.flatMap((name) => {
    for (const result of list) {
      const i = result.columns.findIndex((c) => c.name === name);
      if (i >= 0) return [{ result, i }];
    }
    return [];
  });
  const out: R = {
    ...first,
    columns: sources.map(({ result, i }) => result.columns[i] as R["columns"][number]),
    rows: first.rows.map((_, r) => sources.map(({ result, i }) => result.rows[r]?.[i])),
  };
  const inOrder = (names: Iterable<string>) => {
    const has = new Set(names);
    return columns.filter((c) => has.has(c));
  };
  if (first.floats) out.floats = inOrder(list.flatMap((r) => r.floats ?? []));
  if (first.large) {
    const large = new Map(list.flatMap((r) => r.large ?? []).map((l) => [l.metric, l]));
    out.large = [...large.values()];
  }
  if (first.decimals) out.decimals = union(list.map((r) => r.decimals));
  if (first.scaled) out.scaled = union(list.map((r) => r.scaled));
  if (first.unrounded) out.unrounded = union(list.map((r) => r.unrounded));
  const keyed = list as (R & Partial<KeyedResult>)[];
  if (keyed[0]?.adds)
    (out as R & Partial<KeyedResult>).adds = inOrder(keyed.flatMap((r) => r.adds ?? []));
  return out;
}

function joinCube(list: DayCube[]): DayCube {
  const [first] = list as [DayCube];
  const out: DayCube = { ...first, values: union(list.map((c) => c.values)) };
  if (first.empty) out.empty = union(list.map((c) => c.empty));
  if (first.decimals) out.decimals = union(list.map((c) => c.decimals));
  if (first.scaled) out.scaled = union(list.map((c) => c.scaled));
  if (first.unrounded) out.unrounded = union(list.map((c) => c.unrounded));
  if (first.floats) out.floats = [...new Set(list.flatMap((c) => c.floats ?? []))];
  return out;
}

/**
 * Puts parts back into their page's shell: each block's data, metrics, plan and readings where
 * splitPage cut them from. Parts may be any subset, so a page keeps the blocks a reader may see.
 */
export function joinPage(shell: PageShell, parts: readonly PageData[]): PageData {
  const { blocks, queries } = shell.order;
  const measuresOf = (id: string) => queries[id]?.measures ?? [];
  const columnsOf = (id: string) => queries[id]?.columns ?? [];
  const joinPlan = (list: QueryPlan[]): QueryPlan => {
    const [first] = list as [QueryPlan];
    const all = list.flatMap((p) => p.queries);
    const ids = [...new Set(all.map((q) => q.id))];
    return {
      ...first,
      blocks: ordered(
        list.flatMap((p) => p.blocks),
        (b) => b.blockId,
        blocks,
      ),
      queries: ids
        .sort((a, b) => Object.keys(queries).indexOf(a) - Object.keys(queries).indexOf(b))
        .map((id) => {
          const own = all.filter((q) => q.id === id);
          return {
            ...(own[0] as PlannedQuery),
            measures: ordered(
              own.flatMap((q) => q.measures),
              (m) => m.metric,
              measuresOf(id),
            ),
          };
        }),
    };
  };
  const joinReadings = (list: Readings[]): Readings => {
    const queriesOut: CustomRangeData["queries"] = {};
    const cubes: Record<string, DayCube> = {};
    const ids = [...new Set(list.flatMap((r) => Object.keys(r.queries)))];
    for (const id of ids) {
      const own = at(
        list.map((r) => r.queries),
        id,
      );
      const first = own[0];
      if (first === undefined) continue;
      if ("result" in first) {
        queriesOut[id] = {
          result: joinResult(
            own.flatMap((r) => ("result" in r ? [r.result] : [])),
            columnsOf(id),
          ),
        };
        continue;
      }
      queriesOut[id] = first;
      const pieces = at(
        list.map((r) => r.cubes),
        first.cube,
      );
      if (pieces.length > 0) cubes[first.cube] = joinCube(pieces);
    }
    return { queries: queriesOut, cubes };
  };
  const ops: PieceOps = {
    data: (list) => ({
      ...(list[0] as DashboardData),
      blocks: ordered(
        list.flatMap((d) => d.blocks),
        (b) => b.id,
        blocks,
      ),
      metrics: union(list.map((d) => d.metrics)),
    }),
    blocks: (list) => ordered(list.flat(), (b) => b.id, blocks),
    custom: <T extends Custom>(list: T[]): T => {
      const [first] = list as [T];
      const out: T = { ...first };
      if (first.metrics) out.metrics = union(list.map((c) => c.metrics));
      if (first.plan) out.plan = joinPlan(list.flatMap((c) => (c.plan ? [c.plan] : [])));
      if (first.presetOnly)
        out.presetOnly = [...new Set(list.flatMap((c) => c.presetOnly ?? []))].sort();
      if (first.textOrder) out.textOrder = mergeOrders(list.map((c) => c.textOrder ?? []));
      if (first.queries) {
        const readings = joinReadings(
          list.map((c) => ({ queries: c.queries ?? {}, cubes: c.cubes ?? {} })),
        );
        out.queries = readings.queries;
        if (first.cubes) out.cubes = readings.cubes;
      }
      return out;
    },
    combine: (list) => {
      const [first] = list as [CombineData];
      return {
        ...first,
        metrics: union(list.map((c) => c.metrics)),
        plan: joinPlan(list.map((c) => c.plan)),
        presetOnly: [...new Set(list.flatMap((c) => c.presetOnly))].sort(),
        ...(first.adds ? { adds: [...new Set(list.flatMap((c) => c.adds ?? []))].sort() } : {}),
        bases: byKey(
          list.map((c) => c.bases),
          (bases) => {
            const [base] = bases as [CombineData["bases"][string]];
            const exact = base.exact
              ? byKey(
                  bases.map((b) => b.exact ?? {}),
                  (presets) => {
                    const ids = [...new Set(presets.flatMap((p) => Object.keys(p)))];
                    return Object.fromEntries(
                      ids.map((id) => [id, joinResult(at(presets, id), columnsOf(id))]),
                    );
                  },
                )
              : undefined;
            return {
              ...base,
              ...joinReadings(bases),
              textOrder: mergeOrders(bases.map((b) => b.textOrder)),
              ...(exact ? { exact } : {}),
            };
          },
        ),
      };
    },
  };
  return eachPiece([shell.page, ...parts], ops);
}
