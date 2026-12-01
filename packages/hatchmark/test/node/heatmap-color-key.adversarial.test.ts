import { afterAll, describe, expect, it } from "vitest";
import type { HeatmapData, MapData, ScatterData } from "../../src/compiler/index.js";
import { renderDashboardPage } from "../../src/render/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, removeProjects, run, writeProject } from "./fixture.js";

afterAll(removeProjects);

type Category = string | null;
type Input = { state: string; x: string; y: string; colors: Category[] };

const states =
  "AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ".split(
    " ",
  );
const period = { asOf: "2026-06-30", range: "all_time", compare: "none" };
const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const categoryOrder = (a: Category, b: Category) =>
  a === null ? (b === null ? 0 : 1) : b === null ? -1 : order(a, b);
const csv = (text: string) => '"' + text.replaceAll('"', '""') + '"';

async function compile(input: Input[]) {
  const { root, project, diagnostics } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Category review",
      sources: { sample: { type: "csv", path: "sample.csv" } },
    },
    "sample.csv": [
      "state,grid_x,grid_y,status,amount",
      ...input.flatMap(({ state, x, y, colors }) =>
        colors.map((color, i) => [state, x, y, color === null ? "" : csv(color), i + 1].join(",")),
      ),
    ].join("\n"),
    "metrics/n.yaml": metric({ type: "aggregate", table: "sample", aggregate: "count" }),
    "metrics/amount.yaml": metric({
      type: "aggregate",
      table: "sample",
      aggregate: "sum",
      column: "amount",
    }),
    "dashboards/oracle.yaml": {
      title: "Category oracle",
      period,
      blocks: [
        { type: "heatmap", id: "heat", x: "grid_x", y: "grid_y", value: "status" },
        { type: "map", id: "map", geo: "us-states", region: "state", value: "status" },
        { type: "scatter", id: "scatter", x: "n", y: "amount", by: "state", color: "status" },
      ],
    },
  });
  expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  const result = await run(root, project, "oracle", { threads: 1 });
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  if (!result.data) throw new Error("Missing data");
  const data = result.data;
  return {
    data,
    heat: data.blocks.find((b) => b.id === "heat") as HeatmapData,
    map: data.blocks.find((b) => b.id === "map") as MapData,
    scatter: data.blocks.find((b) => b.id === "scatter") as ScatterData,
  };
}

function sample(seed: number): Input[] {
  let state = seed;
  const int = (max: number) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % max;
  };
  const width = 4 + (seed % 10);
  const alphabet = Array.from({ length: width }, (_, i) => String.fromCharCode(65 + i));
  return states.flatMap((region, i) => {
    if (i >= width && int(6) === 0) return [];
    const colors =
      i < width
        ? [alphabet[i] as string]
        : Array.from({ length: int(7) + 1 }, () => alphabet[int(width + 2)] ?? null);
    return [{ state: region, x: `Column ${i % 5}`, y: `Row ${Math.floor(i / 5)}`, colors }];
  });
}

const frequency = (colors: Category[], key: Category) => colors.filter((c) => c === key).length;

function legend(winners: Category[], tie: (a: Category, b: Category) => number = categoryOrder) {
  const keys = [...new Set(winners)].sort(
    (a, b) => frequency(winners, b) - frequency(winners, a) || tie(a, b),
  );
  const own = keys.length > 8 ? 7 : keys.length;
  return keys.map((key, i) => ({ key, slot: i < own ? i + 1 : 0, count: frequency(winners, key) }));
}

function sharedEntries(entries: ReturnType<typeof legend>) {
  const own = entries.filter((e) => e.slot !== 0);
  const rest = entries.slice(own.length);
  return [
    ...own.map(({ key, slot, count }) => ({ key, slot, count, label: key ?? "(empty)" })),
    ...(rest.length
      ? [
          {
            slot: 0,
            count: rest.reduce((n, e) => n + e.count, 0),
            label: `Other (${rest.length} more)`,
          },
        ]
      : []),
  ];
}

describe("shared category key review", () => {
  it("agrees with a row oracle on ordering, slots, Other and assignments", async () => {
    for (let seed = 1; seed <= 24; seed++) {
      const input = sample(seed);
      const { heat, map, scatter } = await compile(input);
      const reach = (k: Category) => input.filter(({ colors }) => colors.includes(k)).length;
      const heatTie = (a: Category, b: Category) => reach(b) - reach(a) || categoryOrder(a, b);
      const win = (colors: Category[], tie: typeof heatTie) =>
        [...new Set(colors)]
          .filter((c) => c !== null)
          .sort((a, b) => frequency(colors, b) - frequency(colors, a) || tie(a, b))[0];

      const heatLabels = input.flatMap(({ colors }) => win(colors, heatTie) ?? []);
      const heatEntries = legend(heatLabels, heatTie);
      expect(
        heat.categories?.map(({ key, label, slot, cells }) => ({ key, label, slot, count: cells })),
        `heatmap key, seed ${seed}`,
      ).toEqual(heatEntries.map((e) => ({ ...e, label: e.key })));
      const heatCells = input.map(({ x, y, colors }) => {
        const winner = win(colors, heatTie);
        const rows = winner === undefined ? colors.length : frequency(colors, winner);
        const r = heat.rows.findIndex((a) => a.key === y);
        const c = heat.columns.findIndex((a) => a.key === x);
        return [
          heat.cells[r]?.[c],
          {
            rows,
            ...(winner === undefined
              ? {}
              : {
                  category: heatEntries.findIndex((entry) => entry.key === winner),
                  ...(rows === colors.length ? {} : { others: colors.length - rows }),
                }),
          },
        ];
      });
      for (const [actual, expected] of heatCells)
        expect(actual, `heatmap cell, seed ${seed}`).toEqual(expected);

      const mapLabels = input.flatMap(({ colors }) => win(colors, categoryOrder) ?? []);
      const mapEntries = legend(mapLabels);
      expect(
        map.categories?.map(({ regions, ...e }) => ({ ...e, count: regions })),
        `map key, seed ${seed}`,
      ).toEqual(sharedEntries(mapEntries));
      for (const { state: id, colors } of input) {
        const winner = win(colors, categoryOrder);
        const i = mapEntries.findIndex((e) => e.key === winner);
        const entry = mapEntries[i];
        expect(
          map.regions.find((r) => r.id === id),
          `map ${id}, seed ${seed}`,
        ).toEqual({
          id,
          value: null,
          ...(entry === undefined
            ? {}
            : entry.slot
              ? { category: i }
              : { category: 7, label: winner }),
        });
      }

      const pointColors = input.flatMap(({ colors }) => [...new Set(colors)]);
      const scatterEntries = legend(pointColors);
      expect(
        scatter.colors?.map(({ points, ...e }) => ({ ...e, count: points })),
        `scatter key, seed ${seed}`,
      ).toEqual(sharedEntries(scatterEntries));
      expect(scatter.points).toHaveLength(pointColors.length);
      for (const { state: id, colors } of input) {
        for (const color of new Set(colors)) {
          const i = scatterEntries.findIndex((e) => e.key === color);
          expect(
            scatter.points.find((p) => p.key === id && p.color === color)?.group,
            `scatter ${id}/${color}, seed ${seed}`,
          ).toBe(scatterEntries[i]?.slot === 0 ? 7 : i);
        }
      }
    }
  }, 30_000);

  it("quotes the literal (empty) in a grey overflow cell", async () => {
    const values = [..."ABCDEFG", ..."ABCDEFG", "(empty)", "Z"];
    const { data, heat } = await compile(
      values.map((value, i) => ({
        state: states[i] as string,
        x: `X${i % 4}`,
        y: `Y${Math.floor(i / 4)}`,
        colors: [value],
      })),
    );
    const entry = heat.categories?.find((c) => c.key === "(empty)");
    const html = renderDashboardPage(data, { assets: { runtime: "", fonts: {} } });
    const tooltip = html.match(/data-hm-v="([^"]*\(empty\)[^"]*\(Other\)[^"]*)"/)?.[1];
    expect({ entry, tooltip }).toEqual({
      entry: { key: "(empty)", label: '"(empty)"', slot: 0, cells: 1 },
      tooltip: "&quot;(empty)&quot; (Other)",
    });
  });

  it("keeps the two distinct overflow categories (empty) and its quoted spelling distinguishable", async () => {
    const values = [..."ABCDEFG", ..."ABCDEFG", "(empty)", '"(empty)"'];
    const { data, heat } = await compile(
      values.map((value, i) => ({
        state: states[i] as string,
        x: `X${i % 4}`,
        y: `Y${Math.floor(i / 4)}`,
        colors: [value],
      })),
    );
    const overflow = heat.categories?.filter((c) => c.slot === 0) ?? [];
    expect(new Set(overflow.map((c) => c.key))).toEqual(new Set(values.slice(-2)));
    const html = renderDashboardPage(data, { assets: { runtime: "", fonts: {} } });
    const tooltips = [...html.matchAll(/data-hm-v="([^"]*\(empty\)[^"]*\(Other\)[^"]*)"/g)].map(
      ([, value]) => value,
    );
    expect(tooltips).toHaveLength(2);
    expect(tooltips[0]).not.toBe(tooltips[1]);
  });
});
