import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";
import type { MapData } from "../../src/compiler/dashboard-data.js";
import { usedGeographies } from "../../src/geo/index.js";
import { renderDashboardPage } from "../../src/render/index.js";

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
