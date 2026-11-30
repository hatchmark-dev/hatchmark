import { afterAll, expect, it } from "vitest";
import { runDashboard } from "../../src/compiler/run.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

afterAll(removeProjects);

const line = {
  type: "line",
  id: "f",
  metrics: ["m"],
  grain: "month",
  facet: "country",
  incomplete: "hide",
};
const sum = { type: "aggregate", aggregate: "sum", column: "amount" };
const _distinct = { type: "aggregate", aggregate: "count_distinct", column: "amount" };

async function create(
  rows: string[],
  block: object,
  measure: Record<string, unknown> = sum,
  filters?: object[],
) {
  return writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Facet delta",
      timezone: "UTC",
      sources: {
        orders: {
          type: "csv",
          path: "data/orders.csv",
          ...(measure.over_time ? { snapshot: "day" } : {}),
        },
      },
    },
    "data/orders.csv": `${["day,country,channel,amount", ...rows].join("\n")}\n`,
    "metrics/m.yaml": metric({ table: "orders", time: "day", ...measure }),
    "dashboards/d.yaml": {
      title: "Facets",
      period: { asOf: "2026-03-15", range: "year_to_date", compare: "none" },
      blocks: [block],
      filters,
    },
  });
}

type FacetChart = {
  axis: { buckets?: string[]; categories?: string[] };
  facet?: { panels: { key: string; series: { values: (number | null)[] }[] }[] };
};
const order = (chart: FacetChart) => chart.facet?.panels.map((p) => p.key);

it("keeps the SQL null rank when a limited bar omits that facet's only non-null values", async () => {
  const p = await create(
    ["2026-02-15,A,Keep,", "2026-02-15,Z,Keep,10", "2026-02-15,A,Omit,1000"],
    {
      type: "bar",
      id: "f",
      metrics: ["m"],
      by: "channel",
      sort: { by: "channel", order: "asc" },
      limit: 1,
      facet: "country",
    },
    { ...sum, aggregate: "avg" },
  );
  const { data } = await run(p.root, p.project, "d", { threads: 1 });
  const chart = data?.blocks[0] as FacetChart;
  expect(chart.axis.categories).toEqual(["Keep"]);
  expect(chart.facet?.panels.find((p) => p.key === "A")?.series[0]?.values).toEqual([null]);
  const oracle = await Oracle.open();
  try {
    const want =
      await oracle.rows(`SELECT country, AVG(amount) AS total FROM read_csv_auto('${p.root}/data/orders.csv')
      WHERE channel = 'Keep' GROUP BY 1 ORDER BY total DESC NULLS LAST, country`);
    expect(want.map((r) => [r.country, r.total])).toEqual([
      ["Z", 10],
      ["A", null],
    ]);
    expect(order(chart)).toEqual(want.map((r) => r.country));
  } finally {
    oracle.close();
  }
});

it("ranks snapshot facets at the last shown bucket with an active period filter", async () => {
  const p = await create(
    [
      "2026-01-31,A,web,1000",
      "2026-01-31,Z,web,1",
      "2026-02-28,A,web,10",
      "2026-02-28,Z,web,20",
      "2026-03-12,A,web,4000",
      "2026-03-12,Z,web,1",
    ],
    line,
    { ...sum, over_time: "last" },
    [
      {
        type: "period",
        id: "period",
        default: "year_to_date",
        options: ["year_to_date", { last_complete: "month" }],
        custom: false,
      },
    ],
  );
  const { data } = await run(p.root, p.project, "d", { threads: 1 });
  const chart = data?.blocks[0] as FacetChart;
  expect(chart.axis.buckets).toEqual(["2026-01-01", "2026-02-01"]);
  const oracle = await Oracle.open();
  try {
    const want = await oracle.rows(`WITH selected AS (
      SELECT * FROM read_csv_auto('${p.root}/data/orders.csv') WHERE day < DATE '2026-03-01'
    ) SELECT country, SUM(amount) AS total FROM selected
    WHERE day = (SELECT max(day) FROM selected) GROUP BY 1 ORDER BY total DESC, country`);
    expect(want.map((r) => [r.country, r.total])).toEqual([
      ["Z", 20],
      ["A", 10],
    ]);
    expect(order(chart)).toEqual(want.map((r) => r.country));
  } finally {
    oracle.close();
  }
});

it("ranks a facet last by name, without folding detail groups, when its drawn-scope total fails", async () => {
  const p = await create(
    ["2026-02-15,A,Keep,5", "2026-02-15,Z,Keep,10", "2026-02-15,A,Omit,1000"],
    {
      type: "bar",
      id: "f",
      metrics: ["m"],
      by: "channel",
      sort: { by: "channel", order: "asc" },
      limit: 1,
      facet: "country",
    },
    { ...sum, aggregate: "avg" },
  );
  const config = p.project.config.spec;
  if (config === undefined) throw new Error("invalid hatchmark.yaml");
  const executor = await createDuckDbExecutor({ root: p.root, config, threads: 1 });
  try {
    const failing = Object.create(executor) as typeof executor;
    failing.execute = (query, context) =>
      query.among === undefined
        ? executor.execute(query, context)
        : Promise.reject(new Error("exact total unavailable"));
    const { data } = await runDashboard(p.project, "d", failing);
    const chart = data?.blocks[0] as FacetChart;
    expect(chart.axis.categories).toEqual(["Keep"]);
    expect(order(chart)).toEqual(["A", "Z"]);
  } finally {
    await executor.close();
  }
});
