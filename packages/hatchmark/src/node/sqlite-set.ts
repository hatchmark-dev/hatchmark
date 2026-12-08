import { spawn } from "node:child_process";
import { type FileHandle, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { insideProject, openInside, SourceRefused } from "./inside.js";
import { operatorEnvironment } from "./network.js";

// The bytes SQLite rewrites when a writer commits in rollback mode (the database header's change
// counter), starts or ends a transaction (the -journal header) or restarts the WAL after a
// checkpoint (the -wal header's salts): https://sqlite.org/fileformat.html. A checkpoint writes
// database pages without changing the database header. Pages it writes while the database is
// copied are replayed from a -wal copied after it whose header did not change, since only a WAL
// restart drops frames; without such a -wal, the database's own times and size are compared too.
const HEADERS: readonly [suffix: string, bytes: number][] = [
  ["", 100],
  ["-wal", 32],
  ["-journal", 28],
];
const BUDGET_MS = 10_000;
const MAX_PAUSE_MS = 250;

/** The companion files of a SQLite database a copy needs: SQLite rebuilds -shm from -wal. */
export const SQLITE_RECOVERED = HEADERS.slice(1).map(([suffix]) => suffix);

export const missingFile = (error: unknown) => (error as { code?: unknown }).code === "ENOENT";

/**
 * Whether `error`, from opening `file`, a -wal or -journal of a SQLite database inside `root`,
 * means a writer created, deleted or replaced it while it was opened, rather than a link leading
 * outside `root`.
 */
export async function companionChanged(
  root: string,
  file: string,
  error: unknown,
): Promise<boolean> {
  if (missingFile(error)) return true;
  if (!(error instanceof SourceRefused) || error.code !== "HM2074") return false;
  return insideProject(root, file).then(
    () => true,
    () => false,
  );
}

const BUSY_TIMEOUT_MS = 2_000;

const HOLDER = `
import { openSync, readSync, closeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
const [file, timeout] = process.argv.slice(1);
const wal = () => {
  const header = Buffer.alloc(20);
  const fd = openSync(file, "r");
  try {
    readSync(fd, header, 0, 20, 0);
  } finally {
    closeSync(fd);
  }
  return header[18] === 2 && header[19] === 2;
};
let db;
try {
  db = new DatabaseSync(file, { readOnly: true, timeout: Number(timeout) });
  if (!wal()) throw new Error("not WAL");
  db.exec("BEGIN");
  db.prepare("SELECT count(*) FROM sqlite_schema").get();
  if (db.prepare("PRAGMA journal_mode").get().journal_mode !== "wal") throw new Error("not WAL");
} catch {
  if (db?.isTransaction) db.exec("ROLLBACK");
  process.stdout.write("failed\\n");
  process.exit(0);
}
process.stdout.write("held\\n");
process.stdin.on("end", () => {
  db.exec("ROLLBACK");
  db.close();
  process.exit(0);
});
process.stdin.resume();
`;

// POSIX record locks belong to a process, and closing any descriptor of a file drops all of that
// process's locks on it, so the read transaction is held by a child process: descriptors this
// process opens and closes on the database, -wal and -shm while copying cannot release it.
function holdRead(target: string): Promise<(() => void) | undefined> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ["--no-warnings", "--input-type=module", "-e", HOLDER, target, String(BUSY_TIMEOUT_MS)],
      { env: operatorEnvironment(process.env), stdio: ["pipe", "pipe", "ignore"] },
    );
    let answer = "";
    let settled = false;
    const settle = (held: boolean) => {
      if (settled) return;
      settled = true;
      child.stdout.removeAllListeners("data");
      resolve(held ? () => child.stdin.end() : undefined);
      if (!held) child.stdin.end();
    };
    child.on("error", () => settle(false));
    child.on("exit", () => settle(false));
    child.stdout.on("data", (chunk: Buffer) => {
      answer += chunk.toString();
      if (answer.includes("\n")) settle(answer.startsWith("held"));
    });
  });
}

/**
 * Holds a read transaction on the SQLite database at `file`, a file inside `root`, so its writers
 * neither restart nor delete its -wal nor commit into the database until the returned release is
 * called; SQLite creates or updates the -wal and -shm beside it as it does for any reader.
 * Undefined when the database is not in WAL mode, where a reader would block its writers, or when
 * SQLite cannot open it read-only there, such as in a read-only folder.
 * Rejects with SourceRefused (HM2074) when the file SQLite opened is not the one inside `root`.
 */
export async function sqliteReadInside(
  root: string,
  file: string,
): Promise<(() => void) | undefined> {
  const { handle, opened } = await openInside(root, file);
  const header = Buffer.alloc(20);
  try {
    await handle.read(header, 0, 20, 0);
  } finally {
    await handle.close();
  }
  if (header[18] !== 2 || header[19] !== 2) return undefined;
  const target = await realpath(file);
  const release = await holdRead(target);
  if (release === undefined) return undefined;
  const now = await stat(target, { bigint: true }).catch(() => undefined);
  const named = await realpath(file).catch(() => undefined);
  if (named !== target || now?.dev !== opened.dev || now?.ino !== opened.ino) {
    release();
    throw new SourceRefused(
      "HM2074",
      `"${path.relative(root, file).split(path.sep).join("/")}" changed while it was read, and the file read is not the one inside the project`,
      "copy the data file into the project, or point the source at a file inside it",
    );
  }
  return release;
}

/**
 * The headers and file identities of a SQLite database and its -wal and -journal, opened by
 * `open` for each suffix (undefined for a file that does not exist), with the database's size and
 * times unless the -wal holds a whole header. Handles that `open` returns are left open.
 */
export async function sqliteHeaders(
  open: (suffix: string) => Promise<FileHandle | undefined>,
): Promise<string> {
  const heads: string[] = [];
  let times: bigint[] = [];
  let walHeader = false;
  for (const [suffix, bytes] of HEADERS) {
    const handle = await open(suffix);
    if (handle === undefined) {
      heads.push("-");
      continue;
    }
    const head = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(head, 0, bytes, 0);
    const { dev, ino, size, mtimeNs, ctimeNs } = await handle.stat({ bigint: true });
    if (suffix === "") times = [size, mtimeNs, ctimeNs];
    if (suffix === "-wal") walHeader = bytesRead === bytes;
    heads.push([head.subarray(0, bytesRead).toString("hex"), dev, ino].join(":"));
  }
  return [...heads, ...(walHeader ? [] : times)].join(" ");
}

/**
 * Copies the database at `file` so the copied files hold one committed state: once under the read
 * transaction `lock` holds, or, when `lock` gives none, by running `copy` until no SQLite header in
 * `headers` changed while it ran, calling `discard` on each copy it drops.
 */
export async function stableSqliteCopy<T>(
  file: string,
  headers: () => Promise<string>,
  copy: () => Promise<T>,
  discard: (copied: T) => Promise<void>,
  lock?: () => Promise<(() => void) | undefined>,
): Promise<T> {
  const release = await lock?.();
  if (release !== undefined) {
    try {
      return await copy();
    } finally {
      release();
    }
  }
  const read = () =>
    headers().catch((error: unknown) => {
      if (missingFile(error)) return undefined;
      throw error;
    });
  const deadline = Date.now() + BUDGET_MS;
  for (let attempt = 0; ; attempt++) {
    const before = await read();
    if (before !== undefined) {
      const copied = await copy();
      if ((await read()) === before) return copied;
      await discard(copied);
    }
    if (Date.now() >= deadline) {
      throw Object.assign(
        new Error(
          `the SQLite database ${file} kept changing while it was copied for ${BUDGET_MS / 1000} seconds, so no copy held one committed state`,
        ),
        {
          code: "HM2015",
          help: "run the command again when the database is quieter: a writer that checkpoints after every transaction, or commits thousands of times a second, can change it during every copy",
        },
      );
    }
    const pause = Math.min(MAX_PAUSE_MS, 5 * 2 ** attempt) * (0.5 + Math.random() / 2);
    await new Promise((resolve) => setTimeout(resolve, pause));
  }
}
