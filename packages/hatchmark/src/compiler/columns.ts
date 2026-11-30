import type { Filter, Project } from "../spec/index.js";
import type { PlannedQuery } from "./plan.js";
import { planDashboard } from "./planner.js";

/**
 * The columns each source's rows must carry for these queries, by source name: null when a query
 * runs raw SQL, which may read any column.
 */
export function queryColumns(queries: readonly PlannedQuery[]): Record<string, string[] | null> {
  const out = new Map<string, Set<string> | null>();
  const add = (source: string, column: string | undefined) => {
    if (column === undefined) return;
    const set = out.get(source);
    if (set === null) return;
    if (set === undefined) out.set(source, new Set([column]));
    else set.add(column);
  };
  const filters = (source: string, list: readonly Filter[]) => {
    for (const f of list) {
      add(source, f.column);
      if (f.op === "in_table" || f.op === "not_in_table") add(f.table, f.key);
    }
  };
  for (const q of queries) {
    const s = q.source;
    if (!out.has(s)) out.set(s, new Set());
    for (const c of q.measures.flatMap((m) => m.components)) {
      if (c.aggregate === "sql" || c.sql !== undefined) out.set(s, null);
      add(s, c.column);
      filters(s, c.filters);
      for (const set of c.anyOf ?? []) {
        add(s, set.time);
        filters(s, set.filters);
      }
    }
    for (const d of q.dimensions) {
      add(s, d.column);
      if (d.kind === "time") filters(s, d.filters ?? []);
      if (d.kind === "cohort") {
        add(s, d.entity);
        filters(s, d.filters);
      }
    }
    add(s, q.window.column);
    for (const h of q.window.horizons ?? []) add(h.source, h.column);
    for (const p of q.params) {
      if (p.kind === "segment") for (const g of p.segments) filters(s, g.filters);
      else add(s, p.column);
    }
    add(s, q.evaluation?.column);
  }
  return Object.fromEntries(
    [...out]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => [k, v === null ? null : [...v].sort()]),
  );
}

/**
 * The columns every dashboard of the project reads, by source (queryColumns), with the columns its
 * horizons measure and each source's snapshot and freshness columns. Dashboards of the extra
 * projects, which share the project's sources, count too.
 */
export function projectColumns(
  project: Project,
  ...extra: readonly Project[]
): Record<string, string[] | null> {
  const plans = [project, ...extra].flatMap((p) =>
    [...p.dashboards.keys()].flatMap((name) => {
      const { plan } = planDashboard(p, name);
      return plan === undefined ? [] : [plan];
    }),
  );
  const out = queryColumns(plans.flatMap((p) => p.queries));
  const add = (source: string, column: string | undefined) => {
    const set = out[source];
    if (column === undefined || set === null || set === undefined || set.includes(column)) return;
    out[source] = [...set, column].sort();
  };
  for (const h of plans.flatMap((p) => p.horizons)) add(h.source, h.column);
  for (const [name, source] of Object.entries(project.config.spec?.sources ?? {})) {
    if (source.type === "lookup") continue;
    add(name, source.snapshot);
    add(
      name,
      source.freshness !== undefined && "column" in source.freshness
        ? source.freshness.column
        : undefined,
    );
  }
  return out;
}
