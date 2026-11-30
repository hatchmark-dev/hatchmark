import type { ReadEdge } from "../spec/index.js";
import type { DashboardData, DateSpan, KpiData } from "./dashboard-data.js";
import type { MeasureExpression, PlannedQuery, QueryPlan } from "./plan.js";

const queryIds = (e: MeasureExpression): string[] =>
  e.op === "ref" ? [e.queryId] : [...queryIds(e.numerator), ...queryIds(e.denominator)];

const dayBefore = (day: string): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/**
 * Each point-in-time KPI with the local day its current and previous values are read at (KpiData
 * currentAt and previousAt), so a caption names that day rather than the whole window. A snapshot
 * query reads the source's last snapshot in the window (first for over_time first), chosen before
 * filters; any other query of the metric reads the window's edge. `snapshots` gives a snapshot
 * query's local snapshot days in order, or undefined when they are unknown.
 */
export function withReadDays(
  data: DashboardData,
  plan: QueryPlan,
  edges: ReadonlyMap<string, ReadEdge>,
  snapshots: (query: PlannedQuery) => readonly string[] | undefined,
): DashboardData {
  const queries = new Map(plan.queries.map((q) => [q.id, q]));
  const readAt = (
    expression: MeasureExpression | undefined,
    span: DateSpan | undefined,
    edge: ReadEdge,
  ): string | undefined => {
    if (expression === undefined || span === undefined) return undefined;
    const days = new Set<string>();
    for (const id of queryIds(expression)) {
      const query = queries.get(id);
      if (query === undefined) return undefined;
      if (query.evaluation === undefined) {
        days.add(edge === "end" ? dayBefore(span.end) : span.start);
        continue;
      }
      const inside = (snapshots(query) ?? []).filter((d) => d >= span.start && d < span.end);
      const day = edge === "end" ? inside.at(-1) : inside[0];
      if (day === undefined) return undefined;
      days.add(day);
    }
    return days.size === 1 ? [...days][0] : undefined;
  };
  const blocks = data.blocks.map((block) => {
    if (block.type !== "kpi") return block;
    const edge = edges.get(block.metric);
    const planned = plan.blocks.find((b) => b.blockId === block.id);
    if (edge === undefined || planned === undefined) return block;
    const currentAt = readAt(planned.measures[block.metric], block.current, edge);
    const previousAt = readAt(planned.previous?.[block.metric], block.previous, edge);
    const read: Partial<KpiData> = {
      ...(currentAt === undefined ? {} : { currentAt }),
      ...(previousAt === undefined ? {} : { previousAt }),
    };
    return { ...block, ...read };
  });
  return { ...data, blocks };
}
