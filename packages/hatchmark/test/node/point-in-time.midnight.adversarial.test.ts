import { afterAll, expect, it } from "vitest";
import type { KpiData } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, removeProjects, run, writeProject } from "./fixture.js";

afterAll(removeProjects);
const DAY = 86_400_000;
const reading = (day: string) => Number(day.slice(5, 7)) * 100 + Number(day.slice(8, 10));
function daily(from: string, to: string, time: string | null): string {
  const out: string[] = [];
  for (let t = Date.parse(from + "T10:00:00Z"); t <= Date.parse(to + "T10:00:00Z"); t += DAY) {
    const d = new Date(t).toISOString().slice(0, 10);
    out.push((time ? d + "T" + time + "Z" : d) + "," + reading(d));
  }
  return "at,v\n" + out.join("\n") + "\n";
}
async function kpi(ordersEnd: string, levels: string, period: unknown) {
  const f = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "p",
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "o.csv" }, levels: { type: "csv", path: "l.csv" } },
    },
    "o.csv": "at,v\n2025-12-01T00:00:00Z,1\n" + ordersEnd + ",1\n",
    "l.csv": levels,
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
    "dashboards/d.yaml": {
      title: "D",
      period,
      blocks: [
        { type: "kpi", id: "o", metric: "orders" },
        { type: "kpi", id: "k", metric: "level" },
      ],
    },
  });
  const res: any = await run(f.root, f.project, "d");
  if (!res.data) throw new Error(JSON.stringify(res.diagnostics).slice(0, 500));
  const k = res.data.blocks.find((b: any) => b.id === "k") as KpiData;
  return {
    at: [k.currentAt, k.previousAt],
    k: [k.current, k.previous],
    page: res.data.period.previous,
  };
}
const cases: [string, string, string, unknown, string][] = [
  [
    "date source through Oct 30, mtd (lagging)",
    "2026-10-31T18:54:00Z",
    daily("2026-08-01", "2026-10-30", null),
    { asOf: "latest_data", range: "month_to_date", compare: "previous_period" },
    "2026-09-30",
  ],
  [
    "date source through Mar 30, mtd (lagging)",
    "2026-03-31T18:54:00Z",
    daily("2026-01-01", "2026-03-30", null),
    { asOf: "latest_data", range: "month_to_date", compare: "previous_period" },
    "2026-02-28",
  ],
  [
    "fixed asOf Oct 30, complete mtd, timestamps",
    "2026-11-05T12:00:00Z",
    daily("2026-08-01", "2026-11-05", "10:00:00"),
    { asOf: "2026-10-30", range: "month_to_date", compare: "previous_period" },
    "2026-09-30",
  ],
  [
    "fixed asOf Oct 30, complete qtd, timestamps",
    "2026-11-05T12:00:00Z",
    daily("2026-06-01", "2026-11-05", "10:00:00"),
    { asOf: "2026-10-30", range: "quarter_to_date", compare: "previous_period" },
    "2026-07-30",
  ],
  [
    "date source through Sep 29 in last complete month (lagging)",
    "2026-10-31T18:54:00Z",
    daily("2026-07-01", "2026-09-29", null),
    { asOf: "latest_data", range: "last_complete_month", compare: "previous_period" },
    "2026-08-29",
  ],
  [
    "timestamps through Oct 30 10:00, mtd (control, intraday)",
    "2026-10-31T18:54:00Z",
    daily("2026-08-01", "2026-10-30", "10:00:00"),
    { asOf: "latest_data", range: "month_to_date", compare: "previous_period" },
    "2026-09-30",
  ],
];
it.each(cases)(
  "a point-in-time comparison shifts the last complete day, not the midnight after it: %s",
  async (_n, o, l, p, prev) => {
    const r = await kpi(o, l, p);
    expect(r.at[1]).toBe(prev);
  },
);
