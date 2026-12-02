import { generateKeyPairSync } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import type { KpiData, LineData, TableData } from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { singleStatement } from "../../src/node/database.js";
import { createDatabaseStore } from "../../src/node/index.js";
import { PROJECT_DEFAULTS, projectConfigSchema } from "../../src/spec/index.js";
import {
  ALL_TIME,
  cliRun,
  credential,
  DATASET,
  dashboard,
  errors,
  LIVE,
  metric,
  PROJECT,
  project,
  Sandbox,
  tempDir,
} from "./bigquery-harness.js";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const SOURCE = { type: "bigquery", env: "BQ_KEY", project: "acme-analytics" };

describe("bigquery source config", () => {
  const parse = (source: Record<string, unknown>) =>
    projectConfigSchema.safeParse({
      ...PROJECT_DEFAULTS,
      name: "Shop",
      timezone: "UTC",
      sources: { s: { ...SOURCE, ...source } },
    });

  it("takes dataset.table or a query in a project, and an optional location", () => {
    expect(parse({ table: "sales.orders" }).success).toBe(true);
    expect(parse({ query: "SELECT 1 AS a", location: "EU" }).success).toBe(true);
    expect(parse({ table: "sales.orders", read: "copy", max_age: { hours: 1 } }).success).toBe(
      true,
    );
  });

  it("refuses a table without a dataset, a project ID with quotes, both table and query, and read: aggregate", () => {
    expect(parse({ table: "orders" }).success).toBe(false);
    expect(parse({ table: "a.b.c" }).success).toBe(false);
    expect(parse({ table: "sales.orders", project: "acme`; DROP" }).success).toBe(false);
    expect(parse({ table: "sales.orders", query: "SELECT 1" }).success).toBe(false);
    expect(parse({}).success).toBe(false);
    expect(parse({ table: "sales.orders", read: "aggregate" }).success).toBe(false);
    expect(parse({ table: "sales.orders", location: "us'east" }).success).toBe(false);
  });
});

describe("bigquery queries are one statement", () => {
  it("reads GoogleSQL comments, quoted names and strings, raw and triple-quoted strings", () => {
    const cases: [string, string | undefined][] = [
      ["SELECT 1 AS a;", "SELECT 1 AS a"],
      ["# note\nSELECT 1 AS a -- end\n;", "# note\nSELECT 1 AS a"],
      ["SELECT 'a;b' AS a", "SELECT 'a;b' AS a"],
      ["SELECT 'it\\'s; ok' AS a", "SELECT 'it\\'s; ok' AS a"],
      ['SELECT "x\\";y" AS a', 'SELECT "x\\";y" AS a'],
      ["SELECT r'a\\'b' AS a; SELECT 2", undefined],
      ["SELECT '''a;\n'b'; c''' AS a", "SELECT '''a;\n'b'; c''' AS a"],
      ["SELECT 1 AS `a;b`", "SELECT 1 AS `a;b`"],
      ["SELECT 1 /* ; */ AS a", "SELECT 1 /* ; */ AS a"],
      ["SELECT 1; DROP TABLE x", undefined],
      ["SELECT '#'; DELETE FROM x WHERE TRUE", undefined],
    ];
    for (const [query, expected] of cases) {
      expect(singleStatement("bigquery", query), query).toBe(expected);
    }
  });
});

describe("bigquery credentials", () => {
  const describeWith = async (value: string | undefined) => {
    const root = await project({ table: "sales.orders" }, {}, {});
    const store = createDatabaseStore({ root, env: credential(value as string) });
    try {
      await store.describe("sales", {
        type: "bigquery",
        env: "HM_BQ_CREDENTIAL",
        project: "acme-analytics",
        table: "sales.orders",
      });
      return undefined;
    } catch (error) {
      return error as { code: string; message: string; help?: string };
    } finally {
      await store.close();
    }
  };

  it("stops with HM2040 when the variable is unset, even with Google's own variables set", async () => {
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", "/tmp/adc.json");
    try {
      expect((await describeWith(""))?.code).toBe("HM2040");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses unreadable files, invalid JSON and unknown credential types with HM2041, never echoing them", async () => {
    const dir = await tempDir();
    const secretish = "hm-not-json-" + String(process.pid) + "-private";
    const broken = path.join(dir, "broken.json");
    await writeFile(broken, '{"type":"service_account","private_key":"' + secretish);
    const unknown = path.join(dir, "unknown.json");
    await writeFile(unknown, JSON.stringify({ type: "api_key", key: secretish }));
    for (const [value, words] of [
      [path.join(dir, "missing.json"), "cannot be read"],
      [broken, "not valid JSON"],
      ['{"type": "service_account", "private_key": "' + secretish, "not valid JSON"],
      [unknown, "a type that Hatchmark does not read"],
      [JSON.stringify({ type: "api_key", key: secretish }), "a type that Hatchmark does not read"],
    ] as const) {
      const error = await describeWith(value);
      expect(error?.code, value).toBe("HM2041");
      expect(error?.message).toContain(words);
      expect(error?.message).not.toContain(secretish);
      expect(error?.message).not.toContain("api_key");
      expect(error?.message).not.toContain(dir);
    }
  });
});

describe.skipIf(!LIVE)("bigquery sources", () => {
  let sandbox: Sandbox;
  let sales = "";

  const SALES = `SELECT id,
    CONCAT('c', CAST(MOD(id * 7, 137) AS STRING)) AS customer,
    CASE WHEN MOD(id, 11) = 0 THEN NULL WHEN MOD(id * 5, 3) = 0 THEN 'West' WHEN MOD(id * 5, 3) = 1 THEN 'East' ELSE 'North' END AS region,
    CAST(MOD(id * 7919, 1000000) AS NUMERIC) / 100 AS amount,
    IF(id <= 3, 4000000000000000000, id) AS qty,
    CAST(MOD(id * 17, 1000) AS FLOAT64) / 8 AS price,
    TIMESTAMP_ADD(TIMESTAMP '2025-01-01 00:00:00+00', INTERVAL MOD(id * 104729, 400 * 86400) SECOND) AS ordered_at,
    DATETIME_ADD(DATETIME '2025-01-01 00:00:00', INTERVAL MOD(id * 104729, 400 * 86400) SECOND) AS local_at
  FROM UNNEST(GENERATE_ARRAY(1, 2400)) AS id`;

  beforeAll(async () => {
    sandbox = await Sandbox.open();
    sales = await sandbox.table("sales", SALES);
  });
  afterAll(async () => {
    await sandbox?.close();
  });

  const METRICS = {
    revenue: metric({
      type: "aggregate",
      table: "sales",
      aggregate: "sum",
      column: "amount",
      time: "ordered_at",
    }),
    orders: metric({ type: "aggregate", table: "sales", aggregate: "count", time: "ordered_at" }),
    avg_amount: metric({
      type: "aggregate",
      table: "sales",
      aggregate: "avg",
      column: "amount",
      time: "ordered_at",
    }),
    customers: metric({
      type: "aggregate",
      table: "sales",
      aggregate: "count_distinct",
      column: "customer",
      time: "ordered_at",
    }),
    units: metric({
      type: "aggregate",
      table: "sales",
      aggregate: "sum",
      column: "qty",
      time: "ordered_at",
    }),
    west_east_big: metric({
      type: "aggregate",
      table: "sales",
      aggregate: "sum",
      column: "amount",
      time: "ordered_at",
      filters: [
        { column: "region", op: "in", values: ["West", "East"] },
        { column: "amount", op: "gt", value: 5000 },
      ],
    }),
  };

  const TOTALS = {
    totals: {
      title: "Totals",
      period: ALL_TIME,
      blocks: [
        {
          type: "table",
          id: "by_region",
          by: ["region"],
          metrics: ["revenue", "orders", "avg_amount", "customers", "units"],
        },
        { type: "kpi", id: "filtered", metric: "west_east_big" },
      ],
    },
  };

  const MEASURES =
    "CAST(SUM(amount) AS STRING), COUNT(*), NULL, COUNT(DISTINCT customer), CAST(SUM(CAST(qty AS NUMERIC)) AS STRING)";

  const expectTotals = async (built: Awaited<ReturnType<typeof dashboard>>, from: string) => {
    expect(errors(built)).toEqual([]);
    const oracle = await sandbox.query(
      `SELECT region, ${MEASURES}, GROUPING(region) FROM ${from} GROUP BY ROLLUP(region)`,
    );
    const block = built.data?.blocks.find((b) => b.id === "by_region") as TableData;
    const expectRow = (values: Record<string, number | null>, o: unknown[]) => {
      expect(values.revenue).toBe(Number(o[1]));
      expect(values.orders).toBe(Number(o[2]));
      expect(values.avg_amount).toBeCloseTo(Number(o[1]) / Number(o[2]), 9);
      expect(values.customers).toBe(Number(o[4]));
      expect(values.units).toBe(Number(o[5]));
    };
    const groups = oracle.filter((o) => Number(o[6]) === 0);
    expect(block.rows.filter((r) => r.kind === undefined)).toHaveLength(groups.length);
    for (const o of groups) {
      const row = block.rows.find((r) => r.kind === undefined && r.keys[0] === (o[0] ?? null));
      expect(row, String(o[0])).toBeDefined();
      expectRow(row?.values as Record<string, number | null>, o);
    }
    expectRow(
      block.total?.values as Record<string, number | null>,
      oracle.find((o) => Number(o[6]) === 1) as unknown[],
    );
    const filtered = await sandbox.query(
      `SELECT CAST(SUM(amount) AS STRING) FROM ${from} WHERE region IN ('West', 'East') AND amount > 5000`,
    );
    expect(
      (built.data?.blocks.find((b) => b.id === "filtered") as KpiData | undefined)?.value,
    ).toBe(Number(filtered[0]?.[0]));
  };

  it("matches BigQuery's own groups and ROLLUP total through a table, null group and filters included", async () => {
    const built = await dashboard(await project({ table: sales }, METRICS, TOTALS), "totals");
    await expectTotals(built, `\`${PROJECT}.${sales}\``);
  });

  it("reads a view and a query with comments and a final semicolon, with the same numbers", async () => {
    const view = await sandbox.view(
      "sales_view",
      `SELECT * FROM \`${PROJECT}.${sales}\` WHERE id > 100`,
    );
    const viewed = await dashboard(await project({ table: view }, METRICS, TOTALS), "totals");
    await expectTotals(viewed, `\`${PROJECT}.${view}\``);
    const query = `# orders after the first hundred
WITH s AS (SELECT * FROM ${sales} /* ; not the end */ WHERE id > 100)
SELECT * FROM s -- every column
;`;
    const queried = await dashboard(await project({ query }, METRICS, TOTALS), "totals");
    await expectTotals(queried, `\`${PROJECT}.${view}\``);
  });

  it("sums an empty table to 0", async () => {
    const empty = await sandbox.table(
      "empty",
      `${SALES} WHERE FALSE`.replace("AS id WHERE", "AS id WHERE"),
    );
    const built = await dashboard(
      await project(
        { table: empty },
        { revenue: METRICS.revenue },
        {
          d: {
            title: "D",
            period: ALL_TIME,
            blocks: [{ type: "kpi", id: "r", metric: "revenue" }],
          },
        },
      ),
      "d",
    );
    expect(errors(built)).toEqual([]);
    expect((built.data?.blocks[0] as KpiData | undefined)?.value).toBe(0);
  });

  it("buckets a TIMESTAMP as an instant and a DATETIME as wall-clock time in the source's timezone", async () => {
    const months = {
      d: {
        title: "D",
        period: ALL_TIME,
        blocks: [
          { type: "line", id: "instants", metrics: ["orders"], grain: "month" },
          { type: "line", id: "walls", metrics: ["local_orders"], grain: "month" },
        ],
      },
    };
    const metrics = {
      orders: METRICS.orders,
      local_orders: metric({
        type: "aggregate",
        table: "sales",
        aggregate: "count",
        time: "local_at",
      }),
    };
    const built = await dashboard(
      await project({ table: sales, timezone: "America/Los_Angeles" }, metrics, months),
      "d",
    );
    expect(errors(built)).toEqual([]);
    const series = (id: string) => {
      const line = built.data?.blocks.find((b) => b.id === id) as LineData;
      const got: Record<string, number> = {};
      line.axis.buckets.forEach((bucket, i) => {
        const value = line.series[0]?.values[i];
        if (typeof value === "number" && value !== 0) got[bucket] = value;
      });
      return got;
    };
    const oracle = async (bucket: string) =>
      Object.fromEntries(
        (
          await sandbox.query(
            `SELECT CAST(${bucket} AS STRING), COUNT(*) FROM \`${PROJECT}.${sales}\` GROUP BY 1`,
          )
        ).map((r) => [String(r[0]), Number(r[1])]),
      );
    expect(series("instants")).toEqual(
      await oracle(
        "DATE(TIMESTAMP_TRUNC(ordered_at, MONTH, 'America/New_York'), 'America/New_York')",
      ),
    );
    expect(series("walls")).toEqual(
      await oracle(
        "DATE(DATETIME_TRUNC(DATETIME(TIMESTAMP(local_at, 'America/Los_Angeles'), 'America/New_York'), MONTH))",
      ),
    );
  });

  it("stops with HM2045 when a query with a timezone returns a date-time, and reads it without one", async () => {
    const query = `SELECT id, amount, ordered_at FROM ${sales}`;
    const d = {
      d: { title: "D", period: ALL_TIME, blocks: [{ type: "kpi", id: "r", metric: "revenue" }] },
    };
    const zoned = await dashboard(
      await project({ query, timezone: "America/Chicago" }, { revenue: METRICS.revenue }, d),
      "d",
    );
    expect(errors(zoned)).toEqual([
      expect.stringMatching(/^HM2045 .*BigQuery DATETIME or TIMESTAMP/),
    ]);
    const utc = await dashboard(await project({ query }, { revenue: METRICS.revenue }, d), "d");
    expect(errors(utc)).toEqual([]);
    const [[sum]] = (await sandbox.query(`SELECT CAST(SUM(amount) AS STRING) FROM ${sales}`)) as [
      [string],
    ];
    expect((utc.data?.blocks[0] as KpiData | undefined)?.value).toBe(Number(sum));
  });

  it("names a missing table or dataset (HM2042), a failing query (HM2051) and a statement that is not a SELECT (HM2015)", async () => {
    const d = {
      d: { title: "D", period: ALL_TIME, blocks: [{ type: "kpi", id: "r", metric: "revenue" }] },
    };
    const m = { revenue: METRICS.revenue };
    const codes = async (source: Record<string, unknown>) =>
      errors(await dashboard(await project(source, m, d), "d")).map((e) => e.slice(0, 6));
    expect(await codes({ table: `${DATASET}.hm_missing_table` })).toEqual(["HM2042"]);
    expect(await codes({ table: "hm_missing_dataset.orders" })).toEqual(["HM2042"]);
    expect(await codes({ query: `SELECT * FROM ${DATASET}.hm_missing_table` })).toEqual(["HM2051"]);
    expect(await codes({ query: "SELEC 1" })).toEqual(["HM2051"]);
    const target = sandbox.name("never_created");
    expect(await codes({ query: `CREATE TABLE ${target} AS SELECT 1 AS amount` })).toEqual([
      "HM2015",
    ]);
    expect(await codes({ query: `SELECT 1 AS amount; DROP TABLE ${sales}` })).toEqual(["HM2015"]);
    expect(await sandbox.exists(target)).toBe(false);
    expect(await sandbox.exists(sales)).toBe(true);
  });

  it("stops with HM2043 on a BIGNUMERIC column of a table, and reads it cast in a query", async () => {
    const big = await sandbox.table(
      "bignumeric",
      "SELECT 1 AS id, BIGNUMERIC '12345678901234567890123456789012.5' AS amount, TIMESTAMP '2025-01-02 00:00:00+00' AS ordered_at",
    );
    const d = {
      d: { title: "D", period: ALL_TIME, blocks: [{ type: "kpi", id: "r", metric: "revenue" }] },
    };
    const m = { revenue: METRICS.revenue };
    const table = errors(await dashboard(await project({ table: big }, m, d), "d"));
    expect(table).toEqual([expect.stringMatching(/^HM2043 .*BIGNUMERIC/)]);
    const cast = await dashboard(
      await project(
        { query: `SELECT id, CAST(amount / 1e20 AS NUMERIC) AS amount, ordered_at FROM ${big}` },
        m,
        d,
      ),
      "d",
    );
    expect(errors(cast)).toEqual([]);
    const [[sum]] = (await sandbox.query(
      `SELECT CAST(CAST(amount / 1e20 AS NUMERIC) AS STRING) FROM ${big}`,
    )) as [[string]];
    expect((cast.data?.blocks[0] as KpiData | undefined)?.value).toBe(Number(sum));
  });

  it("stops with HM2046 where a column's collation groups or filters differently from its bytes", async () => {
    const rows =
      "SELECT * FROM UNNEST([STRUCT(1 AS id, 'West' AS region, 10 AS amount, TIMESTAMP '2025-01-02 00:00:00+00' AS ordered_at), (2, 'west', 20, TIMESTAMP '2025-01-03 00:00:00+00'), (3, 'East', 5, TIMESTAMP '2025-01-04 00:00:00+00')])";
    const folded = await sandbox.table("folded", rows, "DEFAULT COLLATE 'und:ci'");
    const exact = await sandbox.table("exact", rows);
    const m = {
      revenue: metric({
        type: "aggregate",
        table: "sales",
        aggregate: "sum",
        column: "amount",
        time: "ordered_at",
      }),
      east: metric({
        type: "aggregate",
        table: "sales",
        aggregate: "sum",
        column: "amount",
        time: "ordered_at",
        filters: [{ column: "region", op: "eq", value: "East" }],
      }),
    };
    const grouped = {
      d: {
        title: "D",
        period: ALL_TIME,
        blocks: [{ type: "table", id: "by", by: ["region"], metrics: ["revenue"] }],
      },
    };
    const kpi = {
      d: { title: "D", period: ALL_TIME, blocks: [{ type: "kpi", id: "e", metric: "east" }] },
    };
    for (const source of [{ table: folded }, { query: `SELECT * FROM ${folded}` }]) {
      const result = errors(await dashboard(await project(source, m, grouped), "d"));
      expect(result).toEqual([expect.stringMatching(/^HM2046 .*BigQuery's collation/)]);
    }
    const east = await dashboard(await project({ table: folded }, m, kpi), "d");
    expect(errors(east)).toEqual([]);
    expect((east.data?.blocks[0] as KpiData | undefined)?.value).toBe(5);
    const bytes = await dashboard(await project({ table: exact }, m, grouped), "d");
    expect(errors(bytes)).toEqual([]);
    const truth = await sandbox.query(
      `SELECT region, SUM(amount) FROM \`${PROJECT}.${exact}\` GROUP BY region`,
    );
    const got = ((bytes.data?.blocks[0] as TableData | undefined)?.rows ?? [])
      .filter((r) => r.kind === undefined)
      .map((r) => [r.keys[0], r.values.revenue]);
    const sorted = (list: unknown[][]) =>
      list
        .map((r) => [String(r[0]), Number(r[1])])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    expect(sorted(got)).toEqual(sorted(truth));
  });

  it("never prints or stores the credential: a token, a key's JSON or a key file", async () => {
    const token = "ya29.hm-secret-" + String(process.pid) + "-x9";
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const key = JSON.stringify({
      type: "service_account",
      project_id: PROJECT,
      private_key_id: "hm" + "0".repeat(30) + String(process.pid),
      private_key: pem,
      client_email: "nobody@" + PROJECT + ".iam.gserviceaccount.com",
      client_id: "1",
      token_uri: "https://oauth2.googleapis.com/token",
    });
    const dir = await tempDir();
    const file = path.join(dir, "key.json");
    await writeFile(file, key);
    const pieces = [
      token,
      key,
      pem,
      ...pem.split("\n").filter((l) => l.length >= 16 && !l.startsWith("-----")),
      JSON.parse(key).private_key_id,
    ];
    const root = await project({ table: sales }, METRICS, TOTALS);
    for (const value of [token, key, file]) {
      for (const args of [
        ["check", "--json"],
        ["build", "--json"],
        ["explain", "revenue", "--json"],
      ]) {
        const out = await cliRun(root, args, credential(value));
        expect(out.all, args.join(" ")).toContain("HM2041");
        for (const piece of pieces) expect(out.all).not.toContain(piece);
      }
    }
    const cached = await project({ table: sales, max_age: { hours: 1 } }, METRICS, TOTALS);
    expect((await cliRun(cached, ["build", "--json"], credential())).code).toBe(0);
    const dir2 = path.join(cached, ".hatchmark", "cache", "v1", "s");
    for (const name of await readdir(dir2)) {
      expect(
        (await readFile(path.join(dir2, name))).includes(
          Buffer.from(process.env.HM_TEST_BIGQUERY_TOKEN ?? "-"),
        ),
      ).toBe(false);
    }
  });

  it("uses only the named credential, never Application Default Credentials or the metadata server", async () => {
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      res.writeHead(400, { "content-type": "application/json" });
      res.end('{"error":"invalid_request"}');
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const dir = await tempDir();
    const adc = path.join(dir, "application_default_credentials.json");
    await writeFile(
      adc,
      JSON.stringify({
        type: "external_account",
        audience:
          "//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/p/providers/p",
        subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
        token_url: `http://127.0.0.1:${port}/token`,
        credential_source: { url: `http://127.0.0.1:${port}/subject`, format: { type: "text" } },
      }),
    );
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", adc);
    vi.stubEnv("CLOUDSDK_CONFIG", dir);
    vi.stubEnv("GCE_METADATA_HOST", `127.0.0.1:${port}`);
    vi.stubEnv("GCE_METADATA_ROOT", `127.0.0.1:${port}`);
    try {
      const d = {
        d: { title: "D", period: ALL_TIME, blocks: [{ type: "kpi", id: "r", metric: "revenue" }] },
      };
      const root = await project({ table: sales }, { revenue: METRICS.revenue }, d);
      const refused = errors(await dashboard(root, "d", credential("ya29.hm-invalid-token")));
      expect(refused.map((e) => e.slice(0, 6))).toEqual(["HM2041"]);
      expect(hits).toEqual([]);
      const named = errors(await dashboard(root, "d", credential(adc)));
      expect(named.map((e) => e.slice(0, 6))).toEqual(["HM2041"]);
      expect(hits.length).toBeGreaterThan(0);
    } finally {
      vi.unstubAllEnvs();
      server.close();
    }
  });
});
