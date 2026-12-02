import { renderDashboardPage, renderFragment } from "@hatchmark/render/page.js";
import { afterAll, expect, it } from "vitest";
import {
  customRangeDashboard,
  type DashboardData,
  type LineData,
  runPeriodData,
} from "../../src/compiler/index.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

afterAll(removeProjects);

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("missing value");
  return value;
}

const d = (blocks: object[], filters?: object[]) => ({
  title: "D",
  period: { asOf: "2026-06-30", range: "year_to_date", compare: "none" },
  filters,
  blocks,
});
const sum = { type: "aggregate", aggregate: "sum", column: "amount" };
const cfg = {
  ...PROJECT_DEFAULTS,
  name: "Facet primary",
  timezone: "UTC",
  sources: { t: { type: "csv", path: "data/t.csv" } },
};
const line = { type: "line", id: "f", metrics: ["m"], grain: "month", facet: "country" };
const find = (data: DashboardData | undefined) => {
  const block = data?.blocks.find((b) => b.id === "f") as LineData | undefined;
  if (block === undefined) throw new Error("No block");
  return block;
};
async function project(
  rows: string[],
  dashboard: object,
  ms: Record<string, object> = { m: sum },
  overrides = {},
) {
  return await writeProject({
    "hatchmark.yaml": cfg,
    ...overrides,
    "data/t.csv": `${["day,country,channel,amount,status", ...rows].join("\n")}\n`,
    "dashboards/d.yaml": dashboard,
    ...Object.fromEntries(
      Object.entries(ms).map(([name, spec]) => [
        `metrics/${name}.yaml`,
        metric({ label: name, table: "t", time: "day", ...spec }),
      ]),
    ),
  });
}
async function sql(query: string) {
  const oracle = await Oracle.open();
  try {
    return await oracle.rows(query);
  } finally {
    oracle.close();
  }
}

it("uses the folded rows across all splits to get Other's exact stack total", async () => {
  const p = await project(
    [
      ...Array.from({ length: 8 }, (_, i) => `2026-02-01,C${i},x,${100 + i},paid`),
      "2026-02-01,C8,x,10,paid",
      "2026-02-01,C8,,5,paid",
      "2026-02-01,C9,x,20,paid",
      "2026-02-01,C9,,6,paid",
    ],
    d([{ ...line, type: "area", split: "channel", stack: true }]),
    { m: { type: "sql", sql: "COALESCE(SUM(amount), 7)", additive: true } },
  );
  expect(p.diagnostics).toEqual([]);
  const result = await run(p.root, p.project, "d", { threads: 1 });
  const chart = find(result.data);
  const feb = chart.axis.buckets.indexOf("2026-02-01");
  const other = chart.facet?.panels.find((panel) => panel.other === 2);
  const want = (
    await sql(
      `SELECT COALESCE(SUM(amount),7) AS v FROM read_csv_auto('${p.root}/data/t.csv') WHERE country IN ('C8','C9') AND day=DATE '2026-02-01'`,
    )
  )[0]?.v;
  expect(want).toBe(41);
  expect(other?.series.map((s) => s.values[feb]).sort((a, b) => Number(a) - Number(b))).toEqual([
    11, 30,
  ]);
  expect(other?.totals?.[feb]).toBe(want);
});

it("has a matching accessible header for each grouped facet data column", async () => {
  const p = await project(
    ["2026-02-01,A,x,100,paid", "2026-02-01,B,x,200,paid"],
    d([{ ...line, metrics: ["m", "n", "p"], groups: [{ label: "Pair", series: ["m", "n"] }] }]),
    { m: sum, n: sum, p: sum },
  );
  expect(p.diagnostics).toEqual([]);
  const result = await run(p.root, p.project, "d", { threads: 1 });
  expect(find(result.data).facet?.panels.map((q) => q.label)).toEqual(["B", "A"]);
  const html = renderFragment(result.data as DashboardData);
  const table = html.match(/<table>.*?<\/table>/s)?.[0] ?? "";
  const row = table.match(/<thead><tr>(.*?)<\/tr>/s)?.[1] ?? "";
  const width = [...row.matchAll(/<th\b([^>]*)>/g)].reduce(
    (n, th) => n + Number(th[1]?.match(/colspan="(\d+)"/)?.[1] ?? 1),
    0,
  );
  const bodyWidth = [...(table.match(/<tbody><tr>(.*?)<\/tr>/s)?.[1] ?? "").matchAll(/<t[dh]\b/g)]
    .length;
  expect(bodyWidth).toBe(7);
  expect(width, row).toBe(bodyWidth);
});

it("keeps titles and shared y domains when one panel contains only null", async () => {
  const p = await project(
    ["2026-02-01,Present,x,10,paid", "2026-02-01,Missing,x,,paid"],
    d([line]),
    { m: { type: "aggregate", aggregate: "avg", column: "amount" } },
  );
  const result = await run(p.root, p.project, "d", { threads: 1 });
  expect(find(result.data).facet?.panels.map((q) => q.label)).toEqual(["Present", "Missing"]);
  const html = renderFragment(result.data as DashboardData);
  const svg = (i: number) =>
    html.match(new RegExp(`<figure[^>]*data-hm-chart="f-${i}".*?(<svg.*?</svg>)`, "s"))?.[1] ?? "";
  const domain = (s: string) =>
    s
      .match(/data-hm-y="([^"]+)"/)?.[1]
      ?.split(",")
      .slice(0, 2);
  expect({ domain: domain(svg(1)), title: />Missing<\/text>/.test(svg(1)) }).toEqual({
    domain: domain(svg(0)),
    title: true,
  });
});

const period = {
  type: "period",
  id: "p",
  options: ["year_to_date", { last_complete: "month" }],
  default: "year_to_date",
};
it("ships grid CSS when a preset first introduces panels", async () => {
  const p = await project(
    ["2026-02-01,A,x,10,paid", "2026-02-01,B,x,20,paid"],
    d([line], [{ ...period, default: { last_complete: "month" } }]),
  );
  const config = must(p.project.config.spec);
  const db = await createDuckDbExecutor({ root: p.root, config, threads: 1 });
  try {
    const { data: base } = await run(p.root, p.project, "d", { threads: 1 });
    expect(find(base).facet?.panels).toEqual([]);
    const periods = must((await runPeriodData(p.project, "d", db, must(base))).data);
    const full = must(
      Object.values(periods.presets).find((v) => find(v).facet?.panels.length === 2),
    );
    expect(renderFragment(full)).toContain("hm-facets");
    const initialPage = renderDashboardPage(must(base), {
      assets: { runtime: "runtime.js", periods: "periods.js", fonts: {} },
      periods,
    });
    expect(initialPage.includes(".hm-facets{display:grid")).toBe(true);
  } finally {
    await db.close();
  }
});

it("honors select and segment in a preset and its custom range", async () => {
  const p = await project(
    [
      "2026-02-01,A,x,10,paid",
      "2026-02-01,B,x,20,void",
      "2026-02-01,B,y,35,paid",
      "2026-02-20,B,x,4,paid",
      "2026-05-05,C,x,40,paid",
      "2026-03-20,A,x,99,void",
    ],
    d(
      [{ ...line, edges: "clip" }],
      [
        period,
        { type: "select", id: "chan", column: "channel", default: "x" },
        { type: "segment", id: "status", segments: ["paid"], default: ["paid"] },
      ],
    ),
    { m: sum },
    {
      "segments/paid.yaml": {
        label: "Paid",
        filters: [{ column: "status", op: "eq", value: "paid" }],
      },
    },
  );
  expect(p.diagnostics).toEqual([]);
  const { data } = await run(p.root, p.project, "d", { threads: 1 });
  const config = must(p.project.config.spec);
  const db = await createDuckDbExecutor({ root: p.root, config, threads: 1 });
  const check = async (out: DashboardData | undefined, start: string, end: string) => {
    const c = find(out);
    const want = await sql(
      `SELECT country, strftime(date_trunc('month',day),'%Y-%m-%d') AS m, SUM(amount) AS v FROM read_csv_auto('${p.root}/data/t.csv') WHERE day>=DATE '${start}' AND day<DATE '${end}' AND channel='x' AND status='paid' GROUP BY 1,2 ORDER BY v DESC`,
    );
    expect(
      c.facet?.panels.map((p) => [
        p.key,
        ...must(p.series[0]).values.flatMap((v, i) => (v ? [[c.axis.buckets[i], v]] : [])),
      ]),
    ).toEqual(want.map((r) => [r.country, [r.m, r.v]]));
  };
  try {
    await check(data, "2026-01-01", "2026-07-01");
    const periods = must((await runPeriodData(p.project, "d", db, must(data))).data);
    await check(
      customRangeDashboard(must(periods.custom), "p", { start: "2026-02-15", end: "2026-06-01" }),
      "2026-02-15",
      "2026-06-01",
    );
  } finally {
    await db.close();
  }
});

it("rebuilds an Other weighted average and breaks equal totals by key", async () => {
  const p = await project(
    [
      ...Array.from({ length: 8 }, (_, i) => `2026-02-01,C${7 - i},x,100,paid`),
      "2026-02-01,C8,x,10,paid",
      "2026-02-01,C8,x,20,paid",
      "2026-02-01,C8,x,30,paid",
      "2026-02-01,C9,x,8,paid",
    ],
    d([line]),
    { m: { type: "aggregate", aggregate: "avg", column: "amount" } },
  );
  const result = await run(p.root, p.project, "d", { threads: 1 });
  const chart = find(result.data);
  const feb = chart.axis.buckets.indexOf("2026-02-01");
  const want = (
    await sql(
      `SELECT AVG(amount) AS v FROM read_csv_auto('${p.root}/data/t.csv') WHERE country IN ('C8','C9')`,
    )
  )[0]?.v;
  expect(chart.facet?.panels.map((p) => p.key)).toEqual([
    ...Array.from({ length: 8 }, (_, i) => `C${i}`),
    undefined,
  ]);
  expect(chart.facet?.panels.at(-1)?.series[0]?.values[feb]).toBe(want);
});

it("ranks distinct counts in presets and leaves custom ranges unranked and empty", async () => {
  const p = await project(
    [
      "2026-02-01,A,x,10,paid",
      "2026-02-01,B,x,20,paid",
      "2026-02-03,B,x,30,paid",
      "2026-02-03,A,x,10,paid",
    ],
    d([{ ...line, edges: "clip" }], [period]),
    { m: { type: "aggregate", aggregate: "count_distinct", column: "amount" } },
  );
  const { data: base } = await run(p.root, p.project, "d", { threads: 1 });
  const db = await createDuckDbExecutor({
    root: p.root,
    config: must(p.project.config.spec),
    threads: 1,
  });
  try {
    const periodData = must((await runPeriodData(p.project, "d", db, must(base))).data);
    const want = (
      await sql(
        `SELECT country AS key, COUNT(DISTINCT amount) AS v FROM read_csv_auto('${p.root}/data/t.csv') WHERE day >= DATE '2026-02-01' AND day < DATE '2026-03-01' GROUP BY 1 ORDER BY v DESC`,
      )
    ).map(({ key, v }) => [key, v]);
    const read = (data: DashboardData | undefined) => {
      const chart = find(data);
      const feb = chart.axis.buckets.indexOf("2026-02-01");
      return chart.facet?.panels.map((panel) => [panel.key, panel.series[0]?.values[feb]]);
    };
    expect(read(base)).toEqual(want);
    const custom = customRangeDashboard(must(periodData.custom), "p", {
      start: "2026-02-01",
      end: "2026-03-01",
    });
    expect(read(custom)).toEqual([
      ["A", null],
      ["B", null],
    ]);
  } finally {
    await db.close();
  }
});

it("lists each panel's tooltip total in the screen-reader data table", async () => {
  const p = await project(
    [
      "2026-02-01,A,x,10,paid",
      "2026-02-01,A,y,20,paid",
      "2026-02-01,B,x,40,paid",
      "2026-02-01,B,y,60,paid",
    ],
    d([{ ...line, type: "area", split: "channel", stack: "percent" }]),
  );
  const result = await run(p.root, p.project, "d", { threads: 1 });
  const c = find(result.data);
  const i = c.axis.buckets.indexOf("2026-02-01");
  const html = renderFragment(result.data as DashboardData);
  const tooltips = [
    ...html.matchAll(
      /<figure[^>]*data-hm-chart="f-\d+"[^>]*><script type="application\/json">(.*?)<\/script>/gs,
    ),
  ].map((match) => JSON.parse(must(match[1])).total[i]);
  expect(tooltips).toEqual(["100", "30"]);
  const table = html.match(/<table>.*?<\/table>/s)?.[0] ?? "";
  expect(table).toMatch(/<td[^>]*>100<\/td>/);
  expect(table).toMatch(/<td[^>]*>30<\/td>/);
});
