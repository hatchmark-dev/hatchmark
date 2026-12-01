import { hasColumn } from "./common.js";

/**
 * The sources a heatmap's value names a category column of: none when a metric has that name;
 * otherwise every configured source, lookups aside, that has the x, y and value columns, sorted.
 */
export function heatmapCategorySources(
  block: { x: string; y: string; value: string },
  metrics: { has(name: string): boolean },
  sources: Readonly<Record<string, { type: string }>>,
  columns: ReadonlyMap<string, readonly string[]>,
): string[] {
  if (metrics.has(block.value)) return [];
  return Object.entries(sources)
    .filter(
      ([name, source]) =>
        source.type !== "lookup" &&
        [block.x, block.y, block.value].every((c) => hasColumn(columns.get(name), c) === true),
    )
    .map(([name]) => name)
    .sort();
}
