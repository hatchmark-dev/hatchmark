import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDuckDbExecutor } from "../../src/node/index.js";
import {
  answerQuery,
  describeMetric,
  listDashboards,
  listMetrics,
  type MetricQuery,
  metricSummary,
} from "../../src/query/index.js";
import type { Metric, Project } from "../../src/spec/index.js";
import { Oracle, removeProjects, writeProject } from "./fixture.js";

const customers = Array.from({ length: 22 }, (_, i) => `c${String(i + 1).padStart(2, "0")}`);
const ROWS = customers.map((c, i) => {
  const channel = ["Direct", "Retail", "Test"][i % 3];
  const state = ["CA", "NY", "TX", "WA"][i % 4];
  return [
    `2026-03-${String((i % 28) + 1).padStart(2, "0")}`,
    state,
    channel,
    c,
    `${c}@example.com`,
    10 + i,
  ];
});

const base = { label: "Metric", better: "up", format: { type: "number" } };
const FILES = {
  "hatchmark.yaml": {
    version: 1,
    name: "Catalog",
    dataDir: "data",
    metricsDir: "metrics",
    dashboardsDir: "dashboards",
    outDir: "dist",
    locale: "en-US",
    currency: "EUR",
    timezone: "UTC",
    theme: "default",
    telemetry: false,
    query: { columns: { orders: ["customer"] } },
    sources: { orders: { type: "csv", path: "data/orders.csv" } },
  },
  "data/orders.csv": [
    "d,state,channel,customer,email,amount",
    ...ROWS.map((r) => r.join(",")),
  ].join("\n"),
  "metrics/revenue.yaml": {
    ...base,
    label: "Revenue",
    format: { type: "currency" },
    type: "aggregate",
    table: "orders",
    aggregate: "sum",
    column: "amount",
    filters: [{ column: "channel", op: "neq", value: "Test" }],
    time: "d",
    targets: [{ id: "plan", label: "Plan", grain: "month", values: { "2026-03-01": 100 } }],
  },
  "metrics/orders.yaml": {
    ...base,
    label: "Orders",
    type: "aggregate",
    table: "orders",
    aggregate: "count",
    time: "d",
  },
  "metrics/buyers.yaml": {
    ...base,
    label: "Buyers",
    type: "aggregate",
    table: "orders",
    aggregate: "count_distinct",
    column: "customer",
  },
  "metrics/aov.yaml": {
    ...base,
    label: "Average order value",
    type: "ratio",
    numerator: "revenue",
    denominator: "orders",
  },
  "metrics/broken.yaml": { ...base, type: "aggregate", aggregate: "sum" },
  "segments/direct.yaml": {
    label: "Direct",
    filters: [{ column: "channel", op: "eq", value: "Direct" }],
  },
  "segments/gold.yaml": { label: "Gold", filters: [{ column: "tier", op: "eq", value: "gold" }] },
  "dashboards/sales.yaml": {
    title: "Sales",
    description: "Orders by state.",
    period: { asOf: "latest_data", range: "last_30_days", compare: "previous_period" },
    filters: [{ type: "segment", id: "segments", segments: ["direct"], default: [] }],
    blocks: [
      {
        type: "group",
        blocks: [
          { type: "kpi", metric: "revenue" },
          { type: "kpi", id: "aov", metric: "aov", title: "AOV" },
        ],
      },
      { type: "table", id: "by_state", by: ["state"], metrics: ["revenue", "orders"] },
    ],
  },
  "dashboards/empty.yaml": { title: "Empty" },
};

let oracle: Oracle;
let project: Project;
let executor: Awaited<ReturnType<typeof createDuckDbExecutor>>;

beforeAll(async () => {
  oracle = await Oracle.open();
  const written = await writeProject(FILES);
  project = written.project;
  const config = project.config.spec;
  if (config === undefined) throw new Error("invalid hatchmark.yaml");
  executor = await createDuckDbExecutor({ root: written.root, config });
  await oracle.run(
    `CREATE TABLE orders AS SELECT * FROM (VALUES ${ROWS.map(
      ([d, state, channel, customer, email, amount]) =>
        `(DATE '${d}', '${state}', '${channel}', '${customer}', '${email}', ${amount})`,
    ).join(", ")}) AS t(d, state, channel, customer, email, amount)`,
  );
}, 60_000);
afterAll(async () => {
  await executor.close();
  oracle.close();
  await removeProjects();
});

const answer = (query: MetricQuery) =>
  answerQuery(
    { ...project, metrics: new Map([...project.metrics].filter(([name]) => name !== "broken")) },
    query,
    executor,
  );

async function distinct(column: string, where = "true"): Promise<string[]> {
  const rows = await oracle.rows(
    `SELECT DISTINCT ${column} AS v FROM orders WHERE ${where} ORDER BY 1`,
  );
  return rows.map((r) => String(r.v));
}

describe("listMetrics", () => {
  it("lists every valid metric from the files, with where each is shown", () => {
    const list = listMetrics(project);
    expect(list.format_version).toBe("1");
    expect(list.project).toBe("Catalog");
    expect(list.metrics).toEqual([
      {
        name: "aov",
        label: "Average order value",
        type: "ratio",
        format: "number",
        better: "up",
        timed: true,
        nature: "flow",
        dashboards: ["sales"],
      },
      {
        name: "buyers",
        label: "Buyers",
        type: "aggregate",
        format: "number",
        better: "up",
        timed: false,
        nature: "static",
        dashboards: [],
      },
      {
        name: "orders",
        label: "Orders",
        type: "aggregate",
        format: "number",
        better: "up",
        timed: true,
        nature: "flow",
        dashboards: ["sales"],
      },
      {
        name: "revenue",
        label: "Revenue",
        type: "aggregate",
        format: "currency",
        better: "up",
        timed: true,
        nature: "flow",
        dashboards: ["sales"],
      },
    ]);
    expect(list.segments).toEqual([
      { name: "direct", label: "Direct" },
      { name: "gold", label: "Gold" },
    ]);
    expect(list.diagnostics.map((d) => [d.code, d.severity, d.message])).toEqual([
      ["HM0002", "warning", 'metric "broken" has errors; run hatchmark check'],
    ]);
  });

  it("matches every search word against the name and label", () => {
    expect(listMetrics(project, { search: "ORDER value" }).metrics.map((m) => m.name)).toEqual([
      "aov",
    ]);
    expect(listMetrics(project, { search: "order" }).metrics.map((m) => m.name)).toEqual([
      "aov",
      "orders",
    ]);
    expect(listMetrics(project, { search: "nothing" }).metrics).toEqual([]);
  });
});

describe("describeMetric", () => {
  it("names the closest metric for an unknown one", async () => {
    const result = await describeMetric(project, "revenu");
    expect(result.description).toBeUndefined();
    expect(result.diagnostics.map((d) => [d.code, d.message, d.expected])).toEqual([
      [
        "HM0002",
        'unknown metric "revenu"; did you mean "revenue"?',
        ["aov", "buyers", "orders", "revenue"],
      ],
    ]);
  });

  it("describes a metric from its files without reading data", async () => {
    const result = await describeMetric(project, "revenue");
    expect(result.diagnostics).toEqual([]);
    expect(result.description).toMatchObject({
      metric: "revenue",
      label: "Revenue",
      definition: {
        file: "metrics/revenue.yaml",
        summary: 'Sum of amount over orders where channel <> "Test", placed in time by d.',
      },
      format: { type: "currency", currency: "EUR" },
      additive: true,
      nature: "flow",
      time: { column: "d", grains: ["day", "week", "month", "quarter", "year"] },
      sources: [{ name: "orders", type: "csv" }],
      columns: [{ name: "channel" }, { name: "customer" }, { name: "state" }],
      segments: ["direct"],
      targets: [{ id: "plan", label: "Plan", grain: "month" }],
      used_by: [
        { dashboard: "sales", block: "kpi_0", type: "kpi" },
        { dashboard: "sales", block: "by_state", type: "table" },
      ],
    });
  });

  it("offers only exposed columns, and reads the values each column holds", async () => {
    const result = await describeMetric(project, "revenue", answer);
    const columns = result.description?.columns ?? [];
    expect(columns.map((c) => c.name)).not.toContain("email");
    const byName = Object.fromEntries(columns.map((c) => [c.name, c]));
    expect(byName.channel?.values).toEqual(await distinct("channel"));
    expect(byName.channel?.more_values).toBe(false);
    expect(byName.state?.values).toEqual(await distinct("state"));
    const allCustomers = await distinct("customer");
    expect(allCustomers.length).toBeGreaterThan(20);
    expect(byName.customer?.values).toEqual(allCustomers.slice(0, 20));
    expect(byName.customer?.more_values).toBe(true);
  });

  it("never reads a column the project doesn't open to queries", async () => {
    const asked: MetricQuery[] = [];
    for (const name of ["revenue", "orders", "buyers", "aov"]) {
      await describeMetric(project, name, async (query) => {
        asked.push(query);
        return answer(query);
      });
    }
    const read = new Set(
      asked.flatMap((q) => [...(q.by ?? []), ...(q.filters ?? []).map((f) => f.column)]),
    );
    expect([...read].sort()).toEqual(["channel", "customer", "state"]);
    expect(asked.every((q) => q.filters === undefined && q.segments === undefined)).toBe(true);
  });

  it("says a ratio and a distinct count don't add up across groups", async () => {
    const aov = await describeMetric(project, "aov");
    expect(aov.description?.additive).toBe(false);
    expect(aov.description?.definition.summary).toBe("revenue divided by orders.");
    expect(aov.description?.used_by).toEqual([{ dashboard: "sales", block: "aov", type: "kpi" }]);
    const buyers = await describeMetric(project, "buyers");
    expect(buyers.description?.additive).toBe(false);
    expect(buyers.description?.time).toBeUndefined();
    expect(buyers.description?.definition.summary).toBe(
      "Count of distinct customer over orders, over all rows regardless of time.",
    );
  });
});

describe("metricSummary", () => {
  const summary = (spec: Record<string, unknown>) => metricSummary({ ...base, ...spec } as Metric);
  it("says how every metric type is computed", () => {
    expect(summary({ type: "aggregate", table: "orders", aggregate: "count", time: "d" })).toBe(
      "Count of rows over orders, placed in time by d.",
    );
    expect(
      summary({
        type: "aggregate",
        table: "accounts",
        aggregate: "sum",
        column: "balance",
        time: "d",
        over_time: "last",
        entity: "account",
        segments: ["americas"],
        filters: [
          { column: "region", op: "in", values: ["US", "CA"] },
          { column: "closed", op: "is_null" },
        ],
      }),
    ).toBe(
      'Sum of balance over accounts where region in ("US", "CA") and closed is null, in segment americas, placed in time by d; each period reads the last snapshot per account.',
    );
    expect(
      summary({
        type: "aggregate",
        table: "orders",
        aggregate: "sum",
        column: "amount",
        time: "d",
        trailing: { days: 28 },
      }),
    ).toBe("Sum of amount over orders, placed in time by d; each point sums the trailing 28 days.");
    expect(
      summary({
        type: "aggregate",
        table: "subs",
        aggregate: "count",
        active: { from: "started", to: "ended" },
      }),
    ).toBe("Count of rows over subs, counting rows active from started to ended.");
    expect(
      summary({ type: "sql", table: "orders", sql: "sum(a) - sum(b)", additive: true, time: "d" }),
    ).toBe('SQL expression "sum(a) - sum(b)" over orders, placed in time by d.');
    expect(summary({ type: "formula", expr: "revenue - refunds" })).toBe(
      "Formula revenue - refunds.",
    );
    expect(
      summary({ type: "per_entity", of: "revenue", key: "customer", prior: { months: 12 } }),
    ).toBe("Sum over customer entities of revenue, compared with 12 months earlier.");
  });
});

describe("listDashboards", () => {
  it("lists each valid dashboard's period, filters and blocks by the ids the page gives them", () => {
    const list = listDashboards(project);
    expect(list.dashboards).toEqual([
      {
        name: "sales",
        title: "Sales",
        description: "Orders by state.",
        period: { asOf: "latest_data", range: "last_30_days", compare: "previous_period" },
        filters: [{ type: "segment", id: "segments", segments: ["direct"], default: [] }],
        blocks: [
          { id: "kpi_0", type: "kpi", title: null, metrics: ["revenue"] },
          { id: "aov", type: "kpi", title: "AOV", metrics: ["aov"] },
          { id: "by_state", type: "table", title: null, metrics: ["revenue", "orders"] },
        ],
      },
    ]);
    expect(list.diagnostics.map((d) => [d.severity, d.message])).toEqual([
      ["warning", 'dashboard "empty" has errors; run hatchmark check'],
    ]);
  });
});
