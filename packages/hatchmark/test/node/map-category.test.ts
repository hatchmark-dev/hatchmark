import type { MapData } from "@hatchmark/render/compiler/dashboard-data.js";
import { renderFragment } from "@hatchmark/render/index.js";
import { afterAll, describe, expect, it } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { planDashboard } from "../../src/compiler/planner.js";
import { usedGeographies } from "../../src/geo/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, removeProjects, run, writeProject } from "./fixture.js";

const PERIOD = { asOf: "2026-06-30", range: "all_time", compare: "none" };

async function check(root: string): Promise<{ code: string; pointer?: string }[]> {
  let stdout = "";
  await cli(["check", "--json", "--cwd", root], {
    stdout: (t) => {
      stdout += t;
    },
    stderr: () => {},
    cwd: root,
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return JSON.parse(stdout.trim().split("\n").pop() ?? "{}").diagnostics ?? [];
}

function project(blocks: unknown[], extra: Record<string, unknown> = {}) {
  return {
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Category maps",
      sources: {
        status: { type: "csv", path: "status.csv" },
        orders: { type: "csv", path: "orders.csv" },
      },
    },
    "status.csv":
      "state,plan,seats,owner\nCA,Pro,12,Ana\nTX,Free,3,Ben\nNY,Pro,40,Ana\nWA,,5,Ben\n",
    "orders.csv": "state,amount\nCA,10\nTX,20\nNY,5\n",
    "metrics/revenue.yaml": metric({
      type: "aggregate",
      table: "orders",
      aggregate: "sum",
      column: "amount",
    }),
    "dashboards/m.yaml": { title: "Maps", period: PERIOD, blocks },
    ...extra,
  };
}

const PLAN = { type: "map", id: "plan", geo: "us-states", region: "state", value: "plan" };

afterAll(removeProjects);

describe("category map checks", () => {
  it("reads a text column of the source that has the region column, with no diagnostic", async () => {
    const { root } = await writeProject(project([PLAN]));
    const codes = (await check(root)).map((d) => d.code);
    expect(codes).not.toContain("HM2003");
    expect(codes.filter((c) => c.startsWith("HM2") || c.startsWith("HM3"))).toEqual([]);
  });

  it("keeps a metric of the same name a metric", async () => {
    const { root, project: p } = await writeProject(
      project([{ ...PLAN, value: "plan" }], {
        "metrics/plan.yaml": metric({
          type: "aggregate",
          table: "orders",
          aggregate: "sum",
          column: "amount",
        }),
      }),
    );
    const out = await run(root, p, "m");
    const map = out.data?.blocks[0] as MapData;
    expect(map.categories).toBeUndefined();
    expect(map.regions.find((g) => g.id === "TX")?.value).toBe(20);
  });

  it("still reports an unknown metric when no source has the column", async () => {
    const { root } = await writeProject(project([{ ...PLAN, value: "planz" }]));
    expect((await check(root)).map((d) => d.code)).toContain("HM2003");
  });

  it("refuses a column of numbers (HM2069)", async () => {
    const { root } = await writeProject(project([{ ...PLAN, value: "seats" }]));
    expect(await check(root)).toContainEqual(
      expect.objectContaining({ code: "HM2069", pointer: "/blocks/0/value" }),
    );
  });

  it("refuses a column two sources have beside the region column (HM2068)", async () => {
    const files = project([{ ...PLAN, value: "owner" }]);
    files["orders.csv"] = "state,amount,owner\nCA,10,Ana\n";
    const { root } = await writeProject(files);
    expect((await check(root)).map((d) => d.code)).toContain("HM2068");
  });

  it("refuses scale and symbols on a category map (HM3007)", async () => {
    const { root } = await writeProject(
      project([{ ...PLAN, scale: { classes: 4 }, shape: "symbols" }]),
    );
    const found = (await check(root)).filter((d) => d.code === "HM3007").map((d) => d.pointer);
    expect(found).toEqual(expect.arrayContaining(["/blocks/0/scale", "/blocks/0/shape"]));
  });
});

describe("category map data and rendering", () => {
  it("colours each region, keys the values, and draws a blank value as no data", async () => {
    const { root, project: p } = await writeProject(project([PLAN]));
    const out = await run(root, p, "m");
    const map = out.data?.blocks[0] as MapData;
    expect(map.categories).toEqual([
      { key: "Pro", label: "Pro", slot: 1, regions: 2 },
      { key: "Free", label: "Free", slot: 2, regions: 1 },
    ]);
    expect(map.regions).toEqual([
      { id: "CA", value: null, category: 0 },
      { id: "NY", value: null, category: 0 },
      { id: "TX", value: null, category: 1 },
      { id: "WA", value: null },
    ]);
    const data = out.data;
    if (data === undefined) throw new Error("no data");
    const html = renderFragment(data, undefined, usedGeographies(data.blocks));
    expect(html).toContain('class="hm-map-cat"');
    expect(html).toContain('<li class="hm-ml-g">');
    expect(html).toContain('<th scope="col">Plan</th>');
    expect(html).toMatch(/"CA":\{"n":"California","v":"Pro"\}/);
    expect(html).toMatch(/"WA":\{"n":"Washington","v":"No data"\}/);
    expect(html).toContain("No data</span>");
  });

  it("shares Other past eight values", async () => {
    const states = "CA TX NY WA OR NV AZ CO UT NM".split(" ");
    const rows = states.map((s, i) => `${s},Plan ${String.fromCharCode(65 + i)}`);
    const files = project([PLAN]);
    files["status.csv"] = `state,plan\n${rows.join("\n")}\nFL,Plan A\n`;
    const { root, project: p } = await writeProject(files);
    const map = (await run(root, p, "m")).data?.blocks[0] as MapData;
    expect(map.categories?.map((c) => [c.label, c.slot, c.regions])).toEqual([
      ["Plan A", 1, 2],
      ["Plan B", 2, 1],
      ["Plan C", 3, 1],
      ["Plan D", 4, 1],
      ["Plan E", 5, 1],
      ["Plan F", 6, 1],
      ["Plan G", 7, 1],
      ["Other (3 more)", 0, 3],
    ]);
    expect(map.regions.filter((g) => g.category === 7).map((g) => g.id)).toEqual([
      "CO",
      "NM",
      "UT",
    ]);
  });

  it("reads the category source with the page's filters and picks the region like a metric map", async () => {
    const files = project([PLAN, { type: "bar", id: "orders", metrics: ["revenue"], by: "state" }]);
    const { project: p } = await writeProject(files);
    const plan = planDashboard({ ...p, crossfilter: true }, "m").plan;
    const pick = plan?.params.find((x) => x.kind === "select" && x.column === "state");
    expect(pick?.kind === "select" && pick.sources).toEqual(["orders", "status"]);
    const block = plan?.blocks.find((b) => b.blockId === "plan");
    const measure = block?.measures.plan;
    const query = plan?.queries.find((q) => measure?.op === "ref" && q.id === measure.queryId);
    expect(query?.source).toBe("status");
  });
});
