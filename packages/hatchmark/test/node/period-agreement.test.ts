import { blockHeading, renderDashboardPage } from "@hatchmark/render/index.js";
import { afterAll, expect, it } from "vitest";
import type { KpiData, LineData, TableData } from "../../src/compiler/index.js";
import { windowAt } from "../../src/compiler/windows.js";
import { DEFAULT_ANCHORS, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, removeProjects, run, writeProject } from "./fixture.js";

const ASSETS = { runtime: "../_hatchmark/hatchmark.js", fonts: {} };
afterAll(removeProjects);

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("no dashboard data");
  return value;
}

async function dashboard(options: {
  sources: Record<string, string>;
  period: Record<string, unknown>;
  blocks: unknown[];
  filters?: unknown[];

  metrics?: Record<string, unknown>;
  timezone?: string;
  freshness?: Record<string, unknown>;
}) {
  const fixture = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Incomplete",
      timezone: options.timezone ?? "UTC",
      sources: Object.fromEntries(
        Object.keys(options.sources).map((n) => [
          n,
          {
            type: "csv",
            path: `${n}.csv`,
            ...(options.freshness && { freshness: options.freshness }),
          },
        ]),
      ),
    },
    ...Object.fromEntries(Object.entries(options.sources).map(([n, text]) => [`${n}.csv`, text])),
    ...Object.fromEntries(
      Object.keys(options.sources).map((n) => [
        `metrics/${n}.yaml`,
        metric({ type: "aggregate", table: n, aggregate: "sum", column: "v", time: "at" }),
      ]),
    ),
    ...Object.fromEntries(
      Object.entries(options.metrics ?? {}).map(([n, m]) => [`metrics/${n}.yaml`, m]),
    ),
    "dashboards/d.yaml": {
      title: "D",
      period: options.period,
      blocks: options.blocks,
      filters: options.filters,
    },
  });
  const { data, diagnostics } = await run(fixture.root, fixture.project, "d");
  const block = <T>(id: string) => data?.blocks.find((b) => b.id === id) as T;
  return { data, diagnostics, block, root: fixture.root };
}

const rows = (...pairs: [string, number][]) =>
  `at,v\n${pairs.map(([at, v]) => `${at},${v}`).join("\n")}\n`;

it("last complete axis agrees with its actual rows on a fixed as-of", async () => {
  const { data, block } = await dashboard({
    sources: {
      orders: rows(
        ["2026-08-03T12:00:00Z", 1],
        ["2026-09-03T12:00:00Z", 4],
        ["2026-10-31T18:54:00Z", 16],
      ),
    },
    period: { asOf: "2026-10-31", range: "last_complete_month", compare: "previous_period" },
    blocks: [
      { type: "kpi", id: "k", metric: "orders", sparkline: true },
      { type: "line", id: "l", metrics: ["orders"], grain: "month" },
    ],
  });
  const k = block<KpiData>("k");
  const l = block<LineData>("l");
  expect({
    header: data?.period.current,
    kpi: k.current,
    axis: l.axis.window,
    values: l.series[0]?.values,
    spark: k.sparkline?.values,
  }).toEqual({
    header: { start: "2026-09-01", end: "2026-10-01" },
    kpi: { start: "2026-09-01", end: "2026-10-01" },
    axis: { start: "2026-09-01", end: "2026-10-01" },
    values: [4],
    spark: [4],
  });
});
it("the all-time KPI marks its partial end", async () => {
  const { data, block } = await dashboard({
    sources: { orders: rows(["2026-10-30T12:00:00Z", 4], ["2026-10-31T18:54:00Z", 16]) },
    period: { asOf: "latest_data", range: "all_time", compare: "none" },
    blocks: [{ type: "kpi", id: "k", metric: "orders" }],
  });
  expect(block<KpiData>("k").value).toBe(20);
  const html = renderDashboardPage(must(data), { assets: ASSETS });
  expect(html.includes("in progress (through 6:54 PM)")).toBe(true);
});
it("explicit range gives KPI and series the same last complete day", async () => {
  const { data, block } = await dashboard({
    sources: { orders: rows(["2026-10-30T12:00:00Z", 4], ["2026-10-31T18:54:00Z", 16]) },
    period: {
      asOf: "latest_data",
      range: { start: "2026-10-30", end: "2026-11-01" },
      compare: "none",
    },
    blocks: [
      { type: "kpi", id: "k", metric: "orders" },
      { type: "line", id: "l", metrics: ["orders"], grain: "day" },
    ],
  });
  const k = block<KpiData>("k");
  const l = block<LineData>("l");
  expect({
    header: data?.period.current,
    kpi: k.current,
    axis: l.axis.window,
    values: l.series[0]?.values,
  }).toEqual({
    header: { start: "2026-10-30", end: "2026-10-31" },
    kpi: { start: "2026-10-30", end: "2026-10-31" },
    axis: { start: "2026-10-30", end: "2026-10-31" },
    values: [4],
  });
});
it("out-of-window comparator dates are excluded at a full-day cutoff", async () => {
  const { block } = await dashboard({
    sources: {
      orders: rows(["2026-01-28", 1], ["2026-01-29", 2], ["2026-01-31", 4], ["2026-02-28", 8]),
    },
    period: { asOf: "latest_data", range: "month_to_date", compare: "previous_period" },
    blocks: [{ type: "kpi", id: "k", metric: "orders" }],
  });
  expect(block<KpiData>("k")).toMatchObject({
    value: 8,
    previous: { start: "2026-01-01", end: "2026-01-29" },
    previousValue: 1,
  });
});
it("scatter captions the same partial cutoff as a category bar", async () => {
  const { data } = await dashboard({
    sources: { orders: "at,v,cat\n2026-10-30T12:00:00Z,4,A\n2026-10-31T18:54:00Z,16,B\n" },
    period: { asOf: "latest_data", range: "last_7_days", compare: "none" },
    blocks: [
      { type: "bar", id: "b", metrics: ["orders"], by: "cat" },
      { type: "scatter", id: "s", x: "orders", y: "orders", by: "cat" },
    ],
  });
  const [bar, scatter] = must(data).blocks;
  const ctx = { data } as Parameters<typeof blockHeading>[1];
  expect(blockHeading(bar as Parameters<typeof blockHeading>[0], ctx).subtitle).toContain(
    "through 6:54 PM",
  );
  expect(blockHeading(scatter as Parameters<typeof blockHeading>[0], ctx).subtitle).toContain(
    "through 6:54 PM",
  );
});
it("target is for the same complete month as its KPI", async () => {
  const fixture = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Targets",
      timezone: "UTC",
      sources: {
        orders: { type: "csv", path: "orders.csv" },
        plan: { type: "csv", path: "plan.csv" },
      },
    },
    "orders.csv": rows(["2026-09-01T12:00:00Z", 4], ["2026-10-31T18:54:00Z", 16]),
    "plan.csv": "month,v\n2026-09-01,100\n2026-10-01,200\n",
    "metrics/revenue.yaml": metric({
      type: "aggregate",
      table: "orders",
      aggregate: "sum",
      column: "v",
      time: "at",
      targets: [{ id: "t", grain: "month", table: "plan", date: "month", value: "v" }],
    }),
    "dashboards/d.yaml": {
      title: "D",
      period: { asOf: "2026-10-31", range: "last_complete_month", compare: "none" },
      blocks: [{ type: "kpi", id: "k", metric: "revenue", target: "t" }],
    },
  });
  const { data } = await run(fixture.root, fixture.project, "d");
  const k = must(data).blocks[0] as KpiData;
  expect(k.current).toEqual({ start: "2026-09-01", end: "2026-10-01" });
  expect(k.target).toMatchObject({ value: 100, attainment: 0.04 });
  expect(k.target?.pace).toBeUndefined();
});
it("all-time table distinguishes different cutoffs on the same day", async () => {
  const header = "at,v,cat\n";
  const { data, block } = await dashboard({
    sources: {
      early: `${header}2026-10-31T10:00:00Z,4,A\n`,
      late: `${header}2026-10-31T18:54:00Z,16,A\n`,
    },
    period: { asOf: "latest_data", range: "all_time", compare: "none" },
    blocks: [{ type: "table", id: "t", metrics: ["late", "early"], by: ["cat"] }],
  });
  const t = block<TableData>("t");
  const html = renderDashboardPage(must(data), { assets: ASSETS });
  expect(t.throughAt).toBe("2026-10-31T18:54:00.000001");
  expect(html.includes("Data through Oct 31, 2026, 10:00 AM")).toBe(true);
});
it("last-complete preset text agrees with the selected KPI", async () => {
  const { data } = await dashboard({
    sources: { orders: rows(["2026-09-03T12:00:00Z", 4], ["2026-10-31T18:54:00Z", 16]) },
    period: { asOf: "2026-10-31", range: "last_complete_month", compare: "none" },
    filters: [
      {
        type: "period",
        id: "p",
        options: ["last_complete_month", "last_30_days"],
        default: "last_complete_month",
      },
    ],
    blocks: [{ type: "kpi", id: "k", metric: "orders" }],
  });
  const filter = data?.periodFilter;
  expect(filter?.options.find((opt) => opt.key === filter.selected)?.current).toEqual(
    data?.period.current,
  );
});
it("September opening looks back 30 days, not October's 31", () => {
  const query = {
    params: [],
    dimensions: [],
    window: { column: "at", shift: "opening", range: "last_complete_month" },
  } as unknown as Parameters<typeof windowAt>[0];
  const bounds = windowAt(
    query,
    {
      asOf: "2026-10-31",
      timezone: "UTC",
      anchors: DEFAULT_ANCHORS,
      bindings: {},
    },
    { at: BigInt(Date.parse("2026-10-31T18:54:00Z")) * 1_000_000n + 1_000n },
  );
  expect(bounds).toEqual({ kind: "bounded", start: "2026-08-02", end: "2026-09-01" });
});

it("moving the horizon by an hour moves the comparison's end by an hour, never a day", async () => {
  const at = (last: string) =>
    dashboard({
      timezone: "America/New_York",
      sources: { orders: `at,v\n2025-09-15T12:00:00Z,1\n${last},2\n` },
      period: {
        asOf: "latest_data",
        range: { last: 3, unit: "month" },
        compare: "previous_period",
      },
      blocks: [{ type: "kpi", id: "k", metric: "orders" }],
    });
  const late = await at("2026-03-31T02:59:59.999Z");
  const done = await at("2026-03-31T03:59:59.999Z");
  expect(late.block<KpiData>("k").previous).toEqual({
    start: "2025-10-01",
    end: "2025-12-29",
    endAt: "2025-12-28T22:59:59.999001",
  });
  expect(done.block<KpiData>("k").previous).toEqual({
    start: "2025-10-01",
    end: "2025-12-29",
    endAt: "2025-12-28T23:59:59.999001",
  });
  for (const { data, block } of [late, done])
    expect(data?.period.previous).toEqual(block<KpiData>("k").previous);
});

it("a complete February month-to-date compares with the same 28 days of January", async () => {
  const { data, block } = await dashboard({
    sources: {
      orders:
        "at,v\n2026-01-15T12:00:00Z,1\n2026-01-30T12:00:00Z,2\n2026-02-28T23:00:00Z,4\n2026-03-01T00:00:00Z,8\n",
    },
    period: { asOf: "2026-02-28", range: "month_to_date", compare: "previous_period" },
    blocks: [{ type: "kpi", id: "k", metric: "orders" }],
  });
  expect(block<KpiData>("k")).toMatchObject({
    value: 4,
    previousValue: 1,
    current: { start: "2026-02-01", end: "2026-03-01" },
    previous: { start: "2026-01-01", end: "2026-01-29" },
  });
  expect(data?.period.previous).toEqual({ start: "2026-01-01", end: "2026-01-29" });
});

it("a source that lags inside the page's window leaves its later days empty, not 0", async () => {
  const { block } = await dashboard({
    sources: {
      orders: "at,v\n2026-10-01T12:00:00Z,1\n2026-10-31T18:54:00Z,2\n",
      sessions: "at,v\n2026-10-01T12:00:00Z,1\n2026-10-10T12:00:00Z,3\n",
    },
    period: { asOf: "latest_data", range: "month_to_date", compare: "none" },
    blocks: [{ type: "line", id: "l", metrics: ["orders", "sessions"], grain: "day" }],
  });
  const line = block<LineData>("l");
  expect(line.axis.buckets).toHaveLength(31);
  const sessions = line.series.find((s) => s.metric === "sessions");
  expect(sessions?.values[9]).toBe(3);
  expect(sessions?.partial?.map((p) => p.index)).toEqual([9]);
  expect(sessions?.values.slice(10).every((v) => v === null)).toBe(true);
});
