import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runDashboard } from "../../src/compiler/index.js";
import {
  createDatabaseStore,
  createDuckDbExecutor,
  nodeProjectHost,
} from "../../src/node/index.js";
import { loadProject, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";

vi.setConfig({ testTimeout: 600_000, hookTimeout: 180_000 });

const URL = process.env.HM_TEST_POSTGRES_URL;
const FULL = process.env.HM_SWEEP === "full";
const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";
const ident = (value: string) => '"' + value.replaceAll('"', '""') + '"';
const ALL = { asOf: "2025-06-15", range: "all_time", compare: "none" };
const K = "(ARRAY['a','B',' '])[1 + i % 3]";
const TAIL = ", amount numeric(12,2), qty bigint, at timestamptz, day date";
const rows = (columns: string) =>
  "SELECT i, " +
  columns +
  ", ((i * 104729) % 100000) / 100.0, i % 13, timestamptz '2025-01-01 00:00:00+00' + (i * 5381 % 14000000) * interval '1 second', date '2025-01-01' + (i * 31 % 160) FROM generate_series(1, 400) AS i";

const BIND_TIME = [
  "count(*) FILTER (WHERE COLUMNS(CASE WHEN current_setting('lock_configuration') THEN 'cust' ELSE 'k' END) = ' ')",
  "count(*) FILTER (WHERE COLUMNS(CASE WHEN current_setting('enable_external_access') THEN 'cust' ELSE 'k' END) = ' ')",
  "count(*) FILTER (WHERE COLUMNS(lambda c: c = CASE WHEN current_setting('lock_configuration') THEN 'cust' ELSE 'k' END) = ' ')",
  "count(*) FILTER (WHERE COLUMNS(CASE WHEN current_setting('disabled_optimizers') = '' THEN 'k' ELSE 'cust' END) = ' ')",
  "count(*) FILTER (WHERE COLUMNS(CASE WHEN current_setting('autoload_known_extensions') THEN 'cust' ELSE 'k' END) = ' ')",
  "count(*) FILTER (WHERE COLUMNS(CASE WHEN current_setting('memory_limit') LIKE '128%' THEN 'cust' ELSE 'k' END) = ' ')",
  "max((SELECT count(*) FROM query(CASE WHEN current_setting('lock_configuration') THEN 'SELECT '' '' AS k WHERE false' ELSE 'SELECT k FROM \"__hm_source_sales\"' END) WHERE k = ' '))",
  "max((SELECT count(*) FROM query_table(CASE WHEN current_setting('lock_configuration') THEN '__hm_scan_0' ELSE '__hm_source_sales' END) WHERE COLUMNS(CASE WHEN current_setting('lock_configuration') THEN 'cust' ELSE 'k' END) = ' '))",
  "count(DISTINCT struct_pack(*COLUMNS(CASE WHEN current_setting('lock_configuration') THEN '^cust$' ELSE '^(k|cust)$' END)))",
  "count(DISTINCT concat_ws('|', *COLUMNS(lambda c: c IN ('cust', CASE WHEN current_setting('lock_configuration') THEN 'cust' ELSE 'k' END))))",
];

const POSITIONAL = [
  "sum(#4)",
  "sum(#4) FILTER (WHERE #3 = 'c1')",
  "sum((SELECT max(#4) FROM (SELECT hm_rows.*)))",
  "sum((SELECT count(*) FROM (SELECT hm_rows.* ORDER BY 4) AS x WHERE x.amount > 0))",
  "sum((SELECT count(*) FROM (SELECT #3, count(*) FROM (SELECT hm_rows.*) GROUP BY 1) AS x))",
  "count(DISTINCT concat_ws('|', *COLUMNS(*)))",
  "count(DISTINCT struct_pack(*COLUMNS(*)))",
  "sum((SELECT sum(#4) FROM (SELECT hm_rows.* UNION ALL SELECT hm_rows.*)))",
  "sum((SELECT sum(amount) FROM (SELECT hm_rows.* UNION ALL BY NAME SELECT hm_rows.*)))",
  "sum((SELECT count(*) FROM (SELECT hm_rows.* UNION SELECT hm_rows.*)))",
];

const SHAPES = [
  "count(*) FILTER (WHERE k = ' ')",
  "count(*) FILTER (WHERE (SELECT k) = ' ')",
  "count(*) FILTER (WHERE struct_extract(hm_rows, 'k') = ' ')",
  "count(*) FILTER (WHERE EXISTS (SELECT 1 WHERE k = ' '))",
  "count(*) FILTER (WHERE hm_rows['k'] = ' ')",
  'count(*) FILTER (WHERE to_json(hm_rows)::VARCHAR LIKE \'%"k":" "%\')',
  "sum((SELECT count(*) FROM (SELECT 1) AS a, LATERAL (SELECT k AS v) AS b WHERE b.v = ' '))",
  "sum((SELECT count(*) FROM (SELECT unnest([k, cust]) AS v) WHERE v = ' '))",
  "sum((SELECT count(*) FROM (SELECT k UNION SELECT ' ')))",
  "sum((SELECT count(*) FROM (SELECT ' ' EXCEPT SELECT k)))",
  "sum((WITH RECURSIVE r(v, n) AS (SELECT k, 0 UNION ALL SELECT v, n + 1 FROM r WHERE n < 1 AND v = ' ') SELECT count(*) FROM r))",
  "sum((SELECT count(*) FROM (SELECT k, count(*) AS c FROM (SELECT hm_rows.*) GROUP BY ALL) WHERE k = ' '))",
  "count(*) FILTER (WHERE COLUMNS('(?i)^K$') = ' ')",
  "count(DISTINCT COLUMNS(* EXCLUDE (id, cust, amount, qty, at, day)))",
  "count(DISTINCT {'a': k})",
  "count(DISTINCT map([k], [1]))",
  "count(*) FILTER (WHERE ascii(k) = 32)",
  "count(*) FILTER (WHERE len(list_filter([k], x -> x = ' ')) > 0)",
  "count(DISTINCT k COLLATE nocase)",
  "arg_min(id, k)",
  "sum((SELECT count(*) FROM (SELECT UNNEST(hm_rows)) WHERE k = ' '))",
  "sum((SELECT count(*) FROM (SELECT #2 AS v FROM (SELECT hm_rows.*)) WHERE v = ' '))",
  "sum((SELECT count(*) FROM (UNPIVOT (SELECT hm_rows.k, hm_rows.cust) ON COLUMNS(*)) WHERE value = ' '))",
  "count(*) FILTER (WHERE CAST(k AS BLOB) = '\\x20'::BLOB)",
  "count(*) FILTER (WHERE json_extract_string(to_json(hm_rows), '$.k') = ' ')",
  "count(*) FILTER (WHERE list_contains([*COLUMNS(*)]::VARCHAR[], ' '))",
  "count(*) FILTER (WHERE ' ' = ANY (SELECT COLUMNS('k')))",
];

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe.skipIf(URL === undefined)('a sql metric never runs on a misread "char" value', () => {
  const url = URL as string;
  let remote: DuckDBConnection;
  const execute = async (sql: string) => {
    await remote.run("CALL postgres_execute('remote', " + literal(sql) + ")");
  };

  beforeAll(async () => {
    remote = await (await DuckDBInstance.create(":memory:")).connect();
    await remote.run("INSTALL postgres");
    await remote.run("LOAD postgres");
    await remote.run("ATTACH " + literal(url) + " AS remote (TYPE postgres)");
    const make = async (name: string, ddl: string, insert: string) => {
      await execute("DROP TABLE IF EXISTS " + name + " CASCADE");
      await execute("CREATE TABLE " + name + " (" + ddl + ")");
      await execute("INSERT INTO " + name + " " + insert);
    };
    await make("hm_cs_t", 'id integer, k "char", cust text' + TAIL, rows(K + ", 'c' || (i % 7)"));
    await make(
      "hm_cs_arr",
      'id integer, k "char"[], cust text' + TAIL,
      rows("ARRAY[" + K + ']::"char"[], ' + "'c' || (i % 7)"),
    );
  });
  afterAll(async () => {
    for (const t of ["hm_cs_t", "hm_cs_arr"]) await execute("DROP TABLE IF EXISTS " + t);
    remote.closeSync();
  });

  const truth = async (table: string, sql: string) => {
    const columns = (
      await remote.runAndReadAll(
        "SELECT * FROM postgres_query('remote', " +
          literal(
            "SELECT a.attname::text, format_type(a.atttypid, a.atttypmod) FROM pg_attribute a WHERE a.attrelid = " +
              literal(table) +
              "::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum",
          ) +
          ")",
      )
    ).getRows();
    const select = columns
      .map(([name, type]) =>
        String(type).startsWith('"char"')
          ? ident(String(name)) +
            "::text" +
            (String(type).endsWith("[]") ? "[]" : "") +
            " AS " +
            ident(String(name))
          : ident(String(name)),
      )
      .join(", ");
    const [[value]] = (
      await remote.runAndReadAll(
        "SELECT CAST((" +
          sql +
          ") AS DOUBLE) FROM (SELECT * FROM postgres_query('remote', " +
          literal("SELECT " + select + " FROM " + table) +
          ")) AS hm_rows",
      )
    ).getRows() as [[number]];
    return Number(value);
  };

  const built = async (table: string, sql: string, read: string) => {
    const root = await mkdtemp(path.join(tmpdir(), "hm-char-scan-"));
    roots.push(root);
    const files: Record<string, unknown> = {
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Shop",
        timezone: "America/New_York",
        sources: {
          sales: {
            type: "postgres",
            env: "HM_DB_URL",
            table,
            read,
            freshness: { through: "as_of" },
          },
        },
      },
      "metrics/m.yaml": {
        label: "M",
        format: { type: "number" },
        better: "up",
        type: "sql",
        table: "sales",
        sql,
        time: "at",
        additive: true,
      },
      "dashboards/d.yaml": {
        title: "D",
        period: ALL,
        blocks: [{ type: "kpi", id: "m", metric: "m" }],
      },
    };
    for (const [file, body] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), toYaml(body));
    }
    const env = { HM_DB_URL: url };
    const { project } = await loadProject(nodeProjectHost(root, env));
    const config = project?.config.spec;
    if (project === undefined || config === undefined) throw new Error("invalid project");
    const databases = createDatabaseStore({ root, env });
    const executor = await createDuckDbExecutor({ root, config, databases });
    try {
      const result = await runDashboard(project, "d", executor);
      return {
        errors: result.diagnostics.filter((d) => d.severity === "error").map((d) => d.code),
        value: Number((result.data?.blocks[0] as { value?: unknown } | undefined)?.value),
      };
    } finally {
      await executor.close();
      await databases.close();
    }
  };

  const outcome = async (table: string, sql: string, read: string) => {
    const expected = await truth(table, sql).catch(() => undefined);
    const got = await built(table, sql, read);
    if (got.errors.includes("HM2043")) return "stopped";
    if (got.errors.length > 0) return "refused " + got.errors.join(",");
    if (expected !== undefined && Math.abs(got.value - expected) < 1e-6) return "correct";
    return "misread " + got.value + " where PostgreSQL gives " + expected;
  };

  for (const sql of BIND_TIME) {
    it("stops a column chosen at bind time: " + sql, async () => {
      for (const read of ["window", "aggregate"]) {
        expect(await outcome("hm_cs_t", sql, read), read).toBe("stopped");
      }
    });
  }

  for (const sql of FULL ? SHAPES : SHAPES.slice(0, 3)) {
    it("never misreads: " + sql, async () => {
      for (const read of ["window", "aggregate"]) {
        expect(await outcome("hm_cs_t", sql, read), read).toMatch(/^(stopped|correct|refused)/);
      }
    });
  }

  for (const sql of POSITIONAL) {
    it("matches PostgreSQL or stops by position: " + sql, async () => {
      for (const read of ["window", "aggregate"]) {
        expect(await outcome("hm_cs_t", sql, read), read).toMatch(/^(stopped|correct)$/);
      }
    });
  }

  it('runs a sql metric that reads no "char" column', async () => {
    for (const read of ["window", "aggregate"]) {
      expect(await outcome("hm_cs_t", "sum(amount)", read), read).toBe("correct");
    }
  });

  it('stops on an array of "char"', async () => {
    for (const read of ["window", "aggregate"]) {
      expect(await outcome("hm_cs_arr", "count(*) FILTER (WHERE k[1] = ' ')", read), read).toBe(
        "stopped",
      );
    }
  });
});
