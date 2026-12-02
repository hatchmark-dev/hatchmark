import { renderDashboardPage } from "@hatchmark/render/index.js";
import { afterAll, expect, it } from "vitest";
import type { KpiData, LineData } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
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

it("a complete whole-month explicit range compares with the whole month, Feb 29 included", async () => {
  const { data, block } = await dashboard({
    sources: { orders: rows(["2024-02-28", 1], ["2024-02-29", 2], ["2025-02-28", 4]) },
    period: {
      asOf: "2025-02-28",
      range: { start: "2025-02-01", end: "2025-03-01" },
      compare: "previous_year",
    },
    blocks: [{ type: "kpi", id: "k", metric: "orders" }],
  });
  const february = { start: "2024-02-01", end: "2024-03-01" };
  expect({
    previous: data?.period.previous,
    kpi: block<KpiData>("k").previous,
    value: block<KpiData>("k").previousValue,
  }).toEqual({ previous: february, kpi: february, value: 3 });
});

it("a complete explicit range that isn't whole months compares with the same number of days", async () => {
  const { data, block } = await dashboard({
    sources: {
      orders: rows(["2024-02-20", 1], ["2024-02-29", 2], ["2024-03-14", 8], ["2025-03-14", 4]),
    },
    period: {
      asOf: "2025-03-14",
      range: { start: "2025-02-15", end: "2025-03-15" },
      compare: "previous_year",
    },
    blocks: [{ type: "kpi", id: "k", metric: "orders" }],
  });
  const days = { start: "2024-02-15", end: "2024-03-14" };
  expect({
    previous: data?.period.previous,
    kpi: block<KpiData>("k").previous,
    value: block<KpiData>("k").previousValue,
  }).toEqual({ previous: days, kpi: days, value: 3 });
});

it("all-time axes respect the date-valued page cutoff on a late fixed as-of", async () => {
  const { block } = await dashboard({
    sources: { orders: rows(["2026-10-09", 1], ["2026-10-10", 4]) },
    period: { asOf: "2026-10-31", range: "all_time", compare: "none" },
    blocks: [
      { type: "line", id: "l", metrics: ["orders"], grain: "day" },
      { type: "kpi", id: "k", metric: "orders" },
    ],
  });
  const l = block<LineData>("l");
  expect(l.axis.window).toEqual({ start: "2026-10-09", end: "2026-10-11" });
  expect(l.series[0]?.values).toEqual([1, 4]);
});

it("the header freshness text uses the page cutoff, not a later fixed date", async () => {
  const { data } = await dashboard({
    sources: { orders: rows(["2026-10-27T10:00:00Z", 1], ["2026-10-29T18:54:00Z", 4]) },
    period: { asOf: "2026-10-31", range: "last_7_days", compare: "none" },
    blocks: [{ type: "kpi", id: "k", metric: "orders" }],
  });
  const html = renderDashboardPage(must(data), { assets: ASSETS });
  expect(html.match(/class="hm-asof">([^<]+)/)?.[1]).toBe("Data through Oct 29, 2026, 6:54 PM UTC");
});

it("a source with a later horizon still marks the bucket cut by the page horizon", async () => {
  const fixture = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Cut",
      timezone: "UTC",
      sources: {
        votes: { type: "csv", path: "votes.csv" },
        eligible: { type: "csv", path: "eligible.csv", freshness: { through: "as_of" } },
      },
    },
    "votes.csv": rows(["2026-10-31T12:00:00Z", 1]),
    "eligible.csv": rows(["2026-10-31T11:00:00Z", 4], ["2026-10-31T13:00:00Z", 8]),
    "metrics/voter.yaml": metric({
      type: "aggregate",
      table: "votes",
      aggregate: "sum",
      time: "at",
      column: "v",
    }),
    "metrics/eligible.yaml": metric({
      type: "aggregate",
      table: "eligible",
      aggregate: "sum",
      time: "at",
      column: "v",
    }),
    "dashboards/d.yaml": {
      title: "D",
      period: { asOf: "2026-10-31", range: { last: 1, unit: "day" }, compare: "none" },
      blocks: [
        { type: "kpi", id: "k", metric: "eligible" },
        { type: "kpi", id: "v", metric: "voter" },
        { type: "line", id: "l", metrics: ["eligible"], grain: "day" },
      ],
    },
  });
  const { data } = await run(fixture.root, fixture.project, "d");
  const k = must(data).blocks.find((b) => b.id === "k") as KpiData;
  const l = must(data).blocks.find((b) => b.id === "l") as LineData;
  expect(k.value).toBe(4);
  expect(l.series[0]?.values).toEqual([4]);
  expect(l.series[0]?.partial?.[0]).toMatchObject({ index: 0, elapsed: 0.5 });
});

it("a lagging point-in-time KPI compares with the calendar month before its own last reading", async () => {
  const { block } = await dashboard({
    sources: {
      orders: rows(["2026-10-31T12:00:00Z", 1]),
      levels: rows(["2026-07-31", 70], ["2026-08-31", 80], ["2026-09-30", 90]),
    },
    metrics: {
      levels_last: metric({
        type: "aggregate",
        table: "levels",
        aggregate: "sum",
        column: "v",
        time: "at",
        over_time: "last",
      }),
    },
    period: { asOf: "latest_data", range: "last_12_months", compare: "none" },
    blocks: [
      { type: "kpi", id: "o", metric: "orders" },
      {
        type: "kpi",
        id: "k",
        metric: "levels_last",
        compare: { shift: { unit: "month", by: -1 } },
      },
    ],
  });
  const k = block<KpiData>("k");
  expect([k.value, k.currentAt, k.previousValue, k.previousAt]).toEqual([
    90,
    "2026-09-30",
    80,
    "2026-08-31",
  ]);
});

const levelsLast = metric({
  type: "aggregate",
  table: "levels",
  aggregate: "sum",
  column: "v",
  time: "at",
  over_time: "last",
});

it("a point-in-time cutoff inside a month's last day compares at the other month's last day", async () => {
  const { block } = await dashboard({
    sources: {
      orders: rows(["2026-10-31T18:00:00Z", 1]),
      levels: rows(
        ["2026-08-30T11:00:00Z", 70],
        ["2026-08-31T11:00:00Z", 80],
        ["2026-08-31T13:00:00Z", 81],
        ["2026-09-30T12:00:00Z", 90],
      ),
    },
    metrics: { levels_last: levelsLast },
    period: { asOf: "latest_data", range: "last_12_months", compare: "none" },
    blocks: [
      { type: "kpi", id: "o", metric: "orders" },
      {
        type: "kpi",
        id: "k",
        metric: "levels_last",
        compare: { shift: { unit: "month", by: -1 } },
      },
    ],
  });
  expect(block<KpiData>("k")).toMatchObject({
    value: 90,
    previousValue: 80,
    previousAt: "2026-08-31",
    previous: { start: "2025-10-01", end: "2026-09-01", endAt: "2026-08-31T12:00:00.000001" },
  });
});

it("a point-in-time week shift moves by weeks even when both windows start on the 1st", async () => {
  const { block } = await dashboard({
    sources: {
      orders: rows(["2026-04-29T20:00:00Z", 1]),
      levels: rows(
        ["2026-03-01T11:00:00Z", 1],
        ["2026-03-02T11:00:00Z", 2],
        ["2026-03-04T11:00:00Z", 4],
        ["2026-03-05T11:00:00Z", 8],
        ["2026-03-05T13:00:00Z", 16],
        ["2026-04-02T12:00:00Z", 32],
      ),
    },
    metrics: { levels_last: levelsLast },
    period: {
      asOf: "latest_data",
      range: { last: 60, unit: "day" },
      compare: { shift: { unit: "week", by: -4 } },
    },
    blocks: [
      { type: "kpi", id: "o", metric: "orders" },
      { type: "kpi", id: "point", metric: "levels_last" },
      { type: "kpi", id: "flow", metric: "levels" },
    ],
  });
  const previous = { start: "2026-02-01", end: "2026-03-06", endAt: "2026-03-05T12:00:00.000001" };
  expect(block<KpiData>("flow")).toMatchObject({ previous, previousValue: 1 + 2 + 4 + 8 });
  expect(block<KpiData>("point")).toMatchObject({ value: 32, previous, previousValue: 8 });
});

it("a point-in-time cutoff at midnight after the day before a month end stays on that day", async () => {
  const { block } = await dashboard({
    sources: {
      orders: rows(["2026-10-31T12:00:00Z", 1]),
      levels: rows(["2026-08-29", 70], ["2026-08-30", 80], ["2026-09-29", 90]),
    },
    metrics: { levels_last: levelsLast },
    period: { asOf: "latest_data", range: "last_12_months", compare: "none" },
    blocks: [
      { type: "kpi", id: "o", metric: "orders" },
      {
        type: "kpi",
        id: "k",
        metric: "levels_last",
        compare: { shift: { unit: "month", by: -1 } },
      },
    ],
  });
  const k = block<KpiData>("k");
  expect([k.value, k.currentAt, k.previousValue, k.previousAt]).toEqual([
    90,
    "2026-09-29",
    70,
    "2026-08-29",
  ]);
});
