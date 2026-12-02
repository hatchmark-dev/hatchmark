import { writeFile } from "node:fs/promises";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import type { KpiData } from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { singleStatement } from "../../src/node/database.js";
import {
  ALL_TIME,
  cliRun,
  credential,
  dashboard,
  errors,
  LIVE,
  metric,
  PROJECT,
  project,
  Sandbox,
} from "./bigquery-harness.js";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const kpi = (built: Awaited<ReturnType<typeof dashboard>>, id: string) =>
  (built.data?.blocks.find((b) => b.id === id) as KpiData | undefined)?.value;

it.each(["unreadable path", "inline JSON", "JSON file"])(
  "keeps credential content out of HM2041 from %s",
  async (kind) => {
    const root = await project({ table: "sales.orders" }, {}, {});
    const marker = "SYNTHETIC_REVIEW_MARKER";
    const json = JSON.stringify({ type: marker });
    const file = path.join(root, kind === "unreadable path" ? `${marker}.json` : "fixture.json");
    if (kind === "JSON file") await writeFile(file, json);
    const result = await cliRun(
      root,
      ["check", "--json"],
      credential(kind === "inline JSON" ? json : file),
    );
    expect(result.all).toContain("HM2041");
    expect(result.all).not.toContain(marker);
  },
);

it("accepts a single GoogleSQL SELECT with an escaped quote inside a triple-quoted string", () => {
  const query = "SELECT '''a\\'''b;c''' AS value";
  expect(singleStatement("bigquery", query)).toBe(query);
  expect(singleStatement("bigquery", "SELECT r'''a\\''' AS v'''; SELECT 2")).toBeUndefined();
});

const AVERAGE = {
  avg_amount: metric({
    type: "aggregate",
    table: "sales",
    aggregate: "avg",
    column: "amount",
    time: "dt",
  }),
};
const AVERAGE_KPI = {
  d: { title: "D", period: ALL_TIME, blocks: [{ type: "kpi", id: "avg", metric: "avg_amount" }] },
};

it("averages NUMERIC from a Parquet source as the exact quotient of its sum and count", async () => {
  const root = await project(
    { type: "parquet", path: "rows.parquet", env: undefined, project: undefined },
    AVERAGE,
    AVERAGE_KPI,
    "UTC",
  );
  const instance = await DuckDBInstance.create(":memory:");
  const con = await instance.connect();
  try {
    await con.run(
      `COPY (SELECT TIMESTAMP '2025-11-02 01:30:00' AS dt, amount::DECIMAL(38,9) AS amount FROM (VALUES (0), (0.000000001)) v(amount)) TO '${path.join(root, "rows.parquet").replaceAll("'", "''")}' (FORMAT PARQUET)`,
    );
  } finally {
    con.closeSync();
    instance.closeSync();
  }
  const built = await dashboard(root, "d", {});
  expect(errors(built)).toEqual([]);
  expect(kpi(built, "avg")).toBe(5e-10);
});

describe.skipIf(!LIVE)("bigquery numbers at the edges", () => {
  let sandbox: Sandbox;
  beforeAll(async () => {
    sandbox = await Sandbox.open();
  });
  afterAll(async () => {
    await sandbox?.close();
  });

  it("averages NUMERIC as the engine does for Parquet and PostgreSQL, the exact quotient, not BigQuery's scale-9 AVG", async () => {
    const table = await sandbox.table(
      "average",
      "SELECT DATETIME '2025-01-02 00:00:00' AS dt, x AS amount FROM UNNEST([NUMERIC '0', NUMERIC '0.000000001']) AS x",
    );
    const built = await dashboard(await project({ table }, AVERAGE, AVERAGE_KPI, "UTC"), "d");
    expect(errors(built)).toEqual([]);
    const [[sum, count]] = (await sandbox.query(
      `SELECT CAST(SUM(amount) AS STRING), COUNT(*) FROM \`${PROJECT}.${table}\``,
    )) as [[string, string]];
    expect(kpi(built, "avg")).toBe(Number(sum) / Number(count));
    expect(kpi(built, "avg")).toBe(5e-10);
  });

  it("reads a DATETIME in the source's timezone as GoogleSQL's TIMESTAMP(datetime, zone) does, at repeated and skipped hours", async () => {
    const values = [
      "2025-11-02 00:59:59",
      "2025-11-02 01:30:00",
      "2025-11-02 01:30:00",
      "2025-11-02 02:30:00",
      "2025-03-09 01:59:59",
      "2025-03-09 02:30:00",
      "2025-03-09 03:00:00",
      "2025-07-01 12:00:00",
    ];
    const select = `SELECT dt, 1 AS amount FROM UNNEST([${values.map((v) => `DATETIME '${v}'`).join(", ")}]) AS dt`;
    const table = await sandbox.table("folds", select);
    const view = await sandbox.view("folds_view", `SELECT * FROM \`${PROJECT}.${table}\``);
    const cutoffs = [
      "2025-11-02T08:00:00Z",
      "2025-11-02T09:00:00Z",
      "2025-11-02T10:00:00Z",
      "2025-11-02T11:00:00Z",
      "2025-03-09T10:00:00Z",
      "2025-03-09T10:31:00Z",
      "2025-03-09T11:00:00Z",
    ];
    const metrics = Object.fromEntries(
      cutoffs.map((c, i) => [
        `before_${i}`,
        metric({
          type: "aggregate",
          table: "sales",
          aggregate: "count",
          time: "dt",
          filters: [{ column: "dt", op: "lt", value: c }],
        }),
      ]),
    );
    const blocks = cutoffs.map((_, i) => ({ type: "kpi", id: `k${i}`, metric: `before_${i}` }));
    const oracle = (
      await sandbox.query(
        `SELECT ${cutoffs
          .map(
            (c) =>
              `COUNTIF(TIMESTAMP(dt, 'America/Los_Angeles') < TIMESTAMP '${c.replace("T", " ").replace("Z", "+00")}')`,
          )
          .join(", ")} FROM \`${PROJECT}.${table}\``,
      )
    )[0]?.map(Number);
    expect(oracle?.[1]).toBe(7);
    for (const name of [table, view]) {
      const built = await dashboard(
        await project(
          { table: name, timezone: "America/Los_Angeles" },
          metrics,
          { d: { title: "D", period: ALL_TIME, blocks } },
          "UTC",
        ),
        "d",
      );
      expect(errors(built)).toEqual([]);
      expect(
        cutoffs.map((_, i) => kpi(built, `k${i}`)),
        name,
      ).toEqual(oracle);
    }
  });

  it.each([
    [
      "Pacific/Kwajalein",
      ["1969-09-30 01:00:00", "1969-09-30 13:00:00", "1969-09-30 23:59:59", "1969-10-01 01:00:00"],
    ],
    ["Pacific/Apia", ["2011-12-29 23:00:00", "2011-12-30 12:00:00", "2011-12-31 00:30:00"]],
    ["Australia/Lord_Howe", ["2025-04-06 01:45:00", "2025-10-05 02:15:00"]],
  ])(
    "places %s DATETIMEs at the instants BigQuery gives, across a long or half-hour offset change",
    async (zone, values) => {
      const table = await sandbox.table(
        `zone_${zone.replace(/\W/g, "_").toLowerCase()}`,
        `SELECT dt, 1 AS amount FROM UNNEST([${values.map((v) => `DATETIME '${v}'`).join(", ")}]) AS dt`,
      );
      const instants = (
        await sandbox.query(
          `SELECT FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%SZ', TIMESTAMP_ADD(TIMESTAMP(dt, '${zone}'), INTERVAL 1 SECOND)) FROM \`${PROJECT}.${table}\` ORDER BY 1`,
        )
      ).map((r) => String(r[0]));
      const counts = (
        await sandbox.query(
          `SELECT ${instants.map((c) => `COUNTIF(TIMESTAMP(dt, '${zone}') < TIMESTAMP '${c.replace("T", " ").replace("Z", "+00")}')`).join(", ")} FROM \`${PROJECT}.${table}\``,
        )
      )[0]?.map(Number);
      const metrics = Object.fromEntries(
        instants.map((c, i) => [
          `before_${i}`,
          metric({
            type: "aggregate",
            table: "sales",
            aggregate: "count",
            time: "dt",
            filters: [{ column: "dt", op: "lt", value: c }],
          }),
        ]),
      );
      const blocks = instants.map((_, i) => ({ type: "kpi", id: `k${i}`, metric: `before_${i}` }));
      const built = await dashboard(
        await project(
          { table, timezone: zone },
          metrics,
          { d: { title: "D", period: ALL_TIME, blocks } },
          "UTC",
        ),
        "d",
      );
      expect(errors(built)).toEqual([]);
      expect(instants.map((_, i) => kpi(built, `k${i}`))).toEqual(counts);
    },
  );

  it("checks the text of a view over a collated column, which INFORMATION_SCHEMA may not mark", async () => {
    const folded = await sandbox.table(
      "view_fold",
      "SELECT * FROM UNNEST([STRUCT(DATETIME '2025-01-02 00:00:00' AS dt, 'West' AS region, 10 AS amount), (DATETIME '2025-01-03 00:00:00', 'west', 20)])",
      "DEFAULT COLLATE 'und:ci'",
    );
    const view = await sandbox.view("view_fold_v", `SELECT * FROM \`${PROJECT}.${folded}\``);
    const built = await dashboard(
      await project(
        { table: view },
        {
          revenue: metric({
            type: "aggregate",
            table: "sales",
            aggregate: "sum",
            column: "amount",
            time: "dt",
          }),
        },
        {
          d: {
            title: "D",
            period: ALL_TIME,
            blocks: [{ type: "table", id: "by", by: ["region"], metrics: ["revenue"] }],
          },
        },
        "UTC",
      ),
      "d",
    );
    expect(errors(built)).toEqual([expect.stringMatching(/^HM2046 /)]);
  });
});
