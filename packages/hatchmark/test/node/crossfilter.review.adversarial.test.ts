import { readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, expect, it, vi } from "vitest";
import {
  type BarListData,
  crossKey,
  type KpiData,
  type SegmentData,
} from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, removeProjects, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 120_000 });

afterAll(removeProjects);

const orders = metric({
  type: "aggregate",
  table: "facts",
  time: "ordered_at",
  aggregate: "count",
});
const period = { asOf: "2026-06-30", range: "last_30_days", compare: "none" };

function facts(rows: [string, number][], columns: string): string {
  const lines = [`ordered_at,${columns}`];
  for (const [cells, n] of rows) {
    for (let i = 0; i < n; i++) lines.push(`2026-06-1${i % 9}T10:00:00Z,${cells}`);
  }
  return `${lines.join("\n")}\n`;
}

async function segments(root: string, dashboard = "d"): Promise<SegmentData> {
  const html = await readFile(path.join(root, "dist", dashboard, "index.html"), "utf8");
  const json = html.match(
    /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s,
  );
  return readSegments(JSON.parse(json?.[1] ?? "{}"));
}

const kpi = (data: SegmentData, header: string, id: string, key: string) =>
  data.picks?.[crossKey(header, id, key)]?.blocks[""]?.find((b): b is KpiData => b.id === "k")
    ?.value;

it("builds a value another pick reveals with only its own pick bound", async () => {
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "reveal",
      timezone: "UTC",
      sources: { facts: { type: "csv", path: "data/facts.csv" } },
    },
    "data/facts.csv": facts(
      [
        ["A,true,1", 10],
        ["A,false,1", 1],
        ["B,true,1", 10],
        ["B,false,1", 1],
        ["C,true,1", 10],
        ["C,false,1", 1],
        ["D,false,1", 5],
        ["D,true,1", 4],
        ["A,true,2", 1],
      ],
      "chan,flag,tier",
    ),
    "metrics/orders.yaml": orders,
    "dashboards/d.yaml": {
      title: "D",
      period,
      filters: [{ type: "select", id: "tier", column: "tier" }],
      blocks: [
        { type: "kpi", id: "k", metric: "orders" },
        { type: "bar_list", id: "top_chan", metric: "orders", by: "chan", limit: 3 },
        { type: "pie", id: "by_flag", metric: "orders", by: "flag" },
      ],
    },
  });
  expect((await buildProject(root, ["--no-cache"])).code).toBe(0);
  const data = await segments(root);
  const header = JSON.stringify([[], ""]);
  expect(data.picks?.[crossKey(header, "chan", "D")]?.select).toEqual({ tier: [], chan: ["D"] });
  expect(kpi(data, header, "chan", "D")).toBe(9);
});

it("offers no pick of a timestamp column and still builds the page", async () => {
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "ts",
      timezone: "UTC",
      sources: { facts: { type: "csv", path: "data/facts.csv" } },
    },
    "data/facts.csv":
      "ordered_at,ts\n2026-06-01T10:00:00Z,2026-01-01 10:00:00\n2026-06-02T10:00:00Z,2026-01-01 10:00:00.5\n",
    "metrics/orders.yaml": orders,
    "dashboards/d.yaml": {
      title: "D",
      period,
      blocks: [
        { type: "kpi", id: "k", metric: "orders" },
        { type: "table", id: "by_ts", by: ["ts"], metrics: ["orders"] },
      ],
    },
  });
  expect((await buildProject(root, ["--no-cache"])).code).toBe(0);
  expect((await segments(root)).crossfilter).toBeUndefined();
});

it("leaves a source out of a pick when its column has another type", async () => {
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "types",
      timezone: "UTC",
      sources: {
        facts: { type: "csv", path: "data/facts.csv" },
        other: { type: "csv", path: "data/other.csv" },
      },
    },
    "data/facts.csv": facts(
      [
        ["Social", 2],
        ["Email", 1],
      ],
      "channel",
    ),
    "data/other.csv": facts(
      [
        ["1", 4],
        ["2", 3],
      ],
      "channel",
    ),
    "metrics/orders.yaml": orders,
    "metrics/others.yaml": metric({
      type: "aggregate",
      table: "other",
      time: "ordered_at",
      aggregate: "count",
    }),
    "dashboards/d.yaml": {
      title: "D",
      period,
      blocks: [
        { type: "bar", id: "channels", by: "channel", metrics: ["orders"] },
        { type: "kpi", id: "k", metric: "others" },
      ],
    },
  });
  expect((await buildProject(root, ["--no-cache"])).code).toBe(0);
  expect((await segments(root)).picks).toBeUndefined();
});

it("filters a bar's pick to the spelling it shows and a map's pick to every spelling it folds", async () => {
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "spellings",
      timezone: "UTC",
      sources: { facts: { type: "csv", path: "data/facts.csv" } },
    },
    "data/facts.csv": facts(
      [
        ["US", 3],
        ["USA", 2],
        ["United States", 1],
        ["Canada", 4],
      ],
      "country",
    ),
    "metrics/orders.yaml": orders,
    "dashboards/d.yaml": {
      title: "D",
      period,
      blocks: [
        { type: "kpi", id: "k", metric: "orders" },
        { type: "bar", id: "countries", by: "country", metrics: ["orders"] },
        { type: "map", id: "map", geo: "world-countries", region: "country", value: "orders" },
      ],
    },
  });
  expect((await buildProject(root, ["--no-cache"])).code).toBe(0);
  const data = await segments(root);
  expect(data.crossfilter?.map((c) => [c.id, c.blocks]).sort()).toEqual([
    ["country", ["countries"]],
    ["country_2", ["map"]],
  ]);
  const header = Object.keys(data.states)[0] ?? "";
  expect(kpi(data, header, "country", "US")).toBe(3);
  expect(kpi(data, header, "country", "USA")).toBe(2);
  expect(kpi(data, header, "country_2", "United States")).toBe(6);
});

it("shares one pick column between a map and a bar when every value is its own region", async () => {
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "regions",
      timezone: "UTC",
      sources: { facts: { type: "csv", path: "data/facts.csv" } },
    },
    "data/facts.csv": facts(
      [
        ["US", 3],
        ["Canada", 2],
        ["Atlantis", 9],
      ],
      "country",
    ),
    "metrics/orders.yaml": orders,
    "dashboards/d.yaml": {
      title: "D",
      period,
      blocks: [
        { type: "kpi", id: "k", metric: "orders" },
        { type: "bar", id: "countries", by: "country", metrics: ["orders"] },
        { type: "map", id: "map", geo: "world-countries", region: "country", value: "orders" },
      ],
    },
  });
  expect((await buildProject(root, ["--no-cache"])).code).toBe(0);
  const data = await segments(root);
  expect(data.crossfilter?.map((c) => [c.id, c.blocks])).toEqual([
    ["country", ["countries", "map"]],
  ]);
  const header = Object.keys(data.states)[0] ?? "";
  expect(kpi(data, header, "country", "United States")).toBe(3);
  expect(kpi(data, header, "country", "Canada")).toBe(2);
  expect(kpi(data, header, "country", "Atlantis")).toBe(9);
});

it("keeps a pick under a filter where the value has rows but falls out of a top list", async () => {
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "survival",
      timezone: "UTC",
      sources: { facts: { type: "csv", path: "data/facts.csv" } },
    },
    "data/facts.csv": facts(
      [
        ["other,East", 5],
        ["B,East", 3],
        ["B,West", 10],
      ],
      "channel,region",
    ),
    "metrics/orders.yaml": orders,
    "dashboards/d.yaml": {
      title: "D",
      period,
      filters: [{ type: "select", id: "region", column: "region" }],
      blocks: [
        { type: "kpi", id: "k", metric: "orders" },
        { type: "bar_list", id: "top", by: "channel", metric: "orders", limit: 1 },
      ],
    },
  });
  expect((await buildProject(root, ["--no-cache"])).code).toBe(0);
  const data = await segments(root);
  const east = JSON.stringify([["East"], ""]);
  const west = JSON.stringify([["West"], ""]);
  const top = data.states[east]?.data.blocks.find((b): b is BarListData => b.id === "top");
  expect(top?.rows.map((r) => r.key)).toEqual(["other"]);
  expect(top?.pick?.more).toEqual(["B"]);
  expect(kpi(data, east, "channel", "B")).toBe(3);
  expect(kpi(data, east, "channel", "other")).toBe(5);
  expect(data.picks?.[crossKey(west, "channel", "other")]).toBeUndefined();
});

const typed = (name: string) =>
  metric({ type: "aggregate", table: name, time: "ordered_at", aggregate: "count" });

it("gives pickers of the same column with different types a pick column each", async () => {
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "mixed",
      timezone: "UTC",
      sources: {
        letters: { type: "csv", path: "data/letters.csv" },
        numbers: { type: "csv", path: "data/numbers.csv" },
      },
    },
    "data/letters.csv": facts(
      [
        ["Social", 2],
        ["Email", 1],
      ],
      "channel",
    ),
    "data/numbers.csv": facts(
      [
        ["1", 3],
        ["2", 5],
      ],
      "channel",
    ),
    "metrics/letters.yaml": typed("letters"),
    "metrics/numbers.yaml": typed("numbers"),
    "dashboards/d.yaml": {
      title: "D",
      period,
      blocks: [
        { type: "bar", id: "by_letter", by: "channel", metrics: ["letters"] },
        { type: "table", id: "by_number", by: ["channel"], metrics: ["numbers"] },
        { type: "kpi", id: "k", metric: "numbers" },
      ],
    },
  });
  expect((await buildProject(root, ["--no-cache"])).code).toBe(0);
  const data = await segments(root);
  expect(data.crossfilter?.map((c) => [c.id, c.blocks])).toEqual([["channel_2", ["by_number"]]]);
  const header = Object.keys(data.states)[0] ?? "";
  expect(kpi(data, header, "channel_2", "1")).toBe(3);
  expect(data.picks?.[crossKey(header, "channel", "Social")]).toBeUndefined();
});

it("never folds a bar's value into another source's spelling of its region", async () => {
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "aliases",
      timezone: "UTC",
      sources: {
        raw: { type: "csv", path: "data/raw.csv" },
        facts: { type: "csv", path: "data/facts.csv" },
      },
    },
    "data/raw.csv": facts(
      [
        ["US", 2],
        ["CA", 1],
      ],
      "country",
    ),
    "data/facts.csv": facts(
      [
        ["USA", 3],
        ["Canada", 5],
      ],
      "country",
    ),
    "metrics/raw.yaml": typed("raw"),
    "metrics/orders.yaml": orders,
    "dashboards/d.yaml": {
      title: "D",
      period,
      blocks: [
        { type: "bar", id: "spelled", by: "country", metrics: ["raw"] },
        { type: "map", id: "map", geo: "world-countries", region: "country", value: "orders" },
        { type: "kpi", id: "k", metric: "orders" },
      ],
    },
  });
  expect((await buildProject(root, ["--no-cache"])).code).toBe(0);
  const data = await segments(root);
  expect(data.crossfilter?.map((c) => [c.id, c.blocks]).sort()).toEqual([
    ["country", ["spelled"]],
    ["country_2", ["map"]],
  ]);
  const header = Object.keys(data.states)[0] ?? "";
  expect(kpi(data, header, "country", "US")).toBe(0);
  expect(kpi(data, header, "country_2", "United States")).toBe(3);
});

it("offers no pick in a block whose own sources type the column differently", async () => {
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "mixed_block",
      timezone: "UTC",
      sources: {
        letters: { type: "csv", path: "data/letters.csv" },
        numbers: { type: "csv", path: "data/numbers.csv" },
      },
    },
    "data/letters.csv": facts(
      [
        ["Social", 2],
        ["Email", 1],
      ],
      "channel",
    ),
    "data/numbers.csv": facts(
      [
        ["1", 3],
        ["2", 5],
      ],
      "channel",
    ),
    "metrics/letters.yaml": typed("letters"),
    "metrics/numbers.yaml": typed("numbers"),
    "dashboards/d.yaml": {
      title: "D",
      period,
      blocks: [
        { type: "bar", id: "both", by: "channel", metrics: ["letters", "numbers"] },
        { type: "kpi", id: "k", metric: "numbers" },
      ],
    },
  });
  expect((await buildProject(root, ["--no-cache"])).code).toBe(0);
  expect((await segments(root)).crossfilter).toBeUndefined();
});
