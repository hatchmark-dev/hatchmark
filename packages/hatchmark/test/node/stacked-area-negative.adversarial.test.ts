import path from "node:path";
import type { DashboardData, LineData } from "@hatchmark/render/compiler/dashboard-data.js";
import { chartRuntimeData } from "@hatchmark/render/describe.js";
import { cssPaint, DEFAULT_THEME } from "@hatchmark/render/index.js";
import { plottedValues } from "@hatchmark/render/line.js";
import { renderFragment } from "@hatchmark/render/page.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const YEARLY: [number, string, string, number][] = [
  [2015, "Texas", "Coal", 100],
  [2015, "Texas", "Gas", 200],
  [2015, "Texas", "Solar", -5],
  [2016, "Texas", "Coal", 10],
  [2016, "Texas", "Gas", 0],
  [2016, "Texas", "Solar", -20],
  [2017, "Texas", "Coal", 5],
  [2017, "Texas", "Gas", 0],
  [2017, "Texas", "Solar", -5],
  [2018, "Texas", "Coal", -3],
  [2018, "Texas", "Gas", 0],
  [2018, "Texas", "Solar", -2],
  [2019, "Texas", "Coal", 0],
  [2019, "Texas", "Gas", 0],
  [2019, "Texas", "Solar", 0],
  [2020, "Texas", "Coal", 100],
  [2020, "Texas", "Gas", 300],
  [2020, "Texas", "Solar", 50],
  ...[2015, 2016, 2017, 2018, 2019, 2020].map((y): [number, string, string, number] => [
    y,
    "Ohio",
    "Coal",
    50,
  ]),
  [2018, "Ohio", "Hydro", -1],
];

function monthly(): string[] {
  const lines: string[] = [];
  for (let m = 0; m < 23; m++) {
    const day = new Date(Date.UTC(2023, m, 15)).toISOString().slice(0, 10);
    const november = day.startsWith("2024-11");
    lines.push(`${day},Texas,Coal,100`, `${day},Texas,Solar,${november ? -5 : 50}`);
    lines.push(`${day},Ohio,Coal,100`, `${day},Ohio,Solar,50`);
  }
  return lines;
}

const MIX = { type: "area", id: "mix", grain: "year", split: "source", stack: "percent" };
const YEARS = { asOf: "2020-12-31", range: { last: 6, unit: "year" }, compare: "none" };
const generation = (table: string, filters?: unknown[], overTime = true) =>
  metric({
    type: "aggregate",
    table,
    aggregate: "sum",
    column: "mwh",
    time: "date",
    ...(overTime ? { over_time: "last" } : {}),
    ...(filters ? { filters } : {}),
  });

let root: string;
let project: Awaited<ReturnType<typeof writeProject>>["project"];
let oracle: Oracle;

beforeAll(async () => {
  const written = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Signed parts",
      sources: {
        yearly: { type: "csv", path: "data/yearly.csv" },
        monthly: { type: "csv", path: "data/monthly.csv" },
        even: { type: "csv", path: "data/even.csv" },
        mixed: { type: "csv", path: "data/mixed.csv" },
        cancel: { type: "csv", path: "data/cancel.csv" },
      },
    },
    "data/yearly.csv": `date,state,source,mwh\n${YEARLY.map(([y, s, k, v]) => `${y}-12-31,${s},${k},${v}`).join("\n")}\n`,
    "data/monthly.csv": `date,state,source,mwh\n${monthly().join("\n")}\n`,
    "data/even.csv": `date,source,mwh\n${Array.from({ length: 10 }, (_, k) => `2020-06-30,Part ${k},7`).join("\n")}\n`,
    "metrics/texas.yaml": generation("yearly", [{ column: "state", op: "eq", value: "Texas" }]),
    "metrics/monthly_generation.yaml": generation("monthly", undefined, false),
    "data/mixed.csv": `date,source,mwh\n${Array.from({ length: 10 }, (_, k) => `2020-06-30,Part ${k},1`).join("\n")}\n2020-06-30,Storage,-2\n`,
    "metrics/even.yaml": generation("even"),
    "metrics/mixed.yaml": generation("mixed"),
    "data/cancel.csv":
      "date,source,mwh\n2020-06-30,Coal,5\n2020-06-30,Solar,-5\n2020-06-30,Gas,0\n",
    "metrics/cancel.yaml": generation("cancel"),
    "metrics/offset.yaml": metric({
      type: "sql",
      table: "cancel",
      time: "date",
      sql: "coalesce(sum(mwh), 0) + 1",
      additive: true,
    }),
    "dashboards/texas.yaml": {
      title: "Texas",
      period: YEARS,
      blocks: [{ ...MIX, metrics: ["texas"] }],
    },
    "dashboards/mixed.yaml": {
      title: "Mixed",
      period: YEARS,
      blocks: [{ ...MIX, metrics: ["mixed"] }],
    },
    "dashboards/cancel.yaml": {
      title: "Cancel",
      period: { asOf: "2020-12-31", range: { last: 1, unit: "year" }, compare: "none" },
      blocks: [
        { ...MIX, metrics: ["cancel"] },
        { ...MIX, id: "offset", metrics: ["offset"] },
      ],
    },
    "dashboards/even.yaml": {
      title: "Even",
      period: YEARS,
      blocks: [{ ...MIX, metrics: ["even"] }],
    },
    "dashboards/preset.yaml": {
      title: "Preset",
      period: { asOf: "2024-11-30", range: { last: 23, unit: "month" }, compare: "none" },
      filters: [
        {
          type: "period",
          id: "period",
          options: [
            { last: 23, unit: "month" },
            { last: 1, unit: "month" },
          ],
          default: { last: 23, unit: "month" },
          custom: false,
        },
      ],
      blocks: [
        { type: "table", id: "states", by: ["state"], metrics: ["monthly_generation"] },
        { ...MIX, grain: "quarter", edges: "clip", metrics: ["monthly_generation"] },
      ],
    },
  });
  root = written.root;
  project = written.project;
  oracle = await Oracle.open();
});

afterAll(removeProjects);

const area = (data: DashboardData): LineData => {
  const block = data.blocks.find((b) => b.id === "mix");
  if (block?.type !== "area") throw new Error("no area");
  return block;
};

describe("a 100% stacked area whose bucket total is zero or negative", () => {
  it("draws the positive parts as shares of their own sum, and nothing without one", async () => {
    const { data } = await run(root, project, "texas");
    const block = area(data as DashboardData);
    const rows = await oracle.rows(
      `SELECT year(date) AS y, source, CAST(sum(mwh) AS DOUBLE) AS v
       FROM read_csv('${path.join(root, "data", "yearly.csv")}') WHERE state = 'Texas' GROUP BY ALL`,
    );
    const plotted = plottedValues(block);
    const wrong: string[] = [];
    block.axis.buckets.forEach((bucket, i) => {
      const year = rows.filter((r) => r.y === Number(bucket.slice(0, 4)));
      const positive = year.reduce((sum, r) => sum + Math.max(0, r.v as number), 0);
      let top = 0;
      block.series.forEach((s, k) => {
        const v = (year.find((r) => r.source === s.label)?.v as number | undefined) ?? 0;
        top += positive > 0 ? Math.max(0, v) / positive : 0;
        const got = plotted[k]?.[i] ?? null;
        if (positive > 0 && (got === null || Math.abs(got - top) > 1e-9))
          wrong.push(`${bucket} ${s.label}: drawn ${got}, SQL ${top}`);
        if (positive === 0 && got !== null && got > 0)
          wrong.push(`${bucket} ${s.label}: drawn ${got} with no positive part`);
      });
    });
    expect(wrong).toEqual([]);
    expect(renderFragment(data as DashboardData)).toMatch(/data-hm-y="0,1,/);
  });

  it("draws a bucket whose parts cancel out, even as the chart's only bucket", async () => {
    const { data } = await run(root, project, "cancel");
    const block = area(data as DashboardData);
    expect(block.totals).toEqual([0]);
    expect(block.series.map((s) => s.share?.[0] ?? null)).toEqual([null, null, null]);
    const coal = block.series.findIndex((s) => s.label === "Coal");
    const plotted = plottedValues(block);
    expect(plotted[coal]?.[0]).toBe(1);
    expect(Math.max(...plotted.map((s) => s[0] ?? 0))).toBe(1);
  });

  it("draws nothing for a block whose metric cannot show shares (HM4063)", async () => {
    const { data, diagnostics } = await run(root, project, "cancel");
    const block = (data as DashboardData).blocks.find((b) => b.id === "offset");
    if (block?.type !== "area") throw new Error("no area");
    expect(diagnostics.map((d) => d.code)).toContain("HM4063");
    expect(block.unshared).toBe(true);
    expect(
      plottedValues(block)
        .flat()
        .every((v) => v === null),
    ).toBe(true);
  });

  it("keeps the exact shares of a bucket without negative parts", async () => {
    const { data } = await run(root, project, "even");
    const block = area(data as DashboardData);
    const plotted = plottedValues(block);
    let top = 0;
    block.series.forEach((s, k) => {
      top += s.share?.[block.axis.buckets.length - 1] ?? 0;
      expect(plotted[k]?.[block.axis.buckets.length - 1]).toBe(top);
    });
  });
});

describe("the drawn stack and the numbers beside it", () => {
  it("closes a stack with a negative part at exactly 100%", async () => {
    const { data } = await run(root, project, "mixed");
    const block = area(data as DashboardData);
    expect(
      plottedValues(block)
        .map((s) => s.at(-1))
        .filter((v) => v !== null)
        .at(-1),
    ).toBe(1);
  });

  it("keeps the real value and share of a negative part in the tooltip and readout", async () => {
    const { data } = await run(root, project, "texas");
    const block = area(data as DashboardData);
    const runtime = chartRuntimeData(block, {
      data: data as DashboardData,
      theme: DEFAULT_THEME,
      paint: cssPaint,
      geographies: {},
    });
    const solar = runtime.series.find((s) => s.label === "Solar");
    const total = block.totals?.[0] as number;
    expect(total).toBe(295);
    expect(solar?.v[0]).toBe(-5);
    expect(solar?.pct?.[0]).toBe("\u22121.7%");
    expect(solar?.short[0]).toBe("\u22125 \u22121.7%");
  });
});

describe("HM4061 from a view only a pick shows", () => {
  it("is reported when the negative part shows only in a period preset of a picked category", async () => {
    const totals = await oracle.rows(
      `SELECT state IS NULL AS whole, CAST(sum(mwh) AS DOUBLE) AS v
       FROM read_csv('${path.join(root, "data", "monthly.csv")}')
       WHERE source = 'Solar' AND date >= DATE '2024-11-01' AND date < DATE '2024-12-01'
       GROUP BY ROLLUP (state) HAVING state IS NULL OR state = 'Texas' ORDER BY whole`,
    );
    expect(totals.map((r) => r.v)).toEqual([-5, 45]);
    const built = await buildProject(root);
    expect(built.code).toBe(0);
    const found = (
      built.report as { diagnostics: { code: string; file?: string; message: string }[] }
    ).diagnostics.filter((d) => d.code === "HM4061" && d.file === "dashboards/preset.yaml");
    expect(found.map((d) => d.message)).toEqual([
      'block "mix" shows shares of a total, but "Solar" has negative values, so the shares do not add up to 100%',
    ]);
  });
});
