import { blockId, leafBlocks, type Project } from "../spec/index.js";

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
 * dashboard already filters is left out: its filter picks the value. Each id is the column as the
 * first block spells it, with a suffix when a filter of the dashboard already uses that id.
 * None for a project without crossfilter.
 */
export function crossfilterColumns(project: Project, dashboard: string): CrossfilterColumn[] {
  const spec = project.dashboards.get(dashboard)?.spec;
  if (project.crossfilter !== true || spec === undefined) return [];
  const filters = spec.filters ?? [];
  const selected = new Set(
    filters.flatMap((f) => (f.type === "select" ? [f.column.toLowerCase()] : [])),
  );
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
    if (column === undefined || selected.has(column.toLowerCase())) continue;
    const found = columns.get(column.toLowerCase());
    if (found) found.blocks.push(blockId(block, index));
    else columns.set(column.toLowerCase(), { column, blocks: [blockId(block, index)] });
  }
  const taken = new Set(filters.map((f) => f.id));
  return [...columns.values()].map(({ column, blocks }) => {
    let id = column;
    for (let n = 2; taken.has(id); n++) id = `${column}_${n}`;
    taken.add(id);
    return { id, column, blocks };
  });
}
