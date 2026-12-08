import { afterAll, beforeAll, expect, it } from "vitest";
import {
  customRangeDashboard,
  type DashboardData,
  type ExecutionContext,
  type KpiData,
  type LineData,
  planDashboard,
  pushdownSql,
  runDashboard,
  runPeriodData,
} from "../../src/compiler/index.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, writeProject } from "./fixture.js";

let oracle: Oracle;
beforeAll(async () => {
  oracle = await Oracle.open();
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

const NOW = new Date("2025-01-01T00:00:00Z");
const BLOCKS = [
  { type: "kpi", id: "orders", metric: "orders" },
  { type: "line", id: "daily", metrics: ["orders"], grain: "day" },
];
const sum = (table: string) =>
  metric({ type: "aggregate", table, aggregate: "sum", column: "v", time: "at" });

async function open(files: Record<string, unknown>) {
  const fixture = await writeProject(files);
  const config = fixture.project.config.spec;
  if (config === undefined) throw new Error("invalid hatchmark.yaml");
  const executor = await createDuckDbExecutor({ root: fixture.root, config, threads: 1 });
  return { project: fixture.project, executor };
}

function totalQuery(project: Parameters<typeof planDashboard>[0]) {
  const plan = planDashboard(project, "d").plan;
  const query = plan?.queries.find((q) => q.dimensions.length === 0 && q.window.shift === "none");
  if (plan === undefined || query === undefined) throw new Error("no total query");
  return { plan, query };
}

const kpiOf = (data: DashboardData | undefined) =>
  (data?.blocks.find((b) => b.id === "orders") as KpiData | undefined)?.value;
const dailyOf = (data: DashboardData | undefined) =>
  data?.blocks.find((b) => b.id === "daily") as LineData | undefined;

async function customRange(
  zone: string,
  rows: [string, number][],
  range: { start: string; end: string },
) {
  const { project, executor } = await open({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Midnights",
      timezone: zone,
      sources: { orders: { type: "csv", path: "orders.csv" } },
    },
    "orders.csv": `at,v\n${rows.map(([t, v]) => `${t},${v}`).join("\n")}\n`,
    "metrics/orders.yaml": sum("orders"),
    "dashboards/d.yaml": {
      title: "D",
      period: { asOf: "latest_data", range: "all_time", compare: "none" },
      filters: [{ type: "period", id: "p", options: ["all_time"], default: "all_time" }],
      blocks: BLOCKS,
    },
  });
  try {
    const values = rows.map(([t, v]) => `(TIMESTAMPTZ '${t}', ${v})`).join(",");
    const [row] = await oracle.rows(
      `SELECT sum(v) AS v FROM (VALUES ${values}) t(ts, v)
       WHERE CAST(timezone('${zone}', ts) AS DATE) >= DATE '${range.start}'
         AND CAST(timezone('${zone}', ts) AS DATE) < DATE '${range.end}'`,
    );
    const { plan, query } = totalQuery(project);
    const pushed = pushdownSql(
      {
        name: "orders",
        relation: `(VALUES ${values}) AS orders("at", v)`,
        columns: [
          { name: "at", type: "TIMESTAMP WITH TIME ZONE" },
          { name: "v", type: "INTEGER" },
        ],
      },
      query,
      { asOf: range.end, timezone: zone, anchors: plan.anchors, bindings: { p: range } },
      {},
    );
    const base = await runDashboard(project, "d", executor, NOW);
    const periods = await runPeriodData(project, "d", executor, base.data as DashboardData, NOW);
    const custom = periods.data?.custom;
    if (custom === undefined) throw new Error("no custom range data");
    const local = await runDashboard(project, "d", executor, NOW, { p: range });
    return {
      want: Number(row?.v),
      pushed:
        "reason" in pushed
          ? pushed.reason
          : Number(Object.values((await oracle.rows(pushed.text))[0] ?? {})[0]),
      local: kpiOf(local.data),
      day: dailyOf(local.data)?.series[0]?.values.reduce<number>((s, v) => s + (v ?? 0), 0),
      cube: kpiOf(customRangeDashboard(custom, "p", range)),
    };
  } finally {
    await executor.close();
  }
}

it("pushes a custom range ending at a repeated midnight with the first midnight, as local dates do", async () => {
  const got = await customRange(
    "America/Havana",
    [
      ["2025-11-01T23:00:00Z", 1],
      ["2025-11-02T04:30:00Z", 10],
      ["2025-11-02T05:30:00Z", 100],
    ],
    { start: "2025-11-01", end: "2025-11-02" },
  );
  expect(got.want).toBe(1);
  expect(got).toEqual({ want: 1, pushed: 1, local: 1, day: 1, cube: 1 });
});

it("declines to push a custom range whose last date returns after the next one starts", async () => {
  const got = await customRange(
    "America/St_Johns",
    [
      ["2009-11-01T02:29:30Z", 1],
      ["2009-11-01T02:30:30Z", 10],
      ["2009-11-01T02:45:00Z", 100],
      ["2009-11-01T03:30:00Z", 1000],
      ["2009-11-02T08:00:00Z", 10000],
    ],
    { start: "2009-10-31", end: "2009-11-01" },
  );
  expect(got.want).toBe(101);
  expect(got).toEqual({
    want: 101,
    pushed: expect.stringMatching(/repeat after it starts/),
    local: 101,
    day: 101,
    cube: 101,
  });
});

it("leaves a day with no observed instant empty when a source ends at a skipped midnight's first instant", async () => {
  const zone = "America/Santiago";
  const { project, executor } = await open({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Midnights",
      timezone: zone,
      sources: {
        slow: { type: "csv", path: "slow.csv" },
        fast: { type: "csv", path: "fast.csv" },
      },
    },
    "slow.csv": "at,v\n2024-09-07T23:00:00Z,7\n2024-09-08T03:59:59.999999Z,9\n",
    "fast.csv": "at,v\n2024-09-07T23:00:00Z,3\n2024-09-08T06:00:00Z,5\n",
    "metrics/slow.yaml": sum("slow"),
    "metrics/fast.yaml": sum("fast"),
    "dashboards/d.yaml": {
      title: "D",
      period: { asOf: "latest_data", range: "all_time", compare: "none" },
      blocks: [
        { type: "kpi", id: "slow", metric: "slow" },
        { type: "line", id: "daily", metrics: ["slow", "fast"], grain: "day" },
      ],
    },
  });
  try {
    const [times] = await oracle.rows(
      `SELECT strftime(timezone('${zone}', TIMESTAMPTZ '2024-09-08 04:00:00+00'), '%Y-%m-%d %H:%M') AS first,
        strftime(timezone('${zone}', TIMESTAMPTZ '2024-09-08 03:59:59.999999+00'), '%Y-%m-%d') AS before`,
    );
    expect(times).toEqual({ first: "2024-09-08 01:00", before: "2024-09-07" });
    const { data } = await runDashboard(project, "d", executor, NOW);
    const slow = dailyOf(data)?.series.find((s) => s.metric === "slow");
    expect(slow?.values).toEqual([16, null]);
    expect(slow?.partial).toBeUndefined();
  } finally {
    await executor.close();
  }
});

it("reads a DATE column under an instant cutoff by each date's first instant, in DuckDB and pushed SQL", async () => {
  const zone = "America/Havana";
  const { project, executor } = await open({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Midnights",
      timezone: zone,
      sources: { orders: { type: "csv", path: "orders.csv", freshness: { column: "seen" } } },
    },
    "orders.csv":
      "at,v,seen\n2024-11-02,7,2024-11-02T12:00:00Z\n2024-11-03,9,2024-11-03T04:30:00Z\n",
    "metrics/orders.yaml": sum("orders"),
    "dashboards/d.yaml": {
      title: "D",
      period: { asOf: "2024-11-03", range: "all_time", compare: "none" },
      blocks: BLOCKS,
    },
  });
  try {
    const result = await runDashboard(project, "d", executor, NOW);
    const { plan, query } = totalQuery(project);
    const relation = "(VALUES (DATE '2024-11-02', 7), (DATE '2024-11-03', 9))";
    const context: ExecutionContext = {
      asOf: "2024-11-03",
      timezone: zone,
      anchors: plan.anchors,
      bindings: {},
      asOfInstant: "2024-11-04T05:00:00.000000Z",
      pageThrough: "2024-11-03T04:30:00.000001Z",
      horizons: result.data?.horizons ?? [],
    };
    const pushed = pushdownSql(
      {
        name: "orders",
        relation: `${relation} AS orders("at", v)`,
        columns: [
          { name: "at", type: "DATE" },
          { name: "v", type: "INTEGER" },
        ],
      },
      query,
      context,
      {},
    );
    if ("reason" in pushed) throw new Error(pushed.reason);
    const [row] = await oracle.rows(pushed.text);
    const [oracleRow] = await oracle.rows(
      `SELECT sum(v) AS v FROM ${relation} t(d, v)
       WHERE d <= CAST(timezone('${zone}', TIMESTAMPTZ '2024-11-03 04:30:00+00') AS DATE)`,
    );
    const want = Number(oracleRow?.v);
    expect(want).toBe(16);
    expect([
      kpiOf(result.data),
      dailyOf(result.data)?.series[0]?.values.at(-1),
      Number(Object.values(row ?? {})[0]),
    ]).toEqual([want, 9, want]);
  } finally {
    await executor.close();
  }
});
