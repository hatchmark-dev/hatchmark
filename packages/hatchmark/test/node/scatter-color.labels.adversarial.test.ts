import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { ScatterData } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const lines = ["k,c,amount,payer,lane,t"];
const colors = ["Other (2 more)", "Asia", "Beta", "Delta", "Europe", "Gamma", "Nile", "Zulu", ""];
for (const [i, c] of colors.entries()) {
  for (let j = 0; j < 3; j++) {
    const k = i === 8 && j === 2 ? "" : `M${i}-${j}`;
    for (let n = 0; n < (c === "Other (2 more)" ? 4 : 3); n++) {
      if (j === 2 && n === 1 && c !== "Other (2 more)") break;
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
lines.push("C,Other (2 more),80,p0,live,2026-01-02");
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
            default: filter === "c" ? "Other (2 more)" : "live",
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
it("matches every shown point against SQL with a real value named like the bucket", async () => {
  for (const [d, id, by, filter, limit] of [
    ["full", "full", "k", "", 500],
    ["full", "same", "c", "", 500],
    ["full", "cap", "k", "", 3],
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
    const compare = (a: { key: unknown; color: unknown }, b: { key: unknown; color: unknown }) =>
      JSON.stringify([a.key, a.color]).localeCompare(JSON.stringify([b.key, b.color]));
    const got = scatter.points
      .map(({ key, color, x, y, size }) => ({ key, color, x, y, size }))
      .sort(compare);
    expect(got, id).toEqual((rows as typeof got).sort(compare));
  }
});

it("labels a real Other (2 more) apart from the bucket", async () => {
  const full = find(await build("full"), "full");
  const labels = (full.colors ?? []).map((c) => c.label);
  const real = full.colors?.find((x) => x.key === "Other (2 more)");
  const bucket = full.colors?.find((x) => x.slot === 0);
  expect(real?.label).toBe("Other (2 more)");
  expect(bucket?.label).toBe("Other (2 more values)");
  expect(new Set(labels).size).toBe(labels.length);
});

it("stays silent on splits when the limit draws one point per category", async () => {
  const out = await build("full");
  const cap = find(out, "cap");
  const drawn = cap.points.map((p) => p.key);
  expect(drawn).toHaveLength(3);
  expect(new Set(drawn).size).toBe(3);
  expect(
    out.diagnostics.filter((d) => d.code === "HM4072" && d.pointer === "/blocks/2/color"),
  ).toEqual([]);
});

it("keeps every key label unique when real values look like the synthetic ones", async () => {
  const groups: [string, number][] = [
    ["Other (4 more)", 5],
    ["Other (4 more values)", 5],
    ['"""(empty)"""', 4],
    ["(empty)", 4],
    ["", 4],
    ["V1", 3],
    ["V2", 3],
    ["V3", 1],
    ["V4", 1],
    ["V5", 1],
    ["V6", 1],
  ];
  const csv = ["k,c,amount,t"];
  let n = 0;
  for (const [c, count] of groups) {
    for (let i = 0; i < count; i++) csv.push(`K${n++},${c},${i + 1},2026-01-02`);
  }
  const p = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Labels",
      timezone: "UTC",
      sources: { a: { type: "csv", path: "data/a.csv" } },
    },
    "data/a.csv": `${csv.join("\n")}\n`,
    "metrics/revenue.yaml": m("sum", "amount"),
    "metrics/denom.yaml": m("count", "amount"),
    "dashboards/labels.yaml": spec([
      { type: "scatter", id: "labels", by: "k", color: "c", x: "revenue", y: "denom" },
    ]),
  });
  const out = await run(p.root, p.project, "labels");
  const colors = find(out, "labels").colors ?? [];
  expect(colors.map((c) => [c.key ?? null, c.label])).toEqual([
    ["Other (4 more values)", "Other (4 more values)"],
    ["Other (4 more)", "Other (4 more)"],
    ['"(empty)"', '"(empty)"'],
    ["(empty)", '"(empty)" #2'],
    [null, "(empty)"],
    ["V1", "V1"],
    ["V2", "V2"],
    [null, "Other (4 more) #2"],
  ]);
});
