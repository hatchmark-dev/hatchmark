import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, describe, expect, it, vi } from "vitest";
import { runDashboard } from "../../src/compiler/index.js";
import { createCachedExecutor } from "../../src/node/cache.js";
import { loadSource } from "../../src/node/duckdb.js";
import { createDuckDbExecutor, nodeProjectHost } from "../../src/node/index.js";
import { stagedSources } from "../../src/node/staged.js";
import type { FileSource } from "../../src/spec/config.js";
import { loadProject, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";

vi.setConfig({ testTimeout: 300_000 });

const FULL = process.env.HM_SWEEP === "full";

const piped = vi.hoisted(() => ({ after: undefined as (() => void) | undefined }));

vi.mock("node:stream/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:stream/promises")>();
  const pipeline = (async (...args: unknown[]) => {
    const result = await (actual.pipeline as (...a: unknown[]) => Promise<void>)(...args);
    const to = String((args[args.length - 1] as { path?: unknown }).path);
    const after = piped.after;
    if (after !== undefined && to.endsWith(".db")) {
      piped.after = undefined;
      after();
    }
    return result;
  }) as typeof actual.pipeline;
  return { ...actual, default: { ...actual, pipeline }, pipeline };
});

const roots: string[] = [];
const writers: DatabaseSync[] = [];
afterAll(async () => {
  for (const writer of writers.splice(0)) writer.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "hm-sqlite-live-"));
  roots.push(dir);
  return dir;
}

const REOPENING = `
import { DatabaseSync } from "node:sqlite";
const [file, ms] = process.argv.slice(1);
const sleep = new Int32Array(new SharedArrayBuffer(4));
const end = Date.now() + Number(ms);
for (let i = 1; Date.now() < end; i++) {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = wal");
  db.exec("UPDATE a SET n = " + i);
  db.exec("UPDATE b SET n = " + i);
  db.close();
  Atomics.wait(sleep, 0, 0, 20);
}
`;

const ROLLBACK = `
import { DatabaseSync } from "node:sqlite";
const [file, ms] = process.argv.slice(1);
const sleep = new Int32Array(new SharedArrayBuffer(4));
const db = new DatabaseSync(file, { timeout: 0 });
db.exec("PRAGMA journal_mode = delete");
const end = Date.now() + Number(ms);
for (let i = 1; Date.now() < end; i++) {
  try {
    db.exec("BEGIN IMMEDIATE");
    db.exec("UPDATE a SET n = " + i);
    db.exec("UPDATE b SET n = " + i);
    db.exec("COMMIT");
  } catch {
    if (db.isTransaction) db.exec("ROLLBACK");
    process.stdout.write("busy\\n");
  }
  Atomics.wait(sleep, 0, 0, 20);
}
`;

const PACED_ROLLBACK = `
import { DatabaseSync } from "node:sqlite";
const [file, ms] = process.argv.slice(1);
const sleep = new Int32Array(new SharedArrayBuffer(4));
const db = new DatabaseSync(file, { timeout: 5000 });
db.exec("PRAGMA journal_mode = delete");
const end = Date.now() + Number(ms);
for (let i = 1; Date.now() < end; i++) {
  db.exec("UPDATE a SET n = " + i);
  db.exec("UPDATE b SET n = " + i);
  Atomics.wait(sleep, 0, 0, 30);
}
`;

const WRITER = `
import { DatabaseSync } from "node:sqlite";
const [file, ms, every, pause] = process.argv.slice(1);
const sleep = new Int32Array(new SharedArrayBuffer(4));
const db = new DatabaseSync(file);
db.exec("PRAGMA journal_mode = wal");
db.exec("PRAGMA synchronous = OFF");
const end = Date.now() + Number(ms);
for (let i = 1; Date.now() < end; i++) {
  db.exec("UPDATE a SET n = " + i);
  db.exec("UPDATE b SET n = " + i);
  if (Number(every) > 0 && i % Number(every) === 0) db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  if (Number(pause) > 0) Atomics.wait(sleep, 0, 0, Number(pause));
}
db.close();
`;

const metric = (column: string) => ({
  label: column,
  format: { type: "number" },
  better: "up",
  type: "aggregate",
  table: "state",
  time: "at",
  aggregate: "sum",
  column,
});

describe("SQLite sources read while a writer is live", () => {
  it("never stages a database copied before a WAL restart with the restarted WAL", async () => {
    const root = await scratch();
    const file = path.join(root, "shop.db");
    const writer = new DatabaseSync(file);
    writers.push(writer);
    writer.exec("PRAGMA journal_mode = wal");
    writer.exec("PRAGMA wal_autocheckpoint = 0");
    writer.exec("CREATE TABLE a (n INTEGER)");
    writer.exec("CREATE TABLE b (n INTEGER)");
    writer.exec("INSERT INTO a VALUES (0)");
    writer.exec("INSERT INTO b VALUES (0)");
    writer.exec("CREATE VIEW state AS SELECT (SELECT n FROM a) AS a, (SELECT n FROM b) AS b");
    writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    writer.exec("UPDATE a SET n = 1");
    piped.after = () => {
      writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      writer.exec("UPDATE b SET n = 1");
    };
    const source = { type: "sqlite", path: "shop.db", table: "state" } as unknown as FileSource;
    const staged = stagedSources(path.join(root, "staged"));
    const instance = await DuckDBInstance.create(":memory:");
    const connection = await instance.connect();
    try {
      const copy = await staged.copy(root, source, file);
      expect(piped.after).toBeUndefined();
      const copies = await mkdtemp(path.join(root, "copies-"));
      const loaded = await loadSource(connection, "state", source, copy, { copies });
      const rows = (
        await connection.runAndReadAll(`SELECT a::INTEGER, b::INTEGER FROM ${loaded.relation}`)
      ).getRows();
      expect(rows.map((row) => row.join(",")).join(";")).toBe("1,1");
    } finally {
      connection.closeSync();
      instance.closeSync();
      await staged.close();
    }
  });

  it("never caches a database copied before a WAL restart with the restarted WAL", async () => {
    const { root, file, project, config } = await stateProject(0);
    const writer = new DatabaseSync(file);
    writers.push(writer);
    writer.exec("PRAGMA wal_autocheckpoint = 0");
    writer.exec("UPDATE a SET n = 1");
    piped.after = () => {
      writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      writer.exec("UPDATE b SET n = 1");
    };
    const executor = await createCachedExecutor({
      root,
      config,
      createInner: (at, databases, state, snapshot) =>
        createDuckDbExecutor({
          root: at,
          config,
          ...(databases === undefined ? {} : { databases }),
          state,
          snapshot,
        }),
    });
    try {
      const result = await runDashboard(project, "totals", executor);
      expect(piped.after).toBeUndefined();
      expect(sums(result)).toEqual([1, 1]);
    } finally {
      await executor.close();
    }
  });

  it("builds only committed states while a writer commits about a thousand times a second (HM_SWEEP=full: as fast as it can, truncating the WAL after every commit)", async () => {
    const { root, file, project, config } = await stateProject(FULL ? 60_000 : 10_000);
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", WRITER, file, "300000", FULL ? "1" : "0", FULL ? "0" : "1"],
      { stdio: "ignore" },
    );
    try {
      const { read, torn } = await buildRounds(root, project, config, FULL ? 60 : 12);
      expect(torn).toEqual([]);
      if (!FULL) expect(read).toBe(FULL ? 60 : 12);
    } finally {
      child.kill();
    }
  });

  it("builds while a writer opens, commits and closes the database fifty times a second", async () => {
    const { root, file, project, config } = await stateProject(FULL ? 60_000 : 10_000);
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", REOPENING, file, "300000"],
      {
        stdio: "ignore",
      },
    );
    try {
      const rounds = FULL ? 60 : 8;
      const staged = await buildRounds(root, project, config, rounds);
      const cached = await buildRounds(root, project, config, rounds, true);
      expect([...staged.torn, ...cached.torn]).toEqual([]);
      expect(staged.read + cached.read).toBeGreaterThanOrEqual(Math.floor(rounds * 2 * 0.95));
    } finally {
      child.kill();
    }
  });

  it("never holds off a rollback-journal writer with no busy timeout", async () => {
    const { root, file, project, config } = await stateProject(10_000);
    const setup = new DatabaseSync(file);
    setup.exec("PRAGMA journal_mode = delete");
    setup.close();
    const child = spawn(process.execPath, ["--input-type=module", "-e", ROLLBACK, file, "300000"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    let busy = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      busy += chunk.toString().split("busy").length - 1;
    });
    try {
      const staged = await buildRounds(root, project, config, 4);
      const cached = await buildRounds(root, project, config, 4, true);
      expect([...staged.torn, ...cached.torn]).toEqual([]);
      expect(busy).toBe(0);
    } finally {
      child.kill();
    }
  });

  it("reads committed states while a rollback-journal writer commits about thirty times a second", async () => {
    const { root, file, project, config } = await stateProject(10_000);
    const setup = new DatabaseSync(file);
    setup.exec("PRAGMA journal_mode = delete");
    setup.close();
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", PACED_ROLLBACK, file, "600000"],
      { stdio: "ignore" },
    );
    try {
      const rounds = FULL ? 30 : 6;
      const staged = await buildRounds(root, project, config, rounds);
      const cached = await buildRounds(root, project, config, rounds, true);
      expect([...staged.torn, ...cached.torn]).toEqual([]);
      expect(staged.read + cached.read).toBeGreaterThanOrEqual(Math.ceil(rounds / 3));
      const values = [...staged.values, ...cached.values];
      expect(values).toEqual([...values].sort((x, y) => x - y));
      expect(new Set(values).size).toBe(values.length);
    } finally {
      child.kill();
    }
  });

  it("reads a WAL database at rest in a read-only folder without writing beside it", async () => {
    const { root, file, project, config } = await stateProject(0);
    const data = path.dirname(file);
    await chmod(data, 0o555);
    try {
      const { read, torn } = await buildRounds(root, project, config, 1);
      const cached = await buildRounds(root, project, config, 1, true);
      expect([read, cached.read, ...torn, ...cached.torn]).toEqual([1, 1]);
      expect(await readdir(data)).toEqual(["shop.db"]);
    } finally {
      await chmod(data, 0o755);
    }
  });
});

async function buildRounds(
  root: string,
  project: NonNullable<Awaited<ReturnType<typeof loadProject>>["project"]>,
  config: Parameters<typeof createDuckDbExecutor>[0]["config"],
  rounds: number,
  cached = false,
): Promise<{ read: number; torn: string[]; values: number[] }> {
  const torn: string[] = [];
  const values: number[] = [];
  let read = 0;
  for (let round = 0; round < rounds; round++) {
    const executor = cached
      ? await createCachedExecutor({
          root,
          config,
          createInner: (at, databases, state, snapshot) =>
            createDuckDbExecutor({
              root: at,
              config,
              ...(databases === undefined ? {} : { databases }),
              state,
              snapshot,
            }),
        })
      : await createDuckDbExecutor({ root, config });
    try {
      const found = sums(await runDashboard(project, "totals", executor));
      if (found === undefined) continue;
      const [a, b] = found;
      read++;
      values.push(a);
      if (b > a || a - b > 1) torn.push(`round ${round}: a=${a} b=${b}`);
    } finally {
      await executor.close();
    }
  }
  return { read, torn, values };
}

describe("SQLite sources in one cached build", () => {
  it("never pairs a database fingerprinted for one query with a journal that appears before the next", async () => {
    const { root, file, config } = await stateProject(0);
    const setup = new DatabaseSync(file);
    setup.exec("PRAGMA journal_mode = delete");
    setup.close();
    await writeFile(
      path.join(root, "dashboards", "first.yaml"),
      toYaml({
        title: "First",
        period: { asOf: "2026-11-01", range: "all_time", compare: "none" },
        blocks: [{ type: "kpi", id: "k", metric: "sa" }],
      }),
    );
    const { project } = await loadProject(nodeProjectHost(root, {}));
    if (project === undefined) throw new Error("invalid project");
    const make = () =>
      createCachedExecutor({
        root,
        config,
        createInner: (at, databases, state, snapshot) =>
          createDuckDbExecutor({
            root: at,
            config,
            ...(databases === undefined ? {} : { databases }),
            state,
            snapshot,
          }),
      });
    const warm = await make();
    try {
      await runDashboard(project, "first", warm);
    } finally {
      await warm.close();
    }
    const writer = new DatabaseSync(file);
    writers.push(writer);
    let changed = false;
    const change = () => {
      if (changed) return;
      changed = true;
      writer.exec("UPDATE a SET n = 1; UPDATE b SET n = 1;");
      writer.exec("PRAGMA cache_size = 2");
      writer.exec("BEGIN");
      writer.exec("UPDATE a SET n = 2");
      writer.exec("CREATE TABLE IF NOT EXISTS pad (p TEXT)");
      const insert = writer.prepare("INSERT INTO pad VALUES (?)");
      for (let i = 0; i < 2000; i++) insert.run("y".repeat(300));
    };
    const executor = await make();
    const changing = new Proxy(executor, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver);
        if (typeof value !== "function" || key === "close") return value;
        return async (...args: unknown[]) => {
          const out = await value.apply(target, args);
          change();
          return out;
        };
      },
    });
    try {
      const result = await runDashboard(project, "totals", changing);
      expect(changed).toBe(true);
      expect([
        [0, 0],
        [1, 1],
      ]).toContainEqual(sums(result));
    } finally {
      writer.exec("ROLLBACK");
      await executor.close();
    }
  });
});

async function stateProject(filler: number) {
  const root = await scratch();
  await mkdir(path.join(root, "data"));
  const file = path.join(root, "data", "shop.db");
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = wal");
  db.exec("CREATE TABLE a (n INTEGER)");
  db.exec("CREATE TABLE filler (id INTEGER PRIMARY KEY, pad TEXT)");
  db.exec("CREATE TABLE b (n INTEGER)");
  db.exec("INSERT INTO a VALUES (0)");
  db.exec("INSERT INTO b VALUES (0)");
  db.exec("BEGIN");
  const insert = db.prepare("INSERT INTO filler (pad) VALUES (?)");
  for (let i = 0; i < filler; i++) insert.run("x".repeat(500));
  db.exec("COMMIT");
  db.exec("CREATE TABLE meta (k TEXT, at DATETIME)");
  db.exec("INSERT INTO meta VALUES ('x', '2026-01-01 00:00:00')");
  db.exec("CREATE VIEW state AS SELECT m.k AS k, m.at AS at, a.n AS a, b.n AS b FROM meta m, a, b");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  const files: Record<string, unknown> = {
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Shop",
      timezone: "UTC",
      sources: {
        state: {
          type: "sqlite",
          path: "data/shop.db",
          table: "state",
          freshness: { through: "as_of" },
        },
      },
    },
    "dashboards/totals.yaml": {
      title: "Totals",
      period: { asOf: "2026-11-01", range: "all_time", compare: "none" },
      blocks: [{ type: "table", id: "t", by: ["k"], metrics: ["sa", "sb"] }],
    },
    "metrics/sa.yaml": metric("a"),
    "metrics/sb.yaml": metric("b"),
  };
  for (const [name, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), toYaml(body));
  }
  const { project } = await loadProject(nodeProjectHost(root, {}));
  const config = project?.config.spec;
  if (project === undefined || config === undefined) throw new Error("invalid project");
  return { root, file, project, config };
}

function sums(result: { data?: unknown }): [number, number] | undefined {
  const row = JSON.stringify(
    (result.data as { blocks?: { id: string; rows?: unknown[] }[] } | undefined)?.blocks?.find(
      (b) => b.id === "t",
    )?.rows?.[0],
  );
  const found = /"sa"[^0-9-]*(-?\d+)[\s\S]*?"sb"[^0-9-]*(-?\d+)/.exec(row ?? "");
  return found === null ? undefined : [Number(found[1]), Number(found[2])];
}
