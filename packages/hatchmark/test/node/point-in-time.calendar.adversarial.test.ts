import { afterAll, expect, it } from "vitest";
import type { KpiData } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, removeProjects, run, writeProject } from "./fixture.js";

afterAll(removeProjects);

const DAY = 86_400_000;
const reading = (day: string) => Number(day.slice(5, 7)) * 100 + Number(day.slice(8, 10));
function daily(from: string, to: string): string {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T10:00:00Z`); t <= Date.parse(`${to}T10:00:00Z`); t += DAY) {
    const at = new Date(t).toISOString();
    out.push(`${at},${reading(at)}`);
  }
  return `at,v\n${out.join("\n")}\n`;
}

async function kpis(ordersEnd: string, levelsEnd: string, period: unknown) {
  const f = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "calendar",
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "o.csv" }, levels: { type: "csv", path: "l.csv" } },
    },
    "o.csv": `at,v\n2026-06-01T00:00:00Z,1\n${ordersEnd},1\n`,
    "l.csv": daily("2026-07-25", levelsEnd),
    "metrics/orders.yaml": metric({
      type: "aggregate",
      table: "orders",
      aggregate: "sum",
      column: "v",
      time: "at",
    }),
    "metrics/level.yaml": metric({
      type: "aggregate",
      table: "levels",
      aggregate: "sum",
      column: "v",
      time: "at",
      over_time: "last",
    }),
    "metrics/flow.yaml": metric({
      type: "aggregate",
      table: "levels",
      aggregate: "sum",
      column: "v",
      time: "at",
    }),
    "dashboards/d.yaml": {
      title: "D",
      period,
      blocks: [
        { type: "kpi", id: "o", metric: "orders" },
        { type: "kpi", id: "k", metric: "level" },
        { type: "kpi", id: "f", metric: "flow" },
      ],
    },
  });
  const { data } = await run(f.root, f.project, "d");
  const block = (id: string) => data?.blocks.find((b) => b.id === id) as KpiData;
  return { level: block("k"), flow: block("f") };
}

const flowThrough = (from: string, to: string) => {
  let sum = 0;
  for (let t = Date.parse(from); t <= Date.parse(to); t += DAY)
    sum += reading(new Date(t).toISOString());
  return sum;
};

it.each([
  [
    "last_30_days as of Oct 31 (Oct 2-31 vs Sep 2-Oct 1)",
    "2026-10-31T18:54:00Z",
    "2026-10-31",
    "last_30_days",
    "2026-10-01",
  ],
  [
    "explicit Oct 2-31 vs Sep 2-Oct 1",
    "2026-11-05T12:00:00Z",
    "2026-11-05",
    { start: "2026-10-02", end: "2026-11-01" },
    "2026-10-01",
  ],
  [
    "explicit Oct 3-Nov 1 vs Sep 3-Oct 2",
    "2026-11-05T12:00:00Z",
    "2026-11-05",
    { start: "2026-10-03", end: "2026-11-02" },
    "2026-10-02",
  ],
  [
    "last_30_days as of Nov 30 (control: day mode)",
    "2026-11-30T18:54:00Z",
    "2026-11-30",
    "last_30_days",
    "2026-10-31",
  ],
])(
  "a point-in-time KPI over a day-length window reads the comparison's last day: %s",
  async (_name, ordersEnd, levelsEnd, range, previousAt) => {
    const { level } = await kpis(ordersEnd, levelsEnd, {
      asOf: "latest_data",
      range,
      compare: "previous_period",
    });
    expect([level.previousAt, level.previousValue]).toEqual([previousAt, reading(previousAt)]);
  },
);

it("a month-end cutoff inside the day stays a month end, as the docs say", async () => {
  const { level } = await kpis("2026-09-30T12:00:00Z", "2026-09-30", {
    asOf: "latest_data",
    range: "month_to_date",
    compare: "previous_period",
  });
  expect([level.currentAt, level.previousAt, level.previousValue]).toEqual([
    "2026-09-30",
    "2026-08-31",
    reading("2026-08-31"),
  ]);
});

it("flows keep exact elapsed time", async () => {
  const { flow } = await kpis("2026-10-31T18:54:00Z", "2026-10-31", {
    asOf: "latest_data",
    range: "last_30_days",
    compare: "previous_period",
  });
  expect(flow.previousValue).toBe(flowThrough("2026-09-02T10:00:00Z", "2026-10-01T10:00:00Z"));
});
