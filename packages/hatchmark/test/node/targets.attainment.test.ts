import { chartTargets } from "@hatchmark/render/target.js";
import { DEFAULT_THEME } from "@hatchmark/render/theme.js";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { BarData, DashboardData, KpiData, LineData } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, removeProjects, run, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 120_000 });

afterAll(removeProjects);

const ORDERS = ["day,region,amount,units", "2026-01-10,East,80,5", "2026-01-20,West,20,6"].join(
  "\n",
);

const ORACLE = {
  revenue: 80 + 20,
  revenuePlan: 100,
  elapsed: 20 / 31,
  average: (80 + 20) / 2,
  averagePlan: 50,
};

const block = (type: string, id: string, rest: Record<string, unknown>) => ({ type, id, ...rest });

async function build(): Promise<DashboardData> {
  const { root, project } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "attainment",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "data/orders.csv": ORDERS,
    "metrics/revenue.yaml": metric({
      type: "aggregate",
      table: "orders",
      aggregate: "sum",
      column: "amount",
      time: "day",
      targets: [{ id: "plan", grain: "month", values: { "2026-01-01": ORACLE.revenuePlan } }],
    }),
    "metrics/units.yaml": metric({
      type: "aggregate",
      table: "orders",
      aggregate: "sum",
      column: "units",
      time: "day",
    }),
    "metrics/average.yaml": metric({
      type: "aggregate",
      table: "orders",
      aggregate: "avg",
      column: "amount",
      time: "day",
      targets: [{ id: "avg", grain: "month", values: { "2026-01-01": ORACLE.averagePlan } }],
    }),
    "dashboards/d.yaml": {
      title: "D",
      period: {
        asOf: "2026-02-15",
        range: { start: "2026-01-01", end: "2026-02-01" },
        compare: "none",
      },
      blocks: [
        block("kpi", "kpi", { metric: "revenue", target: "plan" }),
        block("bar", "limited", { metrics: ["revenue"], by: "region", limit: 1, target: "plan" }),
        block("bar", "grouped", { metrics: ["units", "revenue"], by: "region", target: "plan" }),
        block("line", "split", {
          metrics: ["revenue"],
          grain: "month",
          split: "region",
          target: "plan",
        }),
        block("kpi", "avg_kpi", { metric: "average", target: "avg" }),
        block("bar", "avg_bar", { metrics: ["average"], by: "region", target: "avg" }),
        block("line", "avg_split", {
          metrics: ["average"],
          grain: "month",
          split: "region",
          target: "avg",
        }),
      ],
    },
  });
  return (await run(root, project, "d")).data as DashboardData;
}

const find = <T>(data: DashboardData, id: string) => data.blocks.find((b) => b.id === id) as T;

describe("attainment pairs each target with the value of the metric that owns it", () => {
  it("agrees across a KPI, a limited bar, a grouped bar and a split line", async () => {
    const data = await build();
    const expected = ORACLE.revenue / (ORACLE.revenuePlan * ORACLE.elapsed);
    expect(find<KpiData>(data, "kpi").target?.attainment).toBeCloseTo(expected, 12);
    const limited = find<BarData>(data, "limited");
    expect(limited.axis.kind === "category" && limited.axis.categories).toEqual(["East"]);
    expect(limited.target?.window?.attainment).toBeCloseTo(expected, 12);
    expect(find<BarData>(data, "grouped").target?.window?.attainment).toBeCloseTo(expected, 12);
    const split = find<LineData>(data, "split");
    expect(split.target?.attainment?.[0]).toBeCloseTo(expected, 12);
  });

  it("reads a non-additive metric over the whole scope, never as a sum of its parts", async () => {
    const data = await build();
    const expected = ORACLE.average / ORACLE.averagePlan;
    expect(find<KpiData>(data, "avg_kpi").target?.attainment).toBeCloseTo(expected, 12);
    expect(find<BarData>(data, "avg_bar").target?.window?.attainment).toBeCloseTo(expected, 12);
    expect(find<LineData>(data, "avg_split").target?.attainment?.[0]).toBeCloseTo(expected, 12);
  });
});

const SPLIT_ORDERS = [
  "day,region,channel,amount",
  "2026-01-05,East,Store,60",
  "2026-01-06,East,Web,40",
  "2026-01-07,West,Store,50",
  "2026-01-08,West,Web,30",
  "2026-02-03,North,Store,1",
].join("\n");

const SPLIT_ORACLE = {
  east: 60 + 40,
  west: 50 + 30,
  eastPlan: 80,
  westPlan: 100,
  storePlan: [50, 50],
};

async function buildSplit(orders: string, blocks: unknown[]): Promise<DashboardData> {
  const { root, project } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "split",
      sources: {
        orders: { type: "csv", path: "data/orders.csv" },
        plan: { type: "csv", path: "data/plan.csv" },
        channel_plan: { type: "csv", path: "data/channel_plan.csv" },
      },
    },
    "data/orders.csv": orders,
    "data/plan.csv": [
      "month,region,amount",
      `2026-01-01,East,${SPLIT_ORACLE.eastPlan}`,
      `2026-01-01,West,${SPLIT_ORACLE.westPlan}`,
    ].join("\n"),
    "data/channel_plan.csv": [
      "month,region,channel,amount",
      "2026-01-01,East,Store,50",
      "2026-01-01,East,Web,30",
      "2026-01-01,West,Store,50",
      "2026-01-01,West,Web,50",
    ].join("\n"),
    "metrics/revenue.yaml": metric({
      type: "aggregate",
      table: "orders",
      aggregate: "sum",
      column: "amount",
      time: "day",
      targets: [
        { id: "plan", grain: "month", table: "plan", date: "month", value: "amount" },
        { id: "channels", grain: "month", table: "channel_plan", date: "month", value: "amount" },
      ],
    }),
    "dashboards/d.yaml": {
      title: "D",
      period: {
        asOf: "2026-02-15",
        range: { start: "2026-01-01", end: "2026-02-01" },
        compare: "none",
      },
      blocks,
    },
  });
  return (await run(root, project, "d")).data as DashboardData;
}

const ctx = (data: DashboardData) => ({ data, theme: DEFAULT_THEME, paint: { attrs: () => "" } });

describe("split category bars", () => {
  it("gives a stacked bar's per-category total target the category's actual total", async () => {
    const data = await buildSplit(SPLIT_ORDERS, [
      block("bar", "stacked", {
        metrics: ["revenue"],
        by: "region",
        split: "channel",
        stack: true,
        target: "plan",
        sort: { by: "region", order: "asc" },
      }),
    ]);
    const bar = find<BarData>(data, "stacked");
    expect(bar.axis.kind === "category" && bar.axis.categories).toEqual(["East", "West"]);
    expect(bar.target?.values).toEqual([SPLIT_ORACLE.eastPlan, SPLIT_ORACLE.westPlan]);
    const [east, west] = bar.target?.attainment ?? [];
    expect(east).toBeCloseTo(SPLIT_ORACLE.east / SPLIT_ORACLE.eastPlan, 12);
    expect(west).toBeCloseTo(SPLIT_ORACLE.west / SPLIT_ORACLE.westPlan, 12);
    const drawn = chartTargets(bar, ctx(data))?.tracks.filter((t) => t.drawn);
    expect(drawn?.map((t) => t.series)).toEqual([undefined]);
  });

  it("draws an unstacked split's own target, not the total, when one series is plotted", async () => {
    const storeOnly = SPLIT_ORDERS.split("\n")
      .filter((row) => !row.includes(",Web,"))
      .join("\n");
    const data = await buildSplit(storeOnly, [
      block("bar", "unstacked", {
        metrics: ["revenue"],
        by: "region",
        split: "channel",
        stack: false,
        target: "channels",
        sort: { by: "region", order: "asc" },
      }),
    ]);
    const bar = find<BarData>(data, "unstacked");
    expect(bar.series.map((s) => s.label)).toEqual(["Store"]);
    expect(bar.series[0]?.target?.values).toEqual(SPLIT_ORACLE.storePlan);
    const tracks = chartTargets(bar, ctx(data))?.tracks ?? [];
    expect(tracks.map((t) => [t.series, t.drawn])).toEqual([
      [0, true],
      [undefined, false],
    ]);
  });
});
