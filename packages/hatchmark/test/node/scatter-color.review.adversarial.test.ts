import path from "node:path";
import { renderFragment } from "@hatchmark/render/index.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { ScatterData } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const lines = ["k,c,amount,payer,lane,t"];
const colors = ["Other", "Asia", "Beta", "Delta", "Europe", "Gamma", "Nile", "Zulu", ""];
for (const [i, c] of colors.entries()) {
  for (let j = 0; j < 3; j++) {
    const k = i === 8 && j === 2 ? "" : `M${i}-${j}`;
    for (let n = 0; n < (c === "Other" ? 4 : 3); n++) {
      if (j === 2 && n === 1 && c !== "Other") break;
      lines.push(
        [
          k,
          c,
          n - j,
          `p${Math.floor(n / 2)}`,
          n === 2 ? "test" : "live",
          n === 3 ? "2026-01-04" : "2026-01-02",
        ].join(","),
      );
    }
  }
}
lines.push("A,Asia,20,p0,live,2026-01-02", "A,Europe,,p1,live,2026-01-02");
lines.push("B,Asia,21,p0,live,2026-01-02", "B,Europe,1,p1,live,2026-01-02");
lines.push("C,Other,80,p0,live,2026-01-02");
const m = (aggregate: string, column: string) =>
  metric({ type: "aggregate", table: "a", time: "t", aggregate, column });
const spec = (blocks: object[], filter?: string) => ({
  title: "Fake",
  period: { asOf: "2026-01-02", range: "year_to_date", compare: "none" },
  ...(filter
    ? {
        filters: [
          {
            type: "select",
            id: "only",
            column: filter,
            default: filter === "c" ? "Other" : "live",
          },
        ],
      }
    : {}),
  blocks,
});
const sc = (id: string, extra: object = {}) => ({
  type: "scatter",
  id,
  by: "k",
  color: "c",
  x: "revenue",
  y: "avg",
  size: "payers",
  ...extra,
});
let project: Awaited<ReturnType<typeof writeProject>>;
let oracle: Oracle;
const dashboards = {
  full: spec([sc("full"), sc("same", { by: "c" }), sc("cap", { limit: 3 })]),
  live: spec([sc("live")], "lane"),
  single: spec([sc("single")], "c"),
};
beforeAll(async () => {
  project = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Review",
      timezone: "UTC",
      sources: { a: { type: "csv", path: "data/a.csv" } },
    },
    "data/a.csv": `${lines.join("\n")}\n`,
    "metrics/revenue.yaml": m("sum", "amount"),
    "metrics/denom.yaml": m("count", "amount"),
    "metrics/payers.yaml": m("count_distinct", "payer"),
    "metrics/avg.yaml": metric({ type: "ratio", numerator: "revenue", denominator: "denom" }),
    ...Object.fromEntries(Object.entries(dashboards).map(([k, v]) => [`dashboards/${k}.yaml`, v])),
  });
  oracle = await Oracle.open();
});
afterAll(async () => {
  oracle?.close();
  await removeProjects();
});
const build = (dashboard: string) => run(project.root, project.project, dashboard);
const find = (result: Awaited<ReturnType<typeof build>>, id: string) => {
  if (!result.data) throw new Error(JSON.stringify(result.diagnostics));
  return result.data.blocks.find((x) => x.id === id) as ScatterData;
};
it("checks every shown tuple and x/y/size against SQL", async () => {
  for (const [d, id, by, filter, limit] of [
    ["full", "full", "k", "", 500],
    ["full", "same", "c", "", 500],
    ["full", "cap", "k", "", 3],
    ["live", "live", "k", "AND lane='live'", 500],
    ["single", "single", "k", "AND c='Other'", 500],
  ] as const) {
    const out = await build(d);
    const scatter = find(out, id);
    const rows =
      await oracle.rows(`SELECT ${by} AS key, c AS color, CAST(sum(amount) AS DOUBLE) AS x,
      CAST(sum(amount) AS DOUBLE)/count(amount) AS y, CAST(count(DISTINCT payer) AS INTEGER) AS size
      FROM read_csv('${path.join(project.root, "data/a.csv")}')
      WHERE t >= DATE '2026-01-01' AND t < DATE '2026-01-03' ${filter}
      GROUP BY ${by},c HAVING count(amount)>0
      ORDER BY size DESC,key ASC NULLS LAST,color ASC NULLS LAST LIMIT ${limit}`);
    if (id === "cap") expect(scatter.points).toHaveLength(3);
    const compare = (a: { key: unknown; color: unknown }, b: { key: unknown; color: unknown }) =>
      JSON.stringify([a.key, a.color]).localeCompare(JSON.stringify([b.key, b.color]));
    const got = scatter.points
      .map(({ key, color, x, y, size }) => ({ key, color, x, y, size }))
      .sort(compare);
    expect(got, `SQL result for ${id}`).toEqual((rows as typeof got).sort(compare));
    expect(scatter.colors?.reduce((n, c) => n + c.points, 0)).toBe(got.length);
  }
});
it("shows a key when a filter reduces the plot to one color value", async () => {
  const out = await build("single");
  const single = find(out, "single");
  expect(single.colors).toHaveLength(1);
  expect(renderFragment(out.data!).includes('class="hm-key"')).toBe(true);
});
it("labels a literal Other distinctly from the synthetic Other", async () => {
  const full = find(await build("full"), "full");
  const real = full.colors?.find((x) => x.key === "Other");
  const synthetic = full.colors?.find((x) => x.slot === 0);
  expect(real).toBeDefined();
  expect(synthetic).toBeDefined();
  expect(real?.label).not.toBe(synthetic?.label);
});
it("warns only about categories drawn as more than one point", async () => {
  const out = await build("full");
  const full = find(out, "full");
  expect(full.points.filter((p) => p.key === "A").map((p) => [p.color, p.x, p.y])).toEqual([
    ["Asia", 20, 20],
  ]);
  expect(
    out.diagnostics.find((d) => d.code === "HM4072" && d.pointer === "/blocks/0/color")?.message,
  ).toContain('draws 1 category of "k" as several points, one per value of "c", such as B');
});
