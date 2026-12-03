import { renderDashboardPage } from "@hatchmark/render/index.js";
import { periodText } from "@hatchmark/render/period.js";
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

it("explicit monthly bucket marks the midnight it reads to, not the page's partial day", async () => {
  const fixture = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Explicit",
      timezone: "UTC",
      sources: {
        plan: { type: "csv", path: "plan.csv" },
        votes: { type: "csv", path: "votes.csv" },
        eligible: { type: "csv", path: "eligible.csv", freshness: { through: "as_of" } },
      },
    },
    "plan.csv": "month,v\n2026-10-01,310\n",
    "votes.csv": rows(["2026-10-31T12:00:00Z", 1]),
    "eligible.csv": rows(["2026-10-30T11:00:00Z", 4], ["2026-10-31T09:00:00Z", 8]),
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
      targets: [{ id: "t", grain: "month", table: "plan", date: "month", value: "v" }],
    }),
    "dashboards/d.yaml": {
      title: "D",
      period: {
        asOf: "2026-10-31",
        range: { start: "2026-10-01", end: "2026-11-01" },
        compare: "none",
      },
      blocks: [
        { type: "kpi", id: "k", metric: "eligible" },
        { type: "kpi", id: "v", metric: "voter" },
        { type: "line", id: "l", metrics: ["eligible"], grain: "month", target: "t" },
      ],
    },
  });
  const { data } = await run(fixture.root, fixture.project, "d");
  const k = must(data).blocks.find((b) => b.id === "k") as KpiData;
  const l = must(data).blocks.find((b) => b.id === "l") as LineData;
  expect(k.value).toBe(4);
  expect(l.series[0]?.values).toEqual([4]);
  expect(l.axis.window.end).toBe("2026-10-31");
  expect(l.series[0]?.target?.pace?.[0]).toBeCloseTo(300, 8);
  expect(l.series[0]?.partial?.[0]).toMatchObject({
    index: 0,
    elapsed: 0.967741,
    through: "2026-10-31T00:00:00",
  });
});

it("an all-time KPI names the date when its cutoff is earlier than the page", async () => {
  const { data } = await dashboard({
    sources: {
      recent: rows(["2026-10-31T18:54:00Z", 4]),
      stale: rows(["2026-10-29T10:00:00Z", 1]),
    },
    period: { asOf: "latest_data", range: "all_time", compare: "none" },
    blocks: [
      { type: "kpi", id: "recent", metric: "recent" },
      { type: "kpi", id: "stale", metric: "stale" },
    ],
  });
  const html = renderDashboardPage(must(data), { assets: ASSETS });
  const notes = [...html.matchAll(/class="hm-kpi-note"[^>]*>([^<]*)/g)].map((r) => r[1]);
  expect(notes[1]).toBe("All time · data through Oct 29, 2026, 10:00 AM · 2 days behind");
  const phone = [...html.matchAll(/class="hm-kpi-note-m">([\s\S]*?)<\/div>/g)].map((r) =>
    r[1]?.replace(/<[^>]*>/g, " "),
  );
  expect(phone[1]).toContain("Oct 29, 2026, 10:00 AM");
  expect(phone[1]).toContain("2 days behind");
});

it("the preset button does not print a reversed date range when the KPI is empty", async () => {
  const { data, block } = await dashboard({
    sources: { orders: rows(["2026-10-20T18:54:00Z", 4]) },
    period: { asOf: "2026-10-31", range: "last_7_days", compare: "none" },
    filters: [
      {
        type: "period",
        id: "p",
        options: ["last_7_days", "month_to_date"],
        default: "last_7_days",
      },
    ],
    blocks: [{ type: "kpi", id: "k", metric: "orders" }],
  });
  const d = must(data);
  expect(block<KpiData>("k").value).toBeNull();
  expect(d.period.current).toEqual({ start: "2026-10-25", end: "2026-11-01" });
  expect(periodText(must(d.periodFilter), d.locale).dates).toBe("Oct 25 – 31, 2026");
});
