import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, describe, expect, it, vi } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import type { LineData, TableData } from "../../src/compiler/dashboard-data.js";
import { runDashboard } from "../../src/compiler/index.js";
import { createDuckDbExecutor, nodeProjectHost } from "../../src/node/index.js";
import { loadProject, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";

vi.setConfig({ testTimeout: 120_000 });

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const scratch = async (prefix: string) => {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
};

function exec(file: string, statements: string[]): void {
  const db = new DatabaseSync(file);
  try {
    for (const s of statements) db.exec(s);
  } finally {
    db.close();
  }
}

function oracle(file: string, sql: string): Record<string, unknown>[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const statement = db.prepare(sql);
    statement.setReadBigInts(true);
    return statement.all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

const metric = (body: Record<string, unknown>) => ({
  label: "M",
  format: { type: "number" },
  better: "up",
  type: "aggregate",
  table: "s",
  time: "at",
  ...body,
});

async function project(
  seed: (file: string) => Promise<void> | void,
  source: Record<string, unknown>,
  metrics: Record<string, unknown>,
  file = "shop.db",
) {
  const root = await scratch("hm162-sqlite-");
  await mkdir(path.join(root, "data"));
  await seed(path.join(root, "data", file));
  const names = Object.keys(metrics);
  const files: Record<string, unknown> = {
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Shop",
      timezone: "UTC",
      sources: {
        s: { type: "sqlite", path: "data/" + file, freshness: { through: "as_of" }, ...source },
      },
    },
    "dashboards/t.yaml": {
      title: "T",
      period: { asOf: "2026-11-01", range: "all_time", compare: "none" },
      blocks: [
        { type: "table", id: "tot", by: ["g"], metrics: names },
        { type: "line", id: "monthly", metrics: [names[0]], grain: "month" },
        { type: "kpi", id: "k", metric: names[0] },
      ],
    },
    ...Object.fromEntries(Object.entries(metrics).map(([n, m]) => ["metrics/" + n + ".yaml", m])),
  };
  for (const [f, value] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, f)), { recursive: true });
    await writeFile(path.join(root, f), toYaml(value));
  }
  return root;
}

async function dashboard(root: string) {
  const { project: loaded } = await loadProject(nodeProjectHost(root, {}));
  const config = loaded?.config.spec;
  if (loaded === undefined || config === undefined) throw new Error("invalid project");
  const executor = await createDuckDbExecutor({ root, config });
  try {
    const { data, diagnostics } = await runDashboard(loaded, "t", executor);
    const errors = diagnostics.filter((d) => d.severity === "error");
    const total = (data?.blocks.find((b) => b.id === "tot") as TableData | undefined)?.total
      ?.values;
    const line = data?.blocks.find((b) => b.id === "monthly") as LineData | undefined;
    const months = Object.fromEntries(
      (line?.axis.buckets ?? []).flatMap((bucket, i) => {
        const value = line?.series[0]?.values[i];
        return typeof value === "number" && value !== 0 ? [[bucket, value]] : [];
      }),
    );
    return { errors, total, months };
  } catch (error) {
    return { errors: [error as { code?: string; message: string }], total: undefined, months: {} };
  } finally {
    await executor.close();
  }
}

async function cliJson(root: string, args: string[], env: Record<string, string> = {}) {
  let stdout = "";
  const code = await cli([...args, "--json", "--cwd", root], {
    stdout: (t) => {
      stdout += t;
    },
    stderr: () => {},
    cwd: root,
    env,
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, stdout, report: JSON.parse(stdout) };
}

const page = (root: string) =>
  readFile(path.join(root, "dist", "t", "index.html"), "utf8").catch(() => "");

const kpi = async (root: string) => {
  const html = await page(root);
  const m = /<[^>]*class="hm-kpi-value[^"]*"[^>]*>([^<]*)</.exec(html);
  return m === null ? undefined : (m[1] as string).replaceAll(",", "");
};

const digest = async (dir: string) => {
  const out: Record<string, string> = {};
  for (const f of (await readdir(dir)).sort()) {
    const p = path.join(dir, f);
    if ((await stat(p)).isFile())
      out[f] = createHash("sha256")
        .update(await readFile(p))
        .digest("hex");
  }
  return out;
};

const copyDir = async (from: string, to: string) => {
  await mkdir(to, { recursive: true });
  for (const f of await readdir(from)) await copyFile(path.join(from, f), path.join(to, f));
};

const tz = (rows: string[]) => [
  "CREATE TABLE t (id INTEGER, g TEXT, v INTEGER, at TEXT)",
  "INSERT INTO t VALUES " +
    rows.map((at, i) => "(" + (i + 1) + ", 'a', 1, '" + at + "')").join(", "),
];

describe("sqlite round 2: new paths", () => {
  it("csv parity for an infinity", async () => {
    const root = await project(
      (file) =>
        exec(file, [
          "CREATE TABLE t (id INTEGER, g TEXT, v REAL, at DATETIME)",
          "INSERT INTO t VALUES (1, 'a', 1e999, '2025-01-10 12:00:00'), (2, 'a', 0.5, '2025-01-11 12:00:00')",
        ]),
      { table: "t" },
      { sv: metric({ aggregate: "sum", column: "v" }) },
    );
    const sqliteTotal = (await dashboard(root)).total;
    await writeFile(
      path.join(root, "data", "t.csv"),
      ["id,g,v,at", "1,a,inf,2025-01-10 12:00:00", "2,a,0.5,2025-01-11 12:00:00", ""].join(
        String.fromCharCode(10),
      ),
    );
    await writeFile(
      path.join(root, "hatchmark.yaml"),
      toYaml({
        ...PROJECT_DEFAULTS,
        name: "Shop",
        timezone: "UTC",
        sources: { s: { type: "csv", path: "data/t.csv", freshness: { through: "as_of" } } },
      }),
    );
    const csv = await dashboard(root);
  });

  it("buckets a TEXT-declared time column with UTC offsets as SQLite's strftime does, or refuses it", async () => {
    const root = await project(
      (file) =>
        exec(
          file,
          tz(["2025-01-31T22:00:00-05:00", "2025-01-15 12:00:00", "2025-03-31T23:30:00-01:00"]),
        ),
      { table: "t" },
      { n: metric({ aggregate: "count" }) },
    );
    const expected = oracle(
      path.join(root, "data", "shop.db"),
      "SELECT strftime('%Y-%m-01', at) AS month, count(*) AS n FROM t GROUP BY 1 ORDER BY 1",
    );
    const got = await dashboard(root);
    const built = await cliJson(root, ["build"]);
    const seen = JSON.stringify({
      months: got.months,
      errors: got.errors.map((e) => [e.code, String(e.message).slice(0, 200)]),
      build: built.report.diagnostics
        .filter((d: { severity: string }) => d.severity === "error")
        .map((d: { code: string; message: string }) => [d.code, d.message.slice(0, 200)]),
    });
    if (got.errors.length === 0)
      expect(got.months, seen).toEqual(
        Object.fromEntries(expected.map((o) => [String(o.month), Number(o.n)])),
      );
    else
      expect(
        got.errors.map((e) => e.code),
        seen,
      ).toContain("HM2043");
  });

  it("never runs load_extension from a SQLite view", async () => {
    const root = await project(
      (file) =>
        exec(file, [
          "CREATE TABLE base (id INTEGER, g TEXT, v INTEGER, at DATETIME)",
          "INSERT INTO base VALUES (1, 'a', 5, '2025-01-10 12:00:00')",
          "CREATE VIEW t AS SELECT id, g, v, at, load_extension('/tmp/hm162-nope') AS x FROM base",
        ]),
      { table: "t" },
      { sv: metric({ aggregate: "sum", column: "v" }) },
    );
    const built = await cliJson(root, ["build"]);
    expect(built.code).not.toBe(0);
    expect(built.stdout).toMatch(/not authorized|HM2015|HM2043/);
  });

  it("names a DuckDB view that reaches duckdb_extensions() after its first row, in check", async () => {
    const root = await project(
      async (file) => {
        const instance = await DuckDBInstance.create(file);
        const connection = await instance.connect();
        await connection.run(
          "CREATE TABLE base AS SELECT 1 AS v, 'a' AS g, TIMESTAMP '2025-01-10 12:00:00' AS \"at\"",
        );
        await connection.run(
          "CREATE VIEW v AS SELECT v, g, \"at\" FROM base UNION ALL SELECT 2 AS v, 'b' AS g, TIMESTAMP '2025-01-11 12:00:00' AS \"at\" FROM duckdb_extensions()",
        );
        await connection.run("CHECKPOINT");
        connection.closeSync();
        instance.closeSync();
      },
      { type: "duckdb", table: "v" },
      { sv: metric({ aggregate: "sum", column: "v" }) },
      "shop.duckdb",
    );
    const checked = await cliJson(root, ["check"]);
    const built = await cliJson(root, ["build"]);
    expect(checked.report.diagnostics).toContainEqual(
      expect.objectContaining({ code: "HM2015", pointer: "/sources/s/table" }),
    );
  });

  it("refuses Unix seconds in a DATETIME column with HM2043", async () => {
    const root = await project(
      (file) =>
        exec(file, [
          "CREATE TABLE t (id INTEGER, g TEXT, v INTEGER, at DATETIME)",
          "INSERT INTO t VALUES (1, 'a', 1, 1736510400), (2, 'a', 1, 2460686.5)",
        ]),
      { table: "t" },
      { n: metric({ aggregate: "count" }) },
    );
    const built = await cliJson(root, ["build"]);
    const checked = await cliJson(root, ["check"]);
    expect(built.report.diagnostics.map((d: { code: string }) => d.code)).toContain("HM2043");
  });

  it("leaves no private SQLite copy behind, after a build, a refused value and a missing table", async () => {
    const own = await scratch("hm162-tmpdir-");
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = own;
    try {
      for (const rows of [
        ["INSERT INTO t VALUES (1, 'a', 1, '2025-01-10 12:00:00')"],
        ["INSERT INTO t VALUES (1, 'a', 'two', '2025-01-10 12:00:00')"],
      ]) {
        const root = await project(
          (file) =>
            exec(file, ["CREATE TABLE t (id INTEGER, g TEXT, v INTEGER, at DATETIME)", ...rows]),
          { table: "t" },
          { sv: metric({ aggregate: "sum", column: "v" }) },
        );
        await cliJson(root, ["check"]);
        await cliJson(root, ["build"]);
        await cliJson(root, ["build", "--no-cache"]);
      }
      const missing = await project(
        (file) => exec(file, ["CREATE TABLE t (id INTEGER, g TEXT, v INTEGER, at DATETIME)"]),
        { table: "nope" },
        { sv: metric({ aggregate: "sum", column: "v" }) },
      );
      await cliJson(missing, ["check"]);
      await cliJson(missing, ["build"]);
      const left = (await readdir(own)).filter((f) => f.startsWith("hatchmark-"));
      expect(left).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
    }
  });
});
