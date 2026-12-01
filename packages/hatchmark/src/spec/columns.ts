/** Folds ASCII letters to lowercase, as DuckDB does when it matches identifiers. */
export function foldColumn(name: string): string {
  return name.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

/**
 * Whether two column names refer to the same column. DuckDB resolves identifiers, quoted or not,
 * case-insensitively for ASCII letters only (Region = region, but É is not é), and so does every
 * column comparison in Hatchmark.
 */
export function sameColumn(a: string, b: string): boolean {
  return foldColumn(a) === foldColumn(b);
}

/** Whether known columns include a column (see sameColumn); undefined when they are unknown. */
export function hasColumn(
  columns: readonly string[] | undefined,
  name: string,
): boolean | undefined {
  return columns?.some((column) => sameColumn(column, name));
}
