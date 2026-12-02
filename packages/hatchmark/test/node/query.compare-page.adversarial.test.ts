import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { answerQuery, parseMetricQuery } from "../../src/query/index.js";
import type { Project } from "../../src/spec/index.js";
import { Oracle, removeProjects, run, writeProject } from "./fixture.js";

const metric = (table: string, body: Record<string, unknown>) => ({
  type: "aggregate",
  table,
  time: "d",
  label: "Metric",
  better: "up",
  format: { type: "number" },
  ...body,
});

const ORDERS = ["d,region,channel,amount"];
for (let i = 0; i < 27; i++) {
  const month = new Date(Date.UTC(2024, 0 + i, 1));
  const ym = month.toISOString().slice(0, 7);
  ORDERS.push(`${ym}-03,East,Direct,${10 + i}`);
  ORDERS.push(`${ym}-11,East,Partner,${3 * i + 1}`);
  ORDERS.push(`${ym}-19,West,Direct,${100 + i}`);
  ORDERS.push(`${ym}-26,East,,${i % 5}`);
}
ORDERS.push("2026-03-28,East,Direct,5000");
const WINDOW = "d >= DATE '2025-04-01' AND d < DATE '2026-03-16' AND region = 'East'";

const FILES = {
  "hatchmark.yaml": {
    version: 1,
    name: "Compared page",
    dataDir: "data",
    metricsDir: "metrics",
    dashboardsDir: "dashboards",
    outDir: "dist",
    locale: "en-US",
    currency: "USD",
    timezone: "UTC",
    telemetry: false,
    sources: {
      orders: { type: "csv", path: "data/orders.csv" },
      visits: { type: "csv", path: "data/visits.csv" },
    },
  },
  "data/orders.csv": ORDERS.join("\n"),
  "data/visits.csv": ["d,region", "2026-03-02,East", "2026-03-15,West"].join("\n"),
  "metrics/revenue.yaml": metric("orders", { aggregate: "sum", column: "amount" }),
  "metrics/order_size.yaml": metric("orders", { aggregate: "avg", column: "amount" }),
  "metrics/visits.yaml": metric("visits", { aggregate: "count" }),
  "dashboards/yoy.yaml": {
    title: "Year over year",
    period: { asOf: "latest_common_data", range: "last_12_months", compare: "previous_year" },
    filters: [{ type: "select", id: "region", column: "region", default: "East" }],
    blocks: [
      { type: "kpi", id: "revenue", metric: "revenue" },
      { type: "kpi", id: "visits", metric: "visits" },
      { type: "text", id: "note", markdown: "Revenue moved {{revenue.change_pct}} on last year." },
      {
        type: "line",
        id: "trend",
        title: "Revenue, {{revenue.change_pct}}",
        metrics: ["revenue"],
        grain: "month",
      },
      { type: "table", id: "channels", by: ["channel"], metrics: ["revenue", "order_size"] },
    ],
  },
};

let oracle: Oracle;
let project: Project;
let root: string;
let executor: Awaited<ReturnType<typeof createDuckDbExecutor>>;

beforeAll(async () => {
  oracle = await Oracle.open();
  const written = await writeProject(FILES);
  project = written.project;
  root = written.root;
  const config = project.config.spec;
  if (config === undefined) throw new Error("invalid hatchmark.yaml");
  executor = await createDuckDbExecutor({ root, config });
  await oracle.run(
    `CREATE TABLE orders AS SELECT * FROM read_csv('${root}/data/orders.csv', header = true, columns = {'d': 'DATE', 'region': 'VARCHAR', 'channel': 'VARCHAR', 'amount': 'DOUBLE'})`,
  );
}, 60_000);
afterAll(async () => {
  await executor.close();
  oracle.close();
  await removeProjects();
});

async function ask(input: Record<string, unknown>) {
  const parsed = parseMetricQuery({ metrics: ["revenue"], dashboard: "yoy", ...input });
  if (parsed.query === undefined) throw new Error(JSON.stringify(parsed.diagnostics));
  return answerQuery(project, parsed.query, executor);
}

async function page() {
  const shown = await run(root, project, "yoy");
  if (shown.data === undefined) throw new Error(JSON.stringify(shown.diagnostics));
  return shown.data;
}

describe("a series or rows question on a page that compares", () => {
  it("answers a series with the numbers the page's chart shows", async () => {
    const data = await page();
    const result = await ask({ grain: "month" });
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const chart = data.blocks.find((b) => b.id === "trend");
    if (chart?.type !== "line") throw new Error("no line block");
    const expected = await oracle.rows(
      `SELECT date_trunc('month', d) AS m, sum(amount) AS v FROM orders WHERE ${WINDOW} GROUP BY ALL ORDER BY m`,
    );
    expect(result.answer?.provenance.as_of).toBe("2026-03-15");
    expect(result.answer?.provenance.as_of).toBe(data.asOf);
    expect(result.answer?.series?.buckets).toEqual(chart.axis.buckets);
    expect(result.answer?.series?.lines[0]?.values).toEqual(chart.series[0]?.values);
    expect(result.answer?.series?.lines[0]?.values).toEqual(expected.map((r) => r.v));
    expect(result.answer?.series?.lines[0]?.partial).toEqual(chart.series[0]?.partial);
    expect(result.answer?.window.compare).toBe("none");
    expect(result.answer?.matches).toEqual([
      { dashboard: "yoy", block: "trend", metrics: ["revenue"] },
    ]);
  });

  it("answers rows with the page table's groups, empty group and total", async () => {
    const data = await page();
    const result = await ask({ metrics: ["revenue", "order_size"], by: ["channel"] });
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const table = data.blocks.find((b) => b.id === "channels");
    if (table?.type !== "table") throw new Error("no table block");
    const expected = await oracle.rows(
      `SELECT grouping(channel) AS total, channel, sum(amount) AS revenue, avg(amount) AS order_size FROM orders WHERE ${WINDOW} GROUP BY ROLLUP (channel)`,
    );
    const rows = result.answer?.rows;
    const byKey = new Map(rows?.items.map((i) => [i.key.channel ?? null, i.values]));
    expect(rows?.items.length).toBe(table.rows.length);
    expect(table.rows.length).toBe(3);
    for (const row of table.rows) {
      const values = byKey.get(row.keys[0] ?? null);
      const truth = expected.find((r) => r.total === 0 && r.channel === (row.keys[0] ?? null));
      expect(values?.revenue?.value).toBe(row.values.revenue);
      expect(values?.revenue?.value).toBe(truth?.revenue);
      expect(values?.order_size?.value).toBe(row.values.order_size);
      expect(values?.order_size?.value).toBeCloseTo(Number(truth?.order_size), 9);
    }
    const grand = expected.find((r) => r.total === 1);
    expect(rows?.total?.values.revenue?.value).toBe(grand?.revenue);
    expect(table.total?.values.revenue).toBe(grand?.revenue);
    expect(rows?.total?.values.order_size?.value).toBeCloseTo(Number(grand?.order_size), 9);
    expect(table.total?.values.order_size).toBeCloseTo(Number(grand?.order_size), 9);
    expect(result.answer?.window.compare).toBe("none");
    expect(result.answer?.matches).toEqual([
      { dashboard: "yoy", block: "channels", metrics: ["order_size", "revenue"] },
    ]);
  });

  it("gives the same answer when the question turns the comparison off", async () => {
    for (const shape of [{ grain: "month" }, { by: ["channel"] }]) {
      const plain = await ask(shape);
      const off = await ask({ ...shape, compare: "none" });
      expect(off).toEqual(plain);
    }
  });

  it("splits a series by a column as the page's filters leave it", async () => {
    const result = await ask({ grain: "month", by: ["channel"] });
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const expected = await oracle.rows(
      `SELECT channel, date_trunc('month', d) AS m, sum(amount) AS v FROM orders WHERE ${WINDOW} AND channel = 'Partner' GROUP BY ALL ORDER BY m`,
    );
    const partner = result.answer?.series?.lines.find((l) => l.split === "Partner");
    expect(partner?.values).toEqual(expected.map((r) => r.v));
  });

  it("answers a grouped question with filters of its own, citing no block", async () => {
    const result = await ask({
      by: ["channel"],
      filters: [{ column: "channel", op: "eq", value: "Direct" }],
    });
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const [truth] = await oracle.rows(
      `SELECT sum(amount) AS v FROM orders WHERE ${WINDOW} AND channel = 'Direct'`,
    );
    expect(result.answer?.rows?.total?.values.revenue?.value).toBe(truth?.v);
    expect(result.answer?.matches).toEqual([]);
  });

  it("keeps the page's comparison on single values", async () => {
    const data = await page();
    const card = data.blocks.find((b) => b.id === "revenue");
    if (card?.type !== "kpi") throw new Error("no KPI block");
    const result = await ask({});
    expect(result.answer?.values?.[0]?.previous).toBe(card.previousValue);
    expect(result.answer?.window.compare).toBe("previous_year");
    expect(result.answer?.matches).toEqual([
      { dashboard: "yoy", block: "revenue", metrics: ["revenue"] },
    ]);
  });
});
