import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, describe, expect, it, vi } from "vitest";
import { loadSource } from "../../src/node/duckdb.js";
import { SourceRefused } from "../../src/node/inside.js";
import { companionChanged } from "../../src/node/sqlite-set.js";
import type { FileSource } from "../../src/spec/config.js";

vi.setConfig({ testTimeout: 60_000 });

const copied = vi.hoisted(() => ({ after: undefined as ((from: string) => void) | undefined }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const copyFile: typeof actual.copyFile = async (from, to, mode) => {
    await actual.copyFile(from, to, mode);
    const after = copied.after;
    copied.after = undefined;
    after?.(String(from));
  };
  return { ...actual, default: { ...actual, copyFile }, copyFile };
});

const roots: string[] = [];
const writers: DatabaseSync[] = [];
afterAll(async () => {
  for (const writer of writers.splice(0)) writer.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const FILLER = 2_000;

async function database(journal: "wal" | "delete") {
  const dir = await mkdtemp(path.join(tmpdir(), "hm-sqlite-snapshot-"));
  roots.push(dir);
  const file = path.join(dir, "shop.db");
  const writer = new DatabaseSync(file);
  writers.push(writer);
  writer.exec(`PRAGMA journal_mode = ${journal}`);
  writer.exec("PRAGMA wal_autocheckpoint = 0");
  writer.exec("CREATE TABLE a (n INTEGER)");
  writer.exec("CREATE TABLE b (n INTEGER)");
  writer.exec("CREATE TABLE filler (id INTEGER PRIMARY KEY, pad TEXT)");
  writer.exec("INSERT INTO a VALUES (0)");
  writer.exec("INSERT INTO b VALUES (0)");
  writer.exec(
    "CREATE VIEW state AS SELECT (SELECT n FROM a) AS a, (SELECT n FROM b) AS b, (SELECT count(*) FROM filler) AS filler",
  );
  if (journal === "wal") writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  return { dir, file, writer };
}

async function read(file: string, copies: string): Promise<string> {
  const instance = await DuckDBInstance.create(":memory:");
  const connection = await instance.connect();
  try {
    const source = { type: "sqlite", path: "shop.db", table: "state" } as unknown as FileSource;
    const loaded = await loadSource(connection, "state", source, file, { copies });
    const reader = await connection.runAndReadAll(
      `SELECT a::INTEGER, b::INTEGER, filler::INTEGER FROM ${loaded.relation}`,
    );
    return reader
      .getRows()
      .map((row) => row.join(","))
      .join(";");
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

describe("SQLite snapshot while a writer is live", () => {
  it("never pairs a database copied before a WAL restart with the restarted WAL", async () => {
    const { dir, file, writer } = await database("wal");
    writer.exec("UPDATE a SET n = 1");
    copied.after = (from) => {
      if (from !== file) return;
      writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      writer.exec("UPDATE b SET n = 1");
    };
    expect(await read(file, dir)).toBe("1,1,0");
    expect(copied.after).toBeUndefined();
  });

  it("never reads a database copied mid-transaction without the journal that rolls it back", async () => {
    const { dir, file, writer } = await database("delete");
    writer.exec("PRAGMA cache_size = 2");
    writer.exec("BEGIN");
    writer.exec("UPDATE a SET n = 1");
    writer.exec("UPDATE b SET n = 1");
    const insert = writer.prepare("INSERT INTO filler (pad) VALUES (?)");
    for (let i = 0; i < FILLER; i++) insert.run("x".repeat(200));
    copied.after = (from) => {
      if (from === file) writer.exec("COMMIT");
    };
    expect(await read(file, dir)).toBe(`1,1,${FILLER}`);
    expect(copied.after).toBeUndefined();
  });
});

describe("SQLite companions opened while a writer is live", () => {
  it("counts a -journal replaced while it was opened as a change, and a link leading out of the project as refused", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "hm-companion-"));
    const outside = await mkdtemp(path.join(tmpdir(), "hm-outside-"));
    roots.push(root, outside);
    await writeFile(path.join(root, "shop.db-journal"), "");
    await writeFile(path.join(outside, "other.db-journal"), "");
    await symlink(path.join(outside, "other.db-journal"), path.join(root, "linked.db-journal"));
    const swapped = new SourceRefused("HM2074", "changed while it was read", "");
    const gone = Object.assign(new Error("gone"), { code: "ENOENT" });
    expect(
      await Promise.all([
        companionChanged(root, path.join(root, "shop.db-journal"), swapped),
        companionChanged(root, path.join(root, "absent.db-journal"), gone),
        companionChanged(root, path.join(root, "linked.db-journal"), swapped),
        companionChanged(root, path.join(root, "shop.db-journal"), new Error("EACCES")),
      ]),
    ).toEqual([true, true, false, false]);
  });
});
