import { closestMatch, type Diagnostic, docsCommand } from "../diagnostics/index.js";
import { foldColumn } from "../spec/columns.js";
import { type Filter, leafBlocks, type Project } from "../spec/index.js";
import type { PlannedQuery, QueryPlan } from "./plan.js";
import { planDashboard } from "./planner.js";

/**
 * A source's column names as its reader exposes them, or undefined when they are unknown. A CSV
 * header with a blank, padded or repeated name is unknown unless the host read the source's types,
 * because the reader renames such columns.
 */
function readColumns(project: Project, source: string): string[] | undefined {
  const typed = project.columnTypes.get(source);
  if (typed !== undefined) return typed.map((c) => c.name);
  const names = project.columns.get(source);
  if (names === undefined || project.config.spec?.sources[source]?.type !== "csv") return names;
  const folded = names.map(foldColumn);
  const renamed = names.some(
    (name, i) =>
      name.trim() === "" || name.trim() !== name || folded.indexOf(folded[i] ?? "") !== i,
  );
  return renamed ? undefined : names;
}

/**
 * HM2018 for each by or split column of a planned block that a source the block queries grouped by
 * it does not have, such as one side of a ratio across two sources. Blocks the planner leaves out
 * run no query, so they are not checked.
 */
export function missingAxisColumns(
  project: Project,
  dashboard: string,
  plan: QueryPlan,
): Diagnostic[] {
  const file = project.dashboards.get(dashboard);
  if (file === undefined) return [];
  const leaves = leafBlocks(file.spec?.blocks ?? []);
  const queries = new Map(plan.queries.map((q) => [q.id, q]));
  return plan.blocks.flatMap((planned) => {
    const block = leaves.find((leaf) => leaf.pointer === planned.pointer)?.block;
    if (block === undefined) return [];
    const axes = [
      ...("by" in block && block.by !== undefined
        ? Array.isArray(block.by)
          ? block.by.map((column, k) => ({ pointer: `${planned.pointer}/by/${k}`, column }))
          : [{ pointer: `${planned.pointer}/by`, column: block.by }]
        : []),
      ...("split" in block && block.split !== undefined
        ? [{ pointer: `${planned.pointer}/split`, column: block.split }]
        : []),
    ];
    return axes.flatMap((axis) => {
      const grouped = new Map<string, string[]>();
      for (const id of planned.queryIds) {
        const query = queries.get(id);
        if (
          query === undefined ||
          !query.dimensions.some(
            (d) => d.kind === "column" && foldColumn(d.column) === foldColumn(axis.column),
          )
        )
          continue;
        const metrics = grouped.get(query.source) ?? [];
        for (const m of query.measures) if (!metrics.includes(m.metric)) metrics.push(m.metric);
        grouped.set(query.source, metrics);
      }
      return [...grouped]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .flatMap(([source, metrics]): Diagnostic[] => {
          const columns = readColumns(project, source);
          if (
            columns === undefined ||
            columns.some((c) => foldColumn(c) === foldColumn(axis.column))
          )
            return [];
          const close = closestMatch(axis.column, columns);
          return [
            {
              code: "HM2018",
              severity: "error",
              message: `source "${source}" has no column "${axis.column}", so ${metrics.map((m) => `"${m}"`).join(", ")} cannot be grouped by it`,
              file: file.file,
              pointer: axis.pointer,
              ...file.document.locationOf(axis.pointer),
              expected: columns,
              help: close
                ? `did you mean "${close}"?`
                : `every metric the block shows, each side of a ratio included, is grouped by "${axis.column}"; group by a column every source has, or add it to "${source}"`,
              docs: docsCommand("HM2018"),
            },
          ];
        });
    });
  });
}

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
