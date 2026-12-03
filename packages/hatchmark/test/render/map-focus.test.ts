import type { MapData } from "@hatchmark/render/compiler/dashboard-data.js";
import { renderDashboardPage } from "@hatchmark/render/index.js";
import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";
import { usedGeographies } from "../../src/geo/index.js";

const variant = (name: string) => {
  const found = GALLERY.find((v) => v.variant === name);
  if (found === undefined) throw new Error(name);
  return found.data;
};
const render = (data: ReturnType<typeof variant>) =>
  renderDashboardPage(data, {
    assets: { runtime: "../_hatchmark/hatchmark.js", fonts: {} },
    geographies: usedGeographies(data.blocks),
  });
const paths = (html: string, id: string) =>
  [...html.matchAll(new RegExp(`<path [^>]*data-hm-r="${id}"[^>]*>`, "g"))].map((m) => m[0]);
const ringsOf = (tag: string | undefined) => {
  const rings: [number, number][][] = [];
  let at: [number, number] = [0, 0];
  let start = at;
  for (const [, cmd, args] of (/ d="([^"]*)"/.exec(tag ?? "")?.[1] ?? "").matchAll(
    /([MmLlZz])([^MmLlZz]*)/g,
  )) {
    if (cmd === "z" || cmd === "Z") {
      at = start;
      continue;
    }
    const n = (args?.match(/-?(?:\d+\.?\d*|\.\d+)/g) ?? []).map(Number);
    for (let i = 0; i + 1 < n.length; i += 2) {
      const relative = cmd === "m" || cmd === "l";
      at = [(n[i] ?? 0) + (relative ? at[0] : 0), (n[i + 1] ?? 0) + (relative ? at[1] : 0)];
      if (i === 0 && (cmd === "M" || cmd === "m")) {
        rings.push([]);
        start = at;
      }
      rings.at(-1)?.push(at);
    }
  }
  return rings;
};
const area = (ring: [number, number][]) =>
  Math.abs(
    ring.reduce((s, [x, y], i) => {
      const [u, v] = ring[(i + 1) % ring.length] ?? [x, y];
      return s + x * v - u * y;
    }, 0) / 2,
  );
const edges = (rings: [number, number][][]) =>
  new Set(
    rings.flatMap((ring) =>
      ring.map((p, i) =>
        [p, ring[(i + 1) % ring.length] ?? p]
          .map(([x, y]) => `${Math.round(x * 10)},${Math.round(y * 10)}`)
          .sort()
          .join("|"),
      ),
    ),
  );
const withRow = (data: ReturnType<typeof variant>, id: string) => {
  const map = data.blocks[0] as MapData;
  const row = { ...(map.regions[0] as MapData["regions"][number]), id };
  return { ...data, blocks: [{ ...map, regions: [...map.regions, row] }] };
};

describe("countries drawn as dots on a focused map", () => {
  it("draws a nearby dot in its class colour, with its row in the bar list", () => {
    const html = render(variant("map-southeast-asia"));
    expect(html).toMatch(
      /<g class="hm-dot" data-hm-r="SGP"[^>]*><path class="hm-dot-h"[^>]*\/><path [^>]*\/><path [^>]*hm-dot-v/,
    );
    expect(html).toContain('<li data-hm-r="SGP">');
    expect(html).not.toContain("Not drawn, outside the frame");
  });

  it("draws a dot without a value hollow and adds a hollow dot to the No data key", () => {
    const data = structuredClone(variant("map-southeast-asia"));
    const block = data.blocks[0] as MapData;
    const before = render(data);
    expect(before).not.toMatch(/<circle [^>]*\/><\/svg>No data/);
    block.regions = block.regions.map((g) => (g.id === "SGP" ? { id: g.id, value: null } : g));
    const html = render(data);
    expect(html).toMatch(/data-hm-r="SGP"[^>]*>(<path [^>]*\/>){2}<path [^>]*hm-dot-v hm-nodata/);
    expect(html).toMatch(/<circle [^>]*\/><\/svg>No data/);
    for (const k of ["textMuted", "card"]) expect(html).toContain(`.hm-s-${k}{`);
  });

  it("keeps a remote dot's row and value, names it under the map and draws no mark", () => {
    const data = variant("map-latin-america");
    const block = data.blocks[0] as MapData;
    expect(block.regions.some((g) => g.id === "BVT")).toBe(true);
    const html = render(data);
    expect(html).toContain('<li data-hm-r="BVT">');
    expect(html).not.toMatch(/class="hm-dot" data-hm-r="BVT"/);
    expect(html).toContain("Not drawn, outside the frame: Bouvet Island.");
    expect(html).not.toMatch(/Outside [^<]*Bouvet/);
    const oceania = /Not drawn, outside the frame: ([^<]*)\./.exec(
      render(variant("map-oceania")),
    )?.[1];
    expect(oceania?.split(", ")).toHaveLength(17);
  });
});

describe("split territories on a focused map", () => {
  it.each([
    ["map-europe-narrow", "CYN", "CYP"],
    ["map-arab-league", "SOL", "SOM"],
  ])("%s draws %s without a row of its own as part of %s", (name, part, whole) => {
    const data = variant(name);
    expect((data.blocks[0] as MapData).regions.map((g) => g.id)).not.toContain(part);
    const html = render(data);
    expect(html).not.toContain(`data-hm-r="${part}"`);
    const [path] = paths(html, whole);
    expect(path).toMatch(/class="hm-region hm-f-/);
    const apart = render(withRow(data, part));
    const own = ringsOf(paths(apart, whole)[0]);
    const split = ringsOf(paths(apart, part)[0]);
    const border = [...edges(own)].filter((e) => edges(split).has(e));
    const merged = ringsOf(path);
    expect(border.length).toBeGreaterThan(0);
    expect(merged).toHaveLength(own.length);
    for (const e of border) expect(edges(merged).has(e), e).toBe(false);
    const sum = (rings: [number, number][][]) => rings.reduce((s, r) => s + area(r), 0);
    expect(sum(merged)).toBeCloseTo(sum(own) + sum(split), 1);
  });

  it.each([
    ["map-europe-narrow", "CYN"],
    ["map-arab-league", "SOL"],
  ])("%s colours %s on its own when it has a row", (name, part) => {
    const [path] = paths(render(withRow(variant(name), part)), part);
    expect(path).toMatch(/class="hm-region hm-f-/);
  });
});
describe("overseas territories on the world map", () => {
  const world = (own: boolean) => {
    const data = structuredClone(variant("map-world-rate"));
    const block = data.blocks[0] as MapData;
    const template = block.regions[0] as MapData["regions"][number];
    block.regions = block.regions.filter((g) => g.id !== "GUF" && g.id !== "SJM");
    if (own) block.regions.push({ ...template, id: "GUF" }, { ...template, id: "SJM" });
    return render(data);
  };
  const sum = (rings: [number, number][][]) => rings.reduce((s, r) => s + area(r), 0);

  it.each([
    ["GUF", "FRA"],
    ["SJM", "NOR"],
  ])("draws %s inside %s when it has no rows, and apart when it has", (part, whole) => {
    const folded = world(false);
    const apart = world(true);
    expect(paths(folded, part)).toEqual([]);
    expect(paths(apart, part)).toHaveLength(1);
    expect(sum(ringsOf(paths(folded, whole)[0]))).toBeCloseTo(
      sum(ringsOf(paths(apart, whole)[0])) + sum(ringsOf(paths(apart, part)[0])),
      1,
    );
  });

  it("leaves a country outside a preset's frame out of the drawing and names it", () => {
    const html = render(variant("map-europe"));
    expect(paths(html, "SJM")).toEqual([]);
    expect(html).toMatch(/Not drawn, outside the frame: [^<]*Svalbard and Jan Mayen/);
  });
});
describe("a remote territory with no rows on a focus map", () => {
  it("stays out of its country's outline", () => {
    const data = structuredClone(variant("map-europe"));
    const block = data.blocks[0] as MapData;
    const before = ringsOf(paths(render(data), "NOR")[0]);
    block.regions = block.regions.filter((g) => g.id !== "SJM");
    const html = render(data);
    expect(paths(html, "SJM")).toEqual([]);
    expect(ringsOf(paths(html, "NOR")[0])).toEqual(before);
  });
});
