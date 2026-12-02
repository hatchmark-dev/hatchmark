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
const distinct = { type: "aggregate", aggregate: "count_distinct", column: "amount" };

async function create(rows: string[], block: object, measure = sum) {
  return writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Facet delta",
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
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

it.each([
  [
    "split additive",
    { ...line, split: "channel" },
    sum,
    "SUM(amount)",
    ["2026-02-04,A,web,1", "2026-02-04,B,web,10", "2026-03-12,A,web,100"],
  ],
  [
    "distinct on a preset",
    line,
    distinct,
    "COUNT(DISTINCT amount)",
    [
      "2026-02-04,A,web,1",
      "2026-02-04,B,web,9",
      "2026-02-05,B,shop,10",
      "2026-03-12,A,web,100",
      "2026-03-12,A,web,101",
    ],
  ],
] as const)("ranks %s only over the kept buckets", async (_name, block, measure, expr, csv) => {
  const p = await create([...csv], block, measure);
  const result = await run(p.root, p.project, "d", { threads: 1 });
  const chart = result.data?.blocks[0] as LineData;
  expect(chart.axis.buckets).toContain("2026-02-01");
  expect(chart.axis.buckets).not.toContain("2026-03-01");
  const oracle = await Oracle.open();
  try {
    const want = (
      await oracle.rows(`SELECT country, ${expr} AS v
      FROM read_csv_auto('${p.root}/data/orders.csv') WHERE day < DATE '2026-03-01'
      GROUP BY country ORDER BY v DESC`)
    ).map(({ country }) => country);
    expect(want).toEqual(["B", "A"]);
    expect(chart.facet?.panels.map(({ key }) => key)).toEqual(want);
  } finally {
    oracle.close();
  }
});

it("gives equal horizontal bars equal widths, even if only one panel labels the categories", async () => {
  const csv = ["2026-02-04,A,Retail partners,10", "2026-02-04,B,Retail partners,10"];
  const p = await create(csv, {
    type: "bar",
    id: "f",
    metrics: ["m"],
    by: "channel",
    orientation: "horizontal",
    facet: "country",
  });
  const { data } = await run(p.root, p.project, "d", { threads: 1 });
  if (data === undefined) throw new Error("no data");
  const html = renderFragment(data);
  const get = (i: number) =>
    html.match(new RegExp(`<figure[^>]*data-hm-chart="f-${i}".*?(<svg.*?</svg>)`, "s"))?.[1] ?? "";
  const read = (svg: string) => ({
    svg: Number(svg.match(/<svg[^>]*\swidth="([^"]+)"/)?.[1]),
    mark: Number(
      svg.match(
        /<rect x="[^"]+" y="[^"]+" width="([^"]+)" height="[^"]+" rx="[^"]+" class="hm-f-f\d+"/,
      )?.[1],
    ),
  });
  const first = read(get(0)),
    second = read(get(1));
  expect(first.mark).toBeGreaterThan(0);
  expect(second.mark).toBeGreaterThan(0);
  expect(first.svg).toBe(second.svg);
  expect(first.mark).toBe(second.mark);
});
