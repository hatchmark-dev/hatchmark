import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { KpiData, LineData, TableData } from "../../src/compiler/dashboard-data.js";
import { runDashboard } from "../../src/compiler/index.js";
import {
  createDatabaseStore,
  createDuckDbExecutor,
  nodeProjectHost,
} from "../../src/node/index.js";
import { loadProject, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const URL = process.env.HM_TEST_SQLSERVER_URL;
const roots: string[] = [];
afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";

const metric = (aggregate: string, column?: string, extra: Record<string, unknown> = {}) => ({
  label: "M",
  format: { type: "number" },
  better: "up",
  type: "aggregate",
  table: "sales",
  aggregate,
  ...(column === undefined ? {} : { column }),
  time: "at",
  ...extra,
});

const ALL = { asOf: "2026-01-01", range: "all_time", compare: "none" };

async function project(
  source: Record<string, unknown>,
  metrics: Record<string, unknown>,
  blocks: unknown[],
  timezone = "America/New_York",
): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "hm-mssql-"));
  roots.push(root);
  const files: Record<string, unknown> = {
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Shop",
      timezone,
      sources: {
        sales: { type: "sqlserver", env: "HM_DB_URL", freshness: { through: "as_of" }, ...source },
      },
    },
    "dashboards/d.yaml": { title: "D", period: ALL, blocks },
    ...Object.fromEntries(Object.entries(metrics).map(([n, m]) => ["metrics/" + n + ".yaml", m])),
  };
  for (const [file, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), toYaml(body));
  }
  return root;
}

async function dashboard(root: string) {
  const env = { HM_DB_URL: URL };
  const { project: loaded } = await loadProject(nodeProjectHost(root, env));
  const config = loaded?.config.spec;
  if (loaded === undefined || config === undefined) throw new Error("invalid project");
  const databases = createDatabaseStore({ root, env });
  const executor = await createDuckDbExecutor({ root, config, databases });
  try {
    return await runDashboard(loaded, "d", executor);
  } finally {
    await executor.close();
    await databases.close();
  }
}

const errors = (r: { diagnostics: { severity: string; code: string; message: string }[] }) =>
  r.diagnostics.filter((d) => d.severity === "error").map((d) => d.code + " " + d.message);

describe.skipIf(URL === undefined)("sqlserver sources", () => {
  let close = () => {};
  let execute = async (_sql: string) => {};
  let query = async (_sql: string): Promise<unknown[][]> => [];
  const tables: string[] = [];

  beforeAll(async () => {
    const instance = await DuckDBInstance.create(":memory:");
    const connection = await instance.connect();
    await connection.run("INSTALL mssql FROM community");
    await connection.run("LOAD mssql");
    await connection.run("ATTACH " + literal(URL as string) + " AS remote (TYPE mssql)");
    execute = async (sql) => {
      await connection.run("SELECT mssql_exec('remote', " + literal(sql) + ")");
    };
    query = async (sql) =>
      (
        await connection.runAndReadAll("SELECT * FROM mssql_scan('remote', " + literal(sql) + ")")
      ).getRows();
    close = () => connection.closeSync();
  });
  afterAll(async () => {
    for (const t of tables) await execute("DROP TABLE IF EXISTS " + t);
    close();
  });

  const make = async (name: string, ddl: string, insert: string) => {
    tables.push(name);
    await execute("DROP TABLE IF EXISTS " + name);
    await execute("CREATE TABLE " + name + " (" + ddl + ")");
    if (insert !== "") await execute("INSERT INTO " + name + " " + insert);
    return name;
  };

  it("stops with HM2046 when the collation folds case or trailing spaces that a dashboard groups or filters", async () => {
    const t = await make(
      "hm_fold",
      "id int PRIMARY KEY, region varchar(10), amount int, at datetimeoffset",
      "VALUES (1, 'West', 10, '2025-01-05T00:00:00+00:00'), (2, 'west', 20, '2025-01-06T00:00:00+00:00'), (3, 'WEST ', 30, '2025-01-07T00:00:00+00:00'), (4, 'East', 40, '2025-01-08T00:00:00+00:00')",
    );
    const grouped = await dashboard(
      await project({ table: t }, { revenue: metric("sum", "amount") }, [
        { type: "table", id: "by", by: ["region"], metrics: ["revenue"] },
      ]),
    );
    expect(errors(grouped).map((e) => e.slice(0, 6))).toEqual(["HM2046"]);
    expect(errors(grouped)[0]).toContain("SQL Server's collation");
    const filtered = await dashboard(
      await project(
        { table: t },
        {
          west: metric("sum", "amount", {
            filters: [{ column: "region", op: "eq", value: "West" }],
          }),
        },
        [{ type: "kpi", id: "w", metric: "west" }],
      ),
    );
    expect(errors(filtered).map((e) => e.slice(0, 6))).toEqual(["HM2046"]);
    const east = await dashboard(
      await project(
        { table: t },
        {
          east: metric("sum", "amount", {
            filters: [{ column: "region", op: "eq", value: "East" }],
          }),
        },
        [{ type: "kpi", id: "e", metric: "east" }],
      ),
    );
    expect(errors(east)).toEqual([]);
    expect(((east.data?.blocks ?? [])[0] as KpiData).value).toBe(40);
  });

  it("reads non-ASCII varchar and nvarchar text the same through a table and a query", async () => {
    const t = await make(
      "hm_text",
      "id int PRIMARY KEY, city varchar(20), label nvarchar(20), amount int, at datetimeoffset",
      "VALUES (1, 'S' + CHAR(227) + 'o Paulo', N'日本語 🎉', 5, '2025-01-05T00:00:00+00:00'), (2, 'M' + CHAR(252) + 'nchen', N'naïve', 7, '2025-01-06T00:00:00+00:00')",
    );
    for (const source of [
      { table: t },
      { query: "SELECT id, city, label, amount, at FROM " + t },
    ]) {
      const built = await dashboard(
        await project(source, { revenue: metric("sum", "amount") }, [
          { type: "table", id: "c", by: ["city"], metrics: ["revenue"] },
          { type: "table", id: "l", by: ["label"], metrics: ["revenue"] },
        ]),
      );
      expect(errors(built)).toEqual([]);
      const keys = (id: string) =>
        ((built.data?.blocks ?? []).find((b) => b.id === id) as TableData).rows
          .map((r) => r.keys[0])
          .sort();
      expect(keys("c"), JSON.stringify(source)).toEqual(["Münch" + "en", "São Paulo"].sort());
      expect(keys("l"), JSON.stringify(source)).toEqual(["naïve", "日本語 🎉"].sort());
    }
  });

  it("sums money, decimal, tinyint and bit columns exactly, and buckets datetime, datetime2 and datetimeoffset", async () => {
    const t = await make(
      "hm_kinds",
      "id int PRIMARY KEY, mo money, d38 decimal(38,10), ti tinyint, flag bit, guid uniqueidentifier, dtm datetime, dt2 datetime2(7), sdt smalldatetime, at datetimeoffset(7)",
      "SELECT TOP (500) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)), CAST(ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS money) / 3, CAST(ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS decimal(38,10)) * 1234567890.0123456789, 255, ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) % 2, NEWID(), DATEADD(hour, ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) * 7, '2025-01-01T23:59:59.997'), DATEADD(hour, ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) * 7, CAST('2025-01-01T23:59:59.9999999' AS datetime2(7))), DATEADD(hour, ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) * 7, CAST('2025-01-01T23:59:00' AS smalldatetime)), DATEADD(hour, ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) * 7, CAST('2025-01-01T23:59:59.9999999-05:00' AS datetimeoffset(7))) FROM sys.all_objects",
    );
    const sums = await query(
      "SELECT CAST(CAST(SUM(mo) AS decimal(19,4)) AS nvarchar(60)), CAST(SUM(d38) AS nvarchar(60)), CAST(SUM(CAST(ti AS int)) AS nvarchar(60)), CAST(SUM(CAST(flag AS int)) AS nvarchar(60)) FROM " +
        t,
    );
    const built = await dashboard(
      await project(
        { table: t },
        {
          money: metric("sum", "mo"),
          wide: metric("sum", "d38"),
          tiny: metric("sum", "ti"),
          flags: metric("count", undefined, {
            filters: [{ column: "flag", op: "eq", value: true }],
          }),
          by_dtm: metric("count", undefined, { time: "dtm" }),
          by_dt2: metric("count", undefined, { time: "dt2" }),
          by_sdt: metric("count", undefined, { time: "sdt" }),
          by_at: metric("count", undefined, { time: "at" }),
          guids: metric("count_distinct", "guid"),
        },
        [
          { type: "kpi", id: "money", metric: "money" },
          { type: "kpi", id: "wide", metric: "wide" },
          { type: "kpi", id: "tiny", metric: "tiny" },
          { type: "kpi", id: "flags", metric: "flags" },
          { type: "kpi", id: "guids", metric: "guids" },
          { type: "line", id: "dtm", metrics: ["by_dtm"], grain: "day" },
          { type: "line", id: "dt2", metrics: ["by_dt2"], grain: "day" },
          { type: "line", id: "sdt", metrics: ["by_sdt"], grain: "day" },
          { type: "line", id: "at", metrics: ["by_at"], grain: "day" },
        ],
        "UTC",
      ),
    );
    expect(errors(built)).toEqual([]);
    const kpi = (id: string) =>
      ((built.data?.blocks ?? []).find((b) => b.id === id) as KpiData).value;
    expect(kpi("money")).toBe(Number(sums[0]?.[0]));
    expect(kpi("wide")).toBe(Number(sums[0]?.[1]));
    expect(kpi("tiny")).toBe(Number(sums[0]?.[2]));
    expect(kpi("flags")).toBe(Number(sums[0]?.[3]));
    expect(kpi("guids")).toBe(500);
    for (const [id, column, convert] of [
      ["dtm", "dtm", "dtm"],
      ["dt2", "dt2", "dt2"],
      ["sdt", "sdt", "sdt"],
      ["at", "at", "SWITCHOFFSET(at, '+00:00')"],
    ] as const) {
      const days = await query(
        "SELECT CONVERT(char(10), " +
          convert +
          ", 23), COUNT(*) FROM " +
          t +
          " GROUP BY CONVERT(char(10), " +
          convert +
          ", 23)",
      );
      const line = (built.data?.blocks ?? []).find((b) => b.id === id) as LineData;
      const got: Record<string, number> = {};
      line.axis.buckets.forEach((bucket, i) => {
        const v = line.series[0]?.values[i];
        if (typeof v === "number" && v !== 0) got[bucket] = v;
      });
      expect(got, column).toEqual(
        Object.fromEntries(days.map((d) => [String(d[0]), Number(d[1])])),
      );
    }
  });

  it("reads one statement of a query, with brackets, strings and comments, and refuses a batch", async () => {
    const t = await make(
      "hm_stmt",
      "id int PRIMARY KEY, [a;b] int, at datetimeoffset",
      "VALUES (1, 4, '2025-01-05T00:00:00+00:00'), (2, 6, '2025-01-06T00:00:00+00:00')",
    );
    const one = await dashboard(
      await project(
        {
          query:
            "/* one /* nested */ comment */ SELECT id, [a;b] AS amount, at FROM " +
            t +
            " WHERE ';' <> 'x'; -- end",
        },
        { revenue: metric("sum", "amount") },
        [{ type: "kpi", id: "r", metric: "revenue" }],
      ),
    );
    expect(errors(one)).toEqual([]);
    expect(((one.data?.blocks ?? [])[0] as KpiData).value).toBe(10);
    for (const batch of [
      "DELETE FROM " + t + "; SELECT id, [a;b] AS amount, at FROM " + t,
      "SELECT id, [a;b] AS amount, at FROM " + t + "; SELECT 1",
    ]) {
      const refused = await dashboard(
        await project({ query: batch }, { revenue: metric("sum", "amount") }, [
          { type: "kpi", id: "r", metric: "revenue" },
        ]),
      );
      expect(errors(refused)[0], batch).toContain("holds more than one statement");
    }
    expect((await query("SELECT COUNT(*) FROM " + t))[0]?.[0]).toBe(2);
  });
});
