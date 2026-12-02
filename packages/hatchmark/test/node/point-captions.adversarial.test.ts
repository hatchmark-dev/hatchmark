import { renderFragment } from "@hatchmark/render/page.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  customRangeDashboard,
  type DashboardData,
  type KpiData,
  runDashboard,
  runPeriodData,
} from "../../src/compiler/index.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS, type Project } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, writeProject } from "./fixture.js";

const months: string[] = [];
for (let y = 2023; y <= 2026; y++) {
  for (let m = 1; m <= 12; m++) {
    const day = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
    if (day > "2026-10-31" || day === "2025-10-31") continue;
    months.push(day);
  }
}
const LEVELS = [
  "date,region,value",
  ...months.flatMap((d, i) => [`${d},east,${100 + i * 3}`, `${d},west,${400 - i * 2}`]),
].join("\n");
const YEARS = [
  "date,value",
  ...Array.from({ length: 11 }, (_, i) => `${2015 + i}-12-31,${50 + i * 7}`),
].join("\n");

const level = {
  type: "aggregate",
  table: "levels",
  aggregate: "sum",
  column: "value",
  time: "date",
};
const PERIOD = [{ type: "period", id: "p", options: ["all_time"], default: "all_time" }];

let root = "";
let project: Project;
let oracle: Oracle;
const runs = new Map<string, DashboardData>();

beforeAll(async () => {
  ({ root, project } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "point captions",
      sources: {
        levels: { type: "csv", path: "data/levels.csv", snapshot: "date" },
        years: { type: "csv", path: "data/years.csv", snapshot: "date" },
      },
    },
    "data/levels.csv": LEVELS,
    "data/years.csv": YEARS,
    "metrics/lvl_last.yaml": metric({ ...level, over_time: "last" }),
    "metrics/lvl_first.yaml": metric({ ...level, over_time: "first" }),
    "metrics/lvl_avg.yaml": metric({ ...level, over_time: "avg" }),
    "metrics/east_last.yaml": metric({
      ...level,
      over_time: "last",
      filters: [{ column: "region", op: "eq", value: "east" }],
    }),
    "metrics/east_share.yaml": metric(
      { type: "ratio", numerator: "east_last", denominator: "lvl_last" },
      { type: "percent", decimals: 1 },
    ),
    "metrics/drift.yaml": metric({
      type: "ratio",
      numerator: "lvl_last",
      denominator: "lvl_first",
    }),
    "metrics/yr_last.yaml": metric({
      type: "aggregate",
      table: "years",
      aggregate: "sum",
      column: "value",
      time: "date",
      over_time: "last",
    }),
    "dashboards/d.yaml": {
      title: "Months",
      period: {
        asOf: "2026-10-31",
        range: { start: "2024-01-01", end: "2026-11-01" },
        compare: { shift: { unit: "month", by: -1 } },
      },
      blocks: [
        { type: "kpi", id: "last", metric: "lvl_last" },
        {
          type: "kpi",
          id: "year_ago",
          metric: "lvl_last",
          compare: { shift: { unit: "month", by: -12 } },
        },
        { type: "kpi", id: "first", metric: "lvl_first" },
        { type: "kpi", id: "avg", metric: "lvl_avg" },
        { type: "kpi", id: "share", metric: "east_share" },
        { type: "kpi", id: "drift", metric: "drift" },
        { type: "kpi", id: "alone", metric: "lvl_last", compare: "none" },
      ],
    },
    "dashboards/c.yaml": {
      title: "Months, custom",
      period: {
        asOf: "2026-10-31",
        range: { start: "2024-01-01", end: "2026-11-01" },
        compare: { shift: { unit: "month", by: -1 } },
      },
      filters: PERIOD,
      blocks: [
        { type: "kpi", id: "last", metric: "lvl_last" },
        {
          type: "kpi",
          id: "year_ago",
          metric: "lvl_last",
          compare: { shift: { unit: "month", by: -12 } },
        },
        { type: "kpi", id: "first", metric: "lvl_first" },
        { type: "kpi", id: "avg", metric: "lvl_avg" },
        { type: "kpi", id: "share", metric: "east_share" },
        { type: "kpi", id: "drift", metric: "drift" },
        { type: "kpi", id: "alone", metric: "lvl_last", compare: "none" },
      ],
    },
    "dashboards/y.yaml": {
      title: "Years",
      period: {
        asOf: "2025-12-31",
        range: { start: "2016-01-01", end: "2026-01-01" },
        compare: { shift: { unit: "year", by: -5 } },
      },
      blocks: [{ type: "kpi", id: "last", metric: "yr_last" }],
    },
    "dashboards/r.yaml": {
      title: "Rolling",
      period: { asOf: "2026-10-31", range: "last_30_days", compare: "previous_period" },
      blocks: [{ type: "kpi", id: "last", metric: "lvl_last" }],
    },
  }));
  const config = project.config.spec;
  if (config === undefined) throw new Error("invalid hatchmark.yaml");
  const executor = await createDuckDbExecutor({ root, config, threads: 1 });
  try {
    for (const name of ["d", "y", "r"]) {
      const result = await runDashboard(project, name, executor);
      if (result.data === undefined) throw new Error(`no data for ${name}`);
      runs.set(name, result.data);
    }
  } finally {
    await executor.close();
  }
  oracle = await Oracle.open();
  await oracle.run(`CREATE TABLE levels AS SELECT * FROM read_csv('${root}/data/levels.csv')`);
  await oracle.run(`CREATE TABLE years AS SELECT * FROM read_csv('${root}/data/years.csv')`);
});

afterAll(async () => {
  oracle?.close();
  await removeProjects();
});

const kpi = (dashboard: string, id: string): KpiData => {
  const block = runs.get(dashboard)?.blocks.find((b) => b.id === id);
  if (block?.type !== "kpi") throw new Error(`no kpi ${dashboard}/${id}`);
  return block;
};
const note = (dashboard: string, id: string): string => {
  const data = runs.get(dashboard) as DashboardData;
  const html = renderFragment({ ...data, blocks: [kpi(dashboard, id)] });
  return /class="hm-kpi-note">([^<]*)</.exec(html)?.[1] ?? "";
};

async function snapshotRead(
  table: string,
  pick: "max" | "min",
  window: { start: string; end: string },
  where = "TRUE",
): Promise<{ day: string; value: number }> {
  const [row] = await oracle.rows(
    `WITH picked AS (SELECT ${pick}(date) AS d FROM ${table} WHERE date >= DATE '${window.start}' AND date < DATE '${window.end}')
     SELECT strftime(picked.d, '%Y-%m-%d') AS day, (SELECT sum(value) FROM ${table} WHERE date = picked.d AND ${where}) AS value FROM picked`,
  );
  return { day: String(row?.day), value: Number(row?.value) };
}

describe("point-in-time KPI captions name the snapshot they read", () => {
  it("reads the same snapshot as SQL in both windows, for last, first and a ratio of lasts", async () => {
    for (const [id, pick] of [
      ["last", "max"],
      ["year_ago", "max"],
      ["first", "min"],
      ["share", "max"],
    ] as const) {
      const block = kpi("d", id);
      for (const side of ["current", "previous"] as const) {
        const window = block[side];
        if (window === undefined) throw new Error(`${id} has no ${side} window`);
        const read = await snapshotRead("levels", pick, window);
        expect(side === "current" ? block.currentAt : block.previousAt, `${id} ${side}`).toBe(
          read.day,
        );
        const value = side === "current" ? block.value : block.previousValue;
        if (id === "share") {
          const east = await snapshotRead("levels", pick, window, "region = 'east'");
          expect(value, `${id} ${side}`).toBeCloseTo(east.value / read.value, 12);
        } else {
          expect(value, `${id} ${side}`).toBe(read.value);
        }
      }
    }
  });

  it("names the month a monthly comparison reads, without the year it shares", () => {
    expect(note("d", "last")).toBe(`vs ${kpi("d", "last").previousValue} in Sep`);
    expect(note("d", "share")).toMatch(/^vs [\d.]+% in Sep$/);
  });

  it("names the month before a gap at the end of the window, not the window's last month", () => {
    const block = kpi("d", "year_ago");
    expect(block.previous).toEqual({ start: "2023-01-01", end: "2025-11-01" });
    expect(block.previousAt).toBe("2025-09-30");
    expect(note("d", "year_ago")).toBe(`vs ${block.previousValue} in Sep 2025`);
  });

  it("names the first month read for over_time first", () => {
    expect(note("d", "first")).toBe(`vs ${kpi("d", "first").previousValue} in Dec 2023`);
  });

  it("keeps the window for metrics that summarise it or read different edges", () => {
    for (const id of ["avg", "drift"]) {
      const block = kpi("d", id);
      expect(block.currentAt, id).toBeUndefined();
      expect(block.previousAt, id).toBeUndefined();
      expect(note("d", id), id).toMatch(/ in Dec 2023 – Sep 2026$/);
    }
  });

  it("names the read month when there is no comparison", () => {
    expect(kpi("d", "alone").currentAt).toBe("2026-10-31");
    expect(note("d", "alone")).toBe("Oct 2026");
  });

  it("names the year a yearly comparison reads", async () => {
    const block = kpi("y", "last");
    const read = await snapshotRead(
      "years",
      "max",
      block.previous as { start: string; end: string },
    );
    expect(read.day).toBe("2020-12-31");
    expect(block.previousAt).toBe(read.day);
    expect(note("y", "last")).toBe(`vs ${read.value} in 2020`);
  });

  it("names the snapshot day in a window of days", async () => {
    const block = kpi("r", "last");
    const read = await snapshotRead(
      "levels",
      "max",
      block.previous as { start: string; end: string },
    );
    expect(block.previousAt).toBe(read.day);
    const day = new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      timeZone: "UTC",
    }).format(new Date(`${read.day}T00:00:00Z`));
    expect(note("r", "last")).toBe(`vs ${read.value} on ${day}`);
  });

  it("reads the same days in a custom range in the browser as the server does", async () => {
    const config = project.config.spec;
    if (config === undefined) throw new Error("invalid hatchmark.yaml");
    const executor = await createDuckDbExecutor({ root, config, threads: 1 });
    try {
      const base = await runDashboard(project, "c", executor);
      const periods = await runPeriodData(project, "c", executor, base.data as DashboardData);
      const custom = periods.data?.custom;
      if (custom === undefined) throw new Error("no custom range data");
      for (const range of [
        { start: "2025-01-01", end: "2025-12-01" },
        { start: "2024-03-01", end: "2026-04-01" },
        { start: "2025-06-10", end: "2025-11-20" },
      ]) {
        const bound = await runDashboard(project, "c", executor, undefined, { p: range });
        const cubed = customRangeDashboard(custom, "p", range);
        for (const id of ["last", "year_ago", "first", "share", "avg", "drift"]) {
          const server = bound.data?.blocks.find((b) => b.id === id) as KpiData;
          const browser = cubed.blocks.find((b) => b.id === id) as KpiData;
          expect([browser.currentAt, browser.previousAt], `${id} ${range.start}`).toEqual([
            server.currentAt,
            server.previousAt,
          ]);
        }
      }
    } finally {
      await executor.close();
    }
  });
});
