import type { BlockData, DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import { reportBandPlan } from "@hatchmark/render/report-layout.js";
import type { RestrictedBlock } from "@hatchmark/render/restricted.js";
import { blockMetricSets, blockShownMetrics, blockSources, type Project } from "../spec/index.js";
import { textComparer } from "./assemble.js";
import type { PageData } from "./page-state.js";
import type {
  CombineData,
  CustomRangeData,
  DayCube,
  KeyedResult,
  PeriodData,
} from "./period-data.js";
import type { BlockPlan, PlannedQuery, QueryPlan, QueryResult } from "./plan.js";
import { planDashboard } from "./planner.js";
import {
  type CrossfilterChoices,
  compareOptions,
  crossKey,
  type PickState,
  type SegmentState,
} from "./segment-build.js";

/**
 * A built page cut into a shell and parts (splitPage). The shell holds what every reader of the
 * page sees: layout, captions, the page filters, the page spec and the plan's parameters. A block's
 * part holds its data in every state the page reaches, the display info and definitions of the
 * metrics in its metric set, the query measures and day-cube columns it reads, the horizons of the
 * sources it reads, and the values and picks of the category columns it draws. joinPage puts any
 * set of parts back into the shell; with every part it gives back the page as built.
 */
export interface SplitPage {
  shell: PageShell;
  /** Each block's part, in page order, each followed by its pick parts. */
  parts: SplitPart[];
  /** What the page draws in place of each block, in page order, when the reader can't open it. */
  stubs: RestrictedBlock[];
}

export interface SplitPart {
  block: string;
  /**
   * For a pick part: the category column, drawn by other blocks, whose picks it holds the block's
   * data for. Its metric set adds those blocks' sets, since a pick shows the column's values.
   */
  pick?: string;
  /** Every metric whose numbers the part holds. */
  metrics: string[];
  page: PageData;
}

/** What each block of a page reaches, by block id (blockMetricSets and blockSources). */
export interface BlockReach {
  metrics: ReadonlyMap<string, readonly string[]>;
  sources: ReadonlyMap<string, readonly string[]>;
  /** The metrics each block shows or names (blockShownMetrics), which a restricted tile lists. */
  shown: ReadonlyMap<string, readonly string[]>;
  /** The crossfilter columns whose picks change the block's data, each with the blocks drawing it. */
  picks: ReadonlyMap<string, readonly BlockPick[]>;
}

export interface BlockPick {
  column: string;
  drawnBy: readonly string[];
}

/** What each block of a dashboard reaches, from its spec alone. */
export function blockReach(project: Project, dashboard: string): BlockReach {
  const { plan } = planDashboard({ ...project, crossfilter: true }, dashboard);
  return {
    metrics: blockMetricSets(project, dashboard),
    sources: blockSources(project, dashboard),
    shown: blockShownMetrics(project, dashboard),
    picks: plan ? blockPicks(plan) : new Map(),
  };
}

/** The crossfilter columns each block of a plan follows or draws (BlockReach.picks). */
export function blockPicks(plan: QueryPlan): Map<string, BlockPick[]> {
  const queries = new Map(plan.queries.map((q) => [q.id, q]));
  const picks = new Map<string, BlockPick[]>();
  for (const param of plan.params) {
    if (param.kind !== "select" || param.crossfilter === undefined) continue;
    const drawnBy = param.crossfilter;
    for (const block of plan.blocks) {
      const follows = block.queryIds.some((id) =>
        queries.get(id)?.params.some((p) => p.id === param.id),
      );
      if (!follows && !drawnBy.includes(block.blockId)) continue;
      picks.set(block.blockId, [
        ...(picks.get(block.blockId) ?? []),
        { column: param.id, drawnBy },
      ]);
    }
  }
  return picks;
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

function byAnyKey<T>(
  list: readonly Record<string, T>[],
  merge: (items: T[]) => T,
): Record<string, T> {
  const keys = new Set(list.flatMap((r) => Object.keys(r)));
  return Object.fromEntries([...keys].map((key) => [key, merge(at(list, key))]));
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
    ...(picks.length > 0 ? { picks: byAnyKey(picks, pick) } : {}),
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

function blockReads(plan: BlockPlan, into: Map<string, Set<string>>): void {
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) for (const item of value) walk(item);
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
  const { report } = plan;
  const ids = [
    ...plan.queryIds,
    ...(report
      ? [...report.queryIds, ...report.rows, ...Object.values(report.rowsOf ?? {}).flat()]
      : []),
    ...(plan.insetRows ?? []),
    ...(plan.facet?.queryIds ?? []),
    ...(plan.grains ?? []).flatMap((g) => g.queryIds),
    ...Object.values(plan.targets ?? {}).flatMap((t) =>
      "queryId" in t.values ? [t.values.queryId] : [],
    ),
  ];
  for (const id of ids) if (!into.has(id)) into.set(id, new Set());
}

const componentsOf = (query: PlannedQuery) =>
  new Map(query.measures.flatMap((m) => m.components.map((c) => [c.id, m.metric])));

interface Cut {
  block: (id: string) => boolean;
  metric: (name: string) => boolean;
  source: (name: string) => boolean;
  query: (id: string) => boolean;
  measure: (queryId: string, metric: string) => boolean;
  component: (queryId: string, component: string) => boolean;
}

function cutResult<R extends QueryResult>(id: string, result: R, cut: Cut): R {
  const keep = (name: string) => cut.component(id, name);
  const width = result.columns.length;
  const kept = result.columns.flatMap((c, i) => (keep(c.name) ? [i] : []));
  const out: R = {
    ...result,
    columns: kept.map((i) => result.columns[i] as R["columns"][number]),
    rows: result.rows.map((row) => [...kept.map((i) => row[i]), ...row.slice(width)]),
  };
  if (result.large) out.large = result.large.filter((l) => cut.measure(id, l.metric));
  if (result.floats) out.floats = result.floats.filter(keep);
  if (result.decimals) out.decimals = pickKeys(result.decimals, keep);
  if (result.scaled) out.scaled = pickKeys(result.scaled, keep);
  if (result.unrounded) out.unrounded = pickKeys(result.unrounded, keep);
  const keyed = out as R & Partial<KeyedResult>;
  if (keyed.adds) keyed.adds = keyed.adds.filter(keep);
  if (keyed.keys)
    keyed.keys = Object.fromEntries(
      Object.entries(keyed.keys).map(([id, i]) => [
        id,
        i < width ? kept.indexOf(i) : kept.length + i - width,
      ]),
    );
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
        horizons: data.horizons.filter((h) => cut.source(h.source)),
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

function blockCut(
  plans: readonly QueryPlan[],
  block: string,
  metrics: ReadonlySet<string>,
  sources: ReadonlySet<string>,
): Cut {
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
    source: (name) => sources.has(name),
    query: (id) => reads.has(id),
    measure,
    component: (queryId, name) => {
      const metric = components.get(queryId)?.get(name);
      return metric === undefined || measure(queryId, metric);
    },
  };
}

function shellCut(read: ReadonlySet<string>): Cut {
  return {
    block: () => false,
    metric: () => false,
    source: (name) => !read.has(name),
    query: () => false,
    measure: () => false,
    component: () => false,
  };
}

const identity: PieceOps = {
  data: ([d]) => d as DashboardData,
  blocks: ([b]) => b as BlockData[],
  custom: <T extends Custom>([c]: T[]) => c as T,
  combine: ([c]) => c as CombineData,
};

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
 * Cuts a built page into its shell and a part per block, plus a pick part per category column a
 * block's data is picked by when other blocks draw it. reach gives each block's metric set and
 * sources: a part keeps the display info, definitions and horizons of those only.
 */
export function splitPage(page: PageData, reach: BlockReach): SplitPage {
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
  const read = new Set([...reach.sources.values()].flat());
  const bands = reportBandPlan(page.data);
  const shell = eachPiece([ownTexts(eachPiece([page], cutOps(shellCut(read))))], {
    ...identity,
    data: ([d]) => {
      const data = d as DashboardData;
      return data.report && bands.length > 0
        ? { ...data, report: { ...data.report, bands } }
        : data;
    },
  });
  const choices = page.segments?.crossfilter ?? [];
  const columnOf = (key: string) => (JSON.parse(key) as [string, string, string])[1];
  const optionOf = (key: string) => (JSON.parse(key) as [string, string, string])[2];
  if (shell.segments) {
    shell.segments.crossfilter &&= shell.segments.crossfilter.map((c) => ({ ...c, options: [] }));
    if (shell.segments.picks) shell.segments.picks = {};
  }
  const setOf = (id: string) => reach.metrics.get(id) ?? [];
  const parts = blocks.flatMap((block): SplitPart[] => {
    const cut = blockCut(plans, block, new Set(setOf(block)), new Set(reach.sources.get(block)));
    const own = ownTexts(eachPiece([page], cutOps(cut)));
    const shown = shownKeys(own, block);
    const picks = own.segments?.picks ?? {};
    const mine = ([key]: [string, PickState]) => shown.has(key);
    const options = new Set(
      [...shown].map((key) => JSON.stringify([columnOf(key), optionOf(key)])),
    );
    const kept = (c: CrossfilterChoices) => ({
      ...c,
      options: c.options.filter((o) => options.has(JSON.stringify([c.id, o.key]))),
    });
    const main: SplitPart = {
      block,
      metrics: [...setOf(block)],
      page: own.segments
        ? {
            ...own,
            segments: {
              ...own.segments,
              ...(own.segments.crossfilter
                ? {
                    crossfilter: own.segments.crossfilter
                      .filter((c) => c.blocks.includes(block))
                      .map(kept),
                  }
                : {}),
              ...(own.segments.picks
                ? { picks: Object.fromEntries(Object.entries(picks).filter(mine)) }
                : {}),
            },
          }
        : own,
    };
    const pickParts = (reach.picks.get(block) ?? []).map(({ column, drawnBy }): SplitPart => {
      const held = Object.fromEntries(
        Object.entries(picks).filter((entry) => columnOf(entry[0]) === column && !mine(entry)),
      );
      const keys = new Set(Object.keys(held).map(optionOf));
      const choice = choices.find((c) => c.id === column);
      return {
        block,
        pick: column,
        metrics: [...new Set([...setOf(block), ...drawnBy.flatMap(setOf)])].sort(),
        page: shell.segments
          ? {
              ...shell,
              segments: {
                ...shell.segments,
                ...(shell.segments.crossfilter
                  ? {
                      crossfilter: choice
                        ? [{ ...choice, options: choice.options.filter((o) => keys.has(o.key)) }]
                        : [],
                    }
                  : {}),
                ...(shell.segments.picks ? { picks: held } : {}),
              },
            }
          : shell,
      };
    });
    return [main, ...pickParts];
  });
  const label = (metric: string) => page.data.metrics[metric]?.label ?? metric;
  const stubs = page.data.blocks.map((b): RestrictedBlock => {
    const title =
      b.title !== undefined && !b.title.includes("{{")
        ? b.title
        : b.type === "kpi"
          ? label(b.metric)
          : undefined;
    return {
      id: b.id,
      type: b.type,
      restricted: true,
      ...(title === undefined ? {} : { title }),
      span: b.span,
      ...(b.height === undefined ? {} : { height: b.height }),
      metrics: (reach.shown.get(b.id) ?? []).map(label),
      ...(b.type === "kpi" && b.sparkline !== undefined ? { sparkline: true as const } : {}),
    };
  });
  return { shell: { page: shell, order: { blocks, queries } }, parts, stubs };
}

/** The shell's dashboard with every block drawn as a placeholder of its size until its part loads. */
export function pendingDashboard(split: SplitPage): DashboardData {
  const blocks: (BlockData | RestrictedBlock)[] = split.stubs.map((stub) => ({
    ...stub,
    pending: true,
  }));
  return { ...split.shell.page.data, blocks: blocks as BlockData[] };
}

function shownKeys(page: PageData, block: string): Set<string> {
  const shown = new Set<string>();
  const walk = (header: string, value: unknown): void => {
    if (Array.isArray(value)) for (const item of value) walk(header, item);
    else if (typeof value === "object" && value !== null) {
      const node = value as Partial<BlockData>;
      if (node.id === block && node.pick !== undefined)
        for (const key of node.pick.keys)
          if (key !== null) shown.add(crossKey(header, node.pick.id, key));
      for (const item of Object.values(value)) walk(header, item);
    }
  };
  const states = page.segments?.states ?? { "": { data: page.data, periods: page.periods } };
  for (const [header, state] of Object.entries(states))
    walk(header, { data: state.data, periods: state.periods });
  return shown;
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
  const width = first.columns.length;
  const out: R = {
    ...first,
    columns: sources.map(({ result, i }) => result.columns[i] as R["columns"][number]),
    rows: first.rows.map((row, r) => [
      ...sources.map(({ result, i }) => result.rows[r]?.[i]),
      ...row.slice(width),
    ]),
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
  const keys = keyed[0]?.keys;
  if (keys) {
    const names = out.columns.map((c) => c.name);
    (out as R & Partial<KeyedResult>).keys = Object.fromEntries(
      Object.entries(keys).map(([id, i]) => [
        id,
        i < width ? names.indexOf(first.columns[i]?.name ?? "") : names.length + i - width,
      ]),
    );
  }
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
  const compareText = textComparer(shell.page.data.locale);
  const mergeOrders = (lists: readonly (readonly string[])[]) =>
    [...new Set(lists.flat())].sort((a, b) => compareText(a, b) || (a < b ? -1 : 1));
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
  const keepBreaks = (data: DashboardData): DashboardData => {
    if (data.report === undefined) return data;
    const shown = new Set(data.blocks.map((b) => b.id));
    const starts = new Set(data.report.breaks);
    const breaks: string[] = [];
    let open = false;
    for (const id of blocks) {
      if (starts.has(id)) open = true;
      if (open && shown.has(id)) {
        breaks.push(id);
        open = false;
      }
    }
    return { ...data, report: { ...data.report, breaks } };
  };
  const ops: PieceOps = {
    data: (list) =>
      keepBreaks({
        ...(list[0] as DashboardData),
        blocks: ordered(
          list.flatMap((d) => d.blocks),
          (b) => b.id,
          blocks,
        ),
        metrics: union(list.map((d) => d.metrics)),
        horizons: ordered(
          list.flatMap((d) => d.horizons),
          (h) => `${h.source}\u0000${h.column ?? ""}`,
          [],
        ).sort((a, b) =>
          a.source === b.source
            ? (a.column ?? "") < (b.column ?? "")
              ? -1
              : 1
            : a.source < b.source
              ? -1
              : 1,
        ),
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
  const page = eachPiece([shell.page, ...parts], ops);
  const choices = parts.flatMap((p) => p.segments?.crossfilter ?? []);
  const compare = compareOptions(shell.page.data.locale);
  if (page.segments?.crossfilter)
    page.segments.crossfilter = page.segments.crossfilter.map((c) => {
      const options = new Map(
        choices
          .filter((own) => own.id === c.id)
          .flatMap((own) => own.options.map((o) => [o.key, o])),
      );
      return { ...c, options: [...options.values()].sort(compare) };
    });
  return page;
}
