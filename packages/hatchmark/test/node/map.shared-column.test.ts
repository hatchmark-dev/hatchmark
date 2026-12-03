import { readFile } from "node:fs/promises";
import path from "node:path";
import type { MapData } from "@hatchmark/render/compiler/dashboard-data.js";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, describe, expect, it } from "vitest";
import { optionKey } from "../../src/compiler/params.js";
import { type SegmentData, stateKey } from "../../src/compiler/segment-build.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, removeProjects, writeProject } from "./fixture.js";

afterAll(removeProjects);

async function built(rows: string[], blocks: unknown[], multiple = false) {
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Shared",
      sources: { s: { type: "csv", path: "s.csv" } },
    },
    "s.csv": [
      "d,place",
      ...rows.map((r, i) => `2026-06-${String(2 + i).padStart(2, "0")},${r}`),
    ].join("\n"),
    "metrics/orders.yaml": metric({ type: "aggregate", table: "s", time: "d", aggregate: "count" }),
    "dashboards/m.yaml": {
      title: "Shared",
      period: { asOf: "2026-06-30", range: "month_to_date", compare: "none" },
      filters: [{ type: "select", id: "place", column: "place", multiple }],
      blocks,
    },
  });
  const result = await buildProject(root);
  expect(result.code, JSON.stringify(result.report)).toBe(0);
  const html = await readFile(path.join(root, "dist", "m", "index.html"), "utf8");
  const json = /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s.exec(
    html,
  )?.[1];
  return readSegments(JSON.parse(json ?? "{}")) as SegmentData;
}

const map = (id: string, geo: string) => ({
  type: "map",
  id,
  geo,
  region: "place",
  value: "orders",
});
const regions = (data: SegmentData, pick: string) =>
  Object.fromEntries(
    ((data.states[stateKey([[pick]], "")]?.data.blocks ?? []) as MapData[]).map((b) => [
      b.id,
      b.regions.map((r) => [r.id, r.value]),
    ]),
  );

describe("a select filter on a column that maps of several geographies read", () => {
  it("keeps a value naming different regions in each geography as its own choice", async () => {
    const data = await built(
      ["CA", "California", "Canada"],
      [map("us", "us-states"), map("world", "world-countries")],
    );
    expect(data.selects?.[0]?.options.map((o) => o.key)).toEqual(["CA", "California", "Canada"]);
    expect(regions(data, "CA")).toEqual({ us: [["CA", 2]], world: [["CAN", 2]] });
    expect(regions(data, "California")).toEqual({ us: [["CA", 2]], world: [["CAN", 1]] });
  }, 30_000);

  it("lists every spelling of a region both geographies name as one choice", async () => {
    const wales = ["Wales", "Cymru", "W92000004", "TLL"];
    const data = await built(
      [...wales, "Scotland"],
      [map("nations", "uk-nations"), map("regions", "uk-regions")],
      true,
    );
    expect(data.selects?.[0]?.options.map((o) => o.key)).toEqual(["Scotland", "Wales"]);
    expect(regions(data, "Wales")).toEqual({ nations: [["GB-WLS", 4]], regions: [["TLL", 4]] });
  }, 30_000);

  it("adds up sets of choices in the browser when no two choices name one region, so many choices still build", async () => {
    const places = [
      "California",
      "Texas",
      "Florida",
      "New York",
      "Ohio",
      "Oregon",
      "Washington",
      "Illinois",
      "United States",
    ];
    const data = await built(
      places,
      [map("us", "us-states"), map("world", "world-countries")],
      true,
    );
    expect(data.selects?.[0]?.options).toHaveLength(places.length);
    expect(Object.keys(data.states).length).toBeLessThan(2 ** places.length);
  }, 30_000);

  it("names the choice by its region only when the name means the same regions", () => {
    const geos = ["us-states", "world-countries"] as const;
    expect(optionKey("ca", geos)).toBe("CA");
    expect(optionKey("Calif.", geos)).toBe(optionKey("California", geos));
    expect(optionKey("Wales", ["uk-nations", "uk-regions"])).toBe("Wales");
    expect(optionKey("Cymru", ["uk-nations", "uk-regions"])).toBe("Wales");
  });
});
