import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import type { Geography, GeoRegion } from "@hatchmark/render/geo/types.js";
import { US_COUNTIES } from "@hatchmark/render/geo/us-counties.js";
import { US_STATES } from "@hatchmark/render/geo/us-states.js";
import { WORLD_COUNTRIES } from "@hatchmark/render/geo/world-countries.js";
import { describe, expect, it } from "vitest";
import { ADMIN1, type Admin1GeoId } from "../../src/geo/aliases-admin1.js";
import { GEOGRAPHY_DATA } from "../../src/geo/index.js";

type Point = [number, number];

const ADMIN1_GEOS = Object.keys(ADMIN1) as Admin1GeoId[];

function rings(d: string): Point[][] {
  const tokens = d.match(/[MmLlZz]|-?(?:\d+\.?\d*|\.\d+)/g) ?? [];
  const out: Point[][] = [];
  let command = "";
  let start: Point = [0, 0];
  let current: Point = [0, 0];
  let ring: Point[] = [];
  for (let i = 0; i < tokens.length; ) {
    const token = tokens[i] as string;
    if (/[A-Za-z]/.test(token)) {
      command = token;
      i++;
      if (command === "z" || command === "Z") {
        out.push(ring);
        current = start;
      }
      continue;
    }
    const x = Number(token);
    const y = Number(tokens[i + 1]);
    i += 2;
    const relative = command === "m" || command === "l";
    current = relative ? [current[0] + x, current[1] + y] : [x, y];
    if (command === "M" || command === "m") {
      start = current;
      ring = [current];
      command = command === "m" ? "l" : "L";
    } else ring.push(current);
  }
  return out;
}

function inside([x, y]: Point, polygon: Point[][]): boolean {
  let result = false;
  for (const ring of polygon) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i] as Point;
      const [xj, yj] = ring[j] as Point;
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) result = !result;
    }
  }
  return result;
}

const bbox = (points: Point[]) => ({
  x0: Math.min(...points.map((p) => p[0])),
  y0: Math.min(...points.map((p) => p[1])),
  x1: Math.max(...points.map((p) => p[0])),
  y1: Math.max(...points.map((p) => p[1])),
});

describe.each([
  ["us-states.ts", US_STATES, 40],
  ["us-counties.ts", US_COUNTIES, 210],
  ["world-countries.ts", WORLD_COUNTRIES, 40],
  ...ADMIN1_GEOS.map((geo) => [`${geo}.ts`, GEOGRAPHY_DATA[geo], 40]),
] as [string, Geography, number][])("%s", (file, geography, budget) => {
  const parsed = new Map(geography.regions.map((r) => [r.id, rings(r.d)]));

  it("has unique ids in sorted order and sorted not-drawn ids", () => {
    const ids = geography.regions.map((r) => r.id);
    expect(ids).toEqual([...new Set(ids)].sort());
    const notDrawn = geography.notDrawn.map((n) => n.id);
    expect(notDrawn).toEqual([...new Set(notDrawn)].sort());
    expect(ids.filter((id) => notDrawn.includes(id))).toEqual([]);
  });

  const shapes = geography.regions.filter((r) => !r.dot);

  it("draws every region with finite coordinates inside the viewBox", () => {
    for (const region of shapes) {
      const points = (parsed.get(region.id) ?? []).flat();
      expect(points.length, region.id).toBeGreaterThan(3);
      expect(
        points.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y)),
        region.id,
      ).toBe(true);
      const box = bbox(points);
      expect(box.x0, region.id).toBeGreaterThanOrEqual(0);
      expect(box.y0, region.id).toBeGreaterThanOrEqual(0);
      expect(box.x1, region.id).toBeLessThanOrEqual(geography.width);
      expect(box.y1, region.id).toBeLessThanOrEqual(geography.height);
      expect(region.area, region.id).toBeGreaterThan(0);
    }
  });

  it("puts every dot inside the viewBox, with no outline or area", () => {
    for (const region of geography.regions.filter((r) => r.dot)) {
      const [x, y] = region.label;
      expect([region.id, region.d, region.area]).toEqual([region.id, "", 0]);
      expect(x >= 0 && x <= geography.width && y >= 0 && y <= geography.height, region.id).toBe(
        true,
      );
    }
  });

  it("puts every label point inside its region", () => {
    for (const region of shapes) {
      const polygon = parsed.get(region.id) ?? [];
      const box = bbox(polygon.flat());
      const [x, y] = region.label;
      expect(x >= box.x0 && x <= box.x1 && y >= box.y0 && y <= box.y1, region.id).toBe(true);
      expect(inside(region.label, polygon), region.id).toBe(true);
    }
  });

  it(`stays within ${budget} KB gzipped`, () => {
    const source = readFileSync(new URL(`../../../render/src/geo/${file}`, import.meta.url));
    expect(gzipSync(source, { level: 9 }).length).toBeLessThanOrEqual(budget * 1024);
  });
});

describe.each(ADMIN1_GEOS)("%s geography", (geo) => {
  const geography = GEOGRAPHY_DATA[geo];
  const byId = new Map(geography.regions.map((r) => [r.id, r]));

  it("draws every region of its alias table and lists the rest as not drawn", () => {
    expect(geography.regions.map((r) => [r.id, r.name])).toEqual(
      ADMIN1[geo].regions.map((r) => [r.id, r.name]),
    );
    expect(geography.notDrawn).toEqual(ADMIN1[geo].notDrawn.map(({ id, name }) => ({ id, name })));
  });

  it("draws inset regions inside their frames and keeps every other region clear of them", () => {
    for (const frame of geography.insets) {
      const region = byId.get(frame.id) as GeoRegion;
      expect(region.inset).toBe(frame.id);
      const box = bbox(rings(region.d).flat());
      expect(box.x0 >= frame.x && box.x1 <= frame.x + frame.width, frame.id).toBe(true);
      expect(box.y0 >= frame.y && box.y1 <= frame.y + frame.height, frame.id).toBe(true);
      expect(frame.x + frame.width).toBeLessThanOrEqual(geography.width);
      expect(frame.y + frame.height).toBeLessThanOrEqual(geography.height);
      for (const other of geography.regions) {
        if (other.inset === frame.id) continue;
        const clash = rings(other.d)
          .flat()
          .filter(
            ([x, y]) =>
              x >= frame.x &&
              x <= frame.x + frame.width &&
              y >= frame.y &&
              y <= frame.y + frame.height,
          );
        expect(clash, `${other.id} in ${frame.id}`).toEqual([]);
      }
    }
    expect(geography.regions.filter((r) => r.inset !== undefined).map((r) => r.id)).toEqual(
      geography.insets.map((f) => f.id).sort(),
    );
  });

  it("fills at least 5% of each inset frame with land, so an island region stays visible", () => {
    for (const frame of geography.insets) {
      const region = byId.get(frame.id) as GeoRegion;
      const land = rings(region.d).reduce((sum, ring) => {
        let twice = 0;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const [xi, yi] = ring[i] as Point;
          const [xj, yj] = ring[j] as Point;
          twice += xj * yi - xi * yj;
        }
        return sum + Math.abs(twice) / 2;
      }, 0);
      expect(land / (frame.width * frame.height), frame.id).toBeGreaterThan(0.05);
    }
  });

  it("fits the longer side to 975 units", () => {
    expect(Math.max(geography.width, geography.height)).toBeGreaterThanOrEqual(974);
    expect(Math.max(geography.width, geography.height)).toBeLessThanOrEqual(976);
  });
});

describe("us-states geography", () => {
  const byId = new Map(US_STATES.regions.map((r) => [r.id, r]));
  const points = (r: GeoRegion) => rings(r.d).flat();

  it("draws the 50 states, DC and Puerto Rico, and lists the other territories", () => {
    expect(US_STATES.regions).toHaveLength(52);
    expect(byId.has("DC")).toBe(true);
    expect(byId.has("PR")).toBe(true);
    expect(US_STATES.notDrawn.map((n) => n.id)).toEqual(["AS", "GU", "MP", "VI"]);
  });

  it("draws Alaska, Hawaii and Puerto Rico inside their inset frames, clear of the main map", () => {
    expect(US_STATES.insets.map((i) => i.id)).toEqual(["AK", "HI", "PR"]);
    const main = US_STATES.regions.filter((r) => r.inset === undefined).flatMap(points);
    for (const frame of US_STATES.insets) {
      const region = byId.get(frame.id) as GeoRegion;
      expect(region.inset).toBe(frame.id);
      const box = bbox(points(region));
      expect(box.x0).toBeGreaterThan(frame.x);
      expect(box.y0).toBeGreaterThan(frame.y);
      expect(box.x1).toBeLessThan(frame.x + frame.width);
      expect(box.y1).toBeLessThan(frame.y + frame.height);
      expect(frame.y + frame.height).toBeLessThanOrEqual(US_STATES.height);
      const clash = main.filter(
        ([x, y]) =>
          x >= frame.x && x <= frame.x + frame.width && y >= frame.y && y <= frame.y + frame.height,
      );
      expect(clash, frame.id).toEqual([]);
    }
  });

  it("places the small Northeast labels in a column right of the map, without overlap", () => {
    const small = ["CT", "DC", "DE", "MA", "MD", "NH", "NJ", "RI", "VT"];
    expect(US_STATES.regions.filter((r) => r.leader).map((r) => r.id)).toEqual(small);
    const right = Math.max(
      ...US_STATES.regions
        .filter((r) => !r.inset)
        .flatMap(points)
        .map((p) => p[0]),
    );
    const leaders = small.map((id) => byId.get(id)?.leader as { x: number; y: number });
    const ys = leaders.map((l) => l.y).sort((a, b) => a - b);
    for (const leader of leaders) {
      expect(leader.x).toBeGreaterThan(right);
      expect(US_STATES.width - leader.x).toBeGreaterThanOrEqual(60);
      expect(leader.y).toBeGreaterThan(0);
      expect(leader.y).toBeLessThan(US_STATES.height);
    }
    expect(new Set(leaders.map((l) => l.x)).size).toBe(1);
    for (let i = 1; i < ys.length; i++)
      expect((ys[i] as number) - (ys[i - 1] as number)).toBeGreaterThanOrEqual(18);
  });
});

describe("us-counties geography", () => {
  const byId = new Map(US_STATES.regions.map((r) => [r.id, r]));

  it("shares the states' viewBox and inset frames, so a county sits where its state does", () => {
    expect([US_COUNTIES.width, US_COUNTIES.height]).toEqual([US_STATES.width, US_STATES.height]);
    expect(US_COUNTIES.insets).toEqual(US_STATES.insets);
    for (const county of US_COUNTIES.regions) {
      const points = rings(county.d).flat();
      if (county.inset === undefined) {
        for (const frame of US_COUNTIES.insets) {
          const clash = points.filter(
            ([x, y]) =>
              x >= frame.x &&
              x <= frame.x + frame.width &&
              y >= frame.y &&
              y <= frame.y + frame.height,
          );
          expect(clash, county.id).toEqual([]);
        }
        continue;
      }
      const frame = US_COUNTIES.insets.find((f) => f.id === county.inset);
      const box = bbox(points);
      expect(frame, county.id).toBeDefined();
      if (!frame) continue;
      expect(box.x0 >= frame.x && box.x1 <= frame.x + frame.width, county.id).toBe(true);
      expect(box.y0 >= frame.y && box.y1 <= frame.y + frame.height, county.id).toBe(true);
    }
  });

  it("puts the label point of a county inside its state's shape", () => {
    const usps = new Map([
      ["06037", "CA"],
      ["17031", "IL"],
      ["48201", "TX"],
      ["02020", "AK"],
      ["15003", "HI"],
      ["72127", "PR"],
      ["36061", "NY"],
      ["12086", "FL"],
    ]);
    for (const [fips, state] of usps) {
      const county = US_COUNTIES.regions.find((r) => r.id === fips) as GeoRegion;
      expect(inside(county.label, rings((byId.get(state) as GeoRegion).d)), fips).toBe(true);
    }
  });

  it("draws the state lines as open paths inside the viewBox", () => {
    const d = US_COUNTIES.outlines ?? "";
    expect(d).toMatch(/^M/);
    expect(d).not.toMatch(/[zZ]/);
    const points: Point[] = [];
    let current: Point = [0, 0];
    for (const [, command, args] of d.matchAll(/([Mml])([^Mml]*)/g)) {
      const values = (args?.match(/-?(?:\d+\.?\d*|\.\d+)/g) ?? []).map(Number);
      for (let i = 0; i < values.length; i += 2) {
        const [x, y] = [values[i] as number, values[i + 1] as number];
        current = command === "M" && i === 0 ? [x, y] : [current[0] + x, current[1] + y];
        points.push(current);
      }
    }
    expect(points.length).toBeGreaterThan(1000);
    const box = bbox(points);
    expect(box.x0).toBeGreaterThanOrEqual(0);
    expect(box.y0).toBeGreaterThanOrEqual(0);
    expect(box.x1).toBeLessThanOrEqual(US_COUNTIES.width);
    expect(box.y1).toBeLessThanOrEqual(US_COUNTIES.height);
  });
});

describe("world-countries geography", () => {
  it("leaves out Antarctica and lists it as not drawn", () => {
    expect(WORLD_COUNTRIES.regions.some((r) => r.id === "ATA")).toBe(false);
    expect(WORLD_COUNTRIES.notDrawn).toContainEqual({ id: "ATA", name: "Antarctica" });
    expect(WORLD_COUNTRIES.insets).toEqual([]);
  });

  it("draws Kosovo, Northern Cyprus and Somaliland under their Natural Earth codes", () => {
    const ids = WORLD_COUNTRIES.regions.map((r) => r.id);
    expect(ids).toEqual(
      expect.arrayContaining(["KOS", "CYN", "SOL", "FRA", "NOR", "ESH", "PSE", "TWN"]),
    );
  });

  it("is about 975 wide with the southern ocean cropped", () => {
    expect(WORLD_COUNTRIES.width).toBe(975);
    expect(WORLD_COUNTRIES.height).toBeLessThan(475);
  });
});

describe("us-counties population", () => {
  const sum = (keep: (id: string) => boolean) =>
    US_COUNTIES.regions.filter((r) => keep(r.id)).reduce((n, r) => n + (r.population ?? 0), 0);

  it("gives every county a whole, positive population", () => {
    for (const r of US_COUNTIES.regions)
      expect(Number.isInteger(r.population) && (r.population ?? 0) > 0, r.id).toBe(true);
  });

  it("adds up to the Census Bureau's published July 1, 2024 estimates", () => {
    expect(sum((id) => !id.startsWith("72"))).toBe(340_110_988);
    expect(sum((id) => id.startsWith("72"))).toBe(3_203_295);
  });

  it("leaves population off the state and world geographies", () => {
    for (const r of [...US_STATES.regions, ...WORLD_COUNTRIES.regions])
      expect(r.population, r.id).toBeUndefined();
  });
});
