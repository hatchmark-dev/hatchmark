import { readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  BarData,
  BlockData,
  DashboardData,
  KpiData,
  SegmentData,
  TableData,
} from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

const AS_OF = "2026-06-30";
const quote = (v: string) => "'" + v.replaceAll("'", "''") + "'";

const ORDERS_SQL = `
SELECT
  i AS id,
  CASE WHEN i % 97 = 0 THEN NULL
       ELSE TIMESTAMPTZ '2025-04-01 00:00:00+00' + to_seconds(CAST(hash(i) % 38700000 AS BIGINT)) END AS ordered_at,
  DATE '2025-04-01' + CAST(hash(i * 3) % 450 AS INTEGER) AS shipped_on,
  CASE WHEN i % 53 = 0 THEN NULL ELSE CAST((hash(i * 7) % 2000000) / 1000.0 - 300 AS DECIMAL(38,6)) END AS amount,
  CAST(hash(i * 11) % 1000000000000000 AS HUGEINT) * 1000 AS qty,
  CAST(hash(i * 13) % 1000 AS BIGINT) AS units,
  CAST(NULL AS INTEGER) AS nothing,
  ['Email', 'Social', 'Paid', '', NULL][1 + CAST(hash(i * 17) % 5 AS INTEGER)] AS channel,
  ['East', 'West', 'North', 'O''Brien', NULL][1 + CAST(hash(i * 19) % 5 AS INTEGER)] AS region,
  ['paid', 'paid', 'paid', 'refunded'][1 + CAST(hash(i * 23) % 4 AS INTEGER)] AS status,
  (hash(i * 29) % 3 = 0) AS flag,
  CAST(hash(i * 31) % 4 AS INTEGER) + 1 AS tier,
  'c' || CAST(hash(i * 37) % 60 AS VARCHAR) AS customer
FROM range(1, 2001) AS t(i)`;

const VISITS_SQL = `
SELECT
  DATE '2025-04-01' + CAST(i % 446 AS INTEGER) AS day,
  ['East', 'West', 'North', 'O''Brien', NULL][1 + CAST(hash(i * 41) % 5 AS INTEGER)] AS region,
  ['Email', 'Social', 'Paid', '', NULL][1 + CAST(hash(i * 43) % 5 AS INTEGER)] AS channel,
  CAST(hash(i * 47) % 500 AS BIGINT) AS visits
FROM range(0, 1800) AS t(i)`;

const SQL: Record<string, string> = {
  revenue: "coalesce(sum(amount) FILTER (WHERE status = 'paid'), 0)",
  qty: "coalesce(sum(qty), 0)",
  units: "coalesce(sum(units), 0)",
  orders: "count(*)",
  customers: "count(DISTINCT customer)",
  avg_amount: "avg(amount)",
  max_amount: "max(amount)",
};
const KPIS = [...Object.keys(SQL), "visits"].map((m) => ({ type: "kpi", id: "k_" + m, metric: m }));
const PRESETS = {
  type: "period",
  id: "period",
  label: "Period",
  options: [
    { last: 7, unit: "day" },
    { to_date: "month" },
    { last_complete: "quarter" },
    { last: 12, unit: "month" },
  ],
  default: { last: 12, unit: "month" },
};
const BLOCKS = [
  ...KPIS,
  { type: "bar", id: "by_channel", metrics: ["revenue"], by: "channel" },
  { type: "pie", id: "by_flag", metric: "orders", by: "flag" },
  { type: "bar", id: "by_tier", metrics: ["qty"], by: "tier" },
  { type: "table", id: "by_region", by: ["region"], metrics: ["revenue", "qty", "customers"] },
  { type: "table", id: "by_ship", by: ["shipped_on"], metrics: ["units"], limit: 20 },
  { type: "line", id: "trend", metrics: ["revenue"], grain: "week", split: "channel" },
  { type: "table", id: "visits_by_region", by: ["region"], metrics: ["visits"] },
];

const DASHBOARDS: Record<string, Record<string, unknown>> = {
  presets: {
    title: "Presets",
    period: { asOf: AS_OF, range: "last_12_months", compare: "previous_period" },
    filters: [
      PRESETS,
      { type: "select", id: "status", label: "Status", column: "status" },
      { type: "segment", id: "segments", segments: ["big"] },
    ],
    blocks: BLOCKS.filter((b) => !["by_ship", "trend", "by_flag"].includes(b.id)),
  },
  fixed: {
    title: "Fixed presets",
    period: { asOf: AS_OF, range: "last_12_months", compare: "previous_period" },
    filters: [
      { ...PRESETS, custom: false },
      { type: "segment", id: "segments", segments: ["big"] },
    ],
    blocks: BLOCKS.filter((b) => b.id !== "by_ship"),
  },
  latest: {
    title: "Latest",
    period: { asOf: "latest_data", range: "last_90_days", compare: "previous_year" },
    filters: [PRESETS],
    blocks: BLOCKS,
  },
  plain: {
    title: "Plain",
    period: { asOf: AS_OF, range: "last_12_months", compare: "previous_period" },
    filters: [{ type: "select", id: "status", label: "Status", column: "status" }],
    blocks: BLOCKS,
  },
};

let root: string;
let oracle: Oracle;
let report: { diagnostics: { code: string; message: string }[] };
const pages = new Map<string, SegmentData>();

function views(data: SegmentData, key: string): [string, DashboardData][] {
  const [header = ""] = JSON.parse(key) as string[];
  const pick = data.picks?.[key];
  const base = data.states[header];
  if (pick === undefined || base === undefined) throw new Error("no pick " + key);
  const put = (view: DashboardData, own: BlockData[] = []) => ({
    ...view,
    blocks: view.blocks.map((b) => own.find((o) => o.id === b.id) ?? b),
  });
  const shown = base.data.periodFilter?.selected;
  return [
    ["shown", put(base.data, pick.blocks[""] ?? (shown ? pick.blocks[shown] : undefined))],
    ...Object.entries(base.periods?.presets ?? {}).map(([k, v]): [string, DashboardData] => [
      k,
      put(v, pick.blocks[k]),
    ]),
  ];
}

function near(a: unknown, b: unknown): boolean {
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a ?? null) === (b ?? null) || ((a ?? 0) === 0 && (b ?? 0) === 0);
  }
  return Math.abs(Number(a) - Number(b)) <= 1e-9 * Math.max(1, Math.abs(Number(b)));
}

const kpi = (data: DashboardData, id: string) =>
  data.blocks.find((b): b is KpiData => b.id === id && b.type === "kpi");

const pickWhere = (column: string, value: unknown) =>
  value === null || value === undefined
    ? column + " IS NULL"
    : typeof value === "boolean" || typeof value === "number"
      ? column + " = " + String(value)
      : "CAST(" + column + " AS VARCHAR) = " + quote(String(value));

function headerWhere(state: SegmentData["states"][string] | undefined): string {
  const parts: string[] = [];
  for (const [id, values] of Object.entries(state?.select ?? {})) {
    if (!Array.isArray(values) || values.length === 0) continue;
    parts.push(id + " IN (" + values.map((v) => quote(String(v))).join(", ") + ")");
  }
  if ((state?.selected ?? []).includes("big")) parts.push("amount >= 100");
  return parts.length === 0 ? "TRUE" : parts.join(" AND ");
}

async function check(
  data: DashboardData,
  where: string,
  label: string,
  picked: string,
): Promise<string[]> {
  const span = kpi(data, "k_orders")?.current;
  if (span === undefined) return [label + ": no window"];
  const window =
    "CAST(ordered_at AS DATE) >= DATE " +
    quote(span.start) +
    " AND CAST(ordered_at AS DATE) < DATE " +
    quote(span.end);
  const [want = {}] = await oracle.rows(
    "SELECT " +
      Object.entries(SQL)
        .map(([k, v]) => "CAST(" + v + " AS DOUBLE) AS " + k)
        .join(", ") +
      " FROM orders WHERE " +
      where +
      " AND " +
      window,
  );
  const problems = Object.keys(SQL).flatMap((m) => {
    const got = kpi(data, "k_" + m)?.value;
    return near(got, want[m]) ? [] : [label + " " + m + ": " + got + " != " + want[m]];
  });
  const bar = data.blocks.find((b): b is BarData => b.id === "by_tier");
  if (bar !== undefined && bar.axis.kind === "category" && picked !== "tier") {
    const rows = await oracle.rows(
      "SELECT tier, CAST(" +
        SQL.qty +
        " AS DOUBLE) AS v FROM orders WHERE " +
        where +
        " AND " +
        window +
        " GROUP BY tier",
    );
    const axis = bar.axis;
    for (const row of rows) {
      const at = axis.categories.map(String).indexOf(String(row.tier));
      const got = at < 0 ? undefined : bar.series[0]?.values[at];
      if (!near(got, row.v))
        problems.push(label + " tier " + row.tier + ": " + got + " != " + row.v);
    }
  }
  const table = data.blocks.find((b): b is TableData => b.id === "by_region" && b.type === "table");
  if (table !== undefined && picked !== "region") {
    const rows = await oracle.rows(
      "SELECT region, grouping(region) AS whole, CAST(" +
        SQL.revenue +
        " AS DOUBLE) AS revenue, CAST(" +
        SQL.qty +
        " AS DOUBLE) AS qty, " +
        SQL.customers +
        " AS customers FROM orders WHERE " +
        where +
        " AND " +
        window +
        " GROUP BY ROLLUP (region)",
    );
    for (const row of table.rows.filter((r) => r.kind === undefined)) {
      const key = row.keys[0] ?? null;
      if (key === null) continue;
      const want = rows.find((r) => r.whole === 0 && r.region === key);
      for (const m of ["revenue", "qty", "customers"]) {
        if (!near(row.values[m], want?.[m]))
          problems.push(
            label + " table " + key + " " + m + ": " + row.values[m] + " != " + want?.[m],
          );
      }
    }
    const total = rows.find((r) => r.whole === 1);
    for (const m of ["revenue", "qty", "customers"]) {
      if (table.total && !near(table.total.values[m], total?.[m]))
        problems.push(
          label + " table total " + m + ": " + table.total.values[m] + " != " + total?.[m],
        );
    }
  }
  return problems;
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-07-02T06:00:00.000Z") });
  oracle = await Oracle.open();
  const base = { type: "aggregate", table: "orders", time: "ordered_at" };
  const project = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "reuse-union",
      timezone: "UTC",
      sources: {
        orders: { type: "parquet", path: "data/orders.parquet" },
        visits: { type: "parquet", path: "data/visits.parquet" },
      },
    },
    "data/.keep": "",
    "segments/big.yaml": { label: "Big", filters: [{ column: "amount", op: "gte", value: 100 }] },
    "metrics/revenue.yaml": metric({
      ...base,
      aggregate: "sum",
      column: "amount",
      filters: [{ column: "status", op: "eq", value: "paid" }],
    }),
    "metrics/qty.yaml": metric({ ...base, aggregate: "sum", column: "qty" }),
    "metrics/units.yaml": metric({ ...base, aggregate: "sum", column: "units" }),
    "metrics/orders.yaml": metric({ ...base, aggregate: "count" }),
    "metrics/customers.yaml": metric({ ...base, aggregate: "count_distinct", column: "customer" }),
    "metrics/avg_amount.yaml": metric({ ...base, aggregate: "avg", column: "amount" }),
    "metrics/max_amount.yaml": metric({ ...base, aggregate: "max", column: "amount" }),
    "metrics/visits.yaml": metric({
      type: "aggregate",
      table: "visits",
      time: "day",
      aggregate: "sum",
      column: "visits",
    }),
    ...Object.fromEntries(
      Object.entries(DASHBOARDS).map(([name, spec]) => ["dashboards/" + name + ".yaml", spec]),
    ),
  });
  root = project.root;
  await oracle.run("CREATE TABLE orders AS " + ORDERS_SQL);
  await oracle.run("CREATE TABLE visits AS " + VISITS_SQL);
  await oracle.run(
    "COPY orders TO " + quote(path.join(root, "data/orders.parquet")) + " (FORMAT parquet)",
  );
  await oracle.run(
    "COPY visits TO " + quote(path.join(root, "data/visits.parquet")) + " (FORMAT parquet)",
  );
  const built = await buildProject(root, ["--no-cache"]);
  report = built.report as typeof report;
  expect(built.code, JSON.stringify(built.report).slice(0, 4000)).toBe(0);
  for (const name of Object.keys(DASHBOARDS)) {
    const html = await readFile(path.join(root, "dist", name, "index.html"), "utf8");
    const json = html.match(
      /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s,
    );
    pages.set(name, readSegments(JSON.parse(json?.[1] ?? "{}")));
  }
});

afterAll(async () => {
  vi.useRealTimers();
  oracle?.close();
  await removeProjects();
});

describe("pick states with period presets, segments and reused query results", () => {
  it("builds every page with picks", async () => {
    for (const [name, data] of pages) {
      expect(Object.keys(data.picks ?? {}).length, name).toBeGreaterThan(0);
    }
  });

  it("matches SQL over the raw rows for every pick, in every preset, under every header state", async () => {
    const problems: string[] = [];
    let checked = 0;
    for (const [name, data] of pages) {
      for (const key of Object.keys(data.picks ?? {})) {
        const [header = "", id = ""] = JSON.parse(key) as string[];
        const pick = data.picks?.[key];
        const value = pick?.select?.[id]?.[0];
        const where = headerWhere(data.states[header]) + " AND " + pickWhere(id, value);
        for (const [view, d] of views(data, key)) {
          problems.push(...(await check(d, where, name + " " + key + " " + view, id)));
          checked++;
        }
      }
    }
    expect(problems.slice(0, 20)).toEqual([]);
    expect(checked).toBeGreaterThan(40);
  });
});
