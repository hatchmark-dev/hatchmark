import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { answerQuery, parseMetricQuery, type QueryAnswer } from "../../src/query/index.js";
import type { Project } from "../../src/spec/index.js";
import { Oracle, removeProjects, writeProject } from "./fixture.js";

const FULL = process.env.HM_SWEEP === "full";

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const REGIONS = ["West", "East", "North", ""];
const CHANNELS = ["Direct", "Retail", "Partner"];
const day = (t: number) => new Date(t).toISOString().slice(0, 10);

function data(): Record<string, string> {
  const rand = rng(179);
  const orders = ["order_id,ordered_on,region,channel,status,customer_id,amount"];
  const signups = ["signed_on,region"];
  const spans: [number, number][] = [
    [Date.UTC(2025, 0, 1), Date.UTC(2025, 3, 1)],
    [Date.UTC(2026, 0, 1), Date.UTC(2026, 3, 1)],
  ];
  for (const [from, to] of spans) {
    for (let i = 0; i < 900; i++) {
      const at = day(from + Math.floor(rand() * ((to - from) / 86400e3)) * 86400e3);
      orders.push(
        [
          orders.length,
          at,
          REGIONS[Math.floor(rand() * REGIONS.length)],
          CHANNELS[Math.floor(rand() * CHANNELS.length)],
          rand() < 0.85 ? "paid" : "refunded",
          `c${Math.floor(rand() * 60)}`,
          5 + Math.floor(rand() * 300),
        ].join(","),
      );
      if (rand() < 0.4) signups.push(`${at},${REGIONS[Math.floor(rand() * 3)]}`);
    }
  }
  orders.push(`${orders.length},2026-03-31,West,Direct,paid,c1,50`);
  signups.push("2026-03-31,West");
  return { "data/orders.csv": orders.join("\n"), "data/signups.csv": signups.join("\n") };
}

const usd = { type: "currency", currency: "USD" };
const num = { type: "number" };
const O = (label: string, body: Record<string, unknown>, format: unknown = usd) => ({
  label,
  format,
  better: "up",
  type: "aggregate",
  table: "orders",
  time: "ordered_on",
  ...body,
});
const paid = [{ column: "status", op: "eq", value: "paid" }];

const FILES: Record<string, unknown> = {
  "hatchmark.yaml": {
    version: 1,
    name: "Query attacks",
    dataDir: "data",
    metricsDir: "metrics",
    dashboardsDir: "dashboards",
    outDir: "dist",
    locale: "en-US",
    currency: "USD",
    timezone: "UTC",
    anchors: { week: "sunday" },
    theme: "west-coast",
    telemetry: false,
    sources: {
      orders: { type: "csv", path: "data/orders.csv" },
      signups: { type: "csv", path: "data/signups.csv" },
    },
  },
  "metrics/revenue.yaml": O("Revenue", { aggregate: "sum", column: "amount", filters: paid }),
  "metrics/orders.yaml": O("Orders", { aggregate: "count" }, num),
  "metrics/customers.yaml": O(
    "Customers",
    { aggregate: "count_distinct", column: "customer_id" },
    num,
  ),
  "metrics/median_amount.yaml": O("Median order", { aggregate: "median", column: "amount" }),
  "metrics/aov.yaml": O("Average order", { aggregate: "avg", column: "amount" }),
  "metrics/signups.yaml": {
    label: "Signups",
    format: num,
    better: "up",
    type: "aggregate",
    table: "signups",
    time: "signed_on",
    aggregate: "count",
  },
  "metrics/per_signup.yaml": {
    label: "Revenue per signup",
    format: usd,
    better: "up",
    type: "ratio",
    numerator: "revenue",
    denominator: "signups",
  },
  "segments/west.yaml": { label: "West", filters: [{ column: "region", op: "eq", value: "West" }] },
  "segments/big.yaml": {
    label: "Big orders",
    filters: [{ column: "amount", op: "gte", value: 100 }],
  },
  "segments/query_filters.yaml": {
    label: "Direct",
    filters: [{ column: "channel", op: "eq", value: "Direct" }],
  },
  "dashboards/west_page.yaml": {
    title: "West",
    period: {
      asOf: "2026-03-31",
      range: { start: "2026-01-01", end: "2026-04-01" },
      compare: "none",
    },
    filters: [{ type: "select", id: "region", column: "region", default: "West" }],
    blocks: [{ type: "kpi", id: "revenue", metric: "revenue" }],
  },
};

const Q1 = { range: { start: "2026-01-01", end: "2026-04-01" }, as_of: "2026-03-31" };
const IN_Q1 = "ordered_on >= DATE '2026-01-01' AND ordered_on < DATE '2026-04-01'";
const IN_Q1_LAST_YEAR = "ordered_on >= DATE '2025-01-01' AND ordered_on < DATE '2025-04-01'";

let oracle: Oracle;
let project: Project;
let root: string;
let executor: Awaited<ReturnType<typeof createDuckDbExecutor>>;

beforeAll(async () => {
  oracle = await Oracle.open();
  const written = await writeProject({ ...FILES, ...data() });
  expect(written.diagnostics).toEqual([]);
  project = written.project;
  root = written.root;
  const config = project.config.spec;
  if (config === undefined) throw new Error("invalid hatchmark.yaml");
  executor = await createDuckDbExecutor({ root, config });
  await oracle.run(
    `CREATE TABLE orders AS SELECT * FROM read_csv('${path.join(root, "data/orders.csv")}', header = true)`,
  );
  await oracle.run(
    `CREATE TABLE signups AS SELECT * FROM read_csv('${path.join(root, "data/signups.csv")}', header = true)`,
  );
}, 120_000);
afterAll(async () => {
  await executor.close();
  oracle.close();
  await removeProjects();
});

async function attempt(input: unknown) {
  const { query, diagnostics } = parseMetricQuery(input);
  if (query === undefined) return { diagnostics };
  return answerQuery(project, query, executor);
}

async function ask(input: unknown): Promise<QueryAnswer> {
  const result = await attempt(input);
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  if (!("answer" in result) || result.answer === undefined) throw new Error("no answer");
  return result.answer;
}

async function one(sql: string): Promise<Record<string, unknown>> {
  const [row] = await oracle.rows(sql);
  if (row === undefined) throw new Error(sql);
  return row;
}

const EXPRESSIONS = {
  revenue: "coalesce(sum(amount) FILTER (WHERE status = 'paid'), 0)",
  orders: "count(*)",
  customers: "count(DISTINCT customer_id)",
  median_amount: "median(amount)",
  aov: "avg(amount)",
} as const;
const ORDER_METRICS = Object.keys(EXPRESSIONS) as (keyof typeof EXPRESSIONS)[];
const select = ORDER_METRICS.map((m) => `${EXPRESSIONS[m]} AS ${m}`).join(", ");

const close = (a: unknown, b: unknown) =>
  typeof a === "number" && typeof b === "number"
    ? Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b))
    : a === b;

const FILTERS: { filters: unknown[]; where: string }[] = [
  {
    filters: [{ column: "channel", op: "in", values: ["Direct", "Retail"] }],
    where: "channel IN ('Direct', 'Retail')",
  },
  {
    filters: [{ column: "channel", op: "not_in", values: ["Direct"] }],
    where: "channel NOT IN ('Direct')",
  },
  { filters: [{ column: "region", op: "is_null" }], where: "region IS NULL" },
  { filters: [{ column: "region", op: "not_null" }], where: "region IS NOT NULL" },
  {
    filters: [{ column: "region", op: "neq", value: "West" }],
    where: "region IS DISTINCT FROM 'West'",
  },
  {
    filters: [{ column: "region", op: "not_in", values: ["West", "East"] }],
    where: "region IS NULL OR region NOT IN ('West', 'East')",
  },
  {
    filters: [{ column: "amount", op: "between", from: 50, to: 150 }],
    where: "amount BETWEEN 50 AND 150",
  },
  { filters: [{ column: "amount", op: "gt", value: 200 }], where: "amount > 200" },
  {
    filters: [
      { column: "amount", op: "lte", value: 120 },
      { column: "channel", op: "eq", value: "Partner" },
    ],
    where: "amount <= 120 AND channel = 'Partner'",
  },
  { filters: [{ column: "channel", op: "eq", value: "Nowhere" }], where: "channel = 'Nowhere'" },
];

describe("query answers against an independent SQL oracle", () => {
  it("gives every metric under every filter, alone and with segments, and its comparison", async () => {
    const segmentSets: { segments?: string[]; where: string }[] = [
      { where: "TRUE" },
      { segments: ["west"], where: "region = 'West'" },
      ...(FULL ? [{ segments: ["west", "big"], where: "region = 'West' AND amount >= 100" }] : []),
    ];
    for (const f of FILTERS) {
      for (const s of segmentSets) {
        const answer = await ask({
          metrics: ORDER_METRICS,
          ...Q1,
          compare: "previous_year",
          filters: f.filters,
          ...(s.segments !== undefined ? { segments: s.segments } : {}),
        });
        const now = await one(
          `SELECT ${select} FROM orders WHERE ${IN_Q1} AND (${f.where}) AND (${s.where})`,
        );
        const then = await one(
          `SELECT ${select} FROM orders WHERE ${IN_Q1_LAST_YEAR} AND (${f.where}) AND (${s.where})`,
        );
        for (const v of answer.values ?? []) {
          const m = v.metric as keyof typeof EXPRESSIONS;
          const label = [f.where, s.where, m];
          expect([...label, close(v.value, now[m] ?? null)], `${v.value} vs ${now[m]}`).toEqual([
            ...label,
            true,
          ]);
          expect([...label, close(v.previous, then[m] ?? null)]).toEqual([...label, true]);
        }
      }
    }
  });

  it("totals non-additive metrics over all rows, keeps the empty group, and shares only additive ones", async () => {
    const answer = await ask({
      metrics: ["revenue", "customers", "median_amount"],
      by: ["region"],
      ...Q1,
    });
    const groups = new Map(
      (
        await oracle.rows(`SELECT region, ${select} FROM orders WHERE ${IN_Q1} GROUP BY region`)
      ).map((r) => [r.region ?? null, r]),
    );
    expect(answer.rows?.items.length).toBe(groups.size);
    expect(answer.rows?.items.some((i) => i.key.region === null)).toBe(true);
    for (const item of answer.rows?.items ?? []) {
      const expected = groups.get(item.key.region ?? null);
      for (const m of ["revenue", "customers", "median_amount"] as const) {
        expect([item.key.region, m, close(item.values[m]?.value, expected?.[m])]).toEqual([
          item.key.region,
          m,
          true,
        ]);
      }
      expect(item.values.customers?.share).toBeUndefined();
      expect(item.values.median_amount?.share).toBeUndefined();
    }
    const all = await one(
      `SELECT ${select} FROM orders WHERE ${IN_Q1} GROUP BY ROLLUP (region) HAVING grouping(region) = 1`,
    );
    for (const m of ["revenue", "customers", "median_amount"] as const) {
      expect([m, close(answer.rows?.total?.values[m]?.value, all[m])]).toEqual([m, true]);
    }
    const sum = (answer.rows?.items ?? []).reduce(
      (a, i) => a + (i.values.customers?.value ?? 0),
      0,
    );
    expect(sum).toBeGreaterThan(Number(all.customers));
    for (const item of answer.rows?.items ?? []) {
      expect(
        close(item.values.revenue?.share, (item.values.revenue?.value ?? 0) / Number(all.revenue)),
      ).toBe(true);
    }
  });

  it("keeps the top groups by the sort and folds the rest into an Other row recomputed from rows", async () => {
    const answer = await ask({
      metrics: ["revenue", "orders", "customers"],
      by: ["region", "channel"],
      sort: { by: "revenue", order: "desc" },
      limit: 4,
      ...Q1,
    });
    const groups = await oracle.rows(
      `SELECT region, channel, ${select} FROM orders WHERE ${IN_Q1} GROUP BY region, channel`,
    );
    const key = (r: { region?: unknown; channel?: unknown }) =>
      JSON.stringify([r.region ?? null, r.channel ?? null]);
    const byKey = new Map(groups.map((g) => [key(g), g]));
    const items = answer.rows?.items ?? [];
    expect(items.length).toBe(4);
    expect(answer.rows?.groups).toBe(groups.length);
    const shown = new Set(items.map((i) => key(i.key)));
    const lowest = Math.min(...items.map((i) => i.values.revenue?.value ?? 0));
    for (const g of groups)
      if (!shown.has(key(g))) expect(Number(g.revenue)).toBeLessThanOrEqual(lowest);
    for (const item of items) {
      for (const m of ["revenue", "orders", "customers"] as const) {
        expect(close(item.values[m]?.value, byKey.get(key(item.key))?.[m])).toBe(true);
      }
    }
    const folded = groups.filter((g) => !shown.has(key(g)));
    const where = folded
      .map(
        (g) =>
          `(region IS NOT DISTINCT FROM ${g.region === null ? "NULL" : `'${g.region}'`} AND channel = '${g.channel}')`,
      )
      .join(" OR ");
    const other = await one(`SELECT ${select} FROM orders WHERE ${IN_Q1} AND (${where})`);
    expect(answer.rows?.other?.groups).toBe(folded.length);
    expect(close(answer.rows?.other?.values.revenue?.value, other.revenue)).toBe(true);
    expect(close(answer.rows?.other?.values.orders?.value, other.orders)).toBe(true);
    const distinct = answer.rows?.other?.values.customers?.value;
    expect(distinct === null || close(distinct, other.customers)).toBe(true);
  });

  it("gives a monthly series per split value, the partial last month cut at the as-of date", async () => {
    const answer = await ask({
      metrics: ["revenue"],
      grain: "month",
      by: ["channel"],
      range: { to_date: "quarter" },
      as_of: "2026-03-15",
      filters: [{ column: "region", op: "not_null" }],
    });
    const rows = await oracle.rows(
      `SELECT channel, date_trunc('month', ordered_on)::DATE::VARCHAR AS bucket, ${EXPRESSIONS.revenue} AS revenue
       FROM orders WHERE ordered_on >= DATE '2026-01-01' AND ordered_on <= DATE '2026-03-15' AND region IS NOT NULL
       GROUP BY ALL`,
    );
    expect(answer.series?.buckets).toEqual(["2026-01-01", "2026-02-01", "2026-03-01"]);
    for (const line of answer.series?.lines ?? []) {
      answer.series?.buckets.forEach((bucket, i) => {
        const expected =
          rows.find((r) => r.channel === line.split && r.bucket === bucket)?.revenue ?? 0;
        expect([line.split, bucket, close(line.values[i], expected)]).toEqual([
          line.split,
          bucket,
          true,
        ]);
      });
      expect(line.partial?.map((p) => p.index)).toEqual([2]);
    }
  });

  it("divides a cross-source ratio with both sides filtered, and refuses a filter one side lacks", async () => {
    const answer = await ask({
      metrics: ["per_signup"],
      ...Q1,
      filters: [{ column: "region", op: "eq", value: "East" }],
    });
    const r = await one(
      `SELECT (SELECT ${EXPRESSIONS.revenue} FROM orders WHERE ${IN_Q1} AND region = 'East')
         / (SELECT count(*) FROM signups WHERE signed_on >= DATE '2026-01-01' AND signed_on < DATE '2026-04-01' AND region = 'East') AS v `,
    );
    expect(close(answer.values?.[0]?.value, r.v)).toBe(true);
    const refused = await attempt({
      metrics: ["per_signup"],
      ...Q1,
      filters: [{ column: "channel", op: "eq", value: "Direct" }],
    });
    expect(refused.diagnostics.map((d) => [d.code, d.severity, d.message])).toEqual([
      [
        "HM2052",
        "error",
        'column "channel" is not one queries of "per_signup" can group or filter by',
      ],
    ]);
    expect("answer" in refused && refused.answer).toBeFalsy();
  });

  it("shows sums and counts over no rows as 0 and averages and medians as no value", async () => {
    const answer = await ask({
      metrics: ORDER_METRICS,
      ...Q1,
      filters: [{ column: "channel", op: "eq", value: "Nowhere" }],
    });
    expect(Object.fromEntries((answer.values ?? []).map((v) => [v.metric, v.value]))).toEqual({
      revenue: 0,
      orders: 0,
      customers: 0,
      median_amount: null,
      aov: null,
    });
    expect(answer.values?.find((v) => v.metric === "aov")?.formatted).toBe("\u2014");
  });

  it("keeps a project segment named like the query's filter segment, and applies both", async () => {
    const answer = await ask({
      metrics: ["revenue"],
      ...Q1,
      segments: ["query_filters"],
      filters: [{ column: "region", op: "eq", value: "North" }],
    });
    const r = await one(
      `SELECT ${EXPRESSIONS.revenue} AS v FROM orders WHERE ${IN_Q1} AND channel = 'Direct' AND region = 'North'`,
    );
    expect(close(answer.values?.[0]?.value, r.v)).toBe(true);
  });

  it("reads a dashboard's select default, then the query's own filters on top", async () => {
    const page = await ask({ metrics: ["revenue"], dashboard: "west_page" });
    const west = await one(
      `SELECT ${EXPRESSIONS.revenue} AS v FROM orders WHERE ${IN_Q1} AND region = 'West'`,
    );
    expect(close(page.values?.[0]?.value, west.v)).toBe(true);
    expect(page.matches).toEqual([
      { dashboard: "west_page", block: "revenue", metrics: ["revenue"] },
    ]);
    const narrowed = await ask({
      metrics: ["revenue"],
      dashboard: "west_page",
      filters: [{ column: "channel", op: "eq", value: "Retail" }],
    });
    const westRetail = await one(
      `SELECT ${EXPRESSIONS.revenue} AS v FROM orders WHERE ${IN_Q1} AND region = 'West' AND channel = 'Retail'`,
    );
    expect(close(narrowed.values?.[0]?.value, westRetail.v)).toBe(true);
    expect(narrowed.matches).toEqual([]);
  });
});

describe("queries the numbers path cannot answer exactly are refused", () => {
  it("names an unknown dashboard with the closest one", async () => {
    const result = await attempt({ metrics: ["revenue"], dashboard: "west_pag" });
    expect(result.diagnostics.map((d) => [d.code, d.message])).toEqual([
      ["HM0002", 'unknown dashboard "west_pag"; did you mean "west_page"?'],
    ]);
  });

  it("names an unknown metric without pointing into the in-memory dashboard", async () => {
    const result = await attempt({ metrics: ["revenu"] });
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors.map((d) => [d.code, d.file])).toEqual([["HM2003", undefined]]);
  });

  it("refuses shapes and filters that have no single meaning", () => {
    const cases: [unknown, string][] = [
      [{ metrics: ["revenue"], grain: "month", by: ["region", "channel"] }, "/by"],
      [{ metrics: ["revenue", "orders"], grain: "month", by: ["region"] }, "/by"],
      [{ metrics: ["revenue"], grain: "month", compare: "previous_year" }, "/compare"],
      [{ metrics: ["revenue"], by: ["region"], compare: "previous_period" }, "/compare"],
      [{ metrics: ["revenue"], grain: "month", limit: 3 }, "/limit"],
      [{ metrics: ["revenue"], sort: { by: "revenue", order: "asc" } }, "/sort"],
      [{ metrics: ["revenue", "revenue"] }, "/metrics/1"],
      [
        {
          metrics: ["revenue"],
          filters: [{ column: "region", op: "in_table", table: "signups", key: "region" }],
        },
        "/filters/0/op",
      ],
    ];
    for (const [input, pointer] of cases) {
      const { query, diagnostics } = parseMetricQuery(input);
      expect([JSON.stringify(input), query, diagnostics.map((d) => [d.code, d.pointer])]).toEqual([
        JSON.stringify(input),
        undefined,
        [["HM3007", pointer]],
      ]);
    }
  });
});
