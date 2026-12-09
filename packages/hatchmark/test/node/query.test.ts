import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { renderFragment } from "@hatchmark/render/page.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type BarData,
  type DashboardData,
  type KpiData,
  type LineData,
  planDashboard,
  type TableData,
} from "../../src/compiler/index.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import {
  answerQuery,
  type MetricQuery,
  parseMetricQuery,
  type QueryAnswer,
} from "../../src/query/index.js";
import { checkReferences, type Grain, leafBlocks, type Project } from "../../src/spec/index.js";
import { fromYaml, toYaml } from "../yaml.js";
import { copyProject, EXAMPLE, loadAt, run } from "./fixture.js";

let example: Awaited<ReturnType<typeof loadAt>>;
let executor: Awaited<ReturnType<typeof createDuckDbExecutor>>;
const pages = new Map<string, DashboardData>();

beforeAll(async () => {
  example = await loadAt(EXAMPLE);
  const config = example.project.config.spec;
  if (config === undefined) throw new Error("invalid hatchmark.yaml");
  executor = await createDuckDbExecutor({ root: example.root, config });
  for (const name of example.project.dashboards.keys()) {
    const { data, diagnostics } = await run(example.root, example.project, name);
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    if (data === undefined) throw new Error(`no data for ${name}`);
    pages.set(name, data);
  }
}, 120_000);
afterAll(() => executor.close());

async function ask(input: unknown, project: Project = example.project): Promise<QueryAnswer> {
  const { query, diagnostics } = parseMetricQuery(input);
  expect(diagnostics).toEqual([]);
  const result = await answerQuery(project, query as MetricQuery, executor);
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  if (result.answer === undefined) throw new Error("no answer");
  return result.answer;
}

function shownGrain(project: Project, dashboard: string, block: string): Grain {
  const plan = planDashboard(project, dashboard).plan;
  const grain = plan?.blocks.find((b) => b.blockId === block)?.grain;
  if (grain !== undefined) {
    return "anchor" in grain ? { unit: grain.unit, anchor: grain.anchor } : grain.unit;
  }
  const own = leaves(dashboard).find((b) => b.id === block) as { grain?: Grain };
  if (own.grain === undefined) throw new Error(`no grain for ${dashboard}/${block}`);
  return own.grain;
}

function spec(dashboard: string) {
  const s = example.project.dashboards.get(dashboard)?.spec;
  if (s === undefined) throw new Error(dashboard);
  return s;
}

const leaves = (dashboard: string) => leafBlocks(spec(dashboard).blocks).map((p) => p.block);

describe("query answers equal the dashboard blocks they mirror", () => {
  it("reads every KPI of every example dashboard with the card's value, change and text", async () => {
    for (const [name, data] of pages) {
      const html = renderFragment(data);
      for (const block of data.blocks.filter((b): b is KpiData => b.type === "kpi")) {
        const own = leaves(name).find((b) => b.id === block.id);
        const compare = own?.type === "kpi" ? own.compare : undefined;
        const answer = await ask({
          metrics: [block.metric],
          dashboard: name,
          ...(compare !== undefined ? { compare } : {}),
        });
        const v = answer.values?.[0];
        expect([name, block.id, v?.value, v?.previous, v?.change, v?.change_pct]).toEqual([
          name,
          block.id,
          block.value,
          block.previousValue,
          block.change,
          block.changePct,
        ]);
        expect(v?.current).toEqual(block.current);
        expect(v?.previous_window).toEqual(block.previous);
        expect(html).toContain(v?.formatted);
        if (v?.change_formatted !== undefined) expect(html).toContain(v.change_formatted);
        expect(answer.matches).toContainEqual({
          dashboard: name,
          block: block.id,
          metrics: [block.metric],
        });
        expect(answer.provenance.as_of).toBe(data.asOf);
      }
    }
  });

  it("reads every time series (line, area and time bars) bucket for bucket", async () => {
    for (const [name, data] of pages) {
      for (const block of data.blocks) {
        if (block.type !== "line" && block.type !== "area" && block.type !== "bar") continue;
        if (block.axis.kind !== "time") continue;
        const own = leaves(name).find((b) => b.id === block.id) as { split?: string };
        const series = (block as LineData | BarData).series;
        const answer = await ask({
          metrics: [...new Set(series.map((s) => s.metric))],
          dashboard: name,
          grain: shownGrain(example.project, name, block.id),
          ...(own.split !== undefined ? { by: [own.split] } : {}),
        });
        expect(answer.series?.buckets).toEqual(block.axis.buckets);
        const lines = Object.fromEntries((answer.series?.lines ?? []).map((l) => [l.key, l]));
        for (const s of series) {
          expect([name, block.id, s.key, lines[s.key]?.values]).toEqual([
            name,
            block.id,
            s.key,
            s.values,
          ]);
          expect(lines[s.key]?.partial).toEqual(s.partial);
        }
        expect(answer.series?.lines.map((l) => l.key)).toEqual(series.map((s) => s.key));
        const stacked = "stack" in block && block.stack === true;
        const found = answer.matches.some((m) => m.dashboard === name && m.block === block.id);
        expect([name, block.id, found]).toEqual([name, block.id, !stacked]);
      }
    }
  });

  it("reads every table group, its total and its shares, in the table's order", async () => {
    for (const [name, data] of pages) {
      const html = renderFragment(data);
      for (const block of data.blocks.filter((b): b is TableData => b.type === "table")) {
        const answer = await ask({
          metrics: block.metrics,
          by: block.by.map((b) => b.column),
          dashboard: name,
          ...(block.sort !== undefined ? { sort: block.sort } : {}),
          limit: block.rows.length,
        });
        const rows = answer.rows;
        expect(rows?.groups).toBe(block.rowCount);
        expect(rows?.items.map((i) => Object.values(i.key))).toEqual(block.rows.map((r) => r.keys));
        block.rows.forEach((row, i) => {
          for (const m of block.metrics) {
            const cell = rows?.items[i]?.values[m];
            expect([name, block.id, m, cell?.value]).toEqual([name, block.id, m, row.values[m]]);
            expect(html).toContain(cell?.formatted);
            if (block.percentOfTotal.includes(m)) expect(cell?.share).toBe(row.share?.[m]);
          }
        });
        for (const m of block.metrics) {
          expect(rows?.total?.values[m]?.value).toBe(block.total?.values[m]);
        }
      }
    }
  });

  it("reads every category bar's values as groups", async () => {
    for (const [name, data] of pages) {
      for (const block of data.blocks.filter((b): b is BarData => b.type === "bar")) {
        if (block.axis.kind !== "category") continue;
        const column = block.axis.column;
        const answer = await ask({
          metrics: [...new Set(block.series.map((s) => s.metric))],
          by: [column],
          dashboard: name,
          limit: 500,
        });
        const byKey = new Map(answer.rows?.items.map((i) => [i.key[column], i]));
        for (const s of block.series) {
          block.axis.categories.forEach((category, i) => {
            expect([
              name,
              block.id,
              category,
              byKey.get(category)?.values[s.metric]?.value,
            ]).toEqual([name, block.id, category, s.values[i]]);
          });
        }
      }
    }
  });
});

describe("query answers on a project whose hatchmark.yaml has nav", () => {
  let root: string;
  let navigated: Project;

  beforeAll(async () => {
    root = await copyProject(EXAMPLE, "hatchmark-query-nav-");
    const config = fromYaml(await readFile(path.join(EXAMPLE, "hatchmark.yaml"), "utf8"));
    const names = [...example.project.dashboards.keys()];
    const nav = [...names.slice(1), { group: "Sales", pages: names.slice(0, 1) }];
    await writeFile(path.join(root, "hatchmark.yaml"), toYaml({ ...config, nav }));
    const loaded = await loadAt(root);
    expect(loaded.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(checkReferences(loaded.project).filter((d) => d.severity === "error")).toEqual([]);
    expect(loaded.project.config.spec?.nav).toEqual(nav);
    navigated = loaded.project;
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  it("answers every KPI and block with the same numbers as without nav", async () => {
    for (const [name, data] of pages) {
      for (const block of data.blocks.filter((b): b is KpiData => b.type === "kpi")) {
        const metricQuery = { metrics: [block.metric], dashboard: name };
        const blockQuery = { dashboard: name, block: block.id };
        expect(await ask(metricQuery, navigated)).toEqual(await ask(metricQuery));
        expect(await ask(blockQuery, navigated)).toEqual(await ask(blockQuery));
      }
    }
  });

  it("answers a series without a dashboard", async () => {
    const [metric] = [...example.project.metrics.keys()];
    if (metric === undefined) throw new Error("no metric");
    const series = { metrics: [metric], grain: "month" };
    expect(await ask(series, navigated)).toEqual(await ask(series));
  });
});
