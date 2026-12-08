import type { DashboardData, KpiData } from "@hatchmark/render/compiler/dashboard-data.js";
import type { ReadEdge } from "../spec/index.js";
import { expressionRefs } from "./expression.js";
import { DAY_NS, formatWall, fromLocal, parseInstant, toLocal } from "./instants.js";
import type { ExecutionContext, MeasureExpression, PlannedQuery, QueryPlan } from "./plan.js";
import { boundInstant, type WindowBounds } from "./windows.js";

const queryIds = (e: MeasureExpression): string[] => expressionRefs(e).map((ref) => ref.queryId);

const ordered = new WeakMap<readonly string[], readonly string[]>();

const inOrder = (markers: readonly string[]): readonly string[] => {
  const known = ordered.get(markers);
  if (known !== undefined) return known;
  const sorted = [...markers].sort();
  ordered.set(markers, sorted);
  return sorted;
};

/** The last index whose item passes a test that holds for a prefix of the items, else -1. */
function lastWhere<T>(items: readonly T[], test: (item: T) => boolean): number {
  let low = -1;
  let high = items.length;
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (test(items[middle] as T)) low = middle;
    else high = middle;
  }
  return low;
}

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
  boundsOf: (query: PlannedQuery) => WindowBounds | undefined,
  snapshots: (query: PlannedQuery) => readonly string[] | undefined,
): DashboardData {
  const { timezone } = context;
  const queries = new Map(plan.queries.map((q) => [q.id, q]));
  const localDay = (ns: bigint) => {
    const day = formatWall(toLocal(ns, timezone)).slice(0, 10);
    const midnight = parseInstant(day);
    return ns < fromLocal(midnight, timezone) ? formatWall(midnight - DAY_NS).slice(0, 10) : day;
  };
  const dayOf = (marker: string) =>
    marker.endsWith("Z") ? localDay(parseInstant(marker)) : marker;
  const reads = new Map<string, string | undefined>();
  const readOf = (query: PlannedQuery, edge: ReadEdge): string | undefined => {
    const key = `${edge} ${query.id}`;
    if (reads.has(key)) return reads.get(key);
    const bounds = boundsOf(query);
    let read: string | undefined;
    if (bounds !== undefined) {
      const start = bounds.kind === "bounded" ? bounds.start : undefined;
      const end = bounds.end;
      if (query.evaluation === undefined) {
        if (edge === "start") {
          read = start === undefined ? undefined : localDay(boundInstant(start, timezone));
        } else {
          read = end === undefined ? undefined : localDay(boundInstant(end, timezone) - 1n);
        }
      } else {
        const from = start === undefined ? undefined : boundInstant(start, timezone);
        const to = end === undefined ? undefined : boundInstant(end, timezone);
        const civil = (marker: string, bound: string) =>
          !marker.endsWith("Z") && !bound.endsWith("Z");
        const after = (marker: string) =>
          start === undefined ||
          from === undefined ||
          (civil(marker, start) ? marker >= start : boundInstant(marker, timezone) >= from);
        const before = (marker: string) =>
          end === undefined ||
          to === undefined ||
          (civil(marker, end) ? marker < end : boundInstant(marker, timezone) < to);
        const markers = snapshots(query);
        const sorted = markers === undefined ? [] : inOrder(markers);
        const picked =
          edge === "end"
            ? sorted[lastWhere(sorted, before)]
            : sorted[lastWhere(sorted, (m) => !after(m)) + 1];
        read = picked !== undefined && after(picked) && before(picked) ? dayOf(picked) : undefined;
      }
    }
    reads.set(key, read);
    return read;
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
