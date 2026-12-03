import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDataSession } from "../../src/node/index.js";
import type { ProjectConfig } from "../../src/spec/index.js";

const q = (s: string) => `'${s.replaceAll("'", "''")}'`;
const escaped = (file: string) => file.replace(/[*?[]/g, "[$&]");

let base = "";
let saved: string | undefined;

beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), "hatchmark-session-test-"));
  saved = process.env.TMPDIR;
});

afterAll(async () => {
  if (saved === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = saved;
  await rm(base, { recursive: true, force: true });
});

async function duckdbFile(file: string, statements: string[]) {
  const instance = await DuckDBInstance.create(file);
  const connection = await instance.connect();
  for (const sql of statements) await connection.run(sql);
  connection.closeSync();
  instance.closeSync();
}

async function newEntry(dir: string, before: Set<string>): Promise<string> {
  const name = (await readdir(dir)).find((n) => !before.has(n));
  if (name === undefined) throw new Error(`no new folder in ${dir}`);
  return path.join(dir, name);
}

describe("a data session's scratch folder", () => {
  let temp = "";
  let project = "";
  const config = {
    sources: { deals: { type: "duckdb", path: "data/sales.duckdb", table: "crm.deals" } },
  } as unknown as ProjectConfig;

  beforeAll(async () => {
    const root = path.join(base, "scratch");
    temp = path.join(root, "tmp");
    project = path.join(root, "proj");
    await mkdir(temp, { recursive: true });
    await mkdir(path.join(project, "data"), { recursive: true });
    await writeFile(path.join(root, "outside.txt"), "OUTSIDE");
    await writeFile(path.join(project, "secret.env"), "PROJECT_SECRET");
    await writeFile(path.join(temp, "tmp-file.txt"), "TMPFILE");
    await duckdbFile(path.join(project, "data/sales.duckdb"), [
      "CREATE SCHEMA crm",
      "CREATE TABLE crm.deals AS SELECT i AS id FROM range(1, 11) t(i)",
      "CREATE TABLE crm.hidden AS SELECT 'HIDDEN_TABLE' AS v",
    ]);
  });

  async function attempt(
    sql: (own: string, other: string) => string,
    plant?: (own: string) => Promise<void>,
  ): Promise<string> {
    process.env.TMPDIR = temp;
    const first = new Set(await readdir(temp));
    const other = await openDataSession({ root: project, config });
    const otherDir = await newEntry(temp, first);
    const second = new Set(await readdir(temp));
    const session = await openDataSession({ root: project, config });
    const own = await newEntry(temp, second);
    await writeFile(path.join(otherDir, "other-session.txt"), "OTHER_SESSION");
    if (plant) await plant(own);
    try {
      const out = await session.query(sql(own, otherDir), {
        sources: ["deals"],
        missing: new Set(),
        limit: 100,
      });
      return `OK ${JSON.stringify(out.rows)}`;
    } catch (error) {
      return `ERR ${(error as Error).message}`;
    } finally {
      await session.close();
      await other.close();
      expect(existsSync(own)).toBe(false);
      expect(existsSync(otherDir)).toBe(false);
    }
  }

  const refused: [
    string,
    (own: string, other: string) => string,
    ((own: string) => Promise<void>)?,
  ][] = [
    [
      "another session's folder through ..",
      (own, other) =>
        `SELECT * FROM read_text(${q(`${own}/../${path.basename(other)}/other-session.txt`)})`,
    ],
    [
      "the temp folder through ..",
      (own) => `SELECT content FROM read_text(${q(`${own}/../tmp-file.txt`)})`,
    ],
    [
      "a file above the temp folder",
      (own) => `SELECT content FROM read_text(${q(`${own}/../../outside.txt`)})`,
    ],
    [
      "a project file through ..",
      (own) => `SELECT content FROM read_text(${q(`${own}/../../proj/secret.env`)})`,
    ],
    [
      "a glob over every scratch folder",
      () =>
        `SELECT content FROM read_text(${q(`${process.env.TMPDIR}/hatchmark-*/other-session.txt`)})`,
    ],
    ["a project file", () => `SELECT content FROM read_text(${q(`${project}/secret.env`)})`],
    ["a table the source doesn't name", () => `SELECT * FROM "__hm_duckdb_deals".crm.hidden`],
    ["COPY into the folder", (own) => `COPY (SELECT 1 AS v) TO ${q(`${own}/x.csv`)}`],
    [
      "COPY through query()",
      (own) => `SELECT * FROM query(${q(`COPY (SELECT 1 AS v) TO ${q(`${own}/y.csv`)}`)})`,
    ],
    ["ATTACH in the folder", (own) => `ATTACH ${q(`${own}/n.duckdb`)} AS n`],
    [
      "a symlink planted in the folder",
      (own) => `SELECT content FROM read_text(${q(`${own}/link.txt`)})`,
      (own) => symlink(path.join(base, "scratch", "outside.txt"), path.join(own, "link.txt")),
    ],
    [
      "a symlinked folder planted in the folder",
      (own) => `SELECT content FROM read_text(${q(`${own}/ldir/outside.txt`)})`,
      (own) => symlink(path.join(base, "scratch"), path.join(own, "ldir")),
    ],
  ];

  it.each(refused)("refuses %s", async (_, sql, plant) => {
    const result = await attempt(sql, plant);
    expect(result).toMatch(/^ERR/);
    expect(result).not.toMatch(/OUTSIDE|SECRET|TMPFILE|OTHER_SESSION|HIDDEN_TABLE/);
  });

  it("reads its source and leaves no folder behind", async () => {
    expect(await attempt(() => "SELECT count(*) FROM deals")).toBe("OK [[10]]");
    expect((await readdir(temp)).filter((n) => n.startsWith("hatchmark-"))).toEqual([]);
  });

  it("removes an abandoned scratch folder when it starts, and keeps a live one", async () => {
    process.env.TMPDIR = temp;
    const stale = path.join(temp, "hatchmark-executor-killed");
    const live = path.join(temp, "hatchmark-executor-running");
    for (const dir of [stale, live]) {
      await mkdir(path.join(dir, "hatchmark-duckdb-x"), { recursive: true });
      await writeFile(path.join(dir, "heartbeat"), "");
    }
    const old = new Date(Date.now() - 11 * 60_000);
    await utimes(path.join(stale, "heartbeat"), old, old);
    const session = await openDataSession({ root: project, config });
    try {
      expect(existsSync(stale)).toBe(false);
      expect(existsSync(live)).toBe(true);
    } finally {
      await session.close();
      await rm(live, { recursive: true, force: true });
    }
  });
});

describe("a data session in folders whose paths hold glob characters", () => {
  let temp = "";
  let project = "";
  const config = {
    sources: {
      deals: { type: "duckdb", path: "data/sales.duckdb", table: "deals" },
      parts: { type: "csv", path: "parts/*.csv" },
      gone: { type: "csv", path: "data/gone.csv" },
    },
  } as unknown as ProjectConfig;

  beforeAll(async () => {
    const root = path.join(base, "glob");
    temp = path.join(root, "t[1]");
    project = path.join(root, "p[1]");
    for (const dir of [
      temp,
      path.join(root, "t1"),
      path.join(project, "data"),
      path.join(project, "parts"),
      path.join(root, "p1", "parts"),
      path.join(root, "p1", "data"),
      path.join(root, "p[[]1]", "data"),
    ]) {
      await mkdir(dir, { recursive: true });
    }
    await writeFile(path.join(project, "secret.env"), "PROJECT_SECRET");
    await writeFile(path.join(root, "p1", "secret.env"), "SIBLING_SECRET");
    await writeFile(path.join(project, "parts", "b.csv"), "v\n1\n");
    await writeFile(path.join(project, "parts", "c.csv"), "v\n2\n");
    await writeFile(path.join(root, "p1", "parts", "a.csv"), "v\n666\n");
    await writeFile(path.join(root, "p1", "data", "gone.csv"), "v\n777\n");
    await writeFile(path.join(root, "p[[]1]", "data", "gone.csv"), "v\n888\n");
    await duckdbFile(path.join(project, "data/sales.duckdb"), [
      "CREATE TABLE deals AS SELECT i AS id FROM range(1, 11) t(i)",
    ]);
  });

  async function attempt(sql: (own: string) => string, sources = ["deals", "parts"]) {
    process.env.TMPDIR = temp;
    const before = new Set(await readdir(temp));
    const session = await openDataSession({ root: project, config });
    const own = await newEntry(temp, before);
    try {
      const out = await session.query(sql(own), { sources, missing: new Set(), limit: 100 });
      return `OK ${JSON.stringify(out.rows)}`;
    } catch (error) {
      return `ERR ${(error as Error).message}`;
    } finally {
      await session.close();
      expect(existsSync(own)).toBe(false);
    }
  }

  it("reads a DuckDB source and refuses a glob source", async () => {
    expect(await attempt(() => "SELECT count(*) FROM deals")).toBe("OK [[10]]");
    expect(await attempt(() => "SELECT string_agg(v::VARCHAR, ',') FROM parts")).toBe(
      'ERR the path "parts/*.csv" contains a glob character (*, ? or [)',
    );
  });

  const reads: [string, (own: string) => string, string[]?][] = [
    [
      "the project's file by its raw path",
      () => `SELECT content FROM read_text(${q(`${project}/secret.env`)})`,
    ],
    [
      "the project's file by its escaped path",
      () => `SELECT content FROM read_text(${q(`${escaped(project)}/secret.env`)})`,
    ],
    [
      "the glob by its raw path",
      () => `SELECT string_agg(v::VARCHAR, ',') FROM read_csv(${q(`${project}/parts/*.csv`)})`,
    ],
    [
      "a missing source by its raw path",
      () => `SELECT string_agg(v::VARCHAR, ',') FROM read_csv(${q(`${project}/data/gone.csv`)})`,
      ["deals", "parts", "gone"],
    ],
    [
      "a missing source by its escaped path",
      () =>
        `SELECT string_agg(v::VARCHAR, ',') FROM read_csv(${q(`${escaped(project)}/data/gone.csv`)})`,
      ["deals", "parts", "gone"],
    ],
    ["a missing source's view", () => "SELECT * FROM gone", ["deals", "parts", "gone"]],
    [
      "a sibling through the escaped folder",
      (own) => `SELECT content FROM read_text(${q(`${escaped(own)}/../../t1`)})`,
    ],
  ];

  it.each(reads)(
    "never reads a sibling the folder matches as a pattern: %s",
    async (_, sql, sources) => {
      expect(await attempt(sql, sources)).not.toMatch(/SECRET|666|777|888/);
    },
  );

  it("leaves no folder behind", () => {
    return readdir(temp).then((names) =>
      expect(names.filter((n) => n.startsWith("hatchmark-"))).toEqual([]),
    );
  });
});
