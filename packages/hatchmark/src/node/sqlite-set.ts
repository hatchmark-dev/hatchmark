import type { FileHandle } from "node:fs/promises";

// The bytes SQLite rewrites when a writer commits in rollback mode (the database header's change
// counter), starts or ends a transaction (the -journal header) or restarts the WAL after a
// checkpoint (the -wal header's salts): https://sqlite.org/fileformat.html
const HEADERS: readonly [suffix: string, bytes: number][] = [
  ["", 100],
  ["-wal", 32],
  ["-journal", 28],
];
const ATTEMPTS = 20;

/** The companion files of a SQLite database a copy needs: SQLite rebuilds -shm from -wal. */
export const SQLITE_RECOVERED = HEADERS.slice(1).map(([suffix]) => suffix);

export const missingFile = (error: unknown) => (error as { code?: unknown }).code === "ENOENT";

/**
 * The headers of a SQLite database and its -wal and -journal, opened by `open` for each suffix
 * (undefined for a file that does not exist). Handles that `open` returns are left open.
 */
export async function sqliteHeaders(
  open: (suffix: string) => Promise<FileHandle | undefined>,
): Promise<string> {
  const heads: string[] = [];
  for (const [suffix, bytes] of HEADERS) {
    const handle = await open(suffix);
    if (handle === undefined) {
      heads.push("-");
      continue;
    }
    const head = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(head, 0, bytes, 0);
    heads.push(head.subarray(0, bytesRead).toString("hex"));
  }
  return heads.join(" ");
}

/**
 * Runs `copy` until no SQLite header in `headers` changed while it ran, so the copied files hold
 * one committed state of the database at `file`, calling `discard` on each copy it drops.
 */
export async function stableSqliteCopy<T>(
  file: string,
  headers: () => Promise<string>,
  copy: () => Promise<T>,
  discard: (copied: T) => Promise<void>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const before = await headers();
    const copied = await copy();
    if ((await headers()) === before) return copied;
    await discard(copied);
    if (attempt === ATTEMPTS) {
      throw new Error(
        `${file} changed every time it was copied; run the command again when its writer is idle`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 10 * attempt));
  }
}
