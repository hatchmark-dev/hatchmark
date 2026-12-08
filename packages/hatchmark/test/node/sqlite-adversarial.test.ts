import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DuckDBInstance } from "@duckdb/node-api";
import type { LineData, TableData } from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, describe, expect, it, vi } from "vitest";
import { run as cli } from "../../src/cli/main.js";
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
  const root = await scratch("hm-sqlite-");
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

const contents = async (dir: string) => {
  const { "shop.db-shm": _shm, ...rest } = await digest(dir);
  return rest;
};

const copyDir = async (from: string, to: string) => {
  await mkdir(to, { recursive: true });
  for (const f of await readdir(from)) await copyFile(path.join(from, f), path.join(to, f));
};

describe("sqlite adversarial: numbers equal SQLite's own SQL", () => {
  it("counts distinct 64-bit integers in NUMERIC and DECIMAL columns as SQLite does", async () => {
    const root = await project(
      (file) =>
        exec(file, [
          "CREATE TABLE t (id INTEGER, g TEXT, v NUMERIC, d DECIMAL(18,0), at DATETIME)",
          "INSERT INTO t VALUES (1, 'a', 9007199254740993, 9007199254740993, '2025-01-10 12:00:00'), (2, 'a', 9007199254740992, 9007199254740992, '2025-01-11 12:00:00'), (3, 'a', 1, 1, '2025-01-12 12:00:00')",
        ]),
      { table: "t" },
      {
        nv: metric({ aggregate: "count_distinct", column: "v" }),
        nd: metric({ aggregate: "count_distinct", column: "d" }),
      },
    );
    const [truth] = oracle(
      path.join(root, "data", "shop.db"),
      "SELECT count(DISTINCT v) AS nv, count(DISTINCT d) AS nd FROM t",
    );
    const got = await dashboard(root);
    expect({ errors: got.errors.map((e) => e.message), total: got.total }).toEqual({
      errors: [],
      total: { nv: Number(truth?.nv), nd: Number(truth?.nd) },
    });
  });

  it("buckets DATETIME text with a UTC offset into the month SQLite's strftime gives", async () => {
    const root = await project(
      (file) =>
        exec(file, [
          "CREATE TABLE t (id INTEGER, g TEXT, v INTEGER, at DATETIME)",
          "INSERT INTO t VALUES (1, 'a', 1, '2025-01-31T22:00:00-05:00'), (2, 'a', 1, '2025-01-15 12:00:00'), (3, 'a', 1, '2025-03-31T23:30:00-01:00')",
        ]),
      { table: "t" },
      { n: metric({ aggregate: "count" }) },
    );
    const expected = oracle(
      path.join(root, "data", "shop.db"),
      "SELECT strftime('%Y-%m-01', at) AS month, count(*) AS n FROM t GROUP BY 1 ORDER BY 1",
    );
    const got = await dashboard(root);
    expect(got.errors).toEqual([]);
    expect(got.months).toEqual(
      Object.fromEntries(expected.map((o) => [String(o.month), Number(o.n)])),
    );
  });

  const BASE = [
    "CREATE TABLE base (id INTEGER, g TEXT, name TEXT, a REAL, q INTEGER, at DATETIME)",
    "INSERT INTO base VALUES (1, 'a', 'West', 1.5, 7, '2025-01-10 12:00:00'), (2, 'a', 'west', 2.5, 5, '2025-01-11 12:00:00'), (3, 'a', 'WESTERN', 3.5, 9, '2025-01-12 12:00:00')",
  ];
  for (const [label, view] of [
    ["CAST(a AS INTEGER)", 'SELECT id, g, CAST(a AS INTEGER) AS v, "at" FROM base'],
    ["integer division", 'SELECT id, g, q / 2 AS v, "at" FROM base'],
    ["LIKE", "SELECT id, g, q AS v, \"at\" FROM base WHERE name LIKE 'west%'"],
    ["a column named at", "SELECT id, g, q AS v, at FROM base"],
  ] as const) {
    it("reads a SQLite view using " + label + " as SQLite computes it, or refuses it", async () => {
      const root = await project(
        (file) => exec(file, [...BASE, "CREATE VIEW v AS " + view]),
        { table: "v" },
        { sv: metric({ aggregate: "sum", column: "v" }), n: metric({ aggregate: "count" }) },
      );
      const [truth] = oracle(
        path.join(root, "data", "shop.db"),
        "SELECT sum(v) AS sv, count(*) AS n FROM v",
      );
      const got = await dashboard(root);
      const seen = {
        truth: { sv: Number(truth?.sv), n: Number(truth?.n) },
        got: got.total,
        errors: got.errors.map((e) => String(e.message).slice(0, 200)),
      };
      if (got.errors.length === 0) expect(got.total, JSON.stringify(seen)).toEqual(seen.truth);
      else expect(got.errors.map((e) => e.code)).toContain("HM2015");
    });
  }
});

describe("sqlite adversarial: isolation", () => {
  for (const [label, from] of [
    ["sqlite_scan", (other: string) => "sqlite_scan('" + other + "', 't')"],
    ["read_csv", (other: string) => "read_csv('" + other.replace(/db$/, "csv") + "')"],
  ] as const) {
    it("never reads another file from a SQLite view through " + label, async () => {
      const outside = await scratch("hm-outside-");
      const other = path.join(outside, "secret.db");
      exec(other, [
        "CREATE TABLE t (g TEXT, v INTEGER, at DATETIME)",
        "INSERT INTO t VALUES ('a', 777001, '2025-01-10 12:00:00')",
      ]);
      await writeFile(
        other.replace(/db$/, "csv"),
        ["g,v,at", "a,777001,2025-01-10 12:00:00", ""].join(String.fromCharCode(10)),
      );
      const root = await project(
        (file) =>
          exec(file, [
            "CREATE TABLE t (g TEXT, v INTEGER, at DATETIME)",
            "CREATE VIEW leak AS SELECT * FROM " + from(other),
          ]),
        { table: "leak" },
        { sv: metric({ aggregate: "sum", column: "v" }) },
      );
      const checked = await cliJson(root, ["check"]);
      const built = await cliJson(root, ["build"]);
      const html = await page(root);
      const seen = checked.stdout + built.stdout + html;
      expect(seen).not.toContain("777001");
      expect(seen).not.toContain("777,001");
      expect(built.code, built.stdout).not.toBe(0);
    });
  }
});

describe("sqlite adversarial: the database and its journals are never written", () => {
  async function crashedWal(withShm: boolean) {
    return project(
      async (file) => {
        const live = path.join(await scratch("hm-live-"), "live.db");
        exec(live, [
          "CREATE TABLE t (id INTEGER, g TEXT, v INTEGER, at DATETIME)",
          "INSERT INTO t VALUES (1, 'a', 1, '2025-01-10 12:00:00')",
        ]);
        const writer = new DatabaseSync(live);
        writer.exec("PRAGMA journal_mode = WAL");
        writer.exec("PRAGMA wal_autocheckpoint = 0");
        writer.exec("INSERT INTO t VALUES (2, 'a', 100, '2025-01-11 12:00:00')");
        await copyFile(live, file);
        await copyFile(live + "-wal", file + "-wal");
        if (withShm) await copyFile(live + "-shm", file + "-shm");
        writer.close();
      },
      { table: "t" },
      { sv: metric({ aggregate: "sum", column: "v" }) },
    );
  }

  for (const withShm of [true, false]) {
    it(
      "never writes the database or its -wal reading a crashed WAL database " +
        (withShm ? "with its -shm" : "without its -shm") +
        ", and equals SQLite cached, uncached and cold",
      async () => {
        const root = await crashedWal(withShm);
        const data = path.join(root, "data");
        const before = await contents(data);
        const probe = await scratch("hm-probe-");
        await copyDir(data, probe);
        let truth: string;
        try {
          truth = String(oracle(path.join(probe, "shop.db"), "SELECT sum(v) AS s FROM t")[0]?.s);
        } catch (error) {
          truth = "refused: " + (error as Error).message;
        }
        const runs: Record<string, unknown> = {};
        for (const [name, args] of [
          ["check", ["check"]],
          ["cached", ["build"]],
          ["warm", ["build"]],
          ["uncached", ["build", "--no-cache"]],
        ] as const) {
          const r = await cliJson(root, [...args]);
          runs[name] =
            r.code === 0 ? await kpi(root) : "code " + r.code + " " + r.stdout.slice(0, 300);
          if (JSON.stringify(await contents(data)) !== JSON.stringify(before))
            runs[name + " wrote"] = Object.keys(await contents(data));
        }
        await rm(path.join(root, ".hatchmark"), { recursive: true, force: true });
        const cold = await cliJson(root, ["build"]);
        runs.cold = cold.code === 0 ? await kpi(root) : "code " + cold.code;
        const seen = JSON.stringify({ truth, runs });
        expect(await contents(data), seen).toEqual(before);
        for (const name of ["cached", "warm", "uncached", "cold"]) {
          if (!String(runs[name]).startsWith("code")) expect(runs[name], seen).toBe(truth);
        }
      },
    );
  }

  it("never serves rows a hot -journal says to roll back, cached or not", async () => {
    let torn = "";
    const root = await project(
      async (file) => {
        const live = path.join(await scratch("hm-live-"), "live.db");
        const pad = "x".repeat(400);
        exec(live, [
          "CREATE TABLE t (id INTEGER, g TEXT, v INTEGER, pad TEXT, at DATETIME)",
          "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000) INSERT INTO t SELECT i, 'a', 1, '" +
            pad +
            "', '2025-01-10 12:00:00' FROM n",
        ]);
        const writer = new DatabaseSync(live);
        writer.exec("PRAGMA journal_mode = DELETE");
        writer.exec("PRAGMA cache_size = 2");
        writer.exec("BEGIN");
        writer.exec("UPDATE t SET v = 1000");
        await copyFile(live, file);
        await copyFile(live + "-journal", file + "-journal");
        writer.exec("ROLLBACK");
        writer.close();
        const alone = path.join(await scratch("hm-torn-"), "x.db");
        await copyFile(file, alone);
        torn = String(oracle(alone, "SELECT sum(v) AS s FROM t")[0]?.s);
      },
      { table: "t" },
      { sv: metric({ aggregate: "sum", column: "v" }) },
    );
    const data = path.join(root, "data");
    const before = await digest(data);
    const rolled = await scratch("hm-rolled-");
    await copyDir(data, rolled);
    const writable = new DatabaseSync(path.join(rolled, "shop.db"));
    const committed = String(writable.prepare("SELECT sum(v) AS s FROM t").get()?.s);
    writable.close();
    let readOnly: string;
    const ro = await scratch("hm-ro-");
    await copyDir(data, ro);
    try {
      readOnly = String(oracle(path.join(ro, "shop.db"), "SELECT sum(v) AS s FROM t")[0]?.s);
    } catch (error) {
      readOnly = "refused: " + (error as Error).message;
    }
    const runs: Record<string, unknown> = {};
    for (const [name, args] of [
      ["cached", ["build"]],
      ["uncached", ["build", "--no-cache"]],
    ] as const) {
      const r = await cliJson(root, [...args]);
      runs[name] = r.code === 0 ? await kpi(root) : "code " + r.code + " " + r.stdout.slice(0, 400);
    }
    const seen = JSON.stringify({ committed, torn, readOnly, runs });
    expect(await digest(data), seen).toEqual(before);
    expect(torn, seen).not.toBe(committed);
    for (const name of ["cached", "uncached"]) {
      if (!String(runs[name]).startsWith("code")) expect(runs[name], seen).toBe(committed);
    }
  });
});

describe("sqlite adversarial: DuckDB file follow-ups", () => {
  for (const [label, view, statements] of [
    [
      "needs the sqlite extension",
      "SELECT * FROM sqlite_scan('OTHER', 't')",
      ["INSTALL sqlite", "LOAD sqlite"],
    ],
    [
      "lists duckdb_extensions()",
      "SELECT 1 AS v, 'a' AS g, TIMESTAMP '2025-01-10 12:00:00' AS at, (SELECT count(*) FROM duckdb_extensions()) AS n",
      [],
    ],
  ] as const) {
    it("names a DuckDB view that " + label + " with HM2015, in check and build", async () => {
      const outside = await scratch("hm-outside-");
      const other = path.join(outside, "o.db");
      exec(other, [
        "CREATE TABLE t (g TEXT, v INTEGER, at DATETIME)",
        "INSERT INTO t VALUES ('a', 4242, '2025-01-10 12:00:00')",
      ]);
      const root = await project(
        async (file) => {
          const instance = await DuckDBInstance.create(file);
          const connection = await instance.connect();
          for (const s of statements) await connection.run(s);
          await connection.run("CREATE VIEW v AS " + view.replace("OTHER", other));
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
      expect(checked.code, checked.stdout).not.toBe(0);
      expect(checked.report.diagnostics).toContainEqual(
        expect.objectContaining({ code: "HM2015", pointer: "/sources/s/table" }),
      );
      expect(built.code, built.stdout).not.toBe(0);
      for (const r of [checked, built]) {
        const d = r.report.diagnostics.find((x: { code: string }) => x.code === "HM2015");
        expect(d?.message, r.stdout).toContain('"v"');
        expect(d?.message).not.toMatch(/autoinstall|autoload/i);
        expect(r.stdout).not.toContain("4242");
      }
    });
  }
});

describe("sqlite adversarial: a value that does not fit its type is HM2043", () => {
  for (const [label, decl, value, col] of [
    ["2.5 in an INTEGER column", "INTEGER", "2.5", "v"],
    ["'abc' in a REAL column", "REAL", "'abc'", "v"],
    ["'n/a' in a NUMERIC column", "NUMERIC", "'n/a'", "v"],
    ["'n/a' in a DECIMAL(10,2) column", "DECIMAL(10,2)", "'n/a'", "v"],
    ["'n/a' in the DATETIME time column", "DATETIME", "'n/a'", "at"],
    ["a number in an untyped column", "", "5", "v"],
  ] as const) {
    it("answers " + label + " with HM2043 naming the column, or SQLite's own sum", async () => {
      const vType = col === "v" ? decl : "INTEGER";
      const atType = col === "at" ? decl : "DATETIME";
      const root = await project(
        (file) =>
          exec(file, [
            "CREATE TABLE t (id INTEGER, g TEXT, v " + vType + ", at " + atType + ")",
            "INSERT INTO t VALUES (1, 'a', 1, '2025-01-10 12:00:00')",
            "INSERT INTO t VALUES (2, 'a', " +
              (col === "v" ? value : "2") +
              ", " +
              (col === "at" ? value : "'2025-01-11 12:00:00'") +
              ")",
          ]),
        { table: "t" },
        { sv: metric({ aggregate: "sum", column: "v" }) },
      );
      const [truth] = oracle(path.join(root, "data", "shop.db"), "SELECT sum(v) AS s FROM t");
      const built = await cliJson(root, ["build"]);
      const codes = built.report.diagnostics.filter(
        (d: { severity: string }) => d.severity === "error",
      );
      const seen = JSON.stringify({
        truth: String(truth?.s),
        code: built.code,
        value: await kpi(root),
        errors: codes.map((d: { code: string; message: string }) => [
          d.code,
          d.message.slice(0, 220),
        ]),
      });
      if (built.code === 0) expect(await kpi(root), seen).toBe(String(truth?.s));
      else {
        expect(
          codes.map((d: { code: string }) => d.code),
          seen,
        ).toEqual(["HM2043"]);
        expect(codes[0].message, seen).toContain('"' + col + '"');
      }
    });
  }
});

describe("sqlite adversarial: DuckDB duckdb_extensions() view as the PR writes it", () => {
  it("names it with HM2015 in check", async () => {
    const root = await project(
      async (file) => {
        const instance = await DuckDBInstance.create(file);
        const connection = await instance.connect();
        await connection.run(
          "CREATE VIEW v AS SELECT 1 AS v, 'a' AS g, TIMESTAMP '2025-01-10 12:00:00' AS at FROM duckdb_extensions() LIMIT 1",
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
    expect(checked.report.diagnostics).toContainEqual(
      expect.objectContaining({ code: "HM2015", pointer: "/sources/s/table" }),
    );
  });
});

describe("sqlite adversarial: storage classes and affinity, column by column", () => {
  for (const [label, decl, values] of [
    [
      "integers past 2^53 in a NUMERIC column",
      "NUMERIC",
      ["9007199254740993", "-9007199254740992"],
    ],
    [
      "integers past 2^53 in a DECIMAL(20,0) column",
      "DECIMAL(20,0)",
      ["9007199254740993", "-9007199254740992"],
    ],
    [
      "integers past 2^53 and cents in a DECIMAL(18,2) column",
      "DECIMAL(18,2)",
      ["9007199254740993", "-9007199254740992", "0.25"],
    ],
    ["integers in an untyped column", "", ["10", "5"]],
    ["integers and floats in a MONEY column", "MONEY", ["10", "5.5"]],
    ["digits in a VARCHAR(10) column", "VARCHAR(10)", ["10", "5"]],
    ["flags in a BOOLEAN column", "BOOLEAN", ["1", "0", "1"]],
    ["a blob in a REAL column", "REAL", ["10", "x'00'"]],
    ["'1,5' in a REAL column", "REAL", ["10", "'1,5'"]],
    ["integers in a BIGINT UNSIGNED column", "BIGINT UNSIGNED", ["10", "5"]],
    [
      "the int64 extremes in an INT8 column",
      "INT8",
      ["9223372036854775807", "-9223372036854775807"],
    ],
  ] as const) {
    it("answers " + label + " with SQLite's own sum, or HM2043 naming the column", async () => {
      const root = await project(
        (file) =>
          exec(file, [
            "CREATE TABLE t (g TEXT, v " + decl + ", at DATETIME)",
            "INSERT INTO t VALUES " +
              values
                .map((v, i) => "('a', " + v + ", '2025-0" + (1 + (i % 2)) + "-05 00:00:00')")
                .join(", "),
          ]),
        { table: "t" },
        { sv: metric({ aggregate: "sum", column: "v" }) },
      );
      const [truth] = oracle(path.join(root, "data", "shop.db"), "SELECT sum(v) AS s FROM t");
      const built = await cliJson(root, ["build"]);
      const codes = built.report.diagnostics.filter(
        (d: { severity: string }) => d.severity === "error",
      );
      const seen = JSON.stringify({
        truth: String(truth?.s),
        code: built.code,
        value: await kpi(root),
        errors: codes,
      });
      if (built.code === 0) expect(await kpi(root), seen).toBe(String(truth?.s));
      else {
        expect(
          codes.map((d: { code: string }) => d.code),
          seen,
        ).toEqual(["HM2043"]);
        expect(codes[0].message, seen).toContain('"v"');
      }
    });
  }

  it("leaves a live WAL database and its -wal untouched through check, explain and data describe", async () => {
    let writer: DatabaseSync | undefined;
    const root = await project(
      (file) => {
        exec(file, [
          "PRAGMA journal_mode = WAL",
          "CREATE TABLE t (g TEXT, v INTEGER, at DATETIME)",
          "INSERT INTO t VALUES ('a', 10, '2025-01-05 00:00:00')",
          "PRAGMA wal_checkpoint(TRUNCATE)",
        ]);
        writer = new DatabaseSync(file);
        writer.exec("PRAGMA wal_autocheckpoint = 0");
        writer.exec("INSERT INTO t VALUES ('a', 5, '2025-01-06 00:00:00')");
      },
      { table: "t" },
      { sv: metric({ aggregate: "sum", column: "v" }) },
    );
    const data = path.join(root, "data");
    const before = await contents(data);
    await cliJson(root, ["check"]);
    await cliJson(root, ["explain", "sv"]);
    await cliJson(root, ["data", "describe", "s"]);
    const after = await contents(data);
    writer?.close();
    expect(Object.keys(before)).toContain("shop.db-wal");
    expect(after).toEqual(before);
  });
});

describe("sqlite adversarial: columns with no stored values", () => {
  for (const [label, statements] of [
    [
      "a view whose filter matches no rows",
      [
        "CREATE TABLE o (g TEXT, price REAL, qty INTEGER, status TEXT, at DATETIME)",
        "INSERT INTO o VALUES ('a', 2.5, 4, 'open', '2025-01-05 00:00:00')",
        "CREATE VIEW t AS SELECT g, price * qty AS v, at FROM o WHERE status = 'paid'",
      ],
    ],
    ["an empty table with an untyped column", ["CREATE TABLE t (g TEXT, v, at DATETIME)"]],
    [
      "an untyped column holding only NULL",
      [
        "CREATE TABLE t (g TEXT, v, at DATETIME)",
        "INSERT INTO t VALUES ('a', NULL, '2025-01-05 00:00:00')",
      ],
    ],
  ] as const) {
    it("checks and builds " + label + " as SQLite sums it", async () => {
      const root = await project(
        (file) => exec(file, [...statements]),
        { table: "t" },
        { sv: metric({ aggregate: "sum", column: "v" }) },
      );
      const [truth] = oracle(path.join(root, "data", "shop.db"), "SELECT sum(v) AS s FROM t");
      expect(truth?.s).toBeNull();
      const checked = await cliJson(root, ["check"]);
      const built = await cliJson(root, ["build"]);
      const errors = [...checked.report.diagnostics, ...built.report.diagnostics].filter(
        (d: { severity: string }) => d.severity === "error",
      );
      expect(errors).toEqual([]);
      expect([checked.code, built.code]).toEqual([0, 0]);
    });
  }

  it("reads a table whose name holds a dot before trying it as schema.table", async () => {
    const root = await project(
      (file) =>
        exec(file, [
          'CREATE TABLE "sales.2025" (g TEXT, v INTEGER, at DATETIME)',
          "INSERT INTO \"sales.2025\" VALUES ('a', 7, '2025-01-05 00:00:00')",
        ]),
      { table: "sales.2025" },
      { sv: metric({ aggregate: "sum", column: "v" }) },
    );
    const built = await cliJson(root, ["build"]);
    expect(built.code, built.stdout).toBe(0);
    expect(await kpi(root)).toBe("7");
  });
});
