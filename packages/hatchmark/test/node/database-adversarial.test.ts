import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { projectColumns, runDashboard } from "../../src/compiler/index.js";
import { singleStatement } from "../../src/node/database.js";
import {
  createDatabaseStore,
  createDuckDbExecutor,
  nodeProjectHost,
} from "../../src/node/index.js";
import { loadProject, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const PG = process.env.HM_TEST_POSTGRES_URL;
const MY = process.env.HM_TEST_MYSQL_URL;
const lit = (s: string) => "'" + s.replaceAll("'", "''") + "'";
const plain = (v: unknown) =>
  JSON.parse(JSON.stringify(v, (_, x) => (typeof x === "bigint" ? String(x) : x)));
const roots: string[] = [];
afterAll(async () => {
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
});

async function remote(engine: "postgres" | "mysql", url: string, sql: string, read = false) {
  const instance = await DuckDBInstance.create(":memory:");
  const c = await instance.connect();
  await c.run("INSTALL " + engine);
  await c.run("LOAD " + engine);
  if (engine === "mysql") await c.run("SET mysql_session_time_zone = '+00:00'");
  await c.run("ATTACH " + lit(url) + " AS r (TYPE " + engine + ")");
  try {
    if (read)
      return plain(
        (
          await c.runAndReadAll("SELECT * FROM " + engine + "_query('r', " + lit(sql) + ")")
        ).getRows(),
      ) as unknown[][];
    await c.run("CALL " + engine + "_execute('r', " + lit(sql) + ")");
    return [];
  } finally {
    c.closeSync();
    instance.closeSync();
  }
}

async function local(sql: string) {
  const instance = await DuckDBInstance.create(":memory:");
  const c = await instance.connect();
  try {
    return plain((await c.runAndReadAll(sql)).getRows()) as unknown[][];
  } finally {
    c.closeSync();
    instance.closeSync();
  }
}

async function cliRun(root: string, args: string[], env: Record<string, string | undefined>) {
  let out = "";
  const code = await cli([...args, "--cwd", root], {
    stdout: (t) => {
      out += t;
    },
    stderr: (t) => {
      out += t;
    },
    cwd: root,
    env,
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, out };
}

const metric = (b: Record<string, unknown>) => ({
  label: "M",
  format: { type: "number" },
  better: "up",
  ...b,
});
const kpi = (m: string) => ({
  t: {
    title: "T",
    period: { asOf: "2025-02-01", range: "all_time", compare: "none" },
    blocks: [{ type: "kpi", id: "k", metric: m }],
  },
});
const monthly = (m: string) => ({
  t: {
    title: "T",
    period: { asOf: "2025-04-01", range: "all_time", compare: "none" },
    blocks: [{ type: "line", id: "m", metrics: [m], grain: "month" }],
  },
});

async function project(
  sources: Record<string, unknown>,
  metrics: Record<string, unknown>,
  dashboards: Record<string, unknown>,
) {
  const root = await mkdtemp(path.join(tmpdir(), "hm-db-adv-"));
  roots.push(root);
  const files: Record<string, unknown> = {
    "hatchmark.yaml": { ...PROJECT_DEFAULTS, name: "Shop", timezone: "America/New_York", sources },
    ...Object.fromEntries(Object.entries(metrics).map(([n, m]) => ["metrics/" + n + ".yaml", m])),
    ...Object.fromEntries(
      Object.entries(dashboards).map(([n, d]) => ["dashboards/" + n + ".yaml", d]),
    ),
  };
  for (const [f, c] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, f)), { recursive: true });
    await writeFile(path.join(root, f), typeof c === "string" ? c : toYaml(c));
  }
  return root;
}

async function dash(root: string, env: Record<string, string | undefined>) {
  const { project: p } = await loadProject(nodeProjectHost(root, env));
  if (!p?.config.spec) throw new Error("invalid project");
  const databases = createDatabaseStore({ root, env });
  const executor = await createDuckDbExecutor({ root, config: p.config.spec, databases });
  try {
    return (await runDashboard(p, "t", executor)) as any;
  } finally {
    await executor.close();
    await databases.close();
  }
}

describe.skipIf(MY === undefined)("mysql", () => {
  const url = MY as string;
  beforeAll(async () => {
    await remote("mysql", url, "DROP TABLE IF EXISTS adv_ts");
    await remote("mysql", url, "CREATE TABLE adv_ts (id int, at timestamp(6) NULL)");
    await remote(
      "mysql",
      url,
      "INSERT INTO adv_ts VALUES (1, '2025-02-01 02:00:00'), (2, '2025-02-01 03:00:00'), (3, '2025-02-15 12:00:00')",
    );
    await remote("mysql", url, "DROP TABLE IF EXISTS adv_coll");
    await remote(
      "mysql",
      url,
      "CREATE TABLE adv_coll (id int, region varchar(10), customer varchar(10), amount decimal(10,2), at datetime)",
    );
    await remote(
      "mysql",
      url,
      "INSERT INTO adv_coll VALUES (1,'West','c1',10,'2025-01-05'),(2,'west','C1',20,'2025-01-06'),(3,'Wést','c2',30,'2025-01-07'),(4,'East','c3',40,'2025-01-08')",
    );
  });
  afterAll(async () => {
    await remote("mysql", url, "DROP TABLE IF EXISTS adv_ts");
    await remote("mysql", url, "DROP TABLE IF EXISTS adv_coll");
  });

  it("a TIMESTAMP column read through query lands in the same local month as through table, with the source's timezone set", async () => {
    const oracle = await remote(
      "mysql",
      url,
      "SELECT DATE_FORMAT(CONVERT_TZ(at, '+00:00', 'America/New_York'), '%Y-%m') m, COUNT(*) FROM adv_ts GROUP BY m ORDER BY m",
      true,
    );
    expect(oracle).toEqual([
      ["2025-01", "2"],
      ["2025-02", "1"],
    ]);
    const runs: Record<string, any> = {};
    for (const [label, spec] of [
      ["table", { table: "adv_ts", timezone: "America/New_York" }],
      ["query", { query: "SELECT id, at FROM adv_ts", timezone: "America/New_York" }],
      ["query without timezone", { query: "SELECT id, at FROM adv_ts" }],
    ] as const) {
      const root = await project(
        { ts: { type: "mysql", env: "DB", freshness: { through: "as_of" }, ...spec } },
        { n: metric({ type: "aggregate", table: "ts", aggregate: "count", time: "at" }) },
        monthly("n"),
      );
      runs[label] = await dash(root, { DB: url });
    }
    expect(runs.table.data.blocks[0].series[0].values).toEqual([2, 1, 0, 0]);
    expect(runs["query without timezone"].data.blocks[0].series[0].values).toEqual([2, 1, 0, 0]);
    expect(runs.query.data).toBeUndefined();
    expect(runs.query.diagnostics.map((d: { code: string }) => d.code)).toContain("HM2045");
  });

  it("stops on text that MySQL's collation treats as equal, and matches MySQL once the query compares bytes", async () => {
    const collated = await project(
      { s: { type: "mysql", env: "DB", table: "adv_coll", freshness: { through: "as_of" } } },
      {
        cust: metric({
          type: "aggregate",
          table: "s",
          aggregate: "count_distinct",
          column: "customer",
          time: "at",
          filters: [{ column: "region", op: "in", values: ["West"] }],
        }),
      },
      kpi("cust"),
    );
    const stopped = await dash(collated, { DB: url });
    expect(stopped.data).toBeUndefined();
    const hm2046 = stopped.diagnostics.find((d: { code: string }) => d.code === "HM2046");
    expect(hm2046?.message).toContain('"region"');
    expect(hm2046?.message).toContain('"customer"');
    const query =
      "SELECT id, region COLLATE utf8mb4_0900_as_cs AS region, customer COLLATE utf8mb4_0900_as_cs AS customer, amount, at FROM adv_coll";
    const root = await project(
      { s: { type: "mysql", env: "DB", query, freshness: { through: "as_of" } } },
      {
        cust: metric({
          type: "aggregate",
          table: "s",
          aggregate: "count_distinct",
          column: "customer",
          time: "at",
        }),
        west: metric({
          type: "aggregate",
          table: "s",
          aggregate: "sum",
          column: "amount",
          time: "at",
          filters: [{ column: "region", op: "in", values: ["West"] }],
        }),
      },
      {
        t: {
          title: "T",
          period: { asOf: "2025-02-01", range: "all_time", compare: "none" },
          blocks: [
            { type: "kpi", id: "c", metric: "cust" },
            { type: "kpi", id: "w", metric: "west" },
          ],
        },
      },
    );
    const built = await dash(root, { DB: url });
    expect(built.diagnostics.filter((d: { severity: string }) => d.severity === "error")).toEqual(
      [],
    );
    const [[distinct, west]] = (await remote(
      "mysql",
      url,
      "SELECT COUNT(DISTINCT customer), CAST(SUM(CASE WHEN region IN ('West') THEN amount END) AS CHAR) FROM (" +
        query +
        ") AS q",
      true,
    )) as [[string, string]];
    expect({ distinct: built.data.blocks[0].value, west: built.data.blocks[1].value }).toEqual({
      distinct: Number(distinct),
      west: Number(west),
    });
    expect({ distinct: Number(distinct), west: Number(west) }).toEqual({ distinct: 4, west: 10 });
  });
});

describe.skipIf(PG === undefined)("postgres credentials", () => {
  const base = new URL(PG ?? "postgresql://reader@localhost/shop");
  const at = (password: string) =>
    base.protocol + "//" + base.username + ":" + password + "@" + base.host + base.pathname;
  for (const [label, url, needle] of [
    ["an unencoded @ in a URL password", at("hunter2@prodpw"), "prodpw"],
    ["an unencoded / in a URL password", at("sl4sh/rest99"), "sl4sh"],
  ] as const) {
    it("never prints part of " + label, async () => {
      const root = await project(
        {
          s: {
            type: "postgres",
            env: "DB",
            table: "missing_table",
            freshness: { through: "as_of" },
          },
        },
        { n: metric({ type: "aggregate", table: "s", aggregate: "count", time: "at" }) },
        kpi("n"),
      );
      for (const args of [["check"], ["check", "--json"], ["build"], ["explain", "n"]]) {
        const { out } = await cliRun(root, args, { DB: url });
        expect(out, args.join(" ")).not.toContain(needle);
      }
    });
  }
});

describe.skipIf(MY === undefined)("mysql credentials", () => {
  for (const key of ["passwd", "pwd"]) {
    it("never prints a " + key + "= password", async () => {
      const secret = "Wr0ng" + key + "Secret";
      const dsn = (MY as string).replace(/\bpassword=\S+/, key + "=" + secret);
      const root = await project(
        {
          s: { type: "mysql", env: "DB", table: "missing_table", freshness: { through: "as_of" } },
        },
        { n: metric({ type: "aggregate", table: "s", aggregate: "count", time: "at" }) },
        kpi("n"),
      );
      for (const args of [["check"], ["check", "--json"], ["build"], ["explain", "n"]]) {
        const { out } = await cliRun(root, args, { DB: dsn });
        expect(out, args.join(" ")).not.toContain(secret);
      }
      const built = JSON.parse((await cliRun(root, ["build", "--json"], { DB: dsn })).out);
      expect(built.diagnostics.filter((d: { code: string }) => d.code === "HM2041")).toHaveLength(
        1,
      );
    });
  }
});

describe("credentials pasted into env", () => {
  for (const [label, value, needle] of [
    ["MySQL passwd=", "host=db user=reader passwd=Hunter2x database=shop", "Hunter2x"],
    ["pwd=", "host=db user=reader pwd=Hunter3x database=shop", "Hunter3x"],
  ] as const) {
    it("masks " + label + " in source frames", async () => {
      const root = await project({ s: { type: "mysql", env: value, table: "orders" } }, {}, {});
      for (const args of [["check"], ["check", "--json"], ["build"]]) {
        const { out } = await cliRun(root, args, {});
        expect(out, args.join(" ")).not.toContain(needle);
      }
    });
  }
});

describe.skipIf(PG === undefined || MY === undefined)("query sources", () => {
  it("build reads a query that ends in a line comment, as check does", async () => {
    await remote("postgres", PG as string, "DROP TABLE IF EXISTS adv_q");
    await remote("postgres", PG as string, "CREATE TABLE adv_q (id int, at timestamptz)");
    await remote(
      "postgres",
      PG as string,
      "INSERT INTO adv_q VALUES (1, '2025-01-02'), (2, '2025-01-03')",
    );
    const root = await project(
      {
        s: {
          type: "postgres",
          env: "DB",
          query: "SELECT id, at FROM adv_q -- every row",
          freshness: { through: "2025-01-31" },
        },
      },
      { n: metric({ type: "aggregate", table: "s", aggregate: "count", time: "at" }) },
      kpi("n"),
    );
    expect((await cliRun(root, ["check"], { DB: PG })).code).toBe(0);
    const built = await cliRun(root, ["build", "--json", "--out", path.join(root, "dist")], {
      DB: PG,
    });
    await remote("postgres", PG as string, "DROP TABLE IF EXISTS adv_q");
    expect(built.code, built.out).toBe(0);
  });

  it("refuses writes through a query", async () => {
    for (const [engine, url, sql] of [
      ["postgres", PG, "WITH d AS (DELETE FROM adv_rw RETURNING *) SELECT * FROM d"],
      ["mysql", MY, "DELETE FROM adv_rw"],
    ] as const) {
      await remote(engine, url as string, "DROP TABLE IF EXISTS adv_rw");
      await remote(
        engine,
        url as string,
        "CREATE TABLE adv_rw (id int, at " +
          (engine === "postgres" ? "timestamptz" : "datetime") +
          ")",
      );
      await remote(engine, url as string, "INSERT INTO adv_rw VALUES (1, '2025-01-02')");
      const root = await project(
        { s: { type: engine, env: "DB", query: sql, freshness: { through: "2025-01-31" } } },
        { n: metric({ type: "aggregate", table: "s", aggregate: "count", time: "at" }) },
        kpi("n"),
      );
      const built = await cliRun(root, ["build", "--json", "--out", path.join(root, "dist")], {
        DB: url,
      });
      expect(built.code).not.toBe(0);
      expect(await remote(engine, url as string, "SELECT COUNT(*) FROM adv_rw", true)).toEqual([
        ["1"],
      ]);
      await remote(engine, url as string, "DROP TABLE IF EXISTS adv_rw");
    }
  });
});

const ENGINES = { postgres: PG, mysql: MY } as const;

function withoutPassword(
  engine: "postgres" | "mysql",
  url: string,
): { url: string; password: string } {
  if (engine === "postgres") {
    const parsed = new URL(url);
    const password = decodeURIComponent(parsed.password);
    parsed.password = "";
    return { url: parsed.toString(), password };
  }
  const password = /\bpassword=(\S+)/.exec(url)?.[1] ?? "";
  return { url: url.replace(/\s*\bpassword=\S+/, ""), password };
}

for (const engine of ["postgres", "mysql"] as const) {
  const url = ENGINES[engine];
  describe.skipIf(url === undefined)(engine + " edge cases", () => {
    const base = url as string;
    const table = "adv_edge_" + engine;
    beforeAll(async () => {
      await remote(engine, base, "DROP TABLE IF EXISTS " + table);
      await remote(
        engine,
        base,
        "CREATE TABLE " +
          table +
          " (id int, amount decimal(38,0), at " +
          (engine === "postgres" ? "timestamptz" : "datetime") +
          ")",
      );
      await remote(
        engine,
        base,
        "INSERT INTO " +
          table +
          " VALUES " +
          Array.from(
            { length: 10 },
            (_, i) =>
              "(" +
              i +
              ", 10000000000000000000000000000000000000, '2025-01-0" +
              ((i % 9) + 1) +
              "')",
          ).join(", "),
      );
    });
    afterAll(async () => {
      await remote(engine, base, "DROP TABLE IF EXISTS " + table);
    });

    it("never connects with a password from outside the named variable", async () => {
      const { url: bare, password } = withoutPassword(engine, base);
      const ambient = engine === "postgres" ? "PGPASSWORD" : "MYSQL_PWD";
      const before = process.env[ambient];
      process.env[ambient] = password;
      try {
        const root = await mkdtemp(path.join(tmpdir(), "hm-db-adv-"));
        roots.push(root);
        const store = createDatabaseStore({ root, env: { DB: bare } });
        await expect(
          store.describe("s", { type: engine, env: "DB", table } as never),
        ).rejects.toMatchObject({ code: "HM2041" });
        await store.close();
      } finally {
        if (before === undefined) delete process.env[ambient];
        else process.env[ambient] = before;
      }
    });

    it("describes and queries the source with hatchmark data", async () => {
      const root = await project({ s: { type: engine, env: "DB", table } }, {}, {});
      const described = await cliRun(root, ["data", "describe", "s", "--json"], { DB: base });
      expect(described.code, described.out).toBe(0);
      expect(JSON.parse(described.out)).toMatchObject({
        source: "s",
        type: engine,
        table,
        row_count: 10,
      });
      expect(
        (await cliRun(root, ["data", "describe", "s", "--format", "human"], { DB: base })).out,
      ).toContain("s: " + engine + " " + table + ", 10 rows");
      const queried = await cliRun(
        root,
        ["data", "query", "SELECT count(*) AS n FROM s", "--json"],
        { DB: base },
      );
      expect(queried.code, queried.out).toBe(0);
      expect(queried.out).toContain("10");
      const unset = await cliRun(root, ["data", "describe", "s", "--json"], {});
      expect(unset.code).toBe(3);
      expect(JSON.parse(unset.out).diagnostics.map((d: { code: string }) => d.code)).toEqual([
        "HM2040",
      ]);
      const { password } = withoutPassword(engine, base);
      for (const args of [
        ["data", "describe", "s"],
        ["data", "query", "SELECT * FROM s"],
      ]) {
        const wrong = await cliRun(root, [...args, "--json"], {
          DB:
            engine === "postgres"
              ? base.replace(":" + password + "@", ":Wr0ngDataSecret@")
              : base.replace(/\bpassword=\S+/, "password=Wr0ngDataSecret"),
        });
        expect(wrong.out).not.toContain("Wr0ngDataSecret");
        expect(JSON.parse(wrong.out).diagnostics.map((d: { code: string }) => d.code)).toContain(
          "HM2041",
        );
      }
    });

    it("keeps no query text in the copy", async () => {
      const canary = "canary-" + engine + "-7f3a91";
      const root = await project(
        {
          s: {
            type: engine,
            env: "DB",
            query: "SELECT id, at FROM " + table + " /* " + canary + " */",
            freshness: { through: "as_of" },
          },
        },
        { n: metric({ type: "aggregate", table: "s", aggregate: "count", time: "at" }) },
        kpi("n"),
      );
      const built = await cliRun(root, ["build", "--json", "--out", path.join(root, "dist")], {
        DB: base,
      });
      expect(built.code, built.out).toBe(0);
      const dir = path.join(root, ".hatchmark", "cache", "v1", "s");
      const files = (await readdir(dir)).filter((f) => f.endsWith(".parquet"));
      expect(files).toHaveLength(1);
      const bytes = await readFile(path.join(dir, files[0] as string));
      expect(bytes.toString("latin1")).not.toContain(canary);
      const header = (
        await local(
          "SELECT decode(value) FROM parquet_kv_metadata(" +
            lit(path.join(dir, files[0] as string)) +
            ") WHERE decode(key) = 'hatchmark'",
        )
      )[0]?.[0];
      expect(Buffer.from(String(header), "base64").toString("utf8")).not.toContain(canary);
    });

    it("stops with a targeted error when an exact decimal sum passes 38 digits", async () => {
      const root = await project(
        { s: { type: engine, env: "DB", table, freshness: { through: "as_of" } } },
        {
          total: metric({
            type: "aggregate",
            table: "s",
            aggregate: "sum",
            column: "amount",
            time: "at",
          }),
        },
        kpi("total"),
      );
      const run = await dash(root, { DB: base });
      expect(run.data).toBeUndefined();
      const error = run.diagnostics.find((d: { severity: string }) => d.severity === "error");
      expect(error?.code).toBe("HM2015");
      expect(error?.help).toContain("38 digits");
    });

    it("validates a warm build against the copy it reuses", async () => {
      const warm = "adv_warm_" + engine;
      await remote(engine, base, "DROP TABLE IF EXISTS " + warm);
      await remote(
        engine,
        base,
        "CREATE TABLE " +
          warm +
          " (id int, amount decimal(10,2), at " +
          (engine === "postgres" ? "timestamptz" : "datetime") +
          ")",
      );
      await remote(
        engine,
        base,
        "INSERT INTO " + warm + " VALUES (1, 2.50, '2025-01-02'), (2, 4.25, '2025-01-03')",
      );
      const root = await project(
        {
          s: {
            type: engine,
            env: "DB",
            table: warm,
            max_age: { hours: 1 },
            freshness: { through: "as_of" },
          },
        },
        {
          total: metric({
            type: "aggregate",
            table: "s",
            aggregate: "sum",
            column: "amount",
            time: "at",
          }),
        },
        kpi("total"),
      );
      const out = path.join(root, "dist");
      expect((await cliRun(root, ["build", "--out", out], { DB: base })).code).toBe(0);
      await remote(engine, base, "ALTER TABLE " + warm + " RENAME COLUMN amount TO renamed");
      const renamed = await cliRun(root, ["build", "--json", "--out", out], { DB: base });
      expect(renamed.code, renamed.out).toBe(0);
      const { url: bare } = withoutPassword(engine, base);
      const wrong =
        engine === "postgres"
          ? bare.replace("@", ":wrong-password@")
          : bare + " password=wrong-password";
      const rejected = await cliRun(root, ["build", "--json", "--out", out], { DB: wrong });
      expect(rejected.code, rejected.out).not.toBe(0);
      expect(rejected.out).toContain("HM2041");
      expect(rejected.out).not.toContain("wrong-password");
      await remote(engine, base, "DROP TABLE IF EXISTS " + warm);
    });
  });
}

describe.skipIf(PG === undefined)("postgres edge cases", () => {
  const base = PG as string;
  beforeAll(async () => {
    await remote("postgres", base, "DROP SCHEMA IF EXISTS adv_app CASCADE");
    await remote("postgres", base, "CREATE SCHEMA adv_app");
    await remote(
      "postgres",
      base,
      "CREATE TABLE adv_app.adv_local (id int, small numeric(3,5), at timestamptz)",
    );
    await remote(
      "postgres",
      base,
      "INSERT INTO adv_app.adv_local SELECT i, 0.00123, '2025-01-02' FROM generate_series(1, 10) i",
    );
    await remote("postgres", base, "DROP TABLE IF EXISTS adv_negative");
    await remote(
      "postgres",
      base,
      "CREATE TABLE adv_negative (id int, rounded numeric(5,-2), at timestamptz)",
    );
    await remote("postgres", base, "INSERT INTO adv_negative VALUES (1, 12345, '2025-01-02')");
  });
  afterAll(async () => {
    await remote("postgres", base, "DROP SCHEMA IF EXISTS adv_app CASCADE");
    await remote("postgres", base, "DROP TABLE IF EXISTS adv_negative");
  });

  it("finds an unqualified table on the connection's search path and sums a numeric whose scale passes its precision", async () => {
    const searchPath =
      base + (base.includes("?") ? "&" : "?") + "options=-csearch_path%3Dadv_app,public";
    const root = await project(
      { s: { type: "postgres", env: "DB", table: "adv_local", freshness: { through: "as_of" } } },
      {
        total: metric({
          type: "aggregate",
          table: "s",
          aggregate: "sum",
          column: "small",
          time: "at",
        }),
      },
      kpi("total"),
    );
    const run = await dash(root, { DB: searchPath });
    expect(
      await remote("postgres", base, "SELECT SUM(small)::text FROM adv_app.adv_local", true),
    ).toEqual([["0.01230"]]);
    expect(run.data?.blocks[0].value).toBe(0.0123);
  });

  it("refuses a numeric with a negative scale instead of misreading it", async () => {
    const root = await project(
      {
        s: { type: "postgres", env: "DB", table: "adv_negative", freshness: { through: "as_of" } },
      },
      {
        total: metric({
          type: "aggregate",
          table: "s",
          aggregate: "sum",
          column: "rounded",
          time: "at",
        }),
      },
      kpi("total"),
    );
    const { code, out } = await cliRun(root, ["check", "--json"], { DB: base });
    expect(code).not.toBe(0);
    expect(JSON.parse(out).diagnostics.map((d: { code: string }) => d.code)).toContain("HM2043");
  });

  it("checks a map over an unset database source with a warning only", async () => {
    const root = await project(
      { s: { type: "postgres", env: "DB", table: "adv_negative" } },
      { n: metric({ type: "aggregate", table: "s", aggregate: "count", time: "at" }) },
      {
        t: {
          title: "T",
          period: { asOf: "2025-02-01", range: "all_time", compare: "none" },
          blocks: [{ type: "map", id: "m", geo: "us-states", region: "region", value: "n" }],
        },
      },
    );
    const { code, out } = await cliRun(root, ["check", "--json"], {});
    const report = JSON.parse(out);
    expect(
      report.diagnostics.filter((d: { severity: string }) => d.severity === "error"),
      out,
    ).toEqual([]);
    expect(code).toBe(0);
  });
});

const keywords = (url: string) => {
  const u = new URL(url);
  return `host=${u.hostname} port=${u.port} user=${u.username} password=${decodeURIComponent(u.password)} dbname=${u.pathname.slice(1)}`;
};

describe.skipIf(PG === undefined)("postgres connection identity", () => {
  const url = PG as string;
  const table = "adv_ident";
  beforeAll(async () => {
    await remote("postgres", url, "DROP TABLE IF EXISTS " + table);
    await remote(
      "postgres",
      url,
      "CREATE TABLE " + table + " (id int, amount int, at timestamptz)",
    );
    await remote("postgres", url, "INSERT INTO " + table + " VALUES (1, 11, '2025-01-05')");
  });
  afterAll(async () => {
    await remote("postgres", url, "DROP TABLE IF EXISTS " + table);
  });
  const source = { type: "postgres", env: "DB", table, max_age: { hours: 1 } } as never;

  it("keys a copy by the connection string as written, so a repeated dbname never reuses another target's rows", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "hm-db-adv-"));
    roots.push(root);
    const base = keywords(url);
    const first = createDatabaseStore({ root, env: { DB: base } });
    const warm = await first.copy("s", source);
    await first.close();
    const same = createDatabaseStore({
      root,
      env: { DB: base.replace("dbname=", "dbname=nowhere dbname=") },
    });
    expect((await same.copy("s", source)).file).not.toBe(warm.file);
    await same.close();
    const other = createDatabaseStore({ root, env: { DB: base + " dbname=nowhere" } });
    await expect(other.copy("s", source)).rejects.toMatchObject({ code: "HM2041" });
    await other.close();
  });

  for (const [label, ambient] of [
    ["PGUSER", async () => ({ PGUSER: new URL(url).username })],
    [
      "a service file",
      async () => {
        const dir = await mkdtemp(path.join(tmpdir(), "hm-db-adv-"));
        roots.push(dir);
        const file = path.join(dir, "pg_service.conf");
        await writeFile(file, "[adv]\nuser=" + new URL(url).username + "\n");
        return { PGSERVICEFILE: file, PGSERVICE: "adv" };
      },
    ],
  ] as const) {
    it("never logs in as a role from " + label, async () => {
      const u = new URL(url);
      const dsn = `host=${u.hostname} port=${u.port} password=${decodeURIComponent(u.password)} dbname=${u.pathname.slice(1)} user=hm_no_such_role`;
      const vars = await ambient();
      const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
      Object.assign(process.env, vars);
      try {
        const root = await mkdtemp(path.join(tmpdir(), "hm-db-adv-"));
        roots.push(root);
        const store = createDatabaseStore({
          root,
          env: { DB: dsn.replace(" user=hm_no_such_role", "") },
        });
        await expect(
          store.describe("s", { type: "postgres", env: "DB", table } as never),
        ).rejects.toMatchObject({ code: "HM2041" });
        await store.close();
      } finally {
        for (const [k, v] of Object.entries(before)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    });
  }

  it("refuses a service in the connection string", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "hm-db-adv-"));
    roots.push(root);
    const store = createDatabaseStore({ root, env: { DB: keywords(url) + " service=adv" } });
    await expect(
      store.describe("s", { type: "postgres", env: "DB", table } as never),
    ).rejects.toMatchObject({ code: "HM2041" });
    await store.close();
  });

  it("reads schema and rows from the same copy when the copy expires between them", async () => {
    const split = "adv_split";
    await remote("postgres", url, "DROP TABLE IF EXISTS " + split);
    await remote(
      "postgres",
      url,
      "CREATE TABLE " + split + " (id int, amount int, at timestamptz)",
    );
    await remote("postgres", url, "INSERT INTO " + split + " VALUES (1, 11, '2025-01-05')");
    try {
      const root = await mkdtemp(path.join(tmpdir(), "hm-db-adv-"));
      roots.push(root);
      const t0 = Date.parse("2025-03-01T00:00:00Z");
      const s = { type: "postgres", env: "DB", table: split, max_age: { minutes: 1 } } as never;
      const seed = createDatabaseStore({ root, env: { DB: url }, now: () => new Date(t0) });
      await seed.copy("s", s);
      await seed.close();
      await remote("postgres", url, "ALTER TABLE " + split + " RENAME COLUMN amount TO renamed");
      let clock = t0 + 59_999;
      const store = createDatabaseStore({ root, env: { DB: url }, now: () => new Date(clock) });
      const described = await store.describe("s", s);
      clock = t0 + 60_000;
      const copied = await store.copy("s", s);
      expect(copied.columns).toEqual(described.columns);
      await store.close();
    } finally {
      await remote("postgres", url, "DROP TABLE IF EXISTS " + split);
    }
  });
});

describe.skipIf(MY === undefined)("mysql invariants", () => {
  const url = MY as string;
  const count = { n: metric({ type: "aggregate", table: "s", aggregate: "count", time: "at" }) };
  const build = (root: string, env: Record<string, string>) =>
    cliRun(root, ["build", "--json", "--out", path.join(root, "dist")], env);
  beforeAll(async () => {
    await remote("mysql", url, "DROP TABLE IF EXISTS adv_notes");
    await remote(
      "mysql",
      url,
      "CREATE TABLE adv_notes (id int, note varchar(20), region varchar(10), amount decimal(10,2), at datetime)",
    );
    await remote(
      "mysql",
      url,
      "INSERT INTO adv_notes VALUES (1,'ok','West',10,'2025-01-05'),(2,'OK','West',20,'2025-01-06'),(3,'fine','East',30,'2025-01-07')",
    );
    await remote("mysql", url, "DROP TABLE IF EXISTS adv_lone");
    await remote(
      "mysql",
      url,
      "CREATE TABLE adv_lone (region varchar(20) COLLATE utf8mb4_0900_ai_ci, amount decimal(10,2), at datetime)",
    );
    await remote("mysql", url, "INSERT INTO adv_lone VALUES ('East', 7.02, '2025-01-05')");
    await remote("mysql", url, "DROP TABLE IF EXISTS adv_warm");
    await remote("mysql", url, "CREATE TABLE adv_warm (at timestamp(6) NULL)");
    await remote("mysql", url, "INSERT INTO adv_warm VALUES ('2025-02-01 02:00:00.123456')");
    await remote("mysql", url, "CREATE USER IF NOT EXISTS 'adv_nopw'@'%' IDENTIFIED BY ''");
    await remote("mysql", url, "GRANT SELECT ON *.* TO 'adv_nopw'@'%'");
  });
  afterAll(async () => {
    for (const t of ["adv_notes", "adv_lone", "adv_warm"]) {
      await remote("mysql", url, "DROP TABLE IF EXISTS " + t);
    }
    await remote("mysql", url, "DROP USER IF EXISTS 'adv_nopw'@'%'");
  });

  it("builds when the colliding text column is one no metric uses", async () => {
    const root = await project(
      { s: { type: "mysql", env: "DB", table: "adv_notes", freshness: { through: "2025-01-31" } } },
      {
        rev: metric({
          type: "aggregate",
          table: "s",
          aggregate: "sum",
          column: "amount",
          time: "at",
        }),
      },
      kpi("rev"),
    );
    const built = await build(root, { DB: url });
    expect(built.code, built.out).toBe(0);
  });

  for (const [label, table, filter, oracleWhere] of [
    [
      "in [west] over West rows",
      "adv_notes",
      { column: "region", op: "in", values: ["west"] },
      "region IN ('west')",
    ],
    [
      "eq east over a lone East row",
      "adv_lone",
      { column: "region", op: "eq", value: "east" },
      "region = 'east'",
    ],
  ] as const) {
    it("matches MySQL or stops with HM2046 for a filter " + label, async () => {
      const root = await project(
        { s: { type: "mysql", env: "DB", table, freshness: { through: "2025-01-31" } } },
        {
          w: metric({
            type: "aggregate",
            table: "s",
            aggregate: "sum",
            column: "amount",
            time: "at",
            filters: [filter],
          }),
        },
        kpi("w"),
      );
      const [[oracle]] = (await remote(
        "mysql",
        url,
        "SELECT CAST(COALESCE(SUM(amount), 0) AS CHAR) FROM " + table + " WHERE " + oracleWhere,
        true,
      )) as [[string]];
      expect(Number(oracle)).toBeGreaterThan(0);
      const built = await dash(root, { DB: url });
      const stopped = built.diagnostics.some((d: { code: string }) => d.code === "HM2046");
      expect(
        stopped || built.data?.blocks?.[0]?.value === Number(oracle),
        JSON.stringify(built.diagnostics),
      ).toBe(true);
    });
  }

  it("builds a query that ends in a semicolon and returns text", async () => {
    for (const query of [
      "SELECT id, region, at FROM adv_notes WHERE region = 'East';",
      "SELECT id, region, at FROM adv_notes WHERE region = 'East'; -- east only",
    ]) {
      const root = await project(
        { s: { type: "mysql", env: "DB", query, freshness: { through: "2025-01-31" } } },
        {
          ...count,
          r: metric({
            type: "aggregate",
            table: "s",
            aggregate: "count_distinct",
            column: "region",
            time: "at",
          }),
        },
        {
          t: {
            title: "T",
            period: { asOf: "2025-02-01", range: "all_time", compare: "none" },
            blocks: [
              { type: "kpi", id: "k", metric: "n" },
              { type: "kpi", id: "r", metric: "r" },
            ],
          },
        },
      );
      expect((await cliRun(root, ["check"], { DB: url })).code, query).toBe(0);
      const built = await build(root, { DB: url });
      expect(built.code, built.out).toBe(0);
    }
  });

  for (const form of ["kv", "uri"] as const) {
    it("connects as a user without a password (" + form + ")", async () => {
      const parsed = Object.fromEntries(
        url.split(/\s+/).map((p) => p.split("=") as [string, string]),
      );
      const dsn =
        form === "kv"
          ? "host=" +
            parsed.host +
            " port=" +
            parsed.port +
            " user=adv_nopw database=" +
            parsed.database
          : "mysql://adv_nopw@" + parsed.host + ":" + parsed.port + "/" + parsed.database;
      const root = await project(
        {
          s: {
            type: "mysql",
            env: "DB",
            query: "SELECT id, at FROM adv_notes WHERE region = 'East'",
            freshness: { through: "2025-01-31" },
          },
        },
        count,
        kpi("n"),
      );
      const built = await build(root, { DB: dsn });
      expect(built.code, built.out).toBe(0);
    });
  }

  it("stops with HM2045 on a warm copy once the source gains a timezone", async () => {
    const at = (timezone?: string) => ({
      s: {
        type: "mysql",
        env: "DB",
        query: "SELECT at FROM adv_warm",
        freshness: { through: "as_of" },
        max_age: { hours: 1 },
        ...(timezone ? { timezone } : {}),
      },
    });
    const root = await project(at(), count, monthly("n"));
    const cold = await build(root, { DB: url });
    expect(cold.code, cold.out).toBe(0);
    await writeFile(
      path.join(root, "hatchmark.yaml"),
      toYaml({
        ...PROJECT_DEFAULTS,
        name: "Shop",
        timezone: "America/New_York",
        sources: at("America/New_York"),
      }),
    );
    const warm = await build(root, { DB: url });
    expect(warm.out).toContain("HM2045");
  });
});

const valueOrStop = (built: any) =>
  built.diagnostics.some((d: { code: string }) => d.code === "HM2046")
    ? "HM2046"
    : built.data?.blocks?.[0]?.value;

describe.skipIf(MY === undefined)("mysql text comparisons the copy cannot reproduce", () => {
  const url = MY as string;
  const sum = (filter: Record<string, unknown>) => ({
    x: metric({
      type: "aggregate",
      table: "s",
      aggregate: "sum",
      column: "amount",
      time: "at",
      filters: [filter],
    }),
  });
  beforeAll(async () => {
    const tables: [string, string][] = [
      ["adv_rng", "('C',100,'2025-01-05'),('á',1,'2025-01-06')"],
      ["adv_rng2", "('Z',10,'2025-01-05'),('é',20,'2025-01-06')"],
      ["adv_sel", "('West',10,'2025-01-05'),('west',20,'2025-01-06'),('East',30,'2025-01-07')"],
      ["adv_case", "('East',7.02,'2025-01-05')"],
    ];
    for (const [t, rows] of tables) {
      await remote("mysql", url, "DROP TABLE IF EXISTS " + t);
      await remote(
        "mysql",
        url,
        "CREATE TABLE " +
          t +
          " (region varchar(20) COLLATE utf8mb4_0900_ai_ci, amount decimal(10,2), at datetime)",
      );
      await remote("mysql", url, "INSERT INTO " + t + " VALUES " + rows);
    }
    await remote("mysql", url, "DROP TABLE IF EXISTS adv_keys");
    await remote(
      "mysql",
      url,
      "CREATE TABLE adv_keys (region varchar(10) COLLATE utf8mb4_0900_ai_ci)",
    );
    await remote("mysql", url, "INSERT INTO adv_keys VALUES ('west')");
  });
  afterAll(async () => {
    for (const t of ["adv_rng", "adv_rng2", "adv_sel", "adv_case", "adv_keys"]) {
      await remote("mysql", url, "DROP TABLE IF EXISTS " + t);
    }
  });

  for (const [table, filter, where] of [
    ["adv_rng", { column: "region", op: "gt", value: "b" }, "region > 'b'"],
    ["adv_rng2", { column: "region", op: "gt", value: "m" }, "region > 'm'"],
    [
      "adv_rng2",
      { column: "region", op: "between", from: "a", to: "m" },
      "region BETWEEN 'a' AND 'm'",
    ],
    ["adv_case", { column: "REGION", op: "eq", value: "east" }, "region = 'east'"],
  ] as const) {
    it("stops or matches MySQL for " + JSON.stringify(filter) + " over " + table, async () => {
      const root = await project(
        { s: { type: "mysql", env: "DB", table, freshness: { through: "2025-01-31" } } },
        sum(filter),
        kpi("x"),
      );
      const [[oracle]] = (await remote(
        "mysql",
        url,
        "SELECT CAST(COALESCE(SUM(amount), 0) AS CHAR) FROM " + table + " WHERE " + where,
        true,
      )) as [[string]];
      const result = valueOrStop(await dash(root, { DB: url }));
      expect([Number(oracle), "HM2046"]).toContain(result);
      if (filter.op !== "eq") expect(result).toBe("HM2046");
    });
  }

  it("stops on in_table between two tables of one MySQL database", async () => {
    const root = await project(
      {
        s: { type: "mysql", env: "DB", table: "adv_sel", freshness: { through: "2025-01-31" } },
        keys: { type: "mysql", env: "DB", table: "adv_keys" },
      },
      sum({ column: "region", op: "in_table", table: "keys", key: "region" }),
      kpi("x"),
    );
    const [[oracle]] = (await remote(
      "mysql",
      url,
      "SELECT CAST(SUM(amount) AS CHAR) FROM adv_sel WHERE region IN (SELECT region FROM adv_keys)",
      true,
    )) as [[string]];
    expect(oracle).toBe("30.00");
    expect(valueOrStop(await dash(root, { DB: url }))).toBe("HM2046");
  });

  for (const form of ['password=""', "password=''", "uri"] as const) {
    it("connects with an explicit empty password: " + form, async () => {
      await remote("mysql", url, "CREATE USER IF NOT EXISTS 'adv_nopw2'@'%' IDENTIFIED BY ''");
      await remote("mysql", url, "GRANT SELECT ON *.* TO 'adv_nopw2'@'%'");
      try {
        const p = Object.fromEntries(url.split(/\s+/).map((x) => x.split("=") as [string, string]));
        const dsn =
          form === "uri"
            ? "mysql://adv_nopw2:@" + p.host + ":" + p.port + "/" + p.database
            : "host=" +
              p.host +
              " port=" +
              p.port +
              " user=adv_nopw2 " +
              form +
              " database=" +
              p.database;
        const root = await project(
          {
            s: {
              type: "mysql",
              env: "DB",
              query: "SELECT amount, at FROM adv_sel",
              freshness: { through: "2025-01-31" },
            },
          },
          { n: metric({ type: "aggregate", table: "s", aggregate: "count", time: "at" }) },
          kpi("n"),
        );
        const built = await cliRun(root, ["build", "--json", "--out", path.join(root, "dist")], {
          DB: dsn,
        });
        expect(built.code, built.out).toBe(0);
      } finally {
        await remote("mysql", url, "DROP USER IF EXISTS 'adv_nopw2'@'%'");
      }
    });
  }
});

describe.skipIf(PG === undefined || MY === undefined)("query terminators", () => {
  beforeAll(async () => {
    for (const [engine, url, type] of [
      ["postgres", PG, "timestamptz"],
      ["mysql", MY, "datetime"],
    ] as const) {
      await remote(engine, url as string, "DROP TABLE IF EXISTS adv_term");
      await remote(
        engine,
        url as string,
        "CREATE TABLE adv_term (id int, region varchar(10), at " + type + ")",
      );
      await remote(engine, url as string, "INSERT INTO adv_term VALUES (1, 'West', '2025-01-05')");
    }
  });
  afterAll(async () => {
    await remote("postgres", PG as string, "DROP TABLE IF EXISTS adv_term");
    await remote("mysql", MY as string, "DROP TABLE IF EXISTS adv_term");
  });
  for (const [engine, query] of [
    ["mysql", "SELECT id, region, at FROM adv_term; /* end */"],
    ["mysql", "SELECT id, region, at FROM adv_term; # end"],
    ["mysql", 'SELECT id, region, at FROM adv_term WHERE region <> "it\'s";'],
    ["mysql", "SELECT id, region, at FROM adv_term -- the region's rows\n;"],
    ["postgres", "SELECT id, region, at FROM adv_term; /* end */"],
    ["postgres", "SELECT id, region, at FROM adv_term /* reviewer's note */;"],
    ["postgres", "SELECT id, region, at FROM adv_term -- the region's rows\n;"],
    ["postgres", "SELECT id, region, at FROM adv_term WHERE region <> $q$a;b$q$; -- end"],
  ] as const) {
    it(engine + " builds as it checks: " + JSON.stringify(query), async () => {
      const url = (engine === "postgres" ? PG : MY) as string;
      const root = await project(
        { s: { type: engine, env: "DB", query, freshness: { through: "2025-01-31" } } },
        {
          n: metric({
            type: "aggregate",
            table: "s",
            aggregate: "count",
            time: "at",
            filters: [{ column: "region", op: "eq", value: "West" }],
          }),
        },
        kpi("n"),
      );
      const checked = await cliRun(root, ["check"], { DB: url });
      const built = await cliRun(root, ["build", "--json", "--out", path.join(root, "dist")], {
        DB: url,
      });
      expect({ check: checked.code, build: built.code }, built.out).toEqual({ check: 0, build: 0 });
    });
  }
  it("refuses two statements in check and build alike", async () => {
    const root = await project(
      {
        s: {
          type: "postgres",
          env: "DB",
          query: "SELECT id, region, at FROM adv_term; SELECT 1",
          freshness: { through: "2025-01-31" },
        },
      },
      { n: metric({ type: "aggregate", table: "s", aggregate: "count", time: "at" }) },
      kpi("n"),
    );
    const checked = await cliRun(root, ["check", "--json"], { DB: PG as string });
    const built = await cliRun(root, ["build", "--json", "--out", path.join(root, "dist")], {
      DB: PG as string,
    });
    expect(checked.code).not.toBe(0);
    expect(built.code).not.toBe(0);
    for (const out of [checked.out, built.out]) expect(out).toContain("more than one statement");
  });

  it("reports two statements in its own words when the source horizon is measured", async () => {
    const root = await project(
      {
        s: { type: "postgres", env: "DB", query: "SELECT id, region, at FROM adv_term; SELECT 1" },
      },
      { n: metric({ type: "aggregate", table: "s", aggregate: "count", time: "at" }) },
      kpi("n"),
    );
    const built = await cliRun(root, ["build", "--json", "--out", path.join(root, "dist")], {
      DB: PG as string,
    });
    expect(JSON.parse(built.out).diagnostics).toEqual([
      expect.objectContaining({
        code: "HM2015",
        message: 'the query of database source "s" holds more than one statement',
        help: "keep one SELECT in query; a final ';' and comments around it are fine",
      }),
    ]);
  });
});

describe.skipIf(PG === undefined)("postgres URL parameters as libpq decodes them", () => {
  const url = PG as string;
  beforeAll(async () => {
    await remote("postgres", url, "DROP TABLE IF EXISTS adv_uri");
    await remote("postgres", url, "CREATE TABLE adv_uri (id int, at timestamptz)");
    await remote("postgres", url, "INSERT INTO adv_uri VALUES (1, '2025-01-05')");
  });
  afterAll(async () => {
    await remote("postgres", url, "DROP TABLE IF EXISTS adv_uri");
  });
  it("never shares a copy between connection strings written differently, shop+alt and shop%20alt among them", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "hm-db-adv-"));
    roots.push(root);
    const source = {
      type: "postgres",
      env: "DB",
      table: "adv_uri",
      max_age: { hours: 1 },
    } as never;
    const fileOf = async (query: string) => {
      const store = createDatabaseStore({ root, env: { DB: url + query } });
      try {
        return (await store.copy("s", source)).file;
      } finally {
        await store.close();
      }
    };
    const plus = await fileOf("?application_name=shop+alt");
    expect(await fileOf("?application_name=shop%2Balt")).not.toBe(plus);
    expect(await fileOf("?application_name=shop%20alt")).not.toBe(plus);
    const other = createDatabaseStore({ root, env: { DB: url + "?dbname=shop+alt" } });
    await expect(other.copy("s", source)).rejects.toMatchObject({ code: "HM2041" });
    await other.close();
  });
});

describe.skipIf(MY === undefined)("mysql executable comments and in_table keys", () => {
  const url = MY as string;
  beforeAll(async () => {
    await remote("mysql", url, "DROP TABLE IF EXISTS adv_rkeys");
    await remote(
      "mysql",
      url,
      "CREATE TABLE adv_rkeys (region varchar(20) COLLATE utf8mb4_0900_ai_ci)",
    );
    await remote("mysql", url, "INSERT INTO adv_rkeys VALUES ('west')");
  });
  afterAll(async () => {
    await remote("mysql", url, "DROP TABLE IF EXISTS adv_rkeys");
  });
  for (const query of [
    "SELECT 7 AS amount, CAST('2025-01-10' AS DATE) AS at /*!80000 WHERE 1 = 0 */;",
    "SELECT /*+ MAX_EXECUTION_TIME(1000) */ 7 AS amount, CAST('2025-01-10' AS DATE) AS at",
    "SELECT 7 AS amount, CAST('2025-01-10' AS DATE) AS at /*M!100100 WHERE 1 = 0 */",
    "SELECT 7 -- x\r'\n/*!50000 + 1000 */ AS amount, CAST('2025-01-10' AS DATE) AS at -- '",
  ]) {
    it("refuses an executable comment in check and build: " + JSON.stringify(query), async () => {
      const root = await project(
        { s: { type: "mysql", env: "DB", query, freshness: { through: "2025-01-31" } } },
        {
          x: metric({
            type: "aggregate",
            table: "s",
            aggregate: "sum",
            column: "amount",
            time: "at",
          }),
        },
        kpi("x"),
      );
      const checked = await cliRun(root, ["check", "--json"], { DB: url });
      const built = await cliRun(root, ["build", "--json", "--out", path.join(root, "dist")], {
        DB: url,
      });
      for (const run of [checked, built]) {
        expect(run.code).not.toBe(0);
        expect(run.out).toContain("executable comment");
      }
    });
  }
  it("ends a -- comment at a carriage return in SQL Server and PostgreSQL, and only at a newline in MySQL", () => {
    const hidden = "SELECT id, amount -- x\r'\n/*!50000 + 1000 */ AS amount, at FROM t -- '";
    expect(singleStatement("mysql", hidden, false)).toBeNull();
    expect(singleStatement("mysql", hidden, true)).toBeNull();
    const columns = "SELECT 1 AS a -- c\r, 2 AS bb";
    expect(singleStatement("sqlserver", columns)).toBe(columns);
    expect(singleStatement("postgres", columns)).toBe(columns);
    expect(singleStatement("mysql", columns, true)).toBe("SELECT 1 AS a");
    const batch = "SELECT 1 AS a -- x\r; DELETE FROM t";
    expect(singleStatement("sqlserver", batch)).toBeUndefined();
    expect(singleStatement("postgres", batch)).toBeUndefined();
    expect(singleStatement("mysql", batch, true)).toBe("SELECT 1 AS a");
  });
  it("reads a string's end with the session's backslash rule", () => {
    for (const marker of ["/*! + 100 */", "/*M!100100 + 100 */"]) {
      const query = "SELECT 'a\\' AS marker, 7 " + marker + " AS amount";
      expect(singleStatement("mysql", query, false)).toBeNull();
      expect(singleStatement("mysql", query, true)).toBe(query);
    }
  });
  for (const marker of ["it\\'s fine;", "it\\'s /*! + 100 */ fine", "/*M!100100 + 100 */"]) {
    it("builds a query whose string holds " + JSON.stringify(marker), async () => {
      const query =
        "SELECT 7 AS amount, CAST('2025-01-10' AS DATE) AS at, '" + marker + "' AS marker;";
      const root = await project(
        { s: { type: "mysql", env: "DB", query, freshness: { through: "2025-01-31" } } },
        {
          x: metric({
            type: "aggregate",
            table: "s",
            aggregate: "sum",
            column: "amount",
            time: "at",
          }),
        },
        kpi("x"),
      );
      const checked = await cliRun(root, ["check", "--json"], { DB: url });
      expect(checked.code, checked.out).toBe(0);
      const built = await dash(root, { DB: url });
      expect(built.data.blocks[0].value).toBe(7);
    });
  }
  it("stops on in_table whose key is MySQL text, with a CSV source", async () => {
    const root = await project(
      {
        s: { type: "csv", path: "data/s.csv", freshness: { through: "2025-01-31" } },
        keys: { type: "mysql", env: "DB", table: "adv_rkeys" },
      },
      {
        x: metric({
          type: "aggregate",
          table: "s",
          aggregate: "sum",
          column: "amount",
          time: "at",
          filters: [{ column: "region", op: "in_table", table: "keys", key: "region" }],
        }),
      },
      kpi("x"),
    );
    await mkdir(path.join(root, "data"), { recursive: true });
    await writeFile(path.join(root, "data", "s.csv"), "region,amount,at\nWest,30,2025-01-10\n");
    expect(valueOrStop(await dash(root, { DB: url }))).toBe("HM2046");
  });
});

describe.skipIf(PG === undefined)("postgres copy keys and password files", () => {
  const url = PG as string;
  const table = "adv_hmac";
  beforeAll(async () => {
    await remote("postgres", url, "DROP TABLE IF EXISTS " + table);
    await remote("postgres", url, "CREATE TABLE " + table + " (id int, at timestamptz)");
    await remote("postgres", url, "INSERT INTO " + table + " VALUES (1, '2025-01-05')");
  });
  afterAll(async () => {
    await remote("postgres", url, "DROP TABLE IF EXISTS " + table);
  });
  const source = { type: "postgres", env: "DB", table, max_age: { hours: 1 } } as never;
  it("keys copies with a per-project secret that only the owner can read", async () => {
    const files: string[] = [];
    for (const _ of [1, 2]) {
      const root = await mkdtemp(path.join(tmpdir(), "hm-db-adv-"));
      roots.push(root);
      const store = createDatabaseStore({ root, env: { DB: url } });
      files.push(path.basename((await store.copy("s", source)).file));
      await store.close();
      const { stat } = await import("node:fs/promises");
      expect((await stat(path.join(root, ".hatchmark", "copy-key"))).mode & 0o777).toBe(0o600);
    }
    expect(files[0]).not.toBe(files[1]);
  });
  it("never authenticates from ~/.pgpass", async () => {
    const u = new URL(url);
    const home = await mkdtemp(path.join(tmpdir(), "hm-db-adv-"));
    roots.push(home);
    const pass = path.join(home, ".pgpass");
    await writeFile(
      pass,
      [u.hostname, u.port, u.pathname.slice(1), u.username, decodeURIComponent(u.password)].join(
        ":",
      ) + "\n",
      { mode: 0o600 },
    );
    const before = process.env.HOME;
    process.env.HOME = home;
    try {
      const root = await mkdtemp(path.join(tmpdir(), "hm-db-adv-"));
      roots.push(root);
      const store = createDatabaseStore({
        root,
        env: { DB: u.protocol + "//" + u.username + "@" + u.host + u.pathname },
      });
      await expect(
        store.describe("s", { type: "postgres", env: "DB", table } as never),
      ).rejects.toMatchObject({ code: "HM2041" });
      await store.close();
    } finally {
      process.env.HOME = before;
    }
  });
});

describe.skipIf(PG === undefined)("copy key file", () => {
  const url = PG as string;
  const table = "adv_keyfile";
  beforeAll(async () => {
    await remote("postgres", url, "DROP TABLE IF EXISTS " + table);
    await remote("postgres", url, "CREATE TABLE " + table + " (id int, at timestamp)");
    await remote("postgres", url, "INSERT INTO " + table + " VALUES (1, '2025-01-05')");
  });
  afterAll(async () => {
    await remote("postgres", url, "DROP TABLE IF EXISTS " + table);
  });
  const source = (extra: Record<string, unknown> = {}) =>
    ({ type: "postgres", env: "DB", table, max_age: { hours: 1 }, ...extra }) as never;
  it("creates one key when two first commands start at once", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "hm-db-adv-"));
    roots.push(root);
    const stores = [1, 2, 3, 4].map(() => createDatabaseStore({ root, env: { DB: url } }));
    const files = await Promise.all(stores.map((s) => s.copy("s", source()).then((c) => c.file)));
    for (const s of stores) await s.close();
    expect(new Set(files).size).toBe(1);
    expect(await readFile(path.join(root, ".hatchmark", "copy-key"), "utf8")).toMatch(
      /^[0-9a-f]{64}$/,
    );
    expect(
      (await readdir(path.join(root, ".hatchmark"))).filter((f) => f.endsWith(".tmp")),
    ).toEqual([]);
  });
  it("refuses an empty key instead of naming copies with it", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "hm-db-adv-"));
    roots.push(root);
    await mkdir(path.join(root, ".hatchmark"), { recursive: true });
    await writeFile(path.join(root, ".hatchmark", "copy-key"), "");
    const store = createDatabaseStore({ root, env: { DB: url } });
    await expect(store.copy("s", source())).rejects.toMatchObject({ code: "HM2015" });
    await store.close();
    expect(await readdir(path.join(root, ".hatchmark"))).toEqual(["copy-key"]);
  });
  it("keys a copy by the whole source, so a new timezone never reuses it", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "hm-db-adv-"));
    roots.push(root);
    const fileOf = async (extra: Record<string, unknown>) => {
      const store = createDatabaseStore({ root, env: { DB: url } });
      try {
        return (await store.copy("s", source(extra))).file;
      } finally {
        await store.close();
      }
    };
    const utc = await fileOf({});
    expect(await fileOf({})).toBe(utc);
    expect(await fileOf({ timezone: "America/New_York" })).not.toBe(utc);
  });
});

describe.skipIf(PG === undefined)("window copies", () => {
  const url = PG as string;
  const table = "adv_window";
  beforeAll(async () => {
    await remote("postgres", url, "DROP TABLE IF EXISTS " + table);
    await remote(
      "postgres",
      url,
      "CREATE TABLE " +
        table +
        " (id int, region text, amount numeric(10,2), note text, payload text, at timestamptz)",
    );
    await remote(
      "postgres",
      url,
      "INSERT INTO " +
        table +
        " SELECT g, CASE WHEN g % 3 = 0 THEN 'East' ELSE 'West' END, (g % 97) + 0.25, 'n' || g, repeat('x', 200), TIMESTAMPTZ '2025-01-01' + g * INTERVAL '1 hour' FROM generate_series(1, 2000) g",
    );
  });
  afterAll(async () => {
    await remote("postgres", url, "DROP TABLE IF EXISTS " + table);
  });
  const metrics = {
    rev: metric({ type: "aggregate", table: "s", aggregate: "sum", column: "amount", time: "at" }),
    west: metric({
      type: "aggregate",
      table: "s",
      aggregate: "sum",
      column: "amount",
      time: "at",
      filters: [{ column: "region", op: "eq", value: "West" }],
    }),
  };
  const dashboards = {
    t: {
      title: "T",
      period: { asOf: "2025-04-01", range: "all_time", compare: "none" },
      blocks: [
        { type: "kpi", id: "k", metric: "rev" },
        { type: "line", id: "m", metrics: ["west"], grain: "month" },
      ],
    },
  };
  const parquetColumns = async (root: string) => {
    const dir = path.join(root, ".hatchmark", "cache", "v1", "s");
    const files = (await readdir(dir)).filter((f) => f.endsWith(".parquet"));
    expect(files).toHaveLength(1);
    const rows = await local(
      "DESCRIBE SELECT * FROM read_parquet(" + lit(path.join(dir, files[0] as string)) + ")",
    );
    return rows.map((r) => r[0]).sort();
  };
  it("copies only the columns the project reads, and builds the same page as a full copy", async () => {
    const pages: string[] = [];
    for (const read of ["window", "copy"] as const) {
      const root = await project(
        { s: { type: "postgres", env: "DB", table, read, freshness: { through: "as_of" } } },
        metrics,
        dashboards,
      );
      const out = path.join(root, "dist");
      const built = await cliRun(root, ["build", "--out", out], { DB: url });
      expect(built.code, built.out).toBe(0);
      expect(await parquetColumns(root)).toEqual(
        read === "window"
          ? ["amount", "at", "region"]
          : ["amount", "at", "id", "note", "payload", "region"],
      );
      pages.push(
        await readFile(path.join(out, "t", "index.html"), "utf8").catch(() =>
          readFile(path.join(out, "t.html"), "utf8"),
        ),
      );
    }
    expect(pages[0]).toBe(pages[1]);
    const [[total]] = (await remote(
      "postgres",
      url,
      "SELECT SUM(amount)::text FROM " + table,
      true,
    )) as [[string]];
    const built = await dash(
      await project(
        { s: { type: "postgres", env: "DB", table, freshness: { through: "as_of" } } },
        metrics,
        dashboards,
      ),
      { DB: url },
    );
    expect(built.data.blocks[0].value).toBe(Number(total));
  });
  it("copies every column for a metric of raw SQL", async () => {
    const root = await project(
      { s: { type: "postgres", env: "DB", table, freshness: { through: "as_of" } } },
      { raw: metric({ type: "sql", table: "s", sql: "sum(amount)", time: "at", additive: true }) },
      kpi("raw"),
    );
    const built = await cliRun(root, ["build", "--out", path.join(root, "dist")], { DB: url });
    expect(built.code, built.out).toBe(0);
    expect(await parquetColumns(root)).toEqual(["amount", "at", "id", "note", "payload", "region"]);
  });
  it("checks every column of the source against a young window copy, and refetches for a new column", async () => {
    const root = await project(
      {
        s: {
          type: "postgres",
          env: "DB",
          table,
          max_age: { hours: 1 },
          freshness: { through: "as_of" },
        },
      },
      metrics,
      dashboards,
    );
    expect(
      (await cliRun(root, ["build", "--out", path.join(root, "dist")], { DB: url })).code,
    ).toBe(0);
    await writeFile(
      path.join(root, "metrics", "notes.yaml"),
      toYaml(
        metric({
          type: "aggregate",
          table: "s",
          aggregate: "count_distinct",
          column: "note",
          time: "at",
        }),
      ),
    );
    await writeFile(
      path.join(root, "dashboards", "t.yaml"),
      toYaml({
        ...dashboards.t,
        blocks: [...dashboards.t.blocks, { type: "kpi", id: "n", metric: "notes" }],
      }),
    );
    const checked = await cliRun(root, ["check", "--json"], { DB: url });
    expect(checked.out).not.toContain("HM2018");
    expect(checked.code, checked.out).toBe(0);
    const built = await cliRun(root, ["build", "--out", path.join(root, "dist")], { DB: url });
    expect(built.code, built.out).toBe(0);
    expect(await parquetColumns(root)).toEqual(["amount", "at", "note", "region"]);
  });
  it("explains a metric that no dashboard shows from a window copy", async () => {
    const root = await project(
      { s: { type: "postgres", env: "DB", table, freshness: { through: "as_of" } } },
      {
        ...metrics,
        notes: metric({
          type: "aggregate",
          table: "s",
          aggregate: "sum",
          column: "id",
        }),
      },
      dashboards,
    );
    expect(
      (await cliRun(root, ["build", "--out", path.join(root, "dist")], { DB: url })).code,
    ).toBe(0);
    const explained = await cliRun(root, ["explain", "notes", "--json"], { DB: url });
    expect(explained.code, explained.out).toBe(0);
    const sql = JSON.parse(explained.out)
      .queries.map((q: { sql: string }) => q.sql)
      .join("\n");
    expect(sql).toContain('sum("id")');
  });

  const pageAt = (out: string, name = "t") =>
    readFile(path.join(out, name, "index.html"), "utf8").catch(() =>
      readFile(path.join(out, name + ".html"), "utf8"),
    );
  const windowed = async (root: string, env: Record<string, string | undefined>) => {
    const { project: p } = await loadProject(nodeProjectHost(root, env));
    if (!p?.config.spec) throw new Error("invalid project");
    const databases = createDatabaseStore({ root, env });
    databases.project(projectColumns(p));
    const executor = await createDuckDbExecutor({ root, config: p.config.spec, databases });
    try {
      return (await runDashboard(p, "t", executor)) as any;
    } finally {
      await executor.close();
      await databases.close();
    }
  };

  it.skipIf(MY === undefined)(
    "adds floats in the copy's order when MySQL serves the projection from a covering index",
    async () => {
      const my = MY as string;
      const t = "adv_window_order";
      const values = [8e32, 7, -2e32, 5, -8e32, -7, 2e32, 12];
      const byIndex = [2, 7, 1, 4, 3, 5, 6, 0];
      await remote("mysql", my, "DROP TABLE IF EXISTS " + t);
      await remote(
        "mysql",
        my,
        "CREATE TABLE " +
          t +
          " (id int PRIMARY KEY, note varchar(40), amount double, at datetime, KEY by_at (at, amount))",
      );
      await remote(
        "mysql",
        my,
        "INSERT INTO " +
          t +
          " VALUES " +
          values
            .map(
              (v, i) =>
                "(" +
                (i + 1) +
                ", 'row " +
                i +
                "', " +
                v +
                ", '2025-01-" +
                (10 + (byIndex[i] as number)) +
                " 12:00:00')",
            )
            .join(", "),
      );
      const metrics = {
        rev: metric({
          type: "aggregate",
          table: "s",
          aggregate: "sum",
          column: "amount",
          time: "at",
        }),
      };
      const pages: string[] = [];
      const values_: unknown[] = [];
      for (const read of ["window", "copy"] as const) {
        const root = await project(
          { s: { type: "mysql", env: "DB", table: t, read, freshness: { through: "as_of" } } },
          metrics,
          kpi("rev"),
        );
        const out = path.join(root, "dist");
        const built = await cliRun(root, ["build", "--out", out], { DB: my });
        expect(built.code, built.out).toBe(0);
        pages.push(await pageAt(out));
        values_.push((await windowed(root, { DB: my })).data.blocks[0].value);
      }
      await remote("mysql", my, "DROP TABLE IF EXISTS " + t);
      expect(values_[0]).toBe(values_[1]);
      expect(pages[0]).toBe(pages[1]);
    },
  );

  it("stops with HM2015 when a query reads a column the window copy left out", async () => {
    const root = await project(
      { s: { type: "postgres", env: "DB", table, freshness: { through: "as_of" } } },
      metrics,
      dashboards,
    );
    const { project: p } = await loadProject(nodeProjectHost(root, { DB: url }));
    if (!p?.config.spec) throw new Error("invalid project");
    const databases = createDatabaseStore({ root, env: { DB: url } });
    databases.project({ s: ["amount", "at"] });
    const executor = await createDuckDbExecutor({ root, config: p.config.spec, databases });
    try {
      const result = (await runDashboard(p, "t", executor)) as any;
      expect(result.data).toBeUndefined();
      expect(result.diagnostics).toEqual([
        expect.objectContaining({ code: "HM2015", message: expect.stringContaining('"region"') }),
      ]);
    } finally {
      await executor.close();
      await databases.close();
    }
  });

  const ID = /q_[0-9a-f]{16}/g;
  const canonicalPage = (html: string) => {
    const canon = (v: unknown): unknown => {
      if (typeof v === "string") return v.replace(ID, "Q");
      if (Array.isArray(v)) {
        const items = v.map(canon);
        const keyed = v.some(
          (x) => x !== null && typeof x === "object" && ("id" in x || "queryId" in x),
        );
        const ids =
          v.length > 0 && v.every((x) => typeof x === "string" && /^q_[0-9a-f]{16}$/.test(x));
        return keyed || ids ? items.map((x) => JSON.stringify(x)).sort() : items;
      }
      if (v !== null && typeof v === "object") {
        const entries = Object.entries(v).filter(([k]) => k !== "read");
        if (entries.some(([k]) => /^q_[0-9a-f]{16}$/.test(k))) {
          return entries.map(([k, x]) => JSON.stringify([k.replace(ID, "Q"), canon(x)])).sort();
        }
        return Object.fromEntries(entries.map(([k, x]) => [k, canon(x)]));
      }
      return v;
    };
    const blobs: string[] = [];
    const rest = html.replace(
      /(<script type="application\/json"[^>]*>)([\s\S]*?)(<\/script>)/g,
      (_, a, body, c) => {
        blobs.push(JSON.stringify(canon(JSON.parse(body))));
        return a + c;
      },
    );
    return { rest: rest.replace(ID, "Q"), blobs };
  };
  const loadRows = async (
    engine: "postgres" | "mysql",
    target: string,
    ddl: string,
    insert: string,
  ) => {
    await remote(
      engine,
      engine === "postgres" ? url : (MY as string),
      "DROP TABLE IF EXISTS " + target,
    );
    await remote(engine, engine === "postgres" ? url : (MY as string), ddl);
    const instance = await DuckDBInstance.create(":memory:");
    const c = await instance.connect();
    try {
      await c.run("LOAD " + engine);
      if (engine === "mysql") await c.run("SET mysql_session_time_zone = '+00:00'");
      await c.run(
        "ATTACH " +
          lit(engine === "postgres" ? url : (MY as string)) +
          " AS r (TYPE " +
          engine +
          ")",
      );
      await c.run(insert);
    } finally {
      c.closeSync();
      instance.closeSync();
    }
  };
  const ORDERS_CSV = path.resolve(__dirname, "../../examples/global-sales/data/orders.csv");

  it.skipIf(MY === undefined)(
    "builds every query feature over PostgreSQL, MySQL and CSV to the same page as full copies",
    async () => {
      const my = MY as string;
      await loadRows(
        "postgres",
        "adv_w_orders",
        'CREATE TABLE adv_w_orders ("Order ID" int PRIMARY KEY, "OrderedAt" timestamptz, customer_id text, "Country" text, region text, channel text, category text, status text, amount numeric(10,2), amount_f double precision, payload text, "UPPER" int, "Cust No" int)',
        "INSERT INTO r.public.adv_w_orders SELECT order_id, ordered_at::TIMESTAMPTZ, customer_id, country, region, channel, category, status, amount, amount * 1.1, repeat('x', 300), 1, CAST(substr(customer_id, 2) AS INTEGER) FROM read_csv(" +
          lit(ORDERS_CSV) +
          ")",
      );
      await loadRows(
        "postgres",
        "adv_w_stock",
        'CREATE TABLE adv_w_stock (snap_day date, sku text, qty int, "Warehouse" text, junk text)',
        "INSERT INTO r.public.adv_w_stock SELECT DATE '2026-01-01' + CAST(d * 7 AS INTEGER), 'sku' || s, (d * 13 + s * 7) % 50, 'W' || (s % 2), 'junk' FROM range(0, 30) a(d), range(0, 4) b(s)",
      );
      await loadRows(
        "mysql",
        "adv_w_customers",
        "CREATE TABLE adv_w_customers (cust_no int PRIMARY KEY, tier varchar(10) COLLATE utf8mb4_bin, signed_up datetime, notes text COLLATE utf8mb4_bin)",
        "INSERT INTO r.shop.adv_w_customers SELECT CAST(substr(customer_id, 2) AS INTEGER), CASE WHEN hash(customer_id) % 5 = 0 THEN 'vip' ELSE 'std' END, min(ordered_at::TIMESTAMP) - INTERVAL 30 DAY, 'n' FROM read_csv(" +
          lit(ORDERS_CSV) +
          ") GROUP BY customer_id",
      );
      await loadRows(
        "mysql",
        "adv_w_plan",
        "CREATE TABLE adv_w_plan (month date, region varchar(20) COLLATE utf8mb4_bin, plan_amount decimal(12,2), comment text COLLATE utf8mb4_bin)",
        "INSERT INTO r.shop.adv_w_plan SELECT DISTINCT date_trunc('month', ordered_at::TIMESTAMP)::DATE, region, 5000 + length(region) * 100, 'c' FROM read_csv(" +
          lit(ORDERS_CSV) +
          ")",
      );
      const m = (b: Record<string, unknown>) =>
        metric({ format: { type: "number", decimals: 2 }, ...b });
      const metrics = {
        revenue: m({
          type: "aggregate",
          table: "orders",
          aggregate: "sum",
          column: "amount",
          time: "OrderedAt",
          filters: [{ column: "status", op: "eq", value: "paid" }],
          targets: [
            { id: "plan", grain: "month", table: "plan", date: "month", value: "plan_amount" },
          ],
        }),
        revenue_f: m({
          type: "aggregate",
          table: "orders",
          aggregate: "sum",
          column: "amount_f",
          time: "OrderedAt",
        }),
        orders: m({
          type: "aggregate",
          table: "orders",
          aggregate: "count",
          time: "OrderedAt",
          filters: [{ column: "status", op: "in", values: ["paid"] }],
        }),
        placed: m({ type: "aggregate", table: "orders", aggregate: "count", time: "OrderedAt" }),
        refunded: m({
          type: "aggregate",
          table: "orders",
          aggregate: "count",
          time: "OrderedAt",
          filters: [{ column: "status", op: "neq", value: "paid" }],
        }),
        refund_rate: m({ type: "ratio", numerator: "refunded", denominator: "placed" }),
        aov: m({ type: "ratio", numerator: "revenue", denominator: "orders" }),
        customers: m({
          type: "aggregate",
          table: "orders",
          aggregate: "count_distinct",
          column: "customer_id",
          time: "OrderedAt",
          filters: [{ column: "Cust No", op: "in_table", table: "customers", key: "cust_no" }],
        }),
        big_tickets: m({
          type: "aggregate",
          table: "orders",
          aggregate: "median",
          column: "amount",
          time: "OrderedAt",
          filters: [{ column: "amount", op: "between", from: 50, to: 400 }],
        }),
        unblocked: m({
          type: "aggregate",
          table: "orders",
          aggregate: "sum",
          column: "amount",
          time: "OrderedAt",
          filters: [
            { column: "customer_id", op: "not_in_table", table: "blocked", key: "customer_id" },
          ],
        }),
        signups: m({
          type: "aggregate",
          table: "customers",
          aggregate: "count",
          time: "signed_up",
        }),
        rev_per_signup: m({ type: "ratio", numerator: "revenue", denominator: "signups" }),
        stock_units: m({
          type: "aggregate",
          table: "stock",
          aggregate: "sum",
          column: "qty",
          time: "snap_day",
          over_time: "last",
        }),
      };
      const main = {
        title: "T",
        period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
        filters: [
          { type: "select", id: "channel", label: "Channel", column: "channel" },
          {
            type: "period",
            id: "period",
            options: ["last_30_days", "last_12_months", { to_date: "quarter" }],
            default: "last_12_months",
          },
          { type: "grain", id: "grain", options: ["week", "month"], default: "month" },
          { type: "segment", id: "seg", label: "Audience", segments: ["americas", "vip"] },
        ],
        blocks: [
          { type: "kpi", id: "revenue", metric: "revenue", target: "plan", sparkline: true },
          { type: "kpi", id: "revenue_f", metric: "revenue_f" },
          { type: "kpi", id: "customers", metric: "customers" },
          { type: "kpi", id: "refund_rate", metric: "refund_rate" },
          { type: "kpi", id: "big", metric: "big_tickets" },
          {
            type: "line",
            id: "by_region",
            metrics: ["revenue"],
            grain: "month",
            grains: ["week", "month"],
            split: "region",
            target: "plan",
          },
          {
            type: "bar",
            id: "by_category",
            metrics: ["revenue"],
            by: "category",
            sort: { by: "revenue", order: "desc" },
          },
          {
            type: "table",
            id: "countries",
            by: ["Country"],
            metrics: ["revenue", "orders", "aov", "customers", "big_tickets"],
            percentOfTotal: ["revenue"],
            sort: { by: "revenue", order: "desc" },
            limit: 5,
          },
          { type: "map", id: "map", geo: "world-countries", region: "Country", value: "aov" },
        ],
      };
      const mixed = {
        title: "Mixed",
        period: { asOf: "2026-10-31", range: "last_12_months", compare: "previous_year" },
        blocks: [
          { type: "kpi", id: "rps", metric: "rev_per_signup" },
          { type: "kpi", id: "signups", metric: "signups" },
          { type: "kpi", id: "unblocked", metric: "unblocked" },
          { type: "kpi", id: "stock", metric: "stock_units" },
          { type: "line", id: "signups_m", metrics: ["signups"], grain: "month" },
        ],
      };
      const pages: Record<string, string[]> = { t: [], mixed: [] };
      const copied: Record<string, string[]>[] = [];
      for (const read of ["window", "copy"] as const) {
        const root = await project(
          {
            orders: {
              type: "postgres",
              env: "PG",
              table: "adv_w_orders",
              read,
              freshness: { column: "OrderedAt" },
            },
            stock: {
              type: "postgres",
              env: "PG",
              table: "adv_w_stock",
              read,
              snapshot: "snap_day",
              freshness: { through: "as_of" },
            },
            customers: {
              type: "mysql",
              env: "MY",
              table: "adv_w_customers",
              read,
              freshness: { through: "as_of" },
            },
            vips: {
              type: "postgres",
              env: "PG",
              query:
                'SELECT DISTINCT customer_id AS "Customer Key", 1 AS junk FROM adv_w_orders WHERE amount > 300',
              read,
              freshness: { through: "as_of" },
            },
            plan: {
              type: "mysql",
              env: "MY",
              table: "adv_w_plan",
              read,
              freshness: { through: "as_of" },
            },
            blocked: { type: "csv", path: "data/blocked.csv" },
          },
          metrics,
          { t: main, mixed },
        );
        await mkdir(path.join(root, "segments"), { recursive: true });
        await mkdir(path.join(root, "data"), { recursive: true });
        await writeFile(
          path.join(root, "data", "blocked.csv"),
          "customer_id,why\nC00400,fraud\nC00316,test\n",
        );
        await writeFile(
          path.join(root, "segments", "americas.yaml"),
          toYaml({
            label: "Americas",
            filters: [{ column: "region", op: "eq", value: "Americas" }],
          }),
        );
        await writeFile(
          path.join(root, "segments", "vip.yaml"),
          toYaml({
            label: "VIP",
            filters: [
              { column: "customer_id", op: "in_table", table: "vips", key: "Customer Key" },
            ],
          }),
        );
        const env = { PG: url, MY: my };
        const checked = await cliRun(root, ["check", "--json"], env);
        const problems = (
          JSON.parse(checked.out).diagnostics as {
            severity: string;
            code: string;
            message: string;
            pointer?: string;
            file?: string;
          }[]
        )
          .filter((d) => d.severity !== "note")
          .map((d) => d.code + " " + d.file + d.pointer + " " + d.message);
        expect(checked.code, problems.join("\n")).toBe(0);
        const out = path.join(root, "dist");
        const built = await cliRun(root, ["build", "--out", out], env);
        expect(built.code, built.out).toBe(0);
        for (const name of ["t", "mixed"]) (pages[name] as string[]).push(await pageAt(out, name));
        const dir = path.join(root, ".hatchmark", "cache", "v1", "s");
        const held: Record<string, string[]> = {};
        for (const f of (await readdir(dir)).filter((x) => x.endsWith(".parquet"))) {
          held[f.split(".")[0] as string] = (
            await local("DESCRIBE SELECT * FROM read_parquet(" + lit(path.join(dir, f)) + ")")
          )
            .map((r) => String(r[0]))
            .sort();
        }
        copied.push(held);
      }
      expect(copied[0]).not.toEqual(copied[1]);
      for (const name of ["t", "mixed"]) {
        const [w, c] = (pages[name] as string[]).map(canonicalPage);
        expect(w?.rest, name).toBe(c?.rest);
        expect(w?.blobs.length, name).toBe(c?.blobs.length);
        for (const [i, blob] of (w?.blobs ?? []).entries())
          expect(blob, name + " blob " + i).toBe(c?.blobs[i]);
      }
    },
    600_000,
  );

  it("adds floats in the copy's order when PostgreSQL serves the projection from an index-only scan", async () => {
    const t = "adv_window_pg_order";
    const values = [8e32, 7, -2e32, 5, -8e32, -7, 2e32, 12];
    const byIndex = [2, 7, 1, 4, 3, 5, 6, 0];
    await remote("postgres", url, "DROP TABLE IF EXISTS " + t);
    await remote(
      "postgres",
      url,
      "CREATE TABLE " +
        t +
        " (id int PRIMARY KEY, payload text, amount double precision, at timestamptz)",
    );
    await remote(
      "postgres",
      url,
      "INSERT INTO " +
        t +
        " SELECT g, repeat('x', 1500), (ARRAY[" +
        values.join(", ") +
        "]::float8[])[g], CASE WHEN g <= 8 THEN TIMESTAMPTZ '2025-01-01' + (ARRAY[" +
        byIndex.join(", ") +
        "])[g] * INTERVAL '1 minute' ELSE TIMESTAMPTZ '2025-01-02' + ((g * 7919) % 20000) * INTERVAL '1 minute' END FROM generate_series(1, 20000) g",
    );
    await remote("postgres", url, "UPDATE " + t + " SET amount = 0 WHERE amount IS NULL");
    await remote("postgres", url, "CREATE INDEX " + t + "_at ON " + t + " (at, amount)");
    await remote("postgres", url, "ANALYZE " + t);
    const metrics = {
      rev: metric({
        type: "aggregate",
        table: "s",
        aggregate: "sum",
        column: "amount",
        time: "at",
      }),
    };
    const pages: string[] = [];
    const sums: unknown[] = [];
    for (const read of ["window", "copy"] as const) {
      const root = await project(
        { s: { type: "postgres", env: "DB", table: t, read, freshness: { through: "as_of" } } },
        metrics,
        kpi("rev"),
      );
      const out = path.join(root, "dist");
      const built = await cliRun(root, ["build", "--out", out], { DB: url });
      expect(built.code, built.out).toBe(0);
      pages.push(await pageAt(out));
      sums.push((await windowed(root, { DB: url })).data.blocks[0].value);
    }
    await remote("postgres", url, "DROP TABLE IF EXISTS " + t);
    expect(sums[0]).toBe(sums[1]);
    expect(pages[0]).toBe(pages[1]);
  });

  it("refetches a young copy when a dashboard starts reading a column through a filter, a segment or an in_table key", async () => {
    const files = (root: string) => ({
      dashboard: path.join(root, "dashboards", "t.yaml"),
      segment: path.join(root, "segments", "late.yaml"),
      metric: path.join(root, "metrics", "keyed.yaml"),
    });
    const roots: Record<"window" | "copy", string> = { window: "", copy: "" };
    for (const read of ["window", "copy"] as const) {
      roots[read] = await project(
        {
          s: {
            type: "postgres",
            env: "DB",
            table,
            read,
            max_age: { hours: 1 },
            freshness: { through: "as_of" },
          },
        },
        { rev: metrics.rev },
        kpi("rev"),
      );
    }
    const edits: [string, (root: string) => Promise<void>, string][] = [
      ["base", async () => {}, "at"],
      [
        "select filter",
        async (root) => {
          await writeFile(
            files(root).dashboard,
            toYaml({
              ...kpi("rev").t,
              filters: [{ type: "select", id: "region", label: "Region", column: "region" }],
            }),
          );
        },
        "region",
      ],
      [
        "segment",
        async (root) => {
          await mkdir(path.dirname(files(root).segment), { recursive: true });
          await writeFile(
            files(root).segment,
            toYaml({ label: "Late", filters: [{ column: "note", op: "gt", value: "n5" }] }),
          );
          await writeFile(
            files(root).dashboard,
            toYaml({
              ...kpi("rev").t,
              filters: [
                { type: "select", id: "region", label: "Region", column: "region" },
                {
                  type: "segment",
                  id: "seg",
                  label: "Rows",
                  segments: ["late"],
                  default: ["late"],
                },
              ],
            }),
          );
        },
        "note",
      ],
      [
        "in_table key",
        async (root) => {
          await writeFile(
            files(root).metric,
            toYaml(
              metric({
                type: "aggregate",
                table: "s",
                aggregate: "count_distinct",
                column: "amount",
                time: "at",
                filters: [{ column: "amount", op: "in_table", table: "k", key: "id" }],
              }),
            ),
          );
          const config = path.join(root, "hatchmark.yaml");
          const text = await readFile(config, "utf8");
          if (!text.includes("adv_window_keys")) {
            await writeFile(
              config,
              text.replace(
                "sources:\n",
                "sources:\n  k:\n    type: postgres\n    env: DB\n    query: SELECT id::numeric(10,2) AS id, note AS unused FROM adv_window WHERE id < 50 -- adv_window_keys\n    freshness:\n      through: as_of\n",
              ),
            );
          }
          const d = JSON.parse(JSON.stringify(kpi("rev").t));
          d.blocks.push({ type: "kpi", id: "keyed", metric: "keyed" });
          d.filters = [
            { type: "select", id: "region", label: "Region", column: "region" },
            { type: "segment", id: "seg", label: "Rows", segments: ["late"], default: ["late"] },
          ];
          await writeFile(files(root).dashboard, toYaml(d));
        },
        "amount",
      ],
    ];
    for (const [step, edit, column] of edits) {
      const pages: string[] = [];
      for (const read of ["window", "copy"] as const) {
        const root = roots[read];
        await edit(root);
        const out = path.join(root, "dist");
        const built = await cliRun(root, ["build", "--out", out], { DB: url });
        expect(built.code, step + ": " + built.out).toBe(0);
        pages.push(await pageAt(out));
      }
      const [w, c] = pages.map(canonicalPage);
      expect(w?.blobs, step).toEqual(c?.blobs);
      expect(w?.rest, step).toBe(c?.rest);
      const dir = path.join(roots.window, ".hatchmark", "cache", "v1", "s");
      const newest = (
        await Promise.all(
          (
            await readdir(dir)
          )
            .filter((f) => f.startsWith("s.") && f.endsWith(".parquet"))
            .map(async (f) => ({
              f,
              cols: (
                await local("DESCRIBE SELECT * FROM read_parquet(" + lit(path.join(dir, f)) + ")")
              ).map((r) => String(r[0])),
            })),
        )
      ).filter((x) => x.cols.includes(column));
      expect(newest.length, step).toBeGreaterThan(0);
    }
  });

  it("matches identifiers the way the database and the executor do", async () => {
    const t = "adv_window_case";
    await remote("postgres", url, "DROP TABLE IF EXISTS " + t);
    await remote(
      "postgres",
      url,
      "CREATE TABLE " +
        t +
        ' ("Amount" numeric(10,2), amount numeric(10,2), "At" timestamptz, "Région" text, "Wide Col" text)',
    );
    await remote(
      "postgres",
      url,
      "INSERT INTO " +
        t +
        " SELECT g, g * 100, TIMESTAMPTZ '2025-01-01' + g * INTERVAL '1 day', CASE WHEN g % 2 = 0 THEN 'Nord' ELSE 'Süd' END, repeat('w', 50) FROM generate_series(1, 40) g",
    );
    const caseMetrics = {
      upper: metric({
        type: "aggregate",
        table: "s",
        aggregate: "sum",
        column: "Amount",
        time: "AT",
      }),
      lower: metric({
        type: "aggregate",
        table: "s",
        aggregate: "sum",
        column: "amount",
        time: "at",
        filters: [{ column: "Région", op: "eq", value: "Nord" }],
      }),
    };
    const d = {
      t: {
        title: "T",
        period: { asOf: "2025-04-01", range: "all_time", compare: "none" },
        blocks: [
          { type: "kpi", id: "u", metric: "upper" },
          { type: "kpi", id: "l", metric: "lower" },
          { type: "bar", id: "b", metrics: ["lower"], by: "Région" },
        ],
      },
    };
    const results: { code: number; page?: string; out: string }[] = [];
    for (const read of ["window", "copy"] as const) {
      const root = await project(
        { s: { type: "postgres", env: "DB", table: t, read, freshness: { through: "as_of" } } },
        caseMetrics,
        d,
      );
      const out = path.join(root, "dist");
      const built = await cliRun(root, ["build", "--out", out], { DB: url });
      results.push({
        code: built.code,
        out: built.out,
        ...(built.code === 0 ? { page: await pageAt(out) } : {}),
      });
    }
    await remote("postgres", url, "DROP TABLE IF EXISTS " + t);
    expect(results[0]?.code, results[0]?.out).toBe(results[1]?.code);
    if (results[0]?.page !== undefined) {
      const [w, c] = results.map((r) => canonicalPage(r.page ?? ""));
      expect(w?.blobs).toEqual(c?.blobs);
      expect(w?.rest).toBe(c?.rest);
    }
  });

  it.skipIf(MY === undefined)(
    "matches MySQL's case-insensitive identifiers in the projection",
    async () => {
      const my = MY as string;
      const t = "adv_window_mycase";
      await remote("mysql", my, "DROP TABLE IF EXISTS " + t);
      await remote(
        "mysql",
        my,
        "CREATE TABLE " +
          t +
          " (Id int PRIMARY KEY, Amount decimal(10,2), At datetime, Payload text)",
      );
      await remote(
        "mysql",
        my,
        "INSERT INTO " +
          t +
          " VALUES " +
          Array.from(
            { length: 30 },
            (_, i) =>
              "(" +
              (i + 1) +
              ", " +
              (i * 3 + 0.25) +
              ", '2025-01-" +
              String((i % 28) + 1).padStart(2, "0") +
              " 10:00:00', 'p')",
          ).join(", "),
      );
      const pages: string[] = [];
      for (const read of ["window", "copy"] as const) {
        const root = await project(
          { s: { type: "mysql", env: "DB", table: t, read, freshness: { through: "as_of" } } },
          {
            m: metric({
              type: "aggregate",
              table: "s",
              aggregate: "sum",
              column: "amount",
              time: "AT",
              filters: [{ column: "ID", op: "gt", value: 3 }],
            }),
          },
          monthly("m"),
        );
        const out = path.join(root, "dist");
        const built = await cliRun(root, ["build", "--out", out], { DB: my });
        expect(built.code, built.out).toBe(0);
        pages.push(await pageAt(out));
      }
      const [[total]] = (await remote(
        "mysql",
        my,
        "SELECT CAST(SUM(Amount) AS CHAR) FROM " + t + " WHERE Id > 3",
        true,
      )) as [[string]];
      await remote("mysql", my, "DROP TABLE IF EXISTS " + t);
      expect(pages[0]).toBe((pages[1] as string).replace('"read":"copy"', '"read":"window"'));
      expect(Number(total)).toBeGreaterThan(0);
    },
  );

  it("never lets hatchmark data read a window copy", async () => {
    const root = await project(
      {
        s: {
          type: "postgres",
          env: "DB",
          table,
          max_age: { hours: 1 },
          freshness: { through: "as_of" },
        },
      },
      metrics,
      dashboards,
    );
    expect(
      (await cliRun(root, ["build", "--out", path.join(root, "dist")], { DB: url })).code,
    ).toBe(0);
    const offline = await cliRun(
      root,
      ["data", "query", "SELECT count(payload) AS n FROM s", "--json"],
      {},
    );
    if (offline.code === 0) expect(offline.out).toContain("2000");
    else expect(offline.out).toContain("HM2040");
    const online = await cliRun(
      root,
      ["data", "query", "SELECT count(payload) AS n FROM s", "--json"],
      { DB: url },
    );
    expect(online.code, online.out).toBe(0);
    expect(online.out).toContain("2000");
    const checked = await cliRun(root, ["check", "--json"], {});
    expect(checked.out).not.toContain("HM2018");
    await writeFile(
      path.join(root, "metrics", "nope.yaml"),
      toYaml(
        metric({ type: "aggregate", table: "s", aggregate: "sum", column: "nope", time: "at" }),
      ),
    );
    await writeFile(
      path.join(root, "dashboards", "t.yaml"),
      toYaml({
        ...dashboards.t,
        blocks: [...dashboards.t.blocks, { type: "kpi", id: "n", metric: "nope" }],
      }),
    );
    expect((await cliRun(root, ["check", "--json"], {})).out).toContain("HM2018");
  });
  it("keeps the same row order in a warm full copy of a PostgreSQL table with no primary key after the dashboard changes", async () => {
    const loose = table + "_nokey";
    const values = [8e32, 7, -2e32, 5, -8e32, -7, 2e32, 12];
    await remote("postgres", url, "DROP TABLE IF EXISTS " + loose);
    await remote(
      "postgres",
      url,
      "CREATE TABLE " +
        loose +
        " (position INT, amount double precision, at DATE NOT NULL, payload VARCHAR(300))",
    );
    await remote(
      "postgres",
      url,
      "INSERT INTO " +
        loose +
        " VALUES " +
        values.map((v, i) => "(" + (i + 1) + ", " + v + ", '2025-01-01', 'unused')").join(", "),
    );
    try {
      const metrics = {
        rev: metric({
          type: "aggregate",
          table: "s",
          aggregate: "sum",
          column: "amount",
          time: "at",
        }),
        positions: metric({ type: "aggregate", table: "s", aggregate: "sum", column: "position" }),
      };
      const board = (more: Record<string, unknown>[]) => ({
        title: "T",
        period: { asOf: "2025-02-01", range: "all_time", compare: "none" },
        blocks: [
          { type: "kpi", id: "k", metric: "rev" },
          { type: "line", id: "m", metrics: ["rev"], grain: "month" },
          ...more,
        ],
      });
      const expanded = board([{ type: "kpi", id: "p", metric: "positions" }]);
      const source = (read: string) => ({
        s: {
          type: "postgres",
          env: "DB",
          table: loose,
          read,
          max_age: { hours: 1 },
          freshness: { through: "as_of" },
        },
      });
      const pageOf = async (root: string) => {
        const out = path.join(root, "dist");
        const built = await cliRun(root, ["build", "--out", out], { DB: url });
        expect(built.code, built.out).toBe(0);
        return readFile(path.join(out, "t", "index.html"), "utf8").catch(() =>
          readFile(path.join(out, "t.html"), "utf8"),
        );
      };
      const warm = await project(source("copy"), metrics, { t: board([]) });
      await pageOf(warm);
      await writeFile(path.join(warm, "dashboards", "t.yaml"), toYaml(expanded));
      const warmPage = await pageOf(warm);
      const windowPage = await pageOf(await project(source("window"), metrics, { t: expanded }));
      expect(warmPage).toBe(windowPage);
    } finally {
      await remote("postgres", url, "DROP TABLE IF EXISTS " + loose);
    }
  });
  it("gives a read: copy source the same numbers whichever dashboards fetched its young copy, on a table without a primary key", async () => {
    const t = "adv_window_nopk";
    const values = [8e32, 7, -2e32, 5, -8e32, -7, 2e32, 12];
    await remote("postgres", url, "DROP TABLE IF EXISTS " + t);
    await remote(
      "postgres",
      url,
      "CREATE TABLE " + t + " (note text, amount double precision, at timestamptz)",
    );
    await remote(
      "postgres",
      url,
      "INSERT INTO " +
        t +
        " VALUES " +
        values
          .map(
            (v, i) => "('n" + i + "', " + v + ", TIMESTAMPTZ '2025-01-0" + (i + 1) + " 12:00:00Z')",
          )
          .join(", "),
    );
    const plain = metric({
      type: "aggregate",
      table: "s",
      aggregate: "sum",
      column: "amount",
      time: "at",
    });
    const noted = metric({
      type: "aggregate",
      table: "s",
      aggregate: "sum",
      column: "amount",
      time: "at",
      filters: [{ column: "note", op: "not_null" }],
    });
    const sums: Record<string, unknown> = {};
    for (const [label, read, history] of [
      ["window", "window", false],
      ["copy fresh", "copy", false],
      ["copy after a note filter", "copy", true],
    ] as const) {
      const root = await project(
        {
          s: {
            type: "postgres",
            env: "DB",
            table: t,
            read,
            max_age: { hours: 1 },
            freshness: { through: "as_of" },
          },
        },
        { rev: history ? noted : plain },
        kpi("rev"),
      );
      if (history) {
        expect(
          (await cliRun(root, ["build", "--out", path.join(root, "dist")], { DB: url })).code,
        ).toBe(0);
        await writeFile(path.join(root, "metrics", "rev.yaml"), toYaml(plain));
      }
      const out = path.join(root, "dist");
      const built = await cliRun(root, ["build", "--out", out], { DB: url });
      expect(built.code, built.out).toBe(0);
      const html = await readFile(path.join(out, "t", "index.html"), "utf8");
      sums[label] = /<[^>]*class="hm-kpi-value[^"]*"[^>]*>([^<]*)</.exec(html)?.[1];
    }
    await remote("postgres", url, "DROP TABLE IF EXISTS " + t);
    expect(sums["copy fresh"]).toBe(sums.window);
    expect(sums["copy after a note filter"], JSON.stringify(sums)).toBe(sums.window);
  });
  for (const [kind, type, keys] of [
    ["enum", "adv_window_status", ["'e'", "'d'", "'b'", "'a'", "'c'"]],
    ["timetz", "timetz", ["'01:00+00'", "'12:00+09'", "'02:00+00'", "'13:00+09'", "'03:00+00'"]],
  ] as const) {
    it(
      "sorts a keyless copy by the native " + kind + " column, not its text, in both read modes",
      async () => {
        const t = "adv_window_cast_" + kind;
        const values = [1e15, 0.0625, -0.0625, -1e15, 1e-18];
        await remote("postgres", url, "DROP TABLE IF EXISTS " + t);
        if (kind === "enum") {
          await remote("postgres", url, "DROP TYPE IF EXISTS " + type);
          await remote(
            "postgres",
            url,
            "CREATE TYPE " + type + " AS ENUM ('e', 'd', 'b', 'a', 'c')",
          );
        }
        await remote(
          "postgres",
          url,
          "CREATE TABLE " + t + " (k " + type + ", amount double precision, at date)",
        );
        await remote(
          "postgres",
          url,
          "INSERT INTO " +
            t +
            " VALUES " +
            values.map((v, i) => "(" + keys[i] + ", " + v + ", DATE '2025-01-01')").join(", "),
        );
        try {
          const pages: string[] = [];
          for (const read of ["window", "copy"] as const) {
            const root = await project(
              {
                s: { type: "postgres", env: "DB", table: t, read, freshness: { through: "as_of" } },
              },
              {
                rev: metric({
                  type: "aggregate",
                  table: "s",
                  aggregate: "sum",
                  column: "amount",
                  time: "at",
                }),
              },
              {
                t: {
                  title: "T",
                  period: { asOf: "2025-02-01", range: "all_time", compare: "none" },
                  blocks: [
                    { type: "kpi", id: "k", metric: "rev" },
                    { type: "line", id: "m", metrics: ["rev"], grain: "month" },
                  ],
                },
              },
            );
            const out = path.join(root, "dist");
            const built = await cliRun(root, ["build", "--out", out], { DB: url });
            expect(built.code, built.out).toBe(0);
            pages.push(
              await readFile(path.join(out, "t", "index.html"), "utf8").catch(() =>
                readFile(path.join(out, "t.html"), "utf8"),
              ),
            );
          }
          expect(pages[0]).toBe(pages[1]);
        } finally {
          await remote("postgres", url, "DROP TABLE IF EXISTS " + t);
          if (kind === "enum") await remote("postgres", url, "DROP TYPE IF EXISTS " + type);
        }
      },
    );
  }
  it("orders a keyless table the same in window and full copies when a column is cast to text", async () => {
    const t = "adv_window_enum";
    const values = [8e32, 7, -2e32, 5, -8e32, -7, 2e32, 12];
    await remote("postgres", url, "DROP TABLE IF EXISTS " + t);
    await remote("postgres", url, "DROP TYPE IF EXISTS adv_window_kind");
    await remote("postgres", url, "CREATE TYPE adv_window_kind AS ENUM ('zeta', 'alpha')");
    await remote(
      "postgres",
      url,
      "CREATE TABLE " + t + " (kind adv_window_kind, amount double precision, at timestamptz)",
    );
    await remote(
      "postgres",
      url,
      "INSERT INTO " +
        t +
        " VALUES " +
        values
          .map(
            (v, i) =>
              "('" +
              (i === 0 ? "alpha" : "zeta") +
              "', " +
              v +
              ", TIMESTAMPTZ '2025-01-0" +
              (i + 1) +
              " 12:00:00Z')",
          )
          .join(", "),
    );
    const sums: Record<string, unknown> = {};
    for (const read of ["window", "copy"] as const) {
      const root = await project(
        { s: { type: "postgres", env: "DB", table: t, read, freshness: { through: "as_of" } } },
        {
          rev: metric({
            type: "aggregate",
            table: "s",
            aggregate: "sum",
            column: "amount",
            time: "at",
          }),
        },
        kpi("rev"),
      );
      const out = path.join(root, "dist");
      const built = await cliRun(root, ["build", "--out", out], { DB: url });
      expect(built.code, built.out).toBe(0);
      const html = await readFile(path.join(out, "t", "index.html"), "utf8");
      sums[read] = /<[^>]*class="hm-kpi-value[^"]*"[^>]*>([^<]*)</.exec(html)?.[1];
    }
    await remote("postgres", url, "DROP TABLE IF EXISTS " + t);
    await remote("postgres", url, "DROP TYPE IF EXISTS adv_window_kind");
    expect(sums.window, JSON.stringify(sums)).toBe(sums.copy);
  });

  it("orders a keyed table the same in window and full copies when its key is cast to text", async () => {
    const t = "adv_window_enum_key";
    const values = [8e32, 7, -2e32, 5, -8e32, -7, 2e32, 12];
    await remote("postgres", url, "DROP TABLE IF EXISTS " + t);
    await remote("postgres", url, "DROP TYPE IF EXISTS adv_window_kind2");
    await remote("postgres", url, "CREATE TYPE adv_window_kind2 AS ENUM ('zeta', 'alpha')");
    await remote(
      "postgres",
      url,
      "CREATE TABLE " +
        t +
        " (kind adv_window_kind2, id int, amount double precision, at timestamptz, PRIMARY KEY (kind, id))",
    );
    await remote(
      "postgres",
      url,
      "INSERT INTO " +
        t +
        " VALUES " +
        values
          .map(
            (v, i) =>
              "('" +
              (i < 2 ? "alpha" : "zeta") +
              "', " +
              i +
              ", " +
              v +
              ", TIMESTAMPTZ '2025-01-0" +
              (i + 1) +
              " 12:00:00Z')",
          )
          .join(", "),
    );
    const sums: Record<string, unknown> = {};
    for (const read of ["window", "copy"] as const) {
      const root = await project(
        { s: { type: "postgres", env: "DB", table: t, read, freshness: { through: "as_of" } } },
        {
          rev: metric({
            type: "aggregate",
            table: "s",
            aggregate: "sum",
            column: "amount",
            time: "at",
          }),
        },
        kpi("rev"),
      );
      const out = path.join(root, "dist");
      const built = await cliRun(root, ["build", "--out", out], { DB: url });
      expect(built.code, built.out).toBe(0);
      const html = await readFile(path.join(out, "t", "index.html"), "utf8");
      sums[read] = /<[^>]*class="hm-kpi-value[^"]*"[^>]*>([^<]*)</.exec(html)?.[1];
    }
    await remote("postgres", url, "DROP TABLE IF EXISTS " + t);
    await remote("postgres", url, "DROP TYPE IF EXISTS adv_window_kind2");
    expect(sums.window, JSON.stringify(sums)).toBe(sums.copy);
  });

  it.skipIf(MY === undefined)(
    "orders a keyless MySQL table the same in window and full copies whatever its column types",
    async () => {
      const my = MY as string;
      const t = "adv_window_mytypes";
      const values = [8e32, 7, -2e32, 5, -8e32, -7, 2e32, 12];
      await remote("mysql", my, "DROP TABLE IF EXISTS " + t);
      await remote(
        "mysql",
        my,
        "CREATE TABLE " +
          t +
          " (kind enum('zeta','alpha'), tm time, doc json, stamp timestamp NULL, amount double, at datetime)",
      );
      await remote(
        "mysql",
        my,
        "INSERT INTO " +
          t +
          " VALUES " +
          values
            .map(
              (v, i) =>
                "('" +
                (i === 0 ? "alpha" : "zeta") +
                "', '" +
                (i === 0 ? "23:00:00" : "01:00:00") +
                "', '{\\\"k\\\": " +
                (i === 0 ? 2 : 10) +
                "}', '2025-01-01 0" +
                (i === 0 ? 9 : 1) +
                ":00:00', " +
                v +
                ", '2025-01-0" +
                (i + 1) +
                " 12:00:00')",
            )
            .join(", "),
      );
      const sums: Record<string, unknown> = {};
      for (const read of ["window", "copy"] as const) {
        const root = await project(
          { s: { type: "mysql", env: "DB", table: t, read, freshness: { through: "as_of" } } },
          {
            rev: metric({
              type: "aggregate",
              table: "s",
              aggregate: "sum",
              column: "amount",
              time: "at",
            }),
          },
          kpi("rev"),
        );
        const out = path.join(root, "dist");
        const built = await cliRun(root, ["build", "--out", out], { DB: my });
        expect(built.code, built.out).toBe(0);
        const html = await readFile(path.join(out, "t", "index.html"), "utf8");
        sums[read] = /<[^>]*class="hm-kpi-value[^"]*"[^>]*>([^<]*)</.exec(html)?.[1];
      }
      await remote("mysql", my, "DROP TABLE IF EXISTS " + t);
      expect(sums.window, JSON.stringify(sums)).toBe(sums.copy);
    },
  );
});

describe.skipIf(MY === undefined)("window copies on MySQL", () => {
  const url = MY as string;
  const table = "adv_window_order";
  const values = [1e15, 0.0625, -0.0625, -1e15, 1e-18];
  beforeAll(async () => {
    await remote("mysql", url, "DROP TABLE IF EXISTS " + table);
    await remote(
      "mysql",
      url,
      "CREATE TABLE " +
        table +
        " (id INT PRIMARY KEY, amount DOUBLE, at DATE NOT NULL, payload VARCHAR(300), INDEX by_amount (amount, at))",
    );
    await remote(
      "mysql",
      url,
      "INSERT INTO " +
        table +
        " VALUES " +
        values
          .map((v, i) => "(" + (i + 1) + ", " + v + ", '2025-01-01', REPEAT('x', 200))")
          .join(", "),
    );
  });
  afterAll(async () => {
    await remote("mysql", url, "DROP TABLE IF EXISTS " + table);
  });
  it("keeps the row order of a full copy when a covering index serves the narrower select", async () => {
    const [[byKey]] = (await remote(
      "mysql",
      url,
      "SELECT SUM(amount) FROM " + table + " FORCE INDEX (PRIMARY)",
      true,
    )) as [[number]];
    const pages: string[] = [];
    for (const read of ["window", "copy"] as const) {
      const root = await project(
        { s: { type: "mysql", env: "DB", table, read, freshness: { through: "as_of" } } },
        {
          rev: metric({
            type: "aggregate",
            table: "s",
            aggregate: "sum",
            column: "amount",
            time: "at",
          }),
        },
        {
          t: {
            title: "T",
            period: { asOf: "2025-02-01", range: "all_time", compare: "none" },
            blocks: [
              { type: "kpi", id: "k", metric: "rev" },
              { type: "line", id: "m", metrics: ["rev"], grain: "month" },
            ],
          },
        },
      );
      const out = path.join(root, "dist");
      const built = await cliRun(root, ["build", "--out", out], { DB: url });
      expect(built.code, built.out).toBe(0);
      pages.push(
        await readFile(path.join(out, "t", "index.html"), "utf8").catch(() =>
          readFile(path.join(out, "t.html"), "utf8"),
        ),
      );
      if (read === "window") {
        const built = await dash(root, { DB: url });
        expect(built.data.blocks[0].value).toBe(byKey);
      }
    }
    expect(pages[0]).toBe(pages[1]);
  });
  it("keeps the same row order in a warm full copy of a table with no primary key after the dashboard changes", async () => {
    const loose = table + "_nokey";
    await remote("mysql", url, "DROP TABLE IF EXISTS " + loose);
    await remote(
      "mysql",
      url,
      "CREATE TABLE " +
        loose +
        " (position INT, amount DOUBLE, at DATE NOT NULL, payload VARCHAR(300))",
    );
    await remote(
      "mysql",
      url,
      "INSERT INTO " +
        loose +
        " VALUES " +
        values.map((v, i) => "(" + (i + 1) + ", " + v + ", '2025-01-01', 'unused')").join(", "),
    );
    try {
      const metrics = {
        rev: metric({
          type: "aggregate",
          table: "s",
          aggregate: "sum",
          column: "amount",
          time: "at",
        }),
        positions: metric({ type: "aggregate", table: "s", aggregate: "sum", column: "position" }),
      };
      const board = (more: Record<string, unknown>[]) => ({
        title: "T",
        period: { asOf: "2025-02-01", range: "all_time", compare: "none" },
        blocks: [
          { type: "kpi", id: "k", metric: "rev" },
          { type: "line", id: "m", metrics: ["rev"], grain: "month" },
          ...more,
        ],
      });
      const expanded = board([{ type: "kpi", id: "p", metric: "positions" }]);
      const source = (read: string) => ({
        s: {
          type: "mysql",
          env: "DB",
          table: loose,
          read,
          max_age: { hours: 1 },
          freshness: { through: "as_of" },
        },
      });
      const pageOf = async (root: string) => {
        const out = path.join(root, "dist");
        const built = await cliRun(root, ["build", "--out", out], { DB: url });
        expect(built.code, built.out).toBe(0);
        return readFile(path.join(out, "t", "index.html"), "utf8").catch(() =>
          readFile(path.join(out, "t.html"), "utf8"),
        );
      };
      const warm = await project(source("copy"), metrics, { t: board([]) });
      await pageOf(warm);
      await writeFile(path.join(warm, "dashboards", "t.yaml"), toYaml(expanded));
      const warmPage = await pageOf(warm);
      const windowPage = await pageOf(await project(source("window"), metrics, { t: expanded }));
      expect(warmPage).toBe(windowPage);
    } finally {
      await remote("mysql", url, "DROP TABLE IF EXISTS " + loose);
    }
  });
});
