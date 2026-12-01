import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DashboardData } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const CSV = [
  "order_id,ordered_at,channel,status,amount",
  "1,2026-05-12T10:00:00Z,Wholesale,paid,500.00",
  "2,2026-05-20T10:00:00Z,Online store,refunded,60.00",
  "3,2026-06-02T10:00:00Z,Online store,paid,120.50",
  "4,2026-06-03T10:00:00Z,Online store,refunded,80.00",
  "5,2026-06-03T12:00:00Z,Marketplace,paid,40.25",
  "6,2026-06-04T10:00:00Z,Marketplace,paid,15.00",
  "7,2026-06-05T10:00:00Z,Wholesale,refunded,900.00",
  "8,2026-06-06T10:00:00Z,Wholesale,refunded,300.00",
  "9,2026-06-07T10:00:00Z,,refunded,10.00",
  "10,2026-06-08T10:00:00Z,Retail,paid,25.00",
].join("\n");

const PAID = [{ column: "status", op: "eq", value: "paid" }];
const time = { table: "orders", time: "ordered_at" };

const BLOCKS = (m: string) => [
  { type: "table", id: "table", by: ["channel"], metrics: [m], percentOfTotal: [m] },
  { type: "table", id: "other", by: ["channel"], metrics: [m], limit: 2, other: true },
  {
    type: "table",
    id: "subtotals",
    by: ["status", "channel"],
    metrics: [m],
    subtotals: true,
    percentOfTotal: [m],
  },
  { type: "bar_list", id: "bars", metric: m, by: "channel", limit: 50 },
  { type: "line", id: "daily", metrics: [m], grain: "day" },
  { type: "kpi", id: "kpi", metric: m },
];

const dashboard = (m: string, filters?: unknown[]) => ({
  title: m,
  period: { asOf: "2026-06-08", range: "month_to_date", compare: "previous_period" },
  ...(filters === undefined ? {} : { filters }),
  blocks: BLOCKS(m),
});

const PICK = [{ type: "select", id: "channel", column: "channel", default: "Wholesale" }];

let oracle: Oracle;
const built: Record<string, DashboardData | undefined> = {};

beforeAll(async () => {
  oracle = await Oracle.open();
  const { root, project } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Filtered SQL counts",
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "data/orders.csv": `${CSV}\n`,
    "metrics/paid_native.yaml": metric({
      type: "aggregate",
      aggregate: "count",
      filters: PAID,
      ...time,
    }),
    "metrics/paid_sql.yaml": metric({
      type: "sql",
      sql: "count(*)",
      filters: PAID,
      additive: true,
      ...time,
    }),
    "metrics/amount_native.yaml": metric({
      type: "aggregate",
      aggregate: "sum",
      column: "amount",
      filters: PAID,
      ...time,
    }),
    "metrics/amount_sql.yaml": metric({
      type: "sql",
      sql: "sum(amount)",
      filters: PAID,
      additive: true,
      ...time,
    }),
    "dashboards/amount_native.yaml": dashboard("amount_native"),
    "dashboards/amount_sql.yaml": dashboard("amount_sql"),
    "dashboards/native.yaml": dashboard("paid_native"),
    "dashboards/sql.yaml": dashboard("paid_sql"),
    "dashboards/native_pick.yaml": dashboard("paid_native", PICK),
    "dashboards/sql_pick.yaml": dashboard("paid_sql", PICK),
  });
  for (const name of ["native", "sql", "native_pick", "sql_pick", "amount_native", "amount_sql"]) {
    const out = await run(root, project, name);
    expect(out.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    built[name] = out.data;
  }
  await oracle.run(`CREATE TABLE orders AS SELECT * FROM read_csv_auto('${root}/data/orders.csv')`);
});

afterAll(async () => {
  oracle.close();
  await removeProjects();
});

const blocksOf = (name: string) =>
  JSON.parse(
    JSON.stringify(built[name]?.blocks ?? [])
      .replaceAll("paid_sql", "paid_native")
      .replaceAll("amount_sql", "amount_native"),
  );

describe("a sql count with filters keeps groups whose rows all fail the filters", () => {
  it("shows 0 for each such channel, as SQL counts it", async () => {
    const expected = await oracle.rows(
      `SELECT channel, count(*) FILTER (WHERE status = 'paid') AS n FROM orders
       WHERE ordered_at >= TIMESTAMPTZ '2026-06-01' AND ordered_at < TIMESTAMPTZ '2026-06-09'
       GROUP BY channel ORDER BY n DESC, channel ASC NULLS LAST`,
    );
    const table = built.sql?.blocks.find((b) => b.id === "table");
    if (table?.type !== "table") throw new Error("no table");
    expect(table.rows.map((r) => [r.keys[0], r.values.paid_sql])).toEqual(
      expected.map((r) => [r.channel, r.n]),
    );
    expect(table.rows.map((r) => r.keys[0])).toEqual(expect.arrayContaining(["Wholesale", null]));
    expect(table.total?.values.paid_sql).toBe(expected.reduce((n, r) => n + Number(r.n), 0));
  });

  it("builds every block exactly as the native count does", () => {
    expect(blocksOf("sql")).toHaveLength(BLOCKS("").length);
    expect(blocksOf("sql")).toEqual(blocksOf("native"));
  });

  it("builds every block exactly as the native count does under a pick", () => {
    expect(blocksOf("sql_pick")).toEqual(blocksOf("native_pick"));
  });

  it("builds every block of a filtered sql sum exactly as the native sum does", () => {
    expect(blocksOf("amount_sql")).toHaveLength(BLOCKS("").length);
    expect(blocksOf("amount_sql")).toEqual(blocksOf("amount_native"));
  });
});
