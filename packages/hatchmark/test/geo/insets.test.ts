import { INSETS, insetOf, withoutInsets } from "@hatchmark/render/geo/insets.js";
import type { Geography } from "@hatchmark/render/geo/types.js";
import { describe, expect, it } from "vitest";
import { GEOGRAPHY_DATA } from "../../src/geo/index.js";

const geographies = Object.values(GEOGRAPHY_DATA) as Geography[];

function points(d: string): [number, number][] {
  const out: [number, number][] = [];
  let at: [number, number] = [0, 0];
  let start = at;
  for (const [, command, args] of d.matchAll(/([MmLlZz])([^MmLlZz]*)/g)) {
    if (command === "Z" || command === "z") {
      at = start;
      continue;
    }
    const n = (args?.match(/-?(?:\d+\.?\d*|\.\d+)/g) ?? []).map(Number);
    for (let i = 0; i + 1 < n.length; i += 2) {
      const relative = command === "m" || command === "l";
      at = [
        (n[i] as number) + (relative ? at[0] : 0),
        (n[i + 1] as number) + (relative ? at[1] : 0),
      ];
      if (i === 0 && (command === "M" || command === "m")) start = at;
      out.push(at);
    }
  }
  return out;
}

function subsets<T>(items: readonly T[]): T[][] {
  return items
    .flatMap((_, i) => subsets(items.slice(i + 1)).map((rest) => [items[i] as T, ...rest]))
    .concat([[]]);
}

describe("inset frames", () => {
  it("lists exactly the inset frames each geography draws", () => {
    for (const g of geographies) {
      expect(INSETS[g.id] ?? [], g.id).toEqual(g.insets.map((f) => f.id));
    }
  });

  it("knows the inset of every region, drawn or not", () => {
    for (const g of geographies) {
      for (const region of g.regions)
        expect(insetOf(g.id, region.id), region.id).toBe(region.inset);
    }
    expect(insetOf("us-counties", "02261")).toBe("AK");
    expect(insetOf("us-states", "GU")).toBeUndefined();
  });
});

describe("withoutInsets", () => {
  const cases = geographies.flatMap((g) =>
    subsets(g.insets.map((f) => f.id))
      .filter((s) => s.length > 0)
      .map((hidden) => [g.id, hidden.join(","), g, hidden] as const),
  );

  it.each(cases)("%s without %s", (_, __, geography, hidden) => {
    const out = withoutInsets(geography, hidden);
    const gone = new Set(hidden);
    expect(out.insets.map((f) => f.id)).toEqual(
      geography.insets.filter((f) => !gone.has(f.id)).map((f) => f.id),
    );
    expect(out.regions.map((g) => g.id)).toEqual(
      geography.regions.filter((g) => !g.inset || !gone.has(g.inset)).map((g) => g.id),
    );
    expect(out.width).toBeLessThanOrEqual(geography.width);
    expect(out.height).toBeLessThanOrEqual(geography.height);
    const inside = ([x, y]: [number, number]) =>
      x >= -0.05 && y >= -0.05 && x <= out.width + 0.05 && y <= out.height + 0.05;
    for (const g of out.regions) {
      expect(points(g.d).every(inside), g.id).toBe(true);
      expect(inside(g.label), g.id).toBe(true);
      if (g.leader) expect(inside([g.leader.x, g.leader.y]), g.id).toBe(true);
    }
    for (const f of out.insets) {
      expect(inside([f.x, f.y]) && inside([f.x + f.width, f.y + f.height]), f.id).toBe(true);
    }
    if (out.outlines) expect(points(out.outlines).every(inside)).toBe(true);
  });

  it("moves every region by the same offset, so shapes and their places in the frame are kept", () => {
    const geography = GEOGRAPHY_DATA["france-regions"] as Geography;
    const out = withoutInsets(geography, INSETS["france-regions"] ?? []);
    const before = new Map(geography.regions.map((g) => [g.id, points(g.d)]));
    const offsets = out.regions.map((g) => {
      const original = before.get(g.id) ?? [];
      const moved = points(g.d);
      expect(moved).toHaveLength(original.length);
      const dx = (original[0]?.[0] ?? 0) - (moved[0]?.[0] ?? 0);
      const dy = (original[0]?.[1] ?? 0) - (moved[0]?.[1] ?? 0);
      moved.forEach(([x, y], i) => {
        expect(x + dx).toBeCloseTo(original[i]?.[0] ?? 0, 6);
        expect(y + dy).toBeCloseTo(original[i]?.[1] ?? 0, 6);
      });
      return [Math.round(dx * 10) / 10, Math.round(dy * 10) / 10];
    });
    expect(new Set(offsets.map((o) => o.join(","))).size).toBe(1);
    expect(out.width).toBeLessThan(geography.width);
  });

  it("does not drop the inset frames of regions drawn on the main map, or a region of a kept inset", () => {
    const counties = GEOGRAPHY_DATA["us-counties"] as Geography;
    const out = withoutInsets(counties, ["PR"]);
    expect(out.regions.filter((g) => g.inset === "AK")).toHaveLength(30);
    expect(out.regions.some((g) => g.id.startsWith("72"))).toBe(false);
    expect(withoutInsets(counties, [])).toBe(counties);
    expect(withoutInsets(counties, ["XX"])).toBe(counties);
  });
});
