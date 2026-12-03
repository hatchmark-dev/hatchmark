import type { MapData } from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, describe, expect, it } from "vitest";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, removeProjects, run, writeProject } from "./fixture.js";

afterAll(removeProjects);

const project = (csv: string) => ({
  "hatchmark.yaml": {
    ...PROJECT_DEFAULTS,
    name: "Ties",
    sources: { s: { type: "csv", path: "s.csv" } },
  },
  "s.csv": csv,
  "metrics/n.yaml": metric({ type: "aggregate", table: "s", aggregate: "count" }),
  "dashboards/m.yaml": {
    title: "M",
    period: { asOf: "2026-06-30", range: "all_time", compare: "none" },
    blocks: [{ type: "map", id: "m", geo: "us-states", region: "state", value: "plan" }],
  },
});

describe("category map tie-break", () => {
  it("a region split evenly takes the value first in sort order, whatever the key's order", async () => {
    const { root, project: p } = await writeProject(
      project("state,plan\nCA,Alpha\nCA,Beta\nTX,Beta\nNY,Beta\n"),
    );
    const map = (await run(root, p, "m")).data?.blocks[0] as MapData;
    const ca = map.regions.find((g) => g.id === "CA");
    const label = ca?.category === undefined ? null : map.categories?.[ca.category]?.label;
    expect(map.categories?.[0]?.label).toBe("Beta");
    expect(label).toBe("Alpha");
  });
});
