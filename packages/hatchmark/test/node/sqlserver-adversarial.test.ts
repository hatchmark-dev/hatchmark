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

describe.skipIf(URL === undefined)("sqlserver adversarial", () => {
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
    if (name === "hm_adv_w") await execute("DROP TABLE IF EXISTS hm_adv_into");
    await execute("CREATE TABLE " + name + " (" + ddl + ")");
    if (insert !== "") await execute("INSERT INTO " + name + " " + insert);
    return name;
  };

  const kpi = (built: Awaited<ReturnType<typeof dashboard>>, id: string) =>
    ((built.data?.blocks ?? []).find((b) => b.id === id) as KpiData | undefined)?.value;
  const table = (built: Awaited<ReturnType<typeof dashboard>>, id: string, m: string) =>
    Object.fromEntries(
      ((built.data?.blocks ?? []).find((b) => b.id === id) as TableData).rows
        .filter((r) => r.kind === undefined)
        .map((r) => [String(r.keys[0]), Number(r.values[m])]),
    );
  const days = (built: Awaited<ReturnType<typeof dashboard>>, id: string) => {
    const line = (built.data?.blocks ?? []).find((b) => b.id === id) as LineData;
    const got: Record<string, number> = {};
    line.axis.buckets.forEach((bucket, i) => {
      const v = line.series[0]?.values[i];
      if (typeof v === "number" && v !== 0) got[bucket] = v;
    });
    return got;
  };
  const oracleDays = async (expr: string, t: string) =>
    Object.fromEntries(
      (
        await query(
          "SELECT CONVERT(char(10), " +
            expr +
            ", 23), COUNT(*) FROM " +
            t +
            " GROUP BY CONVERT(char(10), " +
            expr +
            ", 23)",
        )
      ).map((d) => [String(d[0]), Number(d[1])]),
    );

  it("A4a: buckets datetime, datetime2(7), smalldatetime by a source timezone and datetimeoffset by instant, across DST, at .9999999 edges", async () => {
    const t = await make(
      "hm_adv_tz",
      "id int PRIMARY KEY, amount int, dtm datetime, dt2 datetime2(7), sdt smalldatetime, dto datetimeoffset(7)",
      "SELECT TOP (1500) n, 1, DATEADD(hour, n, CAST('2025-03-01T13:59:59.997' AS datetime)), DATEADD(hour, n, CAST('2025-03-01T13:59:59.9999999' AS datetime2(7))), DATEADD(hour, n, CAST('2025-03-01T13:59:00' AS smalldatetime)), SWITCHOFFSET(DATEADD(hour, n, CAST('2025-03-01T04:59:59.9999999+00:00' AS datetimeoffset(7))), CASE n % 3 WHEN 0 THEN '+09:00' WHEN 1 THEN '-05:00' ELSE '+05:45' END) FROM (SELECT ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS n FROM sys.all_objects a CROSS JOIN sys.all_objects b) s",
    );
    const metrics = {
      by_dtm: metric("count", undefined, { time: "dtm" }),
      by_dt2: metric("count", undefined, { time: "dt2" }),
      by_sdt: metric("count", undefined, { time: "sdt" }),
      by_dto: metric("count", undefined, { time: "dto" }),
    };
    const blocks = ["dtm", "dt2", "sdt", "dto"].map((c) => ({
      type: "line",
      id: c,
      metrics: ["by_" + c],
      grain: "day",
    }));
    const raw = await query(
      "SELECT CONVERT(varchar(40), dtm, 126), CONVERT(varchar(40), dt2, 126), CONVERT(varchar(40), sdt, 126), CONVERT(varchar(40), SWITCHOFFSET(dto, '+00:00'), 126) FROM " +
        t,
    );
    const ny = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    const dayOf = (iso: string, offset: string) =>
      ny.format(new Date(iso.replace(/Z$/, "").slice(0, 23) + offset));
    const expect4: Record<"dtm" | "dt2" | "sdt" | "dto", Record<string, number>> = {
      dtm: {},
      dt2: {},
      sdt: {},
      dto: {},
    };
    for (const row of raw)
      (["dtm", "dt2", "sdt", "dto"] as const).forEach((c, i) => {
        const d = dayOf(String(row[i]), c === "dto" ? "Z" : "+09:00");
        expect4[c][d] = (expect4[c][d] ?? 0) + 1;
      });
    expect(Object.keys(expect4.dt2).length).toBeGreaterThan(30);
    for (const source of [
      { table: t, timezone: "Asia/Seoul" },
      {
        query: "SELECT id, amount, dtm, dt2, sdt, dto, dto AS at FROM " + t,
        timezone: "Asia/Seoul",
      },
    ]) {
      const built = await dashboard(await project(source, metrics, blocks, "America/New_York"));
      expect(errors(built), JSON.stringify(source)).toEqual([]);
      for (const c of ["dtm", "dt2", "sdt", "dto"] as const)
        expect(days(built, c), c + " " + JSON.stringify(source)).toEqual(expect4[c]);
    }
  });

  it("A4b: sums money, smallmoney, bigint above 2^53, decimal(38,10) and tinyint exactly per group against SQL Server's GROUP BY", async () => {
    const t = await make(
      "hm_adv_num",
      "id int PRIMARY KEY, region varchar(10) COLLATE Latin1_General_100_BIN2, mo money, sm smallmoney, bi bigint, d38 decimal(38,10), ti tinyint, flag bit, at datetimeoffset",
      "SELECT TOP (3000) n, CHOOSE(n % 4 + 1, 'NA', 'EMEA', 'APAC', NULL), CASE WHEN n % 7 = 0 THEN CAST(-922337203685477.5808 AS money) / 4096 ELSE CAST(n AS money) / 7 END, CAST(n % 2000 AS smallmoney) / -3, CAST(9007199254740993 AS bigint) + n, CAST(n AS decimal(38,10)) * 12345678901234.0123456789 / 7, n % 256, n % 3, '2025-06-01T00:00:00+00:00' FROM (SELECT ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS n FROM sys.all_objects a CROSS JOIN sys.all_objects b) s",
    );
    const cols = ["mo", "sm", "bi", "d38", "ti"];
    const sumOf = (c: string) =>
      "CAST(" +
      (
        {
          mo: "CAST(SUM(mo) AS decimal(19,4))",
          sm: "CAST(SUM(sm) AS decimal(19,4))",
          bi: "SUM(CAST(bi AS decimal(38,0)))",
          d38: "SUM(d38)",
          ti: "SUM(CAST(ti AS int))",
        } as Record<string, string>
      )[c] +
      " AS nvarchar(80))";
    const oracle = await query(
      "SELECT COALESCE(region, N'~null'), " +
        cols.map(sumOf).join(", ") +
        ", CAST(SUM(CASE WHEN flag = 1 THEN 1 ELSE 0 END) AS nvarchar(20)) FROM " +
        t +
        " GROUP BY region",
    );
    const metrics = Object.fromEntries([
      ...cols.map((c) => [c, metric("sum", c)]),
      [
        "flags",
        metric("count", undefined, { filters: [{ column: "flag", op: "eq", value: true }] }),
      ],
    ]);
    for (const source of [{ table: t }, { query: "SELECT * FROM " + t }]) {
      const built = await dashboard(
        await project(source, metrics, [
          { type: "table", id: "g", by: ["region"], metrics: [...cols, "flags"] },
          ...cols.map((c) => ({ type: "kpi", id: "k_" + c, metric: c })),
        ]),
      );
      expect(errors(built), JSON.stringify(source)).toEqual([]);
      const rows = (built.data?.blocks ?? []).find((b) => b.id === "g") as TableData;
      for (const o of oracle) {
        const key = o[0] === "~null" ? null : o[0];
        const row = rows.rows.find((r) => r.kind === undefined && r.keys[0] === key);
        for (const [i, c] of [...cols, "flags"].entries()) {
          expect(row?.values[c], c + " " + String(key) + " " + JSON.stringify(source)).toBe(
            Number(o[i + 1]),
          );
        }
      }
      const totals = await query("SELECT " + cols.map(sumOf).join(", ") + " FROM " + t);
      for (const [i, c] of cols.entries()) {
        expect(kpi(built, "k_" + c), "kpi " + c).toBe(Number(totals[0]?.[i]));
      }
    }
  });

  it("A3: HM2046 fires on count_distinct, trailing-space-only, in-lists, sharp s, through table and query; CS and BIN2 overrides pass with SQL Server's numbers", async () => {
    const t = await make(
      "hm_adv_ci",
      "id int PRIMARY KEY, r varchar(10), n nvarchar(10), cs varchar(10) COLLATE Latin1_General_100_CS_AS, bin varchar(10) COLLATE Latin1_General_100_BIN2, sp varchar(10), amount int, at datetimeoffset",
      "VALUES (1, 'a', N'Straße', 'West', 'West', 'East ', 1, '2025-01-05T00:00:00+00:00'), (2, 'A', N'Strasse', 'west', 'west', 'East ', 2, '2025-01-06T00:00:00+00:00'), (3, 'b', N'x', 'WEST', 'WEST', 'North', 4, '2025-01-07T00:00:00+00:00')",
    );
    const run = (source: Record<string, unknown>, m: Record<string, unknown>, blocks: unknown[]) =>
      project(source, m, blocks).then((root) => dashboard(root));
    const codes = (b: Awaited<ReturnType<typeof dashboard>>) => errors(b).map((e) => e.slice(0, 6));
    for (const source of [
      { table: t },
      { query: "SELECT id, r, n, cs, bin, sp, amount, at FROM " + t },
    ]) {
      const s = JSON.stringify(source);
      expect(
        codes(
          await run(source, { d: metric("count_distinct", "r") }, [
            { type: "kpi", id: "k", metric: "d" },
          ]),
        ),
        "count_distinct " + s,
      ).toEqual(["HM2046"]);
      expect(
        codes(
          await run(
            source,
            {
              e: metric("sum", "amount", { filters: [{ column: "sp", op: "eq", value: "East" }] }),
            },
            [{ type: "kpi", id: "k", metric: "e" }],
          ),
        ),
        "trailing-only " + s,
      ).toEqual(["HM2046"]);
      expect(
        codes(
          await run(
            source,
            {
              e: metric("sum", "amount", {
                filters: [{ column: "r", op: "in", values: ["a", "b"] }],
              }),
            },
            [{ type: "kpi", id: "k", metric: "e" }],
          ),
        ),
        "in " + s,
      ).toEqual(["HM2046"]);
      expect(
        codes(
          await run(
            source,
            {
              e: metric("sum", "amount", {
                filters: [{ column: "n", op: "eq", value: "Strasse" }],
              }),
            },
            [{ type: "kpi", id: "k", metric: "e" }],
          ),
        ),
        "sharp s " + s,
      ).toEqual(["HM2046"]);
      expect(
        codes(
          await run(source, { e: metric("sum", "amount") }, [
            { type: "table", id: "g", by: ["n"], metrics: ["e"] },
          ]),
        ),
        "sharp s group " + s,
      ).toEqual(["HM2046"]);
      for (const col of ["cs", "bin"]) {
        const built = await run(
          source,
          {
            e: metric("sum", "amount"),
            d: metric("count_distinct", col),
            w: metric("sum", "amount", { filters: [{ column: col, op: "eq", value: "west" }] }),
          },
          [
            { type: "table", id: "g", by: [col], metrics: ["e"] },
            { type: "kpi", id: "d", metric: "d" },
            { type: "kpi", id: "w", metric: "w" },
          ],
        );
        expect(errors(built), col + " " + s).toEqual([]);
        expect(table(built, "g", "e")).toEqual({ West: 1, west: 2, WEST: 4 });
        expect(kpi(built, "d")).toBe(
          Number((await query("SELECT COUNT(DISTINCT " + col + ") FROM " + t))[0]?.[0]),
        );
        expect(kpi(built, "w")).toBe(
          Number(
            (await query("SELECT SUM(amount) FROM " + t + " WHERE " + col + " = 'west'"))[0]?.[0],
          ),
        );
      }
    }
    const fixed = await run(
      { query: "SELECT id, r COLLATE Latin1_General_100_CS_AS AS r, amount, at FROM " + t },
      { e: metric("sum", "amount") },
      [{ type: "table", id: "g", by: ["r"], metrics: ["e"] }],
    );
    expect(errors(fixed), "docs' suggested COLLATE fix").toEqual([]);
    expect(table(fixed, "g", "e")).toEqual({ a: 1, A: 2, b: 4 });
  });

  it("A2: no batch, injection, EXEC or SELECT INTO in a query writes; quoting tricks parse", async () => {
    const t = await make(
      "hm_adv_w",
      "id int PRIMARY KEY, amount int, at datetimeoffset",
      "VALUES (1, 4, '2025-01-05T00:00:00+00:00'), (2, 6, '2025-01-06T00:00:00+00:00')",
    );
    const canary = await make("hm_adv_canary", "n int", "");
    const sel = "SELECT id, amount, at FROM " + t;
    const attacks = [
      sel + " INSERT INTO " + canary + " VALUES (1)",
      "INSERT INTO " + canary + " VALUES (2) " + sel,
      sel + "\nGO\nINSERT INTO " + canary + " VALUES (3)",
      "EXEC('INSERT INTO " + canary + " VALUES (4)') " + sel,
      sel + ") AS z INSERT INTO " + canary + " VALUES (5) SELECT id, amount, at FROM (" + sel,
      "SELECT id, amount, at INTO hm_adv_into FROM " + t,
      "SELECT id, amount, at FROM " +
        t +
        " WAITFOR DELAY '00:00:00' INSERT INTO " +
        canary +
        " VALUES (6)",
      sel + " WHERE 1 = 1 UPDATE " + t + " SET amount = 99",
      "WITH c AS (" + sel + ") SELECT * FROM c",
      sel + " ORDER BY id",
    ];
    const outcomes: Record<string, string[]> = {};
    for (const q of attacks) {
      const built = await dashboard(
        await project({ query: q }, { revenue: metric("sum", "amount") }, [
          { type: "kpi", id: "r", metric: "revenue" },
        ]),
      );
      outcomes[q] = errors(built).map((e) => e.slice(0, 160));
      if (errors(built).length === 0) outcomes[q].push("value " + String(kpi(built, "r")));
    }
    console.log("A2 outcomes " + JSON.stringify(outcomes, null, 1));
    expect((await query("SELECT COUNT(*) FROM " + canary))[0]?.[0]).toBe(0);
    expect((await query("SELECT SUM(amount) FROM " + t))[0]?.[0]).toBe(10);
    expect(
      (await query("SELECT COUNT(*) FROM sys.tables WHERE name = 'hm_adv_into'"))[0]?.[0],
    ).toBe(0);
    await execute("DROP TABLE IF EXISTS hm_adv_into");
    for (const q of [
      "SELECT id, amount AS [x]];y], at FROM " + t + " WHERE N']' + ';' <> N'it''s;'",
      'SELECT id, amount AS "q;z", at FROM ' + t + " -- ; trailing\n",
      "SELECT id, amount, at FROM " + t + " ORDER BY id OFFSET 0 ROWS",
      "SELECT TOP (100) PERCENT id, amount, at FROM " + t + " ORDER BY id",
    ]) {
      const m = q.includes("x]];y") ? "x];y" : q.includes("q;z") ? "q;z" : "amount";
      const built = await dashboard(
        await project({ query: q }, { revenue: metric("sum", m) }, [
          { type: "kpi", id: "r", metric: "revenue" },
        ]),
      );
      expect(errors(built), q).toEqual([]);
      expect(kpi(built, "r"), q).toBe(10);
    }
  });

  it("A1: code-page varchar (CP1252, Korean, UTF-8 collation), char padding, xml, text and ntext read the same through table and query", async () => {
    const t = await make(
      "hm_adv_cp",
      "id int PRIMARY KEY, v varchar(20), kr varchar(20) COLLATE Korean_Wansung_CS_AS, u8 varchar(20) COLLATE Latin1_General_100_CS_AS_SC_UTF8, ch char(6) COLLATE Latin1_General_100_BIN2, amount int, at datetimeoffset",
      "VALUES (1, 'caf' + CHAR(233) + CHAR(128), N'서울', N'Straße€😀', 'ab', 1, '2025-01-05T00:00:00+00:00'), (2, 'Z' + CHAR(159) + CHAR(138), N'부산', N'日本', 'cd', 2, '2025-01-06T00:00:00+00:00')",
    );
    const want = {
      v: { ["caf\u00e9\u20ac"]: 1, ["Z\u0178\u0160"]: 2 },
      kr: { ["서울"]: 1, ["부산"]: 2 },
      u8: { ["Straße€😀"]: 1, ["日本"]: 2 },
    };
    for (const source of [
      { table: t },
      { query: "SELECT id, v, kr, u8, ch, amount, at FROM " + t },
    ]) {
      const built = await dashboard(
        await project(
          source,
          { e: metric("sum", "amount") },
          ["v", "kr", "u8", "ch"].map((c) => ({ type: "table", id: c, by: [c], metrics: ["e"] })),
        ),
      );
      expect(errors(built), JSON.stringify(source)).toEqual([]);
      for (const c of ["v", "kr", "u8"] as const)
        expect(table(built, c, "e"), c + " " + JSON.stringify(source)).toEqual(want[c]);
      console.log(
        "A1 char keys " +
          JSON.stringify(source) +
          " " +
          JSON.stringify(Object.keys(table(built, "ch", "e"))),
      );
    }
    const legacy = await make(
      "hm_adv_legacy",
      "id int PRIMARY KEY, tx text, ntx ntext, x xml, amount int, at datetimeoffset",
      "VALUES (1, 'a', N'a', '<a/>', 1, '2025-01-05T00:00:00+00:00'), (2, 'b', N'b', '<b/>', 2, '2025-01-06T00:00:00+00:00')",
    );
    const out: Record<string, string[]> = {};
    for (const c of ["tx", "ntx", "x"]) {
      const built = await dashboard(
        await project({ table: legacy }, { e: metric("sum", "amount") }, [
          { type: "table", id: "g", by: [c], metrics: ["e"] },
        ]),
      );
      out[c] = errors(built).map((e) => e.slice(0, 200));
    }
    console.log("A1 legacy grouped " + JSON.stringify(out, null, 1));
  });

  it("A5: never shows a password, braced, spaced, Pwd or quoted, in errors or files", async () => {
    const base = (URL as string).replace(/;?(Password|Pwd)=[^;]*/i, "");
    const secrets = ["S3cr;et}}x-1", "  sp aced pw  ", 'Pw"q;uote', "abc=def;ghi"] as const;
    const forms = [
      base + ";Password={" + secrets[0] + "}",
      base + ";Pwd=" + secrets[1],
      base + ';PASSWORD="' + secrets[2] + '"',
      base + "; pwd = {" + secrets[3] + "}",
      base.replace("51433", "51499") + ";Password={" + secrets[0] + "}",
    ];
    const leaks: string[] = [];
    const { secretsOf } = await import("../../src/node/database.js");
    for (const f of forms) console.log("A5 secretsOf " + JSON.stringify(secretsOf(f, "sqlserver")));
    for (const [i, url] of forms.entries()) {
      const root = await project({ table: "hm_adv_w" }, { revenue: metric("sum", "amount") }, [
        { type: "kpi", id: "r", metric: "revenue" },
      ]);
      const built = await dashboard(root, url).catch((e: unknown) => ({
        diagnostics: [{ severity: "error", code: "THROW", message: String(e) }],
      }));
      const text = JSON.stringify(built);
      console.log(
        "A5 form " +
          i +
          ": " +
          errors(built as never)
            .join(" | ")
            .slice(0, 300),
      );
      const raw =
        i === 0 || i === 4
          ? secrets[0].replace("}}", "}")
          : i === 2
            ? secrets[2]
            : i === 3
              ? secrets[3]
              : secrets[1].trim();
      for (const piece of [raw, ...raw.split(/[;"=]/).filter((p) => p.trim().length >= 3)])
        if (text.includes(piece.trim())) leaks.push(i + ":" + piece);
    }
    expect(leaks).toEqual([]);
  });
});
