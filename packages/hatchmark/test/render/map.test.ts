import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";
import type { MapData } from "../../src/compiler/dashboard-data.js";
import { GEOGRAPHY_DATA, usedGeographies } from "../../src/geo/index.js";
import { tileGeography } from "../../src/geo/us-tiles.js";
import { WORLD_COUNTRIES } from "../../src/geo/world-countries.js";
import {
  cssPaint,
  DEFAULT_THEME,
  type RenderContext,
  renderFragment,
} from "../../src/render/index.js";
import { breakLabels, classColors, mapBody, renderMapSvg } from "../../src/render/map.js";

const variant = GALLERY.find((v) => v.variant === "map-us-rate");
if (variant === undefined) throw new Error("map-us-rate gallery variant missing");
const { data } = variant;
const block = data.blocks[0] as MapData;
const ctx: RenderContext = { data, theme: DEFAULT_THEME, paint: cssPaint };

describe("map legend", () => {
  it("keeps the compact break labels when they already differ", () => {
    const labels = breakLabels(
      { ...block, scale: { ...block.scale, breaks: [80, 100, 120] } },
      ctx,
    );
    expect(labels).toEqual(["$80.00", "$100.00", "$120.00"]);
  });

  it("adds decimals until breaks that round alike read apart", () => {
    const labels = breakLabels(
      { ...block, scale: { ...block.scale, breaks: [100, 100.001, 100.002] } },
      ctx,
    );
    expect(new Set(labels).size).toBe(3);
    expect(labels).toEqual(["$100.000", "$100.001", "$100.002"]);
  });

  it("reads tiny thresholds apart", () => {
    const labels = breakLabels(
      { ...block, scale: { ...block.scale, breaks: [0.00000001, 0.00000002, 0.00000003] } },
      ctx,
    );
    expect(new Set(labels).size).toBe(3);
  });

  it.each([
    { type: "number" },
    { type: "currency", currency: "USD" },
    { type: "percent" },
    { type: "number", compact: true },
  ] as const)("never gives adjacent classes the same label (%o)", (format) => {
    let seed = 7;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    const metrics = { ...data.metrics, [block.metric]: { ...data.metrics[block.metric], format } };
    const at = { ...ctx, data: { ...data, metrics } } as RenderContext;
    for (let trial = 0; trial < 400; trial++) {
      const base = (rand() - 0.3) * 10 ** Math.floor(rand() * 40 - 25);
      const step = Math.abs(base || 1) * 10 ** -Math.floor(rand() * 16) * (0.5 + rand());
      const raw = Array.from({ length: 2 + Math.floor(rand() * 5) }, (_, i) => base + i * step);
      const breaks = raw.filter((b, i) => i === 0 || b > (raw[i - 1] as number));
      const labels = breakLabels({ ...block, scale: { ...block.scale, breaks } }, at);
      for (let i = 1; i < labels.length; i++)
        expect(labels[i], `${breaks.join(", ")}`).not.toBe(labels[i - 1]);
    }
  });
});

const mapVariants = GALLERY.flatMap((v) => {
  const b = v.data.blocks[0];
  return b?.type === "map" ? [{ variant: v.variant, block: b as MapData, data: v.data }] : [];
});
const geographyOf = (b: MapData) =>
  b.shape === "tiles" ? tileGeography(b.tile ?? "square") : GEOGRAPHY_DATA[b.geo];
const svgOf = (v: (typeof mapVariants)[number], metrics = v.data.metrics) =>
  renderMapSvg(v.block, { ...ctx, data: { ...v.data, metrics } }, geographyOf(v.block));
const fills = (svg: string) =>
  new Map(
    [...svg.matchAll(/<path id="[^"]*" d="[^"]*" data-hm-r="([^"]+)"([^>]*)>/g)].map((m) => [
      m[1],
      m[2],
    ]),
  );

describe("map strokes", () => {
  it.each(mapVariants.map((v) => [v.variant, v] as const))(
    "gives every element one class attribute, so no paint class is dropped (%s)",
    (_, v) => {
      const doubled = [...svgOf(v).matchAll(/<[a-z]+\b[^>]*>/g)]
        .map((m) => m[0])
        .filter((tag) => (tag.match(/\sclass="/g) ?? []).length > 1);
      expect(doubled).toEqual([]);
    },
  );

  it("paints the state lines of a county map with the card stroke", () => {
    const v = mapVariants.find((m) => m.variant === "map-us-counties-rate");
    if (v === undefined) throw new Error("map-us-counties-rate gallery variant missing");
    const parent = /<path [^>]*\bhm-parent\b[^>]*>/.exec(svgOf(v))?.[0] ?? "";
    expect(parent).toMatch(/\sclass="[^"]*\bhm-s-card\b[^"]*"/);
  });

  it.each(mapVariants.map((v) => [v.variant, v] as const))(
    "gives the no-data group the stroke width of the regions around it (%s)",
    (_, v) => {
      const svg = svgOf(v);
      const nd = new RegExp(`<g id="hm-${v.block.id}-nd" stroke-width="([^"]+)">`).exec(svg)?.[1];
      const dense = geographyOf(v.block).regions.length > 500;
      expect(Number(nd)).toBe(
        dense ? DEFAULT_THEME.map.denseRegionStroke.noData : DEFAULT_THEME.map.regionStroke,
      );
    },
  );
});

describe("diverging ramp", () => {
  it("mirrors the ramp when lower is better", () => {
    const scale = { ...block.scale, breaks: [-0.01, -0.003, 0.003, 0.01], midpoint: 0 };
    expect(classColors(scale)).toEqual(["div5-1", "div5-2", "div5-3", "div5-4", "div5-5"]);
    expect(classColors(scale, true)).toEqual(["div5-5", "div5-4", "div5-3", "div5-2", "div5-1"]);
  });

  it.each(["map-us-diverging", "map-world-diverging", "map-us-counties-diverging"])(
    "paints the lowest region of a lower-is-better metric like the highest of a higher-is-better one (%s)",
    (name) => {
      const v = mapVariants.find((m) => m.variant === name);
      if (v === undefined) throw new Error(`${name} gallery variant missing`);
      const metric = v.data.metrics[v.block.metric];
      if (metric === undefined) throw new Error(`${name} metric missing`);
      const as = (better: "up" | "down") =>
        fills(svgOf(v, { ...v.data.metrics, [v.block.metric]: { ...metric, better } }));
      const valued = v.block.regions.filter((r) => typeof r.value === "number");
      const sorted = [...valued].sort((a, b) => (a.value as number) - (b.value as number));
      const low = sorted[0]?.id as string;
      const high = sorted.at(-1)?.id as string;
      const up = as("up");
      const down = as("down");
      expect(up.get(low)).not.toBe(up.get(high));
      expect(down.get(low)).toBe(up.get(high));
      expect(down.get(high)).toBe(up.get(low));
    },
  );
});

describe("county top-10 base", () => {
  const county = GALLERY.find((v) => v.variant === "map-us-counties-rate");
  if (county === undefined) throw new Error("map-us-counties-rate gallery variant missing");
  const base = county.data.blocks[0] as MapData;
  const at: RenderContext = { data: county.data, theme: DEFAULT_THEME, paint: cssPaint };
  const render = (regions: MapData["regions"], additive = base.additive) => {
    const html = mapBody(
      { ...base, additive, regions },
      at,
      "",
      [960],
      GEOGRAPHY_DATA["us-counties"],
    );
    return {
      listed: [...html.matchAll(/<li data-hm-r="([^"]+)"/g)].map((m) => m[1]),
      ranks: [...html.matchAll(/<li data-hm-r="[^"]+"><span class="hm-ml-k">([^<]*)</g)].map(
        (m) => m[1],
      ),
      note: /<p class="hm-map-note">([^<]*)<\/p>/.exec(html)?.[1],
    };
  };
  const small = [
    { id: "06003", value: 0.09, rank: 1, class: 4 },
    { id: "48269", value: 0.08, rank: 2, class: 4 },
    { id: "72001", value: 0.07, rank: 3, class: 3 },
  ];

  it("lists no county when none of 20,000+ people has a value", () => {
    const none = { listed: [], ranks: [], note: "No counties with 20,000+ people have a value" };
    expect(render(small)).toEqual(none);
    expect(render([...small, { id: "01001", value: null }])).toEqual(none);
  });

  it("counts and lists only counties of 20,000+ people that have a value", () => {
    const regions = [
      ...small,
      { id: "06037", value: 0.05, rank: 4, class: 2 },
      { id: "17031", value: 0.05, rank: 4, class: 2 },
      { id: "48201", value: 0.04, rank: 6, class: 1 },
      { id: "01001", value: null },
      { id: "04013", value: null },
    ];
    expect(render(regions)).toEqual({
      listed: ["06037", "17031", "48201"],
      ranks: ["1", "1", "3"],
      note: "Highest 3 of 3 counties with 20,000+ people",
    });
  });

  it("keeps every county with a value in the list of an additive metric", () => {
    const regions = [...small, { id: "01001", value: null }];
    expect(render(regions, true)).toEqual({
      listed: ["06003", "48269", "72001"],
      ranks: ["1", "2", "3"],
      note: "Highest 3 of 3 counties",
    });
  });
});

describe("the No data key", () => {
  const world = (name: string, edit: (regions: MapData["regions"]) => MapData["regions"]) => {
    const source = GALLERY.find((v) => v.variant === name)?.data;
    if (source === undefined) throw new Error(`${name} gallery variant missing`);
    const map = source.blocks[0] as MapData;
    const template = map.regions[0] as MapData["regions"][number];
    const drawn = WORLD_COUNTRIES.regions
      .filter((g) => !g.dot && !g.remote)
      .map((g) => ({ ...template, id: g.id }));
    const data = { ...source, blocks: [{ ...map, regions: edit(drawn) }] };
    return renderFragment(data, DEFAULT_THEME, usedGeographies(data.blocks));
  };

  it("stays off a world map whose every drawn country has data, with no rows for tiny countries", () => {
    for (const name of ["map-world-rate", "map-world-symbols"])
      expect(
        world(name, (regions) => regions),
        name,
      ).not.toContain("No data</span>");
  });

  const regions0 = () =>
    (GALLERY.find((v) => v.variant === "map-world-rate")?.data.blocks[0] as MapData)
      .regions[0] as MapData["regions"][number];

  it("shows for a small country a choropleth draws as a hollow dot", () => {
    const dot = WORLD_COUNTRIES.regions.find((g) => g.dot && !g.remote);
    if (dot === undefined) throw new Error("no dot country");
    const { class: _, ...hollow } = regions0();
    const page = world("map-world-rate", (regions) => [
      ...regions,
      { ...hollow, id: dot.id, value: null },
    ]);
    expect(page).toContain("No data</span>");
    expect(world("map-world-rate", (regions) => regions.slice(1))).toContain("No data</span>");
  });
});
