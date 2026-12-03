import { readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, expect, it, vi } from "vitest";
import { crossKey, type KpiData, type SegmentData } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, removeProjects, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 120_000 });

afterAll(removeProjects);

const PERIOD = { asOf: "2026-06-30", range: "last_12_months", compare: "previous_period" };
const csv = (column: string, values: string[]) =>
  `ordered_at,${column}\n${values.map((v, i) => `2026-05-${String(10 + i).padStart(2, "0")}T10:00:00Z,${v}`).join("\n")}\n`;
const count = (table: string) =>
  metric({ type: "aggregate", table, time: "ordered_at", aggregate: "count" });

async function build(files: Record<string, string>, blocks: unknown[]) {
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "inv",
      timezone: "UTC",
      sources: {
        facts: { type: "csv", path: "data/facts.csv" },
        other: { type: "csv", path: "data/other.csv" },
      },
    },
    ...files,
    "metrics/orders.yaml": count("facts"),
    "metrics/others.yaml": count("other"),
    "dashboards/d.yaml": {
      title: "D",
      period: PERIOD,
      blocks: [
        { type: "kpi", id: "k1", metric: "orders" },
        { type: "kpi", id: "k2", metric: "others" },
        ...blocks,
      ],
    },
  });
  const built = await buildProject(root, ["--no-cache"]);
  const html = await readFile(path.join(root, "dist/d/index.html"), "utf8");
  const json = html.match(
    /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s,
  );
  const data: SegmentData = readSegments(JSON.parse(json?.[1] ?? "{}"));
  const value = (id: string, column?: string, key?: string) => {
    const own =
      column === undefined || key === undefined
        ? undefined
        : data.picks?.[crossKey("", column, key)]?.blocks[""];
    const block = (own ?? data.states?.[""]?.data.blocks ?? []).find(
      (b): b is KpiData => b.id === id,
    );
    return (
      block?.value ?? data.states?.[""]?.data.blocks.find((b): b is KpiData => b.id === id)?.value
    );
  };
  return { code: built.code, data, value };
}

const columns = (data: SegmentData) => data.crossfilter?.map((c) => [c.id, c.blocks]).sort();

it("offers no pick in one bar over two sources typing the column differently", async () => {
  const { code, data } = await build(
    {
      "data/facts.csv": csv("chan", ["1", "1", "x", "2"]),
      "data/other.csv": csv("chan", ["1", "2", "2"]),
    },
    [{ type: "bar", id: "by_chan", metrics: ["orders", "others"], by: "chan" }],
  );
  expect(code).toBe(0);
  expect(data.crossfilter).toBeUndefined();
});

it("filters only sources of a pick's type when two pickers type the column differently", async () => {
  const { code, data, value } = await build(
    {
      "data/facts.csv": csv("chan", ["1", "1", "x", "2"]),
      "data/other.csv": csv("chan", ["2", "2", "1"]),
    },
    [
      { type: "bar", id: "f_chan", metrics: ["orders"], by: "chan" },
      { type: "bar_list", id: "o_chan", metric: "others", by: "chan" },
    ],
  );
  expect(code).toBe(0);
  expect(columns(data)).toEqual([
    ["chan", ["f_chan"]],
    ["chan_2", ["o_chan"]],
  ]);
  expect(value("k1", "chan", "x")).toBe(1);
  expect(value("k2", "chan", "x")).toBe(value("k2"));
  expect(value("k2", "chan_2", "2")).toBe(2);
  expect(value("k1", "chan_2", "2")).toBe(value("k1"));
});

it("splits a map from a bar when spellings fold across sources", async () => {
  const { code, data, value } = await build(
    {
      "data/facts.csv": csv("country", ["US", "US", "DE"]),
      "data/other.csv": csv("country", ["USA", "USA", "USA", "FR"]),
    },
    [
      { type: "map", id: "m", geo: "world-countries", region: "country", value: "orders" },
      { type: "bar", id: "by_country", metrics: ["orders"], by: "country" },
    ],
  );
  expect(code).toBe(0);
  expect(columns(data)).toEqual([
    ["country", ["m"]],
    ["country_2", ["by_country"]],
  ]);
  expect(value("k2", "country_2", "US")).toBe(0);
  expect(value("k2", "country", "United States")).toBe(3);
});

it("shares one column between a map and a bar when values are one to one across sources", async () => {
  const { code, data } = await build(
    {
      "data/facts.csv": csv("country", ["US", "US", "DE"]),
      "data/other.csv": csv("country", ["US", "FR", "FR"]),
    },
    [
      { type: "map", id: "m", geo: "world-countries", region: "country", value: "orders" },
      { type: "bar", id: "by_country", metrics: ["orders"], by: "country" },
    ],
  );
  expect(code).toBe(0);
  expect(columns(data)).toEqual([["country", ["m", "by_country"]]]);
});

it("splits a map from a table when a case variant folds across sources", async () => {
  const { code, data } = await build(
    {
      "data/facts.csv": csv("country", ["US", "DE"]),
      "data/other.csv": csv("country", ["us", "us"]),
    },
    [
      { type: "map", id: "m", geo: "world-countries", region: "country", value: "orders" },
      { type: "table", id: "t", by: ["country"], metrics: ["orders"] },
    ],
  );
  expect(code).toBe(0);
  expect(columns(data)).toEqual([
    ["country", ["m"]],
    ["country_2", ["t"]],
  ]);
});
