import type { LineData } from "@hatchmark/render/compiler/dashboard-data.js";
import { renderFragment } from "@hatchmark/render/page.js";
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
const _distinct = { type: "aggregate", aggregate: "count_distinct", column: "amount" };

async function create(rows: string[], block: object, measure: Record<string, unknown> = sum) {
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
    },
  });
}

async function exactOrder(rows: string[], oracleSql: string, measure = sum) {
  const p = await create(rows, line, measure);
  const result = await run(p.root, p.project, "d", { threads: 1 });
  const chart = result.data?.blocks[0] as LineData;
  expect(chart.axis.buckets).toEqual(["2026-01-01", "2026-02-01"]);
  const oracle = await Oracle.open();
  try {
    const want = await oracle.rows(`WITH source AS (
      SELECT * FROM read_csv_auto('${p.root}/data/orders.csv') WHERE day < DATE '2026-03-01'
    ) SELECT country, SUM(amount) AS total FROM source ${oracleSql}
      GROUP BY country ORDER BY total DESC, country`);
    expect(want.map((r) => r.country)).toEqual(["Z", "A"]);
    expect(
      chart.facet?.panels.map((p) => p.key),
      JSON.stringify(want),
    ).toEqual(want.map((r) => r.country));
  } finally {
    oracle.close();
  }
}

it("ranks hidden-bucket facets by the exact integer total over displayed months", async () => {
  await exactOrder(
    [
      "2026-01-15,Z,web,10000000000000001",
      "2026-02-15,Z,web,-10000000000000000",
      "2026-02-15,A,web,0",
      "2026-03-12,A,web,99",
    ],
    "",
  );
});

it("ranks snapshot facets by the last snapshot in the displayed range, not the sum of two balances", async () => {
  const measure = { ...sum, over_time: "last" };
  await exactOrder(
    [
      "2026-01-31,A,web,1000",
      "2026-01-31,Z,web,1",
      "2026-02-28,A,web,10",
      "2026-02-28,Z,web,20",
      "2026-03-12,A,web,4000",
      "2026-03-12,Z,web,1",
    ],
    "WHERE day = (SELECT max(day) FROM source)",
    measure,
  );
});

it("keeps the horizontal value scale when local stacked total labels differ in width", async () => {
  const p = await create(
    [
      "2026-02-15,A,Loss,-1000",
      "2026-02-15,A,Offset,1",
      "2026-02-15,Z,Loss,-1000",
      "2026-02-15,Z,Offset,0",
    ],
    {
      type: "bar",
      id: "f",
      metrics: ["m"],
      by: "day",
      split: "channel",
      stack: true,
      orientation: "horizontal",
      facet: "country",
    },
  );
  const { data } = await run(p.root, p.project, "d", { threads: 1 });
  const html = renderFragment(data!);
  const read = (i: number) => {
    const svg =
      html.match(new RegExp(`<figure[^>]*data-hm-chart="f-${i}".*?(<svg.*?</svg>)`, "s"))?.[1] ??
      "";
    return {
      svg: Number(svg.match(/<svg[^>]*\swidth="([^"]+)"/)?.[1]),
      mark: Math.max(
        ...[
          ...svg.matchAll(
            /<rect x="[^"]+" y="[^"]+" width="([^"]+)" height="[^"]+" rx="[^"]+" class="hm-f-f\d+"/g,
          ),
        ].map((m) => Number(m[1])),
      ),
    };
  };
  const a = read(0),
    z = read(1);
  expect(a.svg).toBe(z.svg);
  expect(a.mark).toBeGreaterThan(1);
  expect(z.mark).toBe(a.mark);
});
