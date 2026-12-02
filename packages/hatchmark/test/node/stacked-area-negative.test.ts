import { readFile } from "node:fs/promises";
import path from "node:path";
import type { DashboardData, LineData } from "@hatchmark/render/compiler/dashboard-data.js";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { plottedValues } from "@hatchmark/render/line.js";
import { renderFragment } from "@hatchmark/render/page.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const YEARS = Array.from({ length: 10 }, (_, i) => 2015 + i);

function generationCsv(): string {
  const lines = ["date,state,source,mwh"];
  for (const year of YEARS) {
    const day = `${year}-12-31`;
    const n = year - 2015;
    lines.push(`${day},Texas,Coal,${135_000_000 - n * 6_000_000}`);
    lines.push(`${day},Texas,Natural gas,${190_000_000 + n * 9_000_000}`);
    if (year === 2015) lines.push(`${day},Texas,Solar,-5`);
    if (year >= 2019) lines.push(`${day},Texas,Solar,${(year - 2018) * 8_000_000}`);
    if (year !== 2020) lines.push(`${day},Texas,Hydro,${1_000_000 + n * 10_000}`);
    lines.push(`${day},Ohio,Coal,${90_000_000 - n * 4_000_000}`);
    lines.push(`${day},Ohio,Natural gas,${40_000_000 + n * 5_000_000}`);
    lines.push(`${day},Ohio,Solar,${10 + n * 1_000_000}`);
  }
  return `${lines.join("\n")}\n`;
}

const PERIOD = { asOf: "2024-12-31", range: { last: 10, unit: "year" }, compare: "none" };
const MIX = { type: "area", id: "mix", grain: "year", split: "source", stack: "percent" };
const generation = (filters?: unknown[]) =>
  metric({
    type: "aggregate",
    table: "generation",
    aggregate: "sum",
    column: "mwh",
    time: "date",
    over_time: "last",
    ...(filters ? { filters } : {}),
  });

let root: string;
let project: Awaited<ReturnType<typeof writeProject>>["project"];
let oracle: Oracle;
let csv: string;

beforeAll(async () => {
  const written = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Power mix",
      sources: { generation: { type: "csv", path: "data/generation.csv" } },
    },
    "data/generation.csv": generationCsv(),
    "metrics/generation.yaml": generation(),
    "metrics/texas_generation.yaml": generation([{ column: "state", op: "eq", value: "Texas" }]),
    "metrics/ohio_generation.yaml": generation([{ column: "state", op: "eq", value: "Ohio" }]),
    "dashboards/texas.yaml": {
      title: "Texas",
      period: PERIOD,
      blocks: [{ ...MIX, metrics: ["texas_generation"] }],
    },
    "dashboards/ohio.yaml": {
      title: "Ohio",
      period: PERIOD,
      blocks: [{ ...MIX, metrics: ["ohio_generation"] }],
    },
    "dashboards/picked.yaml": {
      title: "Picked",
      period: PERIOD,
      blocks: [
        { type: "table", id: "states", by: ["state"], metrics: ["generation"] },
        { ...MIX, metrics: ["generation"] },
      ],
    },
    "dashboards/filtered.yaml": {
      title: "Filtered",
      period: PERIOD,
      filters: [{ type: "select", id: "state", column: "state" }],
      blocks: [{ ...MIX, metrics: ["generation"] }],
    },
  });
  root = written.root;
  project = written.project;
  csv = path.join(root, "data", "generation.csv");
  oracle = await Oracle.open();
});

afterAll(removeProjects);

const area = (data: DashboardData): LineData => {
  const block = data.blocks.find((b) => b.id === "mix");
  if (block?.type !== "area") throw new Error("no area");
  return block;
};

async function parts(where: string): Promise<Map<number, Map<string, number>>> {
  const rows = await oracle.rows(
    `SELECT year(date) AS y, source, CAST(sum(mwh) AS DOUBLE) AS v
     FROM read_csv('${csv}') WHERE ${where} GROUP BY ALL`,
  );
  const byYear = new Map<number, Map<string, number>>();
  for (const r of rows) {
    const year = byYear.get(r.y as number) ?? new Map<string, number>();
    year.set(r.source as string, r.v as number);
    byYear.set(r.y as number, year);
  }
  return byYear;
}

describe("a 100% stacked area with a negative part", () => {
  it("draws every part as its share of the positive values, within 0–100%", async () => {
    const { data, diagnostics } = await run(root, project, "texas");
    const block = area(data as DashboardData);
    const expected = await parts("state = 'Texas'");
    const plotted = plottedValues(block);
    block.axis.buckets.forEach((bucket, i) => {
      const year = expected.get(Number(bucket.slice(0, 4))) ?? new Map();
      const whole = [...year.values()].reduce((sum, v) => sum + Math.max(0, v), 0);
      let top = 0;
      block.series.forEach((s, k) => {
        top += Math.max(0, year.get(s.label) ?? 0) / whole;
        expect(plotted[k]?.[i]).toBeCloseTo(top, 12);
      });
      expect(top).toBeCloseTo(1, 12);
    });
    for (const v of plotted.flat()) {
      expect(v).not.toBeNull();
      expect(v as number).toBeGreaterThanOrEqual(0);
      expect(v as number).toBeLessThanOrEqual(1 + 1e-12);
    }
    const html = renderFragment(data as DashboardData);
    expect(html).toMatch(/data-hm-y="0,1,/);
    expect(html).not.toMatch(/>-\d+%</);
    expect(diagnostics.map((d) => d.code)).toContain("HM4061");
  });

  it("keeps the real value and share of the negative part for the tooltip", async () => {
    const { data } = await run(root, project, "texas");
    const block = area(data as DashboardData);
    const year = (await parts("state = 'Texas'")).get(2015) ?? new Map();
    const total = [...year.values()].reduce((sum, v) => sum + v, 0);
    const solar = block.series.find((s) => s.label === "Solar");
    expect(solar?.values[0]).toBe(-5);
    expect(solar?.share?.[0]).toBeCloseTo(-5 / total, 18);
    expect(block.totals?.[0]).toBe(total);
  });

  it("leaves a stack without negative parts as it was", async () => {
    const { data, diagnostics } = await run(root, project, "ohio");
    const block = area(data as DashboardData);
    const plotted = plottedValues(block);
    block.axis.buckets.forEach((_, i) => {
      let top = 0;
      block.series.forEach((s, k) => {
        top += s.share?.[i] ?? 0;
        expect(plotted[k]?.[i]).toBeCloseTo(top, 12);
      });
    });
    expect(diagnostics.map((d) => d.code)).not.toContain("HM4061");
  });
});

describe("HM4061 for a negative part only some states of the page show", () => {
  it("is reported when only a picked category has the negative part", async () => {
    const national = await parts("true");
    expect(national.get(2015)?.get("Solar")).toBeGreaterThan(0);
    const built = await buildProject(root);
    expect(built.code).toBe(0);
    const found = (
      built.report as {
        diagnostics: { code: string; file?: string; pointer?: string; message: string }[];
      }
    ).diagnostics.filter((d) => d.code === "HM4061");
    expect(found.map((d) => [d.file, d.pointer])).toEqual(
      expect.arrayContaining([
        ["dashboards/picked.yaml", "/blocks/1/stack"],
        ["dashboards/filtered.yaml", "/blocks/0/stack"],
        ["dashboards/texas.yaml", "/blocks/0/stack"],
      ]),
    );
    expect(found.filter((d) => d.file === "dashboards/picked.yaml")).toHaveLength(1);
    expect(found.every((d) => d.message.includes('"Solar"'))).toBe(true);
    expect(found.some((d) => d.file === "dashboards/ohio.yaml")).toBe(false);
    const html = await readFile(path.join(root, "dist", "picked", "index.html"), "utf8");
    const segments = readSegments(
      JSON.parse(html.match(/data-hm-segments[^>]*>(.*?)<\/script>/s)?.[1] ?? "{}"),
    );
    const texas = Object.entries<{ blocks: Record<string, DashboardData["blocks"]> }>(
      segments.picks,
    ).find(([key]) => key.includes("Texas"))?.[1];
    const picked = texas?.blocks[""]?.find((b) => b.id === "mix");
    if (picked?.type !== "area") throw new Error("no picked area");
    for (const v of plottedValues(picked).flat())
      expect(v as number).toBeLessThanOrEqual(1 + 1e-12);
  });
});
