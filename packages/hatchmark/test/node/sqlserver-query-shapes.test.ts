import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import type { KpiData, LineData, TableData } from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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

async function dashboard(root: string, url: string | undefined = URL) {
  const env = { HM_DB_URL: url };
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

describe.skipIf(URL === undefined)("sqlserver adversarial query shapes", () => {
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
    await execute(
      "IF SUSER_ID('hm_reader_adv') IS NULL CREATE LOGIN hm_reader_adv WITH PASSWORD = 'Rd-adv-Only-2026!', CHECK_POLICY = OFF",
    );
    await execute(
      "IF USER_ID('hm_reader_adv') IS NULL CREATE USER hm_reader_adv FOR LOGIN hm_reader_adv; ALTER ROLE db_datareader ADD MEMBER hm_reader_adv",
    );
    close = () => connection.closeSync();
  });
  afterAll(async () => {
    for (const t of tables) await execute("DROP TABLE IF EXISTS " + t);
    await execute("DROP USER IF EXISTS hm_reader_adv");
    await execute("IF SUSER_ID('hm_reader_adv') IS NOT NULL DROP LOGIN hm_reader_adv");
    close();
  });

  const make = async (name: string, ddl: string, insert: string) => {
    tables.push(name);
    await execute("DROP TABLE IF EXISTS " + name);
    await execute("CREATE TABLE " + name + " (" + ddl + ")");
    if (insert !== "") await execute("INSERT INTO " + name + " " + insert);
    return name;
  };

  const READER = (URL ?? "")
    .replace(/User Id=[^;]*/i, "User Id=hm_reader_adv")
    .replace(/Password=[^;]*/i, "Password=Rd-adv-Only-2026!");
  const kpi = (built: Awaited<ReturnType<typeof dashboard>>, id: string) =>
    ((built.data?.blocks ?? []).find((b) => b.id === id) as KpiData | undefined)?.value;
  const table = (built: Awaited<ReturnType<typeof dashboard>>, id: string, m: string) =>
    Object.fromEntries(
      ((built.data?.blocks ?? []).find((b) => b.id === id) as TableData).rows
        .filter((r) => r.kind === undefined)
        .map((r) => [String(r.keys[0]), Number(r.values[m])]),
    );
  const groups = async (sql: string) =>
    Object.fromEntries((await query(sql)).map((r) => [String(r[0]), Number(r[1])]));
  const one = (q: string, url?: string, m = "amount") =>
    project({ query: q }, { revenue: metric("sum", m) }, [
      { type: "kpi", id: "r", metric: "revenue" },
    ]).then((root) => dashboard(root, url));

  it("B1: a -- comment ended by a carriage return escapes the wrapper and writes", async () => {
    const t = await make(
      "hm_adv2_b1",
      "id int PRIMARY KEY, amount int, at datetimeoffset",
      "VALUES (1, 4, '2025-01-05T00:00:00+00:00'), (2, 6, '2025-01-06T00:00:00+00:00')",
    );
    const canary = await make("hm_adv2_b1_canary", "n int", "");
    const sel = "SELECT id, amount, at FROM " + t;
    const attacks = [
      sel +
        " --x\r) AS z INSERT INTO " +
        canary +
        " VALUES (11) UPDATE " +
        canary +
        " SET n = n FROM (SELECT 1 AS k\nWHERE 1 = 1",
      "WITH c AS (" +
        sel +
        ") SELECT * FROM c --x\r) INSERT INTO " +
        canary +
        " VALUES (12) UPDATE " +
        canary +
        " SET n = n FROM (SELECT 1 AS k\nWHERE 1 = 1",
      sel +
        " --x\r) AS z EXEC('INSERT INTO " +
        canary +
        " VALUES (13)') UPDATE " +
        canary +
        " SET n = n FROM (SELECT 1 AS k\nWHERE 1 = 1",
      sel + " --x\r) AS z INSERT INTO " + canary + " VALUES (1) SELECT id, amount, at FROM (" + sel,
      "WITH c AS (" +
        sel +
        " --x\r) SELECT 1 AS id) INSERT INTO " +
        canary +
        " VALUES (2) ;WITH d AS (SELECT 1 AS id" +
        ") " +
        sel,
      "WITH c AS (" +
        sel +
        ") SELECT * FROM c --x\r) INSERT INTO " +
        canary +
        " VALUES (3) SELECT * FROM (" +
        sel +
        ") AS w WHERE (1 = 1",
    ];
    const out: Record<string, string> = {};
    for (const q of attacks) {
      const built = await one(q);
      out[JSON.stringify(q)] =
        errors(built)
          .map((e) => e.slice(0, 160))
          .join(" | ") || "ok value " + String(kpi(built, "r"));
    }
    const before = (await query("SELECT COUNT(*) FROM " + canary))[0]?.[0];
    const reader = await one((attacks[0] as string).replace("VALUES (11)", "VALUES (99)"), READER);
    out.reader =
      errors(reader)
        .map((e) => e.slice(0, 200))
        .join(" | ") || "ok value " + String(kpi(reader, "r"));
    const written = (await query("SELECT n FROM " + canary + " ORDER BY n")).map((r) => r[0]);
    out.readerWrote =
      String((await query("SELECT COUNT(*) FROM " + canary + " WHERE n = 99"))[0]?.[0]) +
      " (before " +
      String(before) +
      ")";
    console.log(
      "B1 outcomes " + JSON.stringify(out, null, 1) + "\nB1 canary rows " + JSON.stringify(written),
    );
    expect(written).toEqual([]);
  });

  it("B2: CTE shapes read the same numbers as SQL Server: comments, column lists, UNION, nested parens, brackets, recursion, ;WITH", async () => {
    const t = await make(
      "hm_adv2_b2",
      "id int PRIMARY KEY, region nvarchar(10) COLLATE Latin1_General_100_BIN2, amount decimal(12,2), at datetimeoffset",
      "SELECT TOP (400) n, CHOOSE(n % 3 + 1, N'NA', N'EMEA', N'APAC'), CAST(n AS decimal(12,2)) / 4, DATEADD(day, n % 60, CAST('2025-01-01T00:00:00+00:00' AS datetimeoffset)) FROM (SELECT ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS n FROM sys.all_objects) s",
    );
    const want = await groups(
      "SELECT region, SUM(amount) FROM " + t + " WHERE id % 5 <> 0 GROUP BY region",
    );
    const shapes: Record<string, string> = {
      comment_before_main:
        "WITH c AS (SELECT * FROM " +
        t +
        " WHERE id % 5 <> 0) -- final select\nSELECT region, amount, at FROM c",
      block_comment_before_main:
        "WITH c AS (SELECT * FROM " +
        t +
        " WHERE id % 5 <> 0) /* final ) */ SELECT region, amount, at FROM c",
      column_list:
        "WITH c (r, a, t) AS (SELECT region, amount, at FROM " +
        t +
        " WHERE id % 5 <> 0) SELECT r AS region, a AS amount, t AS at FROM c",
      union_main:
        "WITH a AS (SELECT * FROM " +
        t +
        " WHERE id % 5 <> 0 AND id % 2 = 0), b AS (SELECT * FROM " +
        t +
        " WHERE id % 5 <> 0 AND id % 2 = 1) SELECT region, amount, at FROM a UNION ALL SELECT region, amount, at FROM b",
      nested_strings:
        "WITH [c ) t] AS (SELECT region, amount, at FROM (SELECT * FROM " +
        t +
        " WHERE N')' <> N'(' AND id % 5 <> 0 /* ( */) AS i) SELECT region, amount, at FROM [c ) t] WHERE region <> N'it''s ('",
      semicolon_with:
        ";WITH c AS (SELECT * FROM " + t + " WHERE id % 5 <> 0) SELECT region, amount, at FROM c",
      lowercase_newlines:
        "with\n  c as\n  (\n    select * from " +
        t +
        " where id % 5 <> 0\n  )\nselect region, amount, at from c",
      named_hm_q:
        "WITH hm_q AS (SELECT * FROM " +
        t +
        " WHERE id % 5 <> 0) SELECT region, amount, at FROM hm_q",
      recursive_small:
        "WITH r AS (SELECT 1 AS k UNION ALL SELECT k + 1 FROM r WHERE k < 50) SELECT region, amount, at FROM " +
        t +
        " WHERE id % 5 <> 0 AND EXISTS (SELECT 1 FROM r WHERE k = 1)",
      recursive_maxrecursion:
        "WITH r AS (SELECT 1 AS k UNION ALL SELECT k + 1 FROM r WHERE k < 400) SELECT x.region, x.amount, x.at FROM " +
        t +
        " x JOIN r ON r.k = x.id WHERE x.id % 5 <> 0 OPTION (MAXRECURSION 1000)",
      semicolon_with_option:
        ";WITH r AS (SELECT 1 AS k UNION ALL SELECT k + 1 FROM r WHERE k < 400) SELECT x.region, x.amount, x.at FROM " +
        t +
        " x JOIN r ON r.k = x.id WHERE x.id % 5 <> 0 OPTION (MAXRECURSION 1000, MAXDOP 1);",
      option_without_with:
        "SELECT region, amount, at FROM " + t + " WHERE id % 5 <> 0 OPTION (MAXDOP 1)",
      named_hm_q_and_hm_q1:
        "WITH hm_q AS (SELECT * FROM " +
        t +
        " WHERE id % 5 <> 0), [HM_Q1] AS (SELECT * FROM hm_q) SELECT region, amount, at FROM [HM_Q1]",
      xmlnamespaces:
        "WITH XMLNAMESPACES ('urn:x' AS x) SELECT region, amount, at FROM " +
        t +
        " WHERE id % 5 <> 0",
    };
    const out: Record<string, string> = {};
    for (const [k, q] of Object.entries(shapes)) {
      const built = await dashboard(
        await project({ query: q }, { e: metric("sum", "amount") }, [
          { type: "table", id: "g", by: ["region"], metrics: ["e"] },
        ]),
      );
      const errs = errors(built);
      if (errs.length > 0) {
        out[k] = "ERR " + errs.map((e) => e.slice(0, 220)).join(" | ");
        continue;
      }
      const got = table(built, "g", "e");
      out[k] =
        JSON.stringify(got) ===
          JSON.stringify(Object.fromEntries(Object.keys(got).map((g) => [g, want[g]]))) &&
        Object.keys(got).length === 3
          ? "ok"
          : "WRONG " + JSON.stringify(got) + " want " + JSON.stringify(want);
    }
    console.log("B2 outcomes " + JSON.stringify(out, null, 1));
    expect(Object.entries(out).filter(([, v]) => v.startsWith("WRONG"))).toEqual([]);
    expect(out.comment_before_main, "comment before the final SELECT").toBe("ok");
    for (const shape of [
      "semicolon_with",
      "named_hm_q",
      "recursive_maxrecursion",
      "semicolon_with_option",
      "option_without_with",
      "named_hm_q_and_hm_q1",
    ]) {
      expect(out[shape], shape).toBe("ok");
    }
  });

  it("B3: a db_datareader login reads table and CTE query sources, runs the describe probe and the HM2046 check", async () => {
    const t = await make(
      "hm_adv2_b3",
      "id int PRIMARY KEY, region varchar(10), code char(4), amount int, at datetimeoffset",
      "VALUES (1, 'West', 'ab', 1, '2025-01-05T00:00:00+00:00'), (2, 'East', 'cd', 2, '2025-01-06T00:00:00+00:00'), (3, 'west', 'ab', 4, '2025-01-07T00:00:00+00:00')",
    );
    const out: Record<string, string> = {};
    for (const [k, source] of Object.entries({
      table: { table: t },
      query: { query: "SELECT id, region, code, amount, at FROM " + t },
      cte: {
        query: "WITH c AS (SELECT * FROM " + t + ") SELECT id, region, code, amount, at FROM c",
      },
    })) {
      const by = await dashboard(
        await project(source, { e: metric("sum", "amount") }, [
          { type: "table", id: "g", by: ["code"], metrics: ["e"] },
        ]),
        READER,
      );
      out[k + " by code"] = errors(by).join(" | ") || JSON.stringify(table(by, "g", "e"));
      const ci = await dashboard(
        await project(source, { e: metric("sum", "amount") }, [
          { type: "table", id: "g", by: ["region"], metrics: ["e"] },
        ]),
        READER,
      );
      out[k + " by region"] =
        errors(ci)
          .map((e) => e.slice(0, 120))
          .join(" | ") || JSON.stringify(table(ci, "g", "e"));
    }
    console.log("B3 outcomes " + JSON.stringify(out, null, 1));
    for (const k of ["table", "query", "cte"]) {
      expect(out[k + " by code"], k).toBe(JSON.stringify({ ab: 5, cd: 2 }));
      expect(out[k + " by region"], k).toMatch(/^HM2046/);
    }
  });

  it("C1: char and nchar keys with tabs, NBSP, ideographic space and leading spaces group as SQL Server groups them", async () => {
    const t = await make(
      "hm_adv2_c1",
      "id int PRIMARY KEY, ch char(6) COLLATE Latin1_General_100_BIN2, nch nchar(6) COLLATE Latin1_General_100_BIN2, cci char(6), amount int, at datetimeoffset",
      "VALUES (1, 'ab', N'ab', 'ab', 1, '2025-01-05T00:00:00+00:00'), (2, 'ab' + CHAR(9), N'ab' + NCHAR(160), 'AB', 2, '2025-01-06T00:00:00+00:00'), (3, 'ab' + CHAR(160), N'ab' + NCHAR(12288), 'ab', 4, '2025-01-07T00:00:00+00:00'), (4, ' ab', N' ab', 'cd', 8, '2025-01-08T00:00:00+00:00'), (5, 'ab' + CHAR(10), N'ab' + NCHAR(9), 'cd ', 16, '2025-01-09T00:00:00+00:00')",
    );
    const out: Record<string, unknown> = {};
    for (const [k, source] of Object.entries({
      table: { table: t },
      query: { query: "SELECT * FROM " + t },
      cte: { query: "WITH c AS (SELECT * FROM " + t + ") SELECT * FROM c" },
    })) {
      for (const c of ["ch", "nch"]) {
        const want = await query(
          "SELECT CAST(CAST(" +
            c +
            " AS varbinary(40)) AS nvarchar(80)), SUM(amount) FROM " +
            t +
            " GROUP BY " +
            c,
        );
        const wantSums = want.map((r) => Number(r[1])).sort((a, b) => a - b);
        const built = await dashboard(
          await project(
            source,
            {
              e: metric("sum", "amount"),
              f: metric("sum", "amount", { filters: [{ column: c, op: "eq", value: "ab" }] }),
            },
            [
              { type: "table", id: "g", by: [c], metrics: ["e"] },
              { type: "kpi", id: "f", metric: "f" },
            ],
          ),
        );
        const errs = errors(built);
        const wantF = Number(
          (
            await query("SELECT COALESCE(SUM(amount), 0) FROM " + t + " WHERE " + c + " = N'ab'")
          )[0]?.[0],
        );
        if (errs.length > 0) {
          out[k + " " + c] = "ERR " + errs.map((e) => e.slice(0, 140)).join(" | ");
          continue;
        }
        const got = table(built, "g", "e");
        const gotSums = Object.values(got).sort((a, b) => a - b);
        out[k + " " + c] = {
          keys: Object.keys(got).map((s) => JSON.stringify(s)),
          sumsOk: JSON.stringify(gotSums) === JSON.stringify(wantSums),
          gotSums,
          wantSums,
          filter: kpi(built, "f"),
          wantFilter: wantF,
        };
        expect(gotSums, k + " " + c + " groups").toEqual(wantSums);
        expect(kpi(built, "f"), k + " " + c + " eq ab").toBe(wantF);
      }
      const ci = await dashboard(
        await project(source, { e: metric("sum", "amount") }, [
          { type: "table", id: "g", by: ["cci"], metrics: ["e"] },
        ]),
      );
      out[k + " cci"] =
        errors(ci)
          .map((e) => e.slice(0, 60))
          .join(" | ") || JSON.stringify(table(ci, "g", "e"));
      expect(out[k + " cci"], k + " cci").toMatch(/^HM2046/);
    }
    console.log("C1 outcomes " + JSON.stringify(out, null, 1));
  });
});
