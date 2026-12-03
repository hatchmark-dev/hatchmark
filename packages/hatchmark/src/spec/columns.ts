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

/** The kind of a DuckDB type a value compares by: text, boolean, time or number. */
export function typeKind(type: string): string {
  const upper = type.toUpperCase();
  if (/^(VARCHAR|TEXT|STRING|CHAR|BPCHAR|UUID|ENUM)/.test(upper)) return "text";
  if (upper === "BOOLEAN" || upper === "BOOL") return "boolean";
  if (upper.startsWith("DATE") || upper.startsWith("TIME")) return "time";
  return "number";
}

/** Whether known columns include a column (see sameColumn); undefined when they are unknown. */
export function hasColumn(
  columns: readonly string[] | undefined,
  name: string,
): boolean | undefined {
  return columns?.some((column) => sameColumn(column, name));
}
