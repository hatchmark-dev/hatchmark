import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { answerQuery, parseMetricQuery, type QueryAnswer } from "../../src/query/index.js";
import type { Project } from "../../src/spec/index.js";
import { Oracle, removeProjects, writeProject } from "./fixture.js";

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const REGIONS = ["West", "East", "North", ""];
const CHANNELS = ["Direct", "Retail", "Partner"];

function data(): Record<string, string> {
  const rand = rng(7);
  const orders = ["order_id,ordered_at,region,channel,customer_id,amount,net,size"];
  const signups = ["signed_on,region"];
  const from = Date.UTC(2025, 0, 1);
  const to = Date.UTC(2026, 3, 1);
  for (let i = 0; i < 3000; i++) {
    let t = from + Math.floor(rand() * (to - from));
    if (rand() < 0.3) {
      const d = Math.floor((t - from) / 86400e3);
      t = from + d * 86400e3 + 6 * 3600e3 + Math.floor(rand() * 3 * 3600e3);
    }
    const at = new Date(t).toISOString().replace(".000", "");
    const region = REGIONS[Math.floor(rand() * REGIONS.length)] as string;
    const net = region === "West" ? 100 : region === "East" ? -100 : 0;
    orders.push(
      [
        orders.length,
        at,
        region,
        CHANNELS[Math.floor(rand() * 3)],
        `c${Math.floor(rand() * 80)}`,
        (1 + Math.floor(rand() * 30000) / 100).toFixed(2),
        net,
        rand() < 0.5 ? 9 : 10,
      ].join(","),
    );
    if (rand() < 0.3)
      signups.push(`${at.slice(0, 10)},${["West", "East", "South"][Math.floor(rand() * 3)]}`);
  }
  orders.push(`${orders.length},2026-03-31T18:00:00Z,West,Direct,c1,50.00,100,10`);
  signups.push("2026-03-31,West");
  return { "data/orders.csv": orders.join("\n"), "data/signups.csv": signups.join("\n") };
}

const usd = { type: "currency", currency: "USD" };
const num = { type: "number" };
const FILES: Record<string, unknown> = {
  "hatchmark.yaml": {
    version: 1,
    name: "Query windows",
    dataDir: "data",
    metricsDir: "metrics",
    dashboardsDir: "dashboards",
    outDir: "dist",
    locale: "en-US",
    currency: "USD",
    timezone: "America/Los_Angeles",
    anchors: { week: "sunday" },
    theme: "west-coast",
    telemetry: false,
    sources: {
      orders: { type: "csv", path: "data/orders.csv" },
      signups: { type: "csv", path: "data/signups.csv" },
    },
    query: { columns: { orders: "all", signups: "all" } },
  },
  "metrics/revenue.yaml": {
    label: "Revenue",
    format: usd,
    better: "up",
    type: "aggregate",
    table: "orders",
    time: "ordered_at",
    aggregate: "sum",
    column: "amount",
  },
  "metrics/orders.yaml": {
    label: "Orders",
    format: num,
    better: "up",
    type: "aggregate",
    table: "orders",
    time: "ordered_at",
    aggregate: "count",
  },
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
  "metrics/lifetime_revenue.yaml": {
    label: "Lifetime revenue",
    format: usd,
    better: "up",
    type: "aggregate",
    table: "orders",
    aggregate: "sum",
    column: "amount",
  },
};

const Q1 = { range: { start: "2026-01-01", end: "2026-04-01" }, as_of: "2026-03-31" };
const LOCAL_DAY = "CAST(timezone('America/Los_Angeles', ordered_at::TIMESTAMPTZ) AS DATE)";

let oracle: Oracle;
let project: Project;
let executor: Awaited<ReturnType<typeof createDuckDbExecutor>>;

beforeAll(async () => {
  oracle = await Oracle.open();
  const written = await writeProject({ ...FILES, ...data() });
  expect(written.diagnostics).toEqual([]);
  project = written.project;
  const config = project.config.spec;
  if (config === undefined) throw new Error("invalid hatchmark.yaml");
  executor = await createDuckDbExecutor({ root: written.root, config });
  for (const table of ["orders", "signups"]) {
    await oracle.run(
      `CREATE TABLE ${table} AS SELECT * FROM read_csv('${path.join(written.root, `data/${table}.csv`)}', header = true)`,
    );
  }
}, 120_000);
afterAll(async () => {
  await executor.close();
  oracle.close();
  await removeProjects();
});

async function ask(input: unknown): Promise<QueryAnswer> {
  const { query, diagnostics } = parseMetricQuery(input);
  expect(diagnostics).toEqual([]);
  if (query === undefined) throw new Error("no query");
  const result = await answerQuery(project, query, executor);
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  if (result.answer === undefined) throw new Error("no answer");
  return result.answer;
}

async function scalar(sql: string): Promise<number | null> {
  const [row] = await oracle.rows(sql);
  const value = row === undefined ? null : Object.values(row)[0];
  return value === null || value === undefined ? null : Number(value);
}

const lastDay = (span: { end: string }) =>
  new Date(Date.parse(`${span.end}T00:00:00Z`) - 86400e3).toISOString().slice(0, 10);

describe("every number in a rows answer covers the window the answer states for it", () => {
  it("counts signups over the window the answer gives for signups", async () => {
    const answer = await ask({
      metrics: ["revenue", "signups", "per_signup"],
      by: ["region"],
      ...Q1,
    });
    const rows = answer.rows as NonNullable<QueryAnswer["rows"]>;
    expect(rows.windows?.signups).not.toEqual(rows.window);
    const span = rows.windows?.signups ?? rows.window;
    if (span === undefined) throw new Error("no window for signups");
    const between = `signed_on BETWEEN DATE '${span.start}' AND DATE '${lastDay(span)}'`;
    for (const item of rows.items) {
      const region = item.key.region;
      const expected = await scalar(
        `SELECT count(*) FROM signups WHERE region IS NOT DISTINCT FROM ${region === null ? "NULL" : `'${region}'`} AND ${between}`,
      );
      expect([region, span, item.values.signups?.value]).toEqual([region, span, expected]);
    }
    expect(rows.total?.values.signups?.value).toBe(
      await scalar(`SELECT count(*) FROM signups WHERE ${between}`),
    );
  });

  it("does not present an all-time metric as a value of the query window", async () => {
    const answer = await ask({ metrics: ["revenue", "lifetime_revenue"], by: ["region"], ...Q1 });
    const rows = answer.rows as NonNullable<QueryAnswer["rows"]>;
    const west = rows.items.find((i) => i.key.region === "West");
    const span = rows.window;
    if (span === undefined) throw new Error("no window");
    const inWindow = await scalar(
      `SELECT sum(amount) FROM orders WHERE region = 'West' AND ${LOCAL_DAY} BETWEEN DATE '${span.start}' AND DATE '${lastDay(span)}'`,
    );
    const labelledAllTime = rows.all_time?.includes("lifetime_revenue") === true;
    const value = west?.values.lifetime_revenue?.value ?? null;
    expect(labelledAllTime).toBe(true);
    expect(Math.abs((value ?? 0) - (inWindow ?? 0))).toBeGreaterThan(1);
  });
});

describe("query answers in a non-UTC time zone against SQL", () => {
  it("buckets days across the DST change and filters timestamps by local date", async () => {
    const series = await ask({
      metrics: ["orders"],
      grain: "day",
      range: { start: "2026-03-06", end: "2026-03-11" },
      as_of: "2026-03-31",
    });
    const days = await oracle.rows(
      `SELECT CAST(${LOCAL_DAY} AS VARCHAR) AS d, count(*) AS n FROM orders WHERE ${LOCAL_DAY} BETWEEN DATE '2026-03-06' AND DATE '2026-03-10' GROUP BY 1 ORDER BY 1`,
    );
    expect(series.series?.buckets).toEqual(days.map((r) => r.d));
    expect(series.series?.lines[0]?.values).toEqual(days.map((r) => r.n));
    const filtered = await ask({
      metrics: ["orders"],
      ...Q1,
      compare: "none",
      filters: [{ column: "ordered_at", op: "between", from: "2026-03-07", to: "2026-03-09" }],
    });
    expect(filtered.values?.[0]?.value).toBe(
      await scalar(
        `SELECT count(*) FROM orders WHERE ${LOCAL_DAY} BETWEEN DATE '2026-03-07' AND DATE '2026-03-09'`,
      ),
    );
  });

  it("reads a KPI and its previous year over complete local days", async () => {
    const answer = await ask({ metrics: ["revenue", "orders"], ...Q1, compare: "previous_year" });
    for (const v of answer.values ?? []) {
      const expr = v.metric === "revenue" ? "sum(amount)" : "count(*)";
      const now = await scalar(
        `SELECT ${expr} FROM orders WHERE ${LOCAL_DAY} BETWEEN DATE '${v.current?.start}' AND DATE '${lastDay(v.current as { end: string })}'`,
      );
      const then = await scalar(
        `SELECT ${expr} FROM orders WHERE ${LOCAL_DAY} BETWEEN DATE '${v.previous_window?.start}' AND DATE '${lastDay(v.previous_window as { end: string })}'`,
      );
      expect([
        v.metric,
        Math.abs((v.value ?? 0) - (now ?? 0)) < 1e-6,
        Math.abs((v.previous ?? 0) - (then ?? 0)) < 1e-6,
      ]).toEqual([v.metric, true, true]);
    }
  });

  it("compares a numeric column with a number given as text numerically", async () => {
    for (const [filter, where] of [
      [{ column: "size", op: "gt", value: "9" }, "size > 9"],
      [{ column: "amount", op: "lt", value: "100" }, "amount < 100"],
      [{ column: "amount", op: "gte", value: "1e2" }, "amount >= 100"],
    ] as const) {
      const answer = await ask({ metrics: ["orders"], ...Q1, compare: "none", filters: [filter] });
      const span = answer.values?.[0]?.current as { start: string; end: string };
      expect([where, answer.values?.[0]?.value]).toEqual([
        where,
        await scalar(
          `SELECT count(*) FROM orders WHERE ${where} AND ${LOCAL_DAY} BETWEEN DATE '${span.start}' AND DATE '${lastDay(span)}'`,
        ),
      ]);
    }
  });
});
