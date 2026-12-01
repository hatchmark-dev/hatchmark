import { matchRegion } from "../geo/aliases.js";
import { blockId, hasColumn, leafBlocks, type Project } from "../spec/index.js";

/** A category column a reader can pick a value of in a block, filtering the page's other blocks. */
export interface CrossfilterColumn {
  /** The filter's id: its query parameter in the page URL. */
  id: string;
  column: string;
  /** The blocks that group by the column, in dashboard order: they show the pick, unfiltered. */
  blocks: string[];
}

/**
 * The category columns of a dashboard's blocks a reader can pick a value of: the by column of a
 * category bar, a pie or donut, a bar list and a one-column table, and the region column of a map.
 * Columns match case-insensitively, as DuckDB resolves identifiers. A column a select filter of the
 * dashboard already filters is left out: its filter picks the value, and so is a TIME or TIMESTAMP
 * column, whose blocks show it rounded to the second. A map gets a column of its own beside the
 * other blocks that group by the same column when it folds two or more of the column's values into
 * one region, or its values are unknown (Project.regionValues): a map pick matches every value the
 * map folds into its region, and another block's pick matches only the value it shows. Each id is the column
 * as the first block spells it, with a suffix when a filter or an earlier column already uses it.
 * None for a project without crossfilter.
 */
export function crossfilterColumns(project: Project, dashboard: string): CrossfilterColumn[] {
  const spec = project.dashboards.get(dashboard)?.spec;
  if (project.crossfilter !== true || spec === undefined) return [];
  const filters = spec.filters ?? [];
  const selected = new Set(
    filters.flatMap((f) => (f.type === "select" ? [f.column.toLowerCase()] : [])),
  );
  const clockTime = (column: string) =>
    [...project.columnTypes.values()].some((types) =>
      types.some(
        (c) => c.name.toLowerCase() === column.toLowerCase() && /^TIME/i.test(c.type.trim()),
      ),
    );
  const sources = Object.keys(project.config.spec?.sources ?? {});
  const folds = (geo: Parameters<typeof matchRegion>[0], column: string) =>
    sources.some((source) => {
      if (hasColumn(project.columns.get(source), column) === false) return false;
      const values = project.regionValues?.get(source)?.get(column.toLowerCase());
      if (values === undefined) return true;
      const seen = new Set<string>();
      return values.some((value) => {
        const match = matchRegion(geo, value);
        if (match.kind !== "matched" && match.kind !== "not_drawn") return false;
        if (seen.has(match.id)) return true;
        seen.add(match.id);
        return false;
      });
    });
  const columns = new Map<string, { column: string; blocks: string[] }>();
  for (const { block, index } of leafBlocks(spec.blocks)) {
    const column =
      block.type === "bar"
        ? block.grain === undefined
          ? block.by
          : undefined
        : block.type === "pie" || block.type === "donut" || block.type === "bar_list"
          ? block.by
          : block.type === "table"
            ? block.by.length === 1
              ? block.by[0]
              : undefined
            : block.type === "map"
              ? block.region
              : undefined;
    if (column === undefined || selected.has(column.toLowerCase()) || clockTime(column)) continue;
    const own = block.type === "map" && folds(block.geo, column);
    const key = JSON.stringify([column.toLowerCase(), own ? block.geo : null]);
    const found = columns.get(key) ?? { column, blocks: [] };
    found.blocks.push(blockId(block, index));
    columns.set(key, found);
  }
  const taken = new Set(filters.map((f) => f.id));
  return [...columns.values()].map(({ column, blocks }) => {
    let id = column;
    for (let n = 2; taken.has(id); n++) id = `${column}_${n}`;
    taken.add(id);
    return { id, column, blocks };
  });
}
