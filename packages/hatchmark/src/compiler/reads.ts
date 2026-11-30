import type { ReadEdge } from "../spec/index.js";
import type { DashboardData, KpiData } from "./dashboard-data.js";
import { formatWall, toLocal } from "./instants.js";
import type { ExecutionContext, MeasureExpression, PlannedQuery, QueryPlan } from "./plan.js";
import { boundInstant, queryBounds } from "./windows.js";

const queryIds = (e: MeasureExpression): string[] =>
  e.op === "ref" ? [e.queryId] : [...queryIds(e.numerator), ...queryIds(e.denominator)];

/**
 * Each point-in-time KPI with the local day its current and previous values are read at (KpiData
 * currentAt and previousAt), so a caption names that day rather than the whole window. Each query
 * of the metric is read against its own exact bounds: a snapshot query at the source's last
 * snapshot inside them (first for over_time first), chosen before filters as the executor does,
 * any other query at the bound itself. The day is set only when every query reads the same one.
 * `snapshots` gives a snapshot query's snapshots ("YYYY-MM-DD" or a UTC "...Z" instant), or
 * undefined when they are unknown.
 */
export function withReadDays(
  data: DashboardData,
  plan: QueryPlan,
  context: ExecutionContext,
  edges: ReadonlyMap<string, ReadEdge>,
  snapshots: (query: PlannedQuery) => readonly string[] | undefined,
): DashboardData {
  const { timezone } = context;
  const queries = new Map(plan.queries.map((q) => [q.id, q]));
  const localDay = (ns: bigint) => formatWall(toLocal(ns, timezone)).slice(0, 10);
  const readOf = (query: PlannedQuery, edge: ReadEdge): string | undefined => {
    const bounds = queryBounds(query, context);
    if (bounds === undefined) return undefined;
    const lo = bounds.kind === "bounded" ? boundInstant(bounds.start, timezone) : undefined;
    const hi = bounds.end === undefined ? undefined : boundInstant(bounds.end, timezone);
    if (query.evaluation === undefined) {
      if (edge === "start") return lo === undefined ? undefined : localDay(lo);
      return hi === undefined ? undefined : localDay(hi - 1n);
    }
    const inside = (snapshots(query) ?? [])
      .map((marker) => boundInstant(marker, timezone))
      .filter((at) => (lo === undefined || at >= lo) && (hi === undefined || at < hi))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const picked = edge === "end" ? inside.at(-1) : inside[0];
    return picked === undefined ? undefined : localDay(picked);
  };
  const readAt = (expression: MeasureExpression | undefined, edge: ReadEdge) => {
    if (expression === undefined) return undefined;
    const days = new Set<string | undefined>();
    for (const id of queryIds(expression)) {
      const query = queries.get(id);
      days.add(query === undefined ? undefined : readOf(query, edge));
    }
    return days.size === 1 ? [...days][0] : undefined;
  };
  const blocks = data.blocks.map((block) => {
    if (block.type !== "kpi") return block;
    const edge = edges.get(block.metric);
    const planned = plan.blocks.find((b) => b.blockId === block.id);
    if (edge === undefined || planned === undefined) return block;
    const currentAt = readAt(planned.measures[block.metric], edge);
    const previousAt =
      block.previous === undefined ? undefined : readAt(planned.previous?.[block.metric], edge);
    const read: Partial<KpiData> = {
      ...(currentAt === undefined ? {} : { currentAt }),
      ...(previousAt === undefined ? {} : { previousAt }),
    };
    return { ...block, ...read };
  });
  return { ...data, blocks };
}
