import { DuckDBInstance } from "@duckdb/node-api";

const { BQ_PROJECT: project, BQ_DATASET: dataset, HM_BQ_CREDENTIALS: credentials } = process.env;
if (!project || !dataset || !credentials) {
  throw new Error("set BQ_PROJECT, BQ_DATASET and HM_BQ_CREDENTIALS");
}

const literal = (text: string) => "'" + text.replaceAll("'", "''") + "'";
const table = "smoke_" + (process.env.GITHUB_RUN_ID ?? String(Date.now()));
const qualified = "\x60" + project + "." + dataset + "." + table + "\x60";
const count = 10_000;
const expected = { rows: String(count), sum: String((count * (count + 1)) / 2 / 4), keys: "7" };

const instance = await DuckDBInstance.create(":memory:", {
  allow_persistent_secrets: "false",
  autoload_known_extensions: "false",
});
const connection = await instance.connect();
const read = async (sql: string) =>
  (await connection.runAndReadAll(sql)).getRows().map((row) => row.map(String));

const started = Date.now();
await connection.run("INSTALL bigquery FROM community");
await connection.run("LOAD bigquery");
await connection.run(
  "CREATE SECRET hm_bq (TYPE bigquery, SCOPE " +
    literal("bq://" + project) +
    ", EXTERNAL_ACCOUNT_PATH " +
    literal(credentials) +
    ")",
);
await connection.run(
  "ATTACH " + literal("project=" + project + " dataset=" + dataset) + " AS bq (TYPE bigquery)",
);
await connection.run(
  "CALL bigquery_execute('bq', " +
    literal(
      "CREATE TABLE " +
        qualified +
        " OPTIONS (expiration_timestamp = TIMESTAMP_ADD(CURRENT_TIMESTAMP(), INTERVAL 1 DAY)) AS SELECT id, MOD(id, 7) AS k, CAST(id AS NUMERIC) / 4 AS amount FROM UNNEST(GENERATE_ARRAY(1, " +
        String(count) +
        ")) AS id",
    ) +
    ")",
);
try {
  const scanned = await read(
    "SELECT count(*), CAST(sum(amount) AS VARCHAR), count(DISTINCT k) FROM bq." +
      JSON.stringify(dataset) +
      "." +
      JSON.stringify(table),
  );
  const queried = await read(
    "SELECT * FROM bigquery_query('bq', " +
      literal(
        "SELECT CAST(COUNT(*) AS STRING), CAST(SUM(amount) AS STRING), CAST(COUNT(DISTINCT k) AS STRING) FROM " +
          qualified,
      ) +
      ")",
  );
  const result = { scanned: scanned[0], queried: queried[0], ms: Date.now() - started };
  console.log(JSON.stringify(result));
  for (const [route, row] of Object.entries({ scanned: scanned[0], queried: queried[0] })) {
    const [rows, sum, keys] = row ?? [];
    if (rows !== expected.rows || Number(sum) !== Number(expected.sum) || keys !== expected.keys) {
      throw new Error(
        route + " read " + JSON.stringify(row) + ", expected " + JSON.stringify(expected),
      );
    }
  }
} finally {
  await connection.run(
    "CALL bigquery_execute('bq', " + literal("DROP TABLE IF EXISTS " + qualified) + ")",
  );
  connection.closeSync();
  instance.closeSync();
}
