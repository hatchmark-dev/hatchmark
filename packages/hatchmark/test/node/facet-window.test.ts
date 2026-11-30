import { afterAll, expect, it } from "vitest";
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

async function create(
  rows: string[],
  block: object,
  measure: Record<string, unknown> = sum,
  filters?: object[],
  range: unknown = "year_to_date",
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
      period: { asOf: "2026-03-15", range, compare: "none" },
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

const rows = [
  "2026-01-31,A,web,1000",
  "2026-01-31,Z,web,1",
  "2026-02-28,A,web,10",
  "2026-02-28,Z,web,20",
  "2026-03-12,A,web,4000",
  "2026-03-12,Z,web,1",
];

it.each([
  {
    name: "unbounded all_time, hiding a trailing month",
    block: line,
    selection: "last",
    range: "all_time",
    shown: ["2026-01-01", "2026-02-01"],
    predicate: "day < DATE '2026-03-01'",
    fn: "max",
  },
  {
    name: "clipped date range, hiding the partial leading month",
    block: { ...line, edges: "clip" },
    selection: "first",
    range: { start: "2026-01-15", end: "2026-03-15" },
    shown: ["2026-02-01"],
    predicate: "day >= DATE '2026-02-01' AND day < DATE '2026-03-01'",
    fn: "min",
  },
])("ranks $name over exactly the visible snapshot window", async (fixture) => {
  const p = await create(
    rows,
    fixture.block,
    { ...sum, over_time: fixture.selection },
    undefined,
    fixture.range,
  );
  const result = await run(p.root, p.project, "d", { threads: 1 });
  const chart = result.data?.blocks[0] as FacetChart;
  expect(chart?.axis.buckets, JSON.stringify(result.diagnostics)).toEqual(fixture.shown);
  const oracle = await Oracle.open();
  try {
    const want = await oracle.rows(`WITH shown AS (
      SELECT * FROM read_csv_auto('${p.root}/data/orders.csv') WHERE ${fixture.predicate}
    ) SELECT country, SUM(amount) AS total FROM shown
    WHERE day = (SELECT ${fixture.fn}(day) FROM shown)
    GROUP BY 1 ORDER BY total DESC, country`);
    expect(want.map((r) => [r.country, r.total])).toEqual([
      ["Z", 20],
      ["A", 10],
    ]);
    expect(order(chart)).toEqual(want.map((r) => r.country));
  } finally {
    oracle.close();
  }
});
