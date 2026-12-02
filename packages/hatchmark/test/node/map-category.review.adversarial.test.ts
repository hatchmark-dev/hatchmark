import type { MapData } from "@hatchmark/render/compiler/dashboard-data.js";
import { renderFragment } from "@hatchmark/render/index.js";
import { afterAll, expect, it } from "vitest";
import { runDashboard } from "../../src/compiler/run.js";
import { usedGeographies } from "../../src/geo/index.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, removeProjects, run, writeProject } from "./fixture.js";

const map = { type: "map", id: "m", geo: "us-states", region: "state", value: "plan" };
const period = { asOf: "2026-06-30", range: "all_time", compare: "none" };
const project = (csv: string, blocks: unknown[] = [map]) => ({
  "hatchmark.yaml": {
    ...PROJECT_DEFAULTS,
    name: "Category checks",
    sources: {
      status: { type: "csv", path: "status.csv" },
      orders: { type: "csv", path: "orders.csv" },
    },
  },
  "status.csv": csv,
  "orders.csv": "state,amount\n6,10\n48,20\n",
  "metrics/orders.yaml": metric({
    type: "aggregate",
    table: "orders",
    aggregate: "sum",
    column: "amount",
  }),
  "dashboards/d.yaml": { title: "Category checks", period, blocks },
});
afterAll(removeProjects);

it("a pick on a text region column leaves a metric on a numeric region column alone", async () => {
  const { root, project: p } = await writeProject(
    project("state,plan\nCA,Pro\nTX,Free\n", [map, { type: "kpi", id: "k", metric: "orders" }]),
  );
  p.crossfilter = true;
  const config = p.config.spec;
  if (!config) throw new Error("no project config");
  const executor = await createDuckDbExecutor({ root, config });
  try {
    const before = await runDashboard(p, "d", executor);
    const after = await runDashboard(p, "d", executor, undefined, { state: ["TX"] });
    const value = (r: typeof before) => r.data?.blocks.find((b) => b.type === "kpi")?.value;
    expect(value(before)).toBe(30);
    expect(value(after)).toBe(30);
  } finally {
    await executor.close();
  }
});

it("a whitespace-only value is no data and never outvotes a real value", async () => {
  const { root, project: p } = await writeProject(
    project('state,plan\nCA,Pro\nCalifornia,"  "\nca,"  "\nTX,"  "\n'),
  );
  const out = await run(root, p, "d");
  const actual = out.data?.blocks[0] as MapData;
  expect(actual.categories).toEqual([{ key: "Pro", label: "Pro", slot: 1, regions: 1 }]);
  expect(actual.regions.find((g) => g.id === "TX")).toEqual({ id: "TX", value: null });
});

it("a region coloured Other keeps its own value in the table and tooltip", async () => {
  const states = "CA TX NY WA OR NV AZ CO UT NM".split(" ");
  const rows = states.map((state, i) => `${state},Plan ${String.fromCharCode(65 + i)}`);
  const { root, project: p } = await writeProject(project(`state,plan\n${rows.join("\n")}\n`));
  const data = (await run(root, p, "d")).data;
  if (!data) throw new Error("no dashboard data");
  const html = renderFragment(data, undefined, usedGeographies(data.blocks));
  const json = html.match(/<script type="application\/json">(.*?)<\/script>/s)?.[1];
  const payload = JSON.parse(json ?? "{}");
  expect([
    payload.regions.CO.v,
    html.includes('<th scope="row">Colorado</th><td>Plan H</td>'),
  ]).toEqual(["Plan H", true]);
});
