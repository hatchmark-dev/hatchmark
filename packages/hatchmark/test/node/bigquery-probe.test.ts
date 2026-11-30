import { DuckDBInstance } from "@duckdb/node-api";
import { describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const { BQ_PROJECT: project, BQ_DATASET: dataset, HM_TEST_BIGQUERY_TOKEN: token } = process.env;
const lit = (s: string) => "'" + s.replaceAll("'", "''") + "'";

describe.skipIf(!project || !token)("bigquery probe", () => {
  it("prints how the extension reads BigQuery types", async () => {
    const instance = await DuckDBInstance.create(":memory:", { allow_persistent_secrets: "false" });
    const c = await instance.connect();
    const out: Record<string, unknown> = {};
    const step = async (name: string, sql: string) => {
      try {
        const r = await c.runAndReadAll(sql);
        out[name] = {
          types: r.columnTypes().map(String),
          names: r.columnNames(),
          rows: JSON.parse(
            JSON.stringify(r.getRows(), (_, x) =>
              typeof x === "bigint" ? String(x) : x === undefined ? null : x,
            ),
          ),
        };
      } catch (e) {
        out[name] = "ERROR " + (e as Error).message;
      }
    };
    await c.run("INSTALL bigquery FROM community");
    await c.run("LOAD bigquery");
    await step(
      "version",
      "SELECT extension_version FROM duckdb_extensions() WHERE extension_name = 'bigquery'",
    );
    await c.run(
      "CREATE SECRET hm (TYPE bigquery, SCOPE " +
        lit("bq://" + project) +
        ", ACCESS_TOKEN " +
        lit(token as string) +
        ")",
    );
    await c.run("ATTACH " + lit("project=" + project) + " AS w (TYPE bigquery, SECRET hm)");
    await c.run(
      "ATTACH " + lit("project=" + project) + " AS r (TYPE bigquery, READ_ONLY, SECRET hm)",
    );
    const t = "probe_" + String(process.env.GITHUB_RUN_ID ?? Date.now());
    const q = "`" + project + "." + dataset + "." + t;
    const exp =
      " OPTIONS (expiration_timestamp = TIMESTAMP_ADD(CURRENT_TIMESTAMP(), INTERVAL 1 DAY))";
    const ex = (sql: string) =>
      step("exec " + sql.slice(0, 60), "CALL bigquery_execute('w', " + lit(sql) + ")");
    await ex(
      "CREATE TABLE " +
        q +
        "_types`" +
        exp +
        " AS SELECT 1 AS id, TIMESTAMP '2025-01-31 23:30:00+00' AS ts, DATETIME '2025-01-31 23:30:00' AS dt, DATE '2025-01-31' AS d, TIME '10:00:00' AS tm, NUMERIC '12.5' AS n, BIGNUMERIC '1.25' AS bn, CAST(1.5 AS FLOAT64) AS f, 'West' AS s, b'ab' AS byt, JSON '{\"a\":1}' AS j, INTERVAL 1 DAY AS iv, ST_GEOGPOINT(1, 2) AS g, [1, 2] AS arr, STRUCT(1 AS x) AS st, TRUE AS bo",
    );
    await ex(
      "CREATE TABLE " +
        q +
        "_ci` DEFAULT COLLATE 'und:ci'" +
        exp +
        " AS SELECT * FROM UNNEST([STRUCT(1 AS id, 'West' AS region, 10 AS amount), (2, 'west', 20), (3, 'East', 5)])",
    );
    await ex("CREATE VIEW " + q + "_view`" + exp + " AS SELECT id, s FROM " + q + "_types`");
    await step(
      "describe table",
      "DESCRIBE SELECT * FROM r." + JSON.stringify(dataset) + "." + JSON.stringify(t + "_types"),
    );
    await step(
      "rows table",
      "SELECT * FROM r." + JSON.stringify(dataset) + "." + JSON.stringify(t + "_types"),
    );
    await step(
      "describe query",
      "DESCRIBE SELECT * FROM bigquery_query('r', " + lit("SELECT * FROM " + q + "_types`") + ")",
    );
    await step(
      "rows query",
      "SELECT * FROM bigquery_query('r', " + lit("SELECT * FROM " + q + "_types`") + ")",
    );
    await step(
      "view attach",
      "SELECT * FROM r." + JSON.stringify(dataset) + "." + JSON.stringify(t + "_view"),
    );
    await step("missing table", "SELECT * FROM r." + JSON.stringify(dataset) + ".nope_missing");
    await step("missing dataset", "SELECT * FROM r.nope_dataset_missing.nope");
    await step(
      "missing in query",
      "SELECT * FROM bigquery_query('r', 'SELECT * FROM " + dataset + ".nope_missing')",
    );
    await step(
      "info columns",
      "SELECT * FROM bigquery_query('r', " +
        lit(
          "SELECT t.table_name, t.table_type, c.column_name, c.data_type, c.collation_name FROM `" +
            dataset +
            "`.INFORMATION_SCHEMA.TABLES t LEFT JOIN `" +
            dataset +
            "`.INFORMATION_SCHEMA.COLUMNS c USING (table_name) WHERE t.table_name LIKE '" +
            t +
            "%' ORDER BY t.table_name, c.ordinal_position",
        ) +
        ")",
    );
    await step(
      "collation check",
      "SELECT * FROM bigquery_query('r', " +
        lit(
          "SELECT CAST(COUNT(DISTINCT CAST(region AS BYTES)) - COUNT(DISTINCT region) AS STRING), CAST(SUM(CASE WHEN (region = 'west') = (CAST(region AS BYTES) = CAST('west' AS BYTES)) THEN 0 ELSE 1 END) AS STRING) FROM `" +
            dataset +
            "`.`" +
            t +
            "_ci`",
        ) +
        ")",
    );
    await step(
      "ci rows",
      "SELECT region, sum(amount) FROM r." +
        JSON.stringify(dataset) +
        "." +
        JSON.stringify(t + "_ci") +
        " GROUP BY ALL ORDER BY 1",
    );
    await step(
      "readonly execute",
      "CALL bigquery_execute('r', " + lit("DROP TABLE " + q + "_ci`") + ")",
    );
    await step(
      "readonly query dml",
      "SELECT * FROM bigquery_query('r', " + lit("DELETE FROM " + q + "_ci` WHERE TRUE") + ")",
    );
    await step(
      "readonly query ddl",
      "SELECT * FROM bigquery_query('r', " +
        lit("CREATE TABLE " + q + "_x` AS SELECT 1 AS a") +
        ")",
    );
    await step("readonly script", "SELECT * FROM bigquery_query('r', 'SELECT 1; SELECT 2')");
    await step(
      "comment query",
      "SELECT * FROM bigquery_query('r', " + lit("# hash\nSELECT 1 AS a -- trailing") + ")",
    );
    await step("bad sql", "SELECT * FROM bigquery_query('r', 'SELEC 1')");
    await c.run("SET bq_bignumeric_as_varchar = false");
    await step(
      "bignumeric off",
      "DESCRIBE SELECT * FROM bigquery_query('r', " +
        lit(
          "SELECT BIGNUMERIC '1.25' AS bn, BIGNUMERIC '123456789012345678901234567890.123456789' AS big",
        ) +
        ")",
    );
    await step(
      "bignumeric off rows",
      "SELECT * FROM bigquery_query('r', " +
        lit(
          "SELECT BIGNUMERIC '1.25' AS bn, BIGNUMERIC '123456789012345678901234567890.123456789' AS big",
        ) +
        ")",
    );
    await c.run("SET bq_bignumeric_as_varchar = true");
    await step(
      "geometry cast",
      "SELECT CAST(g AS VARCHAR), typeof(g), CAST(arr AS VARCHAR) FROM r." +
        JSON.stringify(dataset) +
        "." +
        JSON.stringify(t + "_types"),
    );
    await step(
      "order by geometry",
      "SELECT id FROM r." +
        JSON.stringify(dataset) +
        "." +
        JSON.stringify(t + "_types") +
        " AS s ORDER BY s.g, s.arr, s.st",
    );
    await step(
      "tables view type",
      "SELECT * FROM bigquery_query('r', " +
        lit(
          "SELECT table_name, table_type FROM `" +
            dataset +
            "`.INFORMATION_SCHEMA.TABLES WHERE table_name LIKE '" +
            t +
            "%'",
        ) +
        ")",
    );
    await step(
      "missing dataset info",
      "SELECT * FROM bigquery_query('r', " +
        lit("SELECT table_type FROM `nope_dataset_missing`.INFORMATION_SCHEMA.TABLES") +
        ")",
    );
    await step(
      "query timestamp literal",
      "DESCRIBE SELECT * FROM bigquery_query('r', " +
        lit("SELECT CURRENT_TIMESTAMP() AS ts, CURRENT_DATETIME() AS dt") +
        ")",
    );
    await step("bad token", "SELECT 1");
    for (const s of ["_view", "_ci", "_types"])
      await ex("DROP " + (s === "_view" ? "VIEW" : "TABLE") + " IF EXISTS " + q + s + "`");
    const bad = await DuckDBInstance.create(":memory:", { allow_persistent_secrets: "false" });
    const b = await bad.connect();
    await b.run("LOAD bigquery");
    await b.run(
      "CREATE SECRET hm (TYPE bigquery, SCOPE " +
        lit("bq://" + project) +
        ", ACCESS_TOKEN 'ya29.not-a-real-token')",
    );
    try {
      await b.run(
        "ATTACH " + lit("project=" + project) + " AS r (TYPE bigquery, READ_ONLY, SECRET hm)",
      );
      out["bad attach"] = "ok";
    } catch (e) {
      out["bad attach"] = "ERROR " + (e as Error).message;
    }
    try {
      const x = await b.runAndReadAll("SELECT * FROM r." + JSON.stringify(dataset) + ".anything");
      out["bad read"] = x.getRows().length;
    } catch (e) {
      out["bad read"] = "ERROR " + (e as Error).message;
    }
    try {
      await b.runAndReadAll("SELECT * FROM bigquery_query('r', 'SELECT 1')");
      out["bad query"] = "ok";
    } catch (e) {
      out["bad query"] = "ERROR " + (e as Error).message;
    }
    console.log("PROBE " + JSON.stringify(out, null, 1));
    expect(true).toBe(true);
  });
});
