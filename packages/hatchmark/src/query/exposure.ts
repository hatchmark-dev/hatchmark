import { type Diagnostic, docsCommand } from "../diagnostics/index.js";
import {
  blockMetricNames,
  type Filter,
  foldColumn,
  hasColumn,
  heatmapCategorySources,
  leafBlocks,
  mapCategory,
  metricSources,
  type Project,
} from "../spec/index.js";
import type { MetricQuery } from "./schema.js";

/** Columns of one source that queries may group and filter by: names folded as column resolution folds them, or every column. */
export type Exposed = ReadonlySet<string> | "all";

const COLUMN_FIELDS = ["by", "split", "facet", "region", "color"] as const;

const names = (value: unknown): string[] =>
  typeof value === "string"
    ? [value]
    : Array.isArray(value)
      ? value.filter((v) => typeof v === "string")
      : [];

/**
 * The columns a project shows, per source: every column a dashboard block groups, splits, facets,
 * maps or colours by (a category map's or heatmap's value column included), every column a dashboard select, a segment or a metric filters on, and the columns
 * query.columns in hatchmark.yaml adds. A query may group and filter only by these, so an agent
 * reaches no column the project's own pages don't already show.
 */
export function exposedColumns(project: Project): Map<string, Exposed> {
  const out = new Map<string, Set<string> | "all">();
  const add = (sources: Iterable<string>, columns: readonly string[]) => {
    for (const source of sources) {
      const set = out.get(source) ?? new Set<string>();
      if (set === "all") continue;
      for (const column of columns) set.add(foldColumn(column));
      out.set(source, set);
    }
  };
  const sourcesOf = (metrics: readonly string[]) =>
    new Set(metrics.flatMap((m) => (project.metrics.has(m) ? [...metricSources(project, m)] : [])));
  for (const [name, file] of project.metrics) {
    const filters = (file.spec as { filters?: Filter[] } | undefined)?.filters ?? [];
    add(
      metricSources(project, name),
      filters.map((f) => f.column),
    );
  }
  for (const file of project.segments.values()) {
    const columns = (file.spec?.filters ?? []).map((f) => f.column);
    for (const [source, known] of project.columns) {
      add(
        [source],
        columns.filter((c) => hasColumn(known, c) === true),
      );
    }
  }
  for (const file of project.dashboards.values()) {
    const every: string[] = [];
    const categories: string[] = [];
    for (const { block: leaf } of leafBlocks(file.spec?.blocks ?? [])) {
      const block = leaf as unknown as Record<string, unknown>;
      const metrics = leaf.type === "text" ? [] : blockMetricNames(leaf);
      every.push(...metrics);
      add(
        sourcesOf(metrics),
        COLUMN_FIELDS.flatMap((f) => names(block[f])),
      );
      const category = mapCategory(project, leaf);
      if (category !== undefined && leaf.type === "map") {
        add([category.source], [leaf.region, category.column]);
        categories.push(category.source);
      }
      if (leaf.type === "heatmap") {
        add(sourcesOf(metrics), [leaf.x, leaf.y]);
        const sources = heatmapCategorySources(
          leaf,
          project.metrics,
          project.config.spec?.sources ?? {},
          project.columns,
        );
        add(sources, [leaf.x, leaf.y, leaf.value]);
        categories.push(...sources);
      }
    }
    const selects = (file.spec?.filters ?? []).flatMap((f) =>
      f.type === "select" ? [f.column] : [],
    );
    add([...sourcesOf(every), ...categories], selects);
  }
  for (const [source, columns] of Object.entries(project.config.spec?.query?.columns ?? {})) {
    if (columns === "all") out.set(source, "all");
    else add([source], columns);
  }
  return out;
}

export function isExposed(exposed: Map<string, Exposed>, source: string, column: string): boolean {
  const set = exposed.get(source);
  return set === "all" || set?.has(foldColumn(column)) === true;
}

/** The columns a source's known columns offer to queries, for a diagnostic's expected list. */
export function exposedOf(
  project: Project,
  exposed: Map<string, Exposed>,
  sources: Iterable<string>,
): string[] {
  const out = new Set<string>();
  for (const source of sources) {
    for (const column of project.columns.get(source) ?? []) {
      if (isExposed(exposed, source, column)) out.add(column);
    }
  }
  return [...out].sort();
}

/**
 * The columns a source offers to queries: its known columns, or for a source whose schema the host
 * couldn't read, the columns the project names for it, since no other column can be checked.
 */
function columnsOf(project: Project, exposed: Map<string, Exposed>, source: string): string[] {
  const known = project.columns.get(source);
  if (known !== undefined) return [...known];
  const set = exposed.get(source);
  return set === undefined || set === "all" ? [] : [...set];
}

function accepts(
  project: Project,
  exposed: Map<string, Exposed>,
  sources: readonly string[],
  column: string,
): boolean {
  return (
    sources.length > 0 &&
    sources.every(
      (s) =>
        isExposed(exposed, s, column) && hasColumn(columnsOf(project, exposed, s), column) === true,
    )
  );
}

/**
 * The known columns that queries of metrics reading these sources may group, filter and sort by:
 * exactly the columns unexposedColumns accepts, which every source has, or names when its schema is
 * unknown, and opens.
 */
export function queryableColumns(
  project: Project,
  sources: Iterable<string>,
  exposed: Map<string, Exposed> = exposedColumns(project),
): string[] {
  const list = [...new Set(sources)].sort();
  const seen = new Map<string, string>();
  for (const source of list) {
    for (const column of columnsOf(project, exposed, source)) {
      if (!seen.has(foldColumn(column))) seen.set(foldColumn(column), column);
    }
  }
  return [...seen.values()].filter((c) => accepts(project, exposed, list, c)).sort();
}

/**
 * The query's by, filter and sort columns that a queried metric's source has but doesn't expose, or
 * that no source of the queried metrics exposes. The message never says whether the column exists.
 */
export function unexposedColumns(
  project: Project,
  query: MetricQuery,
  categorySources: readonly string[] = [],
): Diagnostic[] {
  const exposed = exposedColumns(project);
  const sources = [
    ...new Set([
      ...query.metrics.flatMap((m) => [...metricSources(project, m)]),
      ...categorySources,
    ]),
  ].sort();
  const asking =
    query.block !== undefined
      ? `a question about block "${query.block}"`
      : `queries of ${query.metrics.map((m) => `"${m}"`).join(", ")}`;
  const sortColumn =
    query.sort !== undefined && !query.metrics.includes(query.sort.by) ? [query.sort.by] : [];
  const asked = [
    ...(query.by ?? []).map((c, i) => [c, `/by/${i}`] as const),
    ...(query.filters ?? []).map((f, i) => [f.column, `/filters/${i}/column`] as const),
    ...sortColumn.map((c) => [c, "/sort/by"] as const),
  ];
  const out: Diagnostic[] = [];
  for (const [column, pointer] of asked) {
    if (accepts(project, exposed, sources, column)) continue;
    out.push({
      code: "HM2052",
      severity: "error",
      message: `column "${column}" is not one ${asking} can group or filter by`,
      pointer,
      expected: queryableColumns(project, sources, exposed),
      help: "use a column the project's dashboards, segments or metric filters already show, or add it to query.columns in hatchmark.yaml",
      docs: docsCommand("HM2052"),
    });
  }
  return out;
}
