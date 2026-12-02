import path from "node:path";
import { blockHeading, formatSpan } from "@hatchmark/render/index.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
  BarData,
  DashboardData,
  DateSpan,
  KpiData,
  LineData,
} from "../../src/compiler/index.js";
import { runDashboard } from "../../src/compiler/index.js";
import { runPeriodData } from "../../src/compiler/period-build.js";
import { customRangeDashboard } from "../../src/compiler/period-data.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import type { RangeSpec } from "../../src/spec/index.js";
import { loadAt, Oracle, removeProjects, run, writeExample } from "./fixture.js";

const LOCAL = "(ordered_at AT TIME ZONE 'America/New_York')";

let oracle: Oracle;
beforeAll(async () => {
  oracle = await Oracle.open();
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

async function build(range: RangeSpec): Promise<{ data: DashboardData; csv: string }> {
  const root = await writeExample(
    {},
    {
      sales: {
        title: "Sales",
        period: {
          asOf: "latest_data",
          range,
          compare: range === "all_time" ? "none" : "previous_period",
        },
        blocks: [
          { type: "kpi", id: "revenue", metric: "revenue" },
          { type: "line", id: "monthly", metrics: ["revenue"], grain: "month" },
          { type: "bar", id: "channels", metrics: ["revenue"], by: "channel" },
          {
            type: "bar",
            id: "titled",
            title: "Revenue by channel",
            metrics: ["revenue"],
            by: "channel",
          },
          { type: "bar", id: "whole", metrics: ["revenue"], split: "channel" },
        ],
      },
    },
  );
  const example = await loadAt(root);
  const result = await run(example.root, example.project, "sales");
  if (result.data === undefined) throw new Error(JSON.stringify(result.diagnostics));
  return { data: result.data, csv: path.join(root, "data", "orders.csv") };
}

function block<T>(data: DashboardData, id: string): T {
  const found = data.blocks.find((b) => b.id === id);
  if (found === undefined) throw new Error(`no block ${id}`);
  return found as T;
}

async function revenue(csv: string, from: string | undefined, before: string): Promise<number> {
  const start = from === undefined ? "" : `AND ${LOCAL} >= TIMESTAMP '${from}'`;
  const [row] = await oracle.rows(
    `SELECT sum(amount) AS v FROM read_csv('${csv}') WHERE status = 'paid' ${start} AND ${LOCAL} < TIMESTAMP '${before}'`,
  );
  return Number(row?.v);
}

const sum = (bar: BarData) =>
  bar.series.reduce(
    (total, s) => total + s.values.reduce<number>((a, v) => a + (typeof v === "number" ? v : 0), 0),
    0,
  );

const caption = (bar: BarData, data: DashboardData) =>
  blockHeading(bar, { data } as Parameters<typeof blockHeading>[1]).subtitle;

describe("category bars caption the window their numbers read", () => {
  const cases: {
    name: string;
    range: RangeSpec;
    shown: string;
    window: DateSpan | { through: string; throughAt: string };
  }[] = [
    {
      name: "last 12 months with a partial as-of day",
      range: "last_12_months",
      shown: "Nov 2025 – Oct 2026, through 6:54 PM",
      window: { start: "2025-11-01", end: "2026-11-01", endAt: "2026-10-31T18:54:53.000001" },
    },
    {
      name: "last 45 days",
      range: { last: 45, unit: "day" },
      shown: "Sep 17 – Oct 31, 2026, through 6:54 PM",
      window: { start: "2026-09-17", end: "2026-11-01", endAt: "2026-10-31T18:54:53.000001" },
    },
    {
      name: "last complete month at a mid-day as-of is the last month the horizon completes",
      range: "last_complete_month",
      shown: "Sep 2026",
      window: { start: "2026-09-01", end: "2026-10-01" },
    },
    {
      name: "month to date",
      range: "month_to_date",
      shown: "Oct 2026, through 6:54 PM",
      window: { start: "2026-10-01", end: "2026-11-01", endAt: "2026-10-31T18:54:53.000001" },
    },
    {
      name: "all time",
      range: "all_time",
      shown: "through Oct 31, 2026, 6:54 PM",
      window: { through: "2026-10-31", throughAt: "2026-10-31T18:54:53.000001" },
    },
  ];

  for (const c of cases) {
    it(c.name, async () => {
      const { data, csv } = await build(c.range);
      const kpi = block<KpiData>(data, "revenue");
      const line = block<LineData>(data, "monthly");
      for (const id of ["channels", "whole"]) {
        const bar = block<BarData>(data, id);
        expect(bar.reads).toEqual([
          { metrics: ["revenue"], ...("through" in c.window ? c.window : { window: c.window }) },
        ]);
        expect(caption(bar, data)).toBe(c.shown);
        expect(bar.reads?.[0]?.window).toEqual(kpi.current);
      }
      expect(caption(block<BarData>(data, "titled"), data)).toBe(`Revenue by channel, ${c.shown}`);

      const bar = block<BarData>(data, "channels");
      const from = "through" in c.window ? undefined : c.window.start;
      const before = "through" in c.window ? c.window.throughAt : (c.window.endAt ?? c.window.end);
      const expected = await revenue(csv, from, before);
      expect(sum(bar)).toBeCloseTo(expected, 6);
      expect(sum(block<BarData>(data, "whole"))).toBeCloseTo(expected, 6);
      expect(kpi.value).toBeCloseTo(expected, 6);

      expect(line.axis.kind).toBe("time");
      if (line.axis.kind === "time")
        expect(line.axis.window.end).toBe("through" in c.window ? "2026-11-01" : c.window.end);
    });
  }

  it("names the window the KPI reads in the period text", async () => {
    const { data } = await build("last_12_months");
    expect(data.period.current).toEqual({
      start: "2025-11-01",
      end: "2026-11-01",
      endAt: "2026-10-31T18:54:53.000001",
    });
    expect(data.period.current).toEqual(block<KpiData>(data, "revenue").current);
  });
});

describe("category bars follow every period preset and a custom range", () => {
  it("captions each state's bars with the KPI's window and sums them over it", async () => {
    const root = await writeExample(
      {},
      {
        explorer: {
          title: "Explorer",
          period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
          filters: [
            {
              type: "period",
              id: "period",
              options: ["last_12_months", { last: 45, unit: "day" }, "month_to_date", "all_time"],
              default: "last_12_months",
            },
          ],
          blocks: [
            { type: "kpi", id: "revenue", metric: "revenue" },
            { type: "bar", id: "channels", metrics: ["revenue"], by: "channel" },
            {
              type: "bar",
              id: "titled",
              title: "Revenue by channel",
              metrics: ["revenue"],
              by: "channel",
            },
            { type: "bar", id: "whole", metrics: ["revenue"], split: "channel" },
          ],
        },
      },
    );
    const { project } = await loadAt(root);
    const config = project.config.spec;
    if (config === undefined) throw new Error("invalid hatchmark.yaml");
    const executor = await createDuckDbExecutor({ root, config });
    try {
      const base = await runDashboard(project, "explorer", executor);
      if (base.data === undefined) throw new Error(JSON.stringify(base.diagnostics));
      const { data: payload } = await runPeriodData(project, "explorer", executor, base.data);
      if (payload?.custom === undefined) throw new Error("no period data");
      const csv = path.join(root, "data", "orders.csv");
      const states = [
        ...Object.values(payload.presets),
        customRangeDashboard(payload.custom, payload.filter, {
          start: "2026-10-01",
          end: "2026-11-01",
        }),
      ];
      expect(states).toHaveLength(5);
      const shown = [
        "Nov 2025 – Oct 2026, through 6:54 PM",
        "Sep 17 – Oct 31, 2026, through 6:54 PM",
        "Oct 2026, through 6:54 PM",
        "through Oct 31, 2026, 6:54 PM",
        "Oct 1 – 30, 2026",
      ];
      expect(
        states
          .map((data) => block<BarData>(data, "channels"))
          .map((bar, i) => [caption(bar, states[i] as DashboardData)]),
      ).toEqual(shown.map((s) => [s]));
      for (const [i, data] of states.entries()) {
        const kpi = block<KpiData>(data, "revenue");
        expect(caption(block<BarData>(data, "titled"), data)).toBe(
          `Revenue by channel, ${shown[i]}`,
        );
        expect(caption(block<BarData>(data, "whole"), data)).toBe(shown[i]);
        const expected = await revenue(
          csv,
          kpi.current?.start,
          kpi.current === undefined ? "2026-11-01" : (kpi.current.endAt ?? kpi.current.end),
        );
        for (const id of ["channels", "titled", "whole"]) {
          const bar = block<BarData>(data, id);
          expect(bar.reads?.[0]?.window).toEqual(kpi.current);
          expect(sum(bar)).toBeCloseTo(expected, 6);
        }
      }
    } finally {
      await executor.close();
    }
  });
});
