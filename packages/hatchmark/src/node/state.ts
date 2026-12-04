import path from "node:path";

/**
 * The directory that holds the engine's caches, scratch files and copy key: HATCHMARK_STATE_DIR
 * when set, so a read-only project can still be built, else .hatchmark in the project.
 */
export function stateDir(root: string, env: Readonly<Record<string, string | undefined>>): string {
  const dir = env.HATCHMARK_STATE_DIR;
  return dir === undefined || dir === "" ? path.join(root, ".hatchmark") : path.resolve(dir);
}

/** file as a DuckDB glob that matches only itself: DuckDB's file readers expand * ? and [. */
export function literalGlob(file: string): string {
  return file.replace(/[*?[]/g, "[$&]");
}

export function copyPath(root: string, state: string, file: string): string {
  const [head = "", ...rest] = file.split("/");
  return head === ".hatchmark" ? path.join(state, ...rest) : path.join(root, head, ...rest);
}

export function shownPath(root: string, at: string): string {
  const relative = path.relative(root, at);
  return relative === "" || relative.startsWith("..") || path.isAbsolute(relative) ? at : relative;
}
