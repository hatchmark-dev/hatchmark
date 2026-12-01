import type { Geography, GeoRegion } from "./types.js";

/** A frame in degrees: west, south, east, north. */
export type Bounds = readonly [number, number, number, number];

/** What a focused map shows: the countries it colours, and the frame a preset draws them in. */
export interface Focus {
  /** The preset's display name; absent for a list of countries. */
  name?: string;
  /** ISO 3166-1 alpha-3 ids (Natural Earth codes for KOS, CYN, SOL), sorted, drawn or not. */
  ids: string[];
  frame?: Bounds;
}

type Point = [number, number];
type Box = [number, number, number, number];

interface Parsed {
  rings: Point[][];
  areas: number[];
}

const NUMBER = /-?(?:\d+\.?\d*|\.\d+)/g;

function parsePath(d: string): Point[][] {
  const rings: Point[][] = [];
  let ring: Point[] = [];
  let start: Point = [0, 0];
  let at: Point = [0, 0];
  for (const [, command, args] of d.matchAll(/([MmLlZz])([^MmLlZz]*)/g)) {
    if (command === "Z" || command === "z") {
      at = start;
      continue;
    }
    const n = (args?.match(NUMBER) ?? []).map(Number);
    const relative = command === "m" || command === "l";
    for (let i = 0; i + 1 < n.length; i += 2) {
      at = [
        (n[i] as number) + (relative ? at[0] : 0),
        (n[i + 1] as number) + (relative ? at[1] : 0),
      ];
      if (i === 0 && (command === "M" || command === "m")) {
        ring = [];
        rings.push(ring);
        start = at;
      }
      ring.push(at);
    }
  }
  return rings;
}

function ringArea(points: Point[]): number {
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i] as Point;
    const b = points[(i + 1) % points.length] as Point;
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(sum / 2);
}

const parsedCache = new WeakMap<GeoRegion, Parsed>();

export function parsed(region: GeoRegion): Parsed {
  let found = parsedCache.get(region);
  if (found === undefined) {
    const rings = parsePath(region.d);
    found = { rings, areas: rings.map(ringArea) };
    parsedCache.set(region, found);
  }
  return found;
}

/**
 * A ring that holds at least this share of its country's largest ring belongs to the country's main
 * body, which a focus frame fits.
 */
export const MAIN_BODY_SHARE = 0.25;

export function boxOf(
  points: readonly Point[],
  box: Box = [Infinity, Infinity, -Infinity, -Infinity],
): Box {
  for (const [x, y] of points) {
    box[0] = Math.min(box[0], x);
    box[1] = Math.min(box[1], y);
    box[2] = Math.max(box[2], x);
    box[3] = Math.max(box[3], y);
  }
  return box;
}

/**
 * The box around a country's main body, in the geography's coordinates: x0, y0, x1, y1. A country
 * drawn as a dot is its label point.
 */
export function mainBodyBox(region: GeoRegion): Box {
  if (region.dot) return [region.label[0], region.label[1], region.label[0], region.label[1]];
  const { rings, areas } = parsed(region);
  const largest = Math.max(...areas);
  const box: Box = [Infinity, Infinity, -Infinity, -Infinity];
  rings.forEach((ring, i) => {
    if ((areas[i] as number) >= largest * MAIN_BODY_SHARE) boxOf(ring, box);
  });
  return box;
}

/**
 * Equal Earth as world-countries is drawn: d3-geo's geoEqualEarth with the scale and translation
 * scripts/build-boundaries.ts fits to the geography's frame.
 */
export const WORLD_PROJECTION = {
  scale: 179.78306843189665,
  translate: [487.5, 244.69393488006853],
};

const EE = { a1: 1.340264, a2: -0.081106, a3: 0.000893, a4: 0.003796, m: Math.sqrt(3) / 2 };

/** A point in degrees, in world-countries coordinates. */
export function projectWorld(lon: number, lat: number): Point {
  const { a1, a2, a3, a4, m } = EE;
  const l = Math.asin(m * Math.sin((lat * Math.PI) / 180));
  const l2 = l * l;
  const l6 = l2 * l2 * l2;
  const x =
    (((lon * Math.PI) / 180) * Math.cos(l)) /
    (m * (a1 + 3 * a2 * l2 + l6 * (7 * a3 + 9 * a4 * l2)));
  const y = l * (a1 + a2 * l2 + l6 * (a3 + a4 * l2));
  const { scale, translate } = WORLD_PROJECTION;
  return [x * scale + (translate[0] as number), -y * scale + (translate[1] as number)];
}

function boundsBox([west, south, east, north]: Bounds): Box {
  const points: Point[] = [];
  for (let i = 0; i <= 16; i++) {
    const lon = west + ((east - west) * i) / 16;
    const lat = south + ((north - south) * i) / 16;
    points.push(projectWorld(lon, south), projectWorld(lon, north));
    points.push(projectWorld(west, lat), projectWorld(east, lat));
  }
  return boxOf(points);
}

/**
 * A focus country drawn as a dot is remote when it lies outside the box around the main bodies of
 * the focus's countries drawn as shapes, farther from it than this share of the box's longer side
 * and than REMOTE_DOT_MIN, in world-countries units (about 1,000 km at the equator).
 */
export const REMOTE_DOT_SHARE = 0.15;
export const REMOTE_DOT_MIN = 25;

/**
 * The focus countries a focus map leaves out of its drawing and names instead: with a preset's
 * frame, those wholly outside it, dots and shapes alike; else the dots remote from the box around
 * its shapes, so they don't stretch the frame. A focus of dots alone has none.
 */
export function remoteRegions(world: Geography, focus: Focus): ReadonlySet<string> {
  const members = world.regions.filter((g) => focus.ids.includes(g.id));
  const dots = members.filter((g) => g.dot);
  if (focus.frame) {
    const frame = boundsBox(focus.frame);
    const [x0, y0, x1, y1] = frame;
    const outside = (g: GeoRegion) =>
      g.dot
        ? g.label[0] < x0 || g.label[0] > x1 || g.label[1] < y0 || g.label[1] > y1
        : parsed(g).rings.every((ring) => clipRing(ring, frame).length < 3);
    return new Set(members.filter(outside).map((g) => g.id));
  }
  const bodies = members.filter((g) => !g.dot).map(mainBodyBox);
  if (bodies.length === 0) return new Set();
  const all = boxOf(
    bodies.flatMap(([bx0, by0, bx1, by1]): Point[] => [
      [bx0, by0],
      [bx1, by1],
    ]),
  );
  const reach = Math.max(
    REMOTE_DOT_MIN,
    REMOTE_DOT_SHARE * Math.max(all[2] - all[0], all[3] - all[1]),
  );
  const [x0, y0, x1, y1] = all;
  const gap = ([x, y]: Point) =>
    Math.hypot(Math.max(x0 - x, 0, x - x1), Math.max(y0 - y, 0, y - y1));
  return new Set(dots.filter((g) => gap(g.label) > reach).map((g) => g.id));
}

/**
 * The least width and height, in world-countries units, of the frame around a focus whose countries
 * are all dots, so the map shows their neighbourhood (about 2,000 km at the equator).
 */
export const DOT_FOCUS_MIN = 2 * REMOTE_DOT_MIN;
const PAD_SHARE = 0.04;
const MIN_ASPECT = 0.75;
const MAX_ASPECT = 2.4;

/**
 * The frame a focus is drawn in, as x, y, width and height in world-countries coordinates: its
 * preset frame, else the box around its drawn countries' main bodies, padded, widened or heightened
 * to an aspect a card can hold.
 */
export function focusFrame(world: Geography, focus: Focus): Box {
  let box: Box;
  if (focus.frame) box = boundsBox(focus.frame);
  else {
    const ids = new Set(focus.ids);
    const remote = remoteRegions(world, focus);
    box = [Infinity, Infinity, -Infinity, -Infinity];
    let shapes = false;
    for (const g of world.regions) {
      if (!ids.has(g.id) || remote.has(g.id)) continue;
      shapes ||= !g.dot;
      const [bx0, by0, bx1, by1] = mainBodyBox(g);
      boxOf(
        [
          [bx0, by0],
          [bx1, by1],
        ],
        box,
      );
    }
    if (!Number.isFinite(box[0])) return [0, 0, world.width, world.height];
    if (!shapes) {
      const growX = Math.max(0, DOT_FOCUS_MIN - (box[2] - box[0])) / 2;
      const growY = Math.max(0, DOT_FOCUS_MIN - (box[3] - box[1])) / 2;
      box = [box[0] - growX, box[1] - growY, box[2] + growX, box[3] + growY];
    }
    const pad = Math.max(2, PAD_SHARE * Math.max(box[2] - box[0], box[3] - box[1]));
    box = [box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad];
  }
  let [x0, y0, x1, y1] = box;
  const aspect = (x1 - x0) / (y1 - y0);
  if (aspect < MIN_ASPECT) {
    const grow = ((y1 - y0) * MIN_ASPECT - (x1 - x0)) / 2;
    x0 -= grow;
    x1 += grow;
  } else if (aspect > MAX_ASPECT) {
    const grow = ((x1 - x0) / MAX_ASPECT - (y1 - y0)) / 2;
    y0 -= grow;
    y1 += grow;
  }
  const tenth = (v: number) => Math.round(v * 10) / 10;
  return [tenth(x0), tenth(y0), tenth(x1 - x0), tenth(y1 - y0)];
}

function fmt(v: number): string {
  const s = String(Math.round(v * 10) / 10);
  if (s.startsWith("0.")) return s.slice(1);
  if (s.startsWith("-0.")) return `-${s.slice(2)}`;
  return s;
}

type Edge = readonly [Point, Point];

function dissolve(rings: Point[][]): Point[][] {
  const key = ([x, y]: Point) => `${Math.round(x * 10)},${Math.round(y * 10)}`;
  const edges: Edge[] = rings.flatMap((ring) =>
    ring.map((p, i): Edge => [p, ring[(i + 1) % ring.length] as Point]),
  );
  const seen = new Set(edges.map(([a, b]) => `${key(a)}>${key(b)}`));
  const kept = edges.filter(([a, b]) => !seen.has(`${key(b)}>${key(a)}`));
  const from = new Map<string, Edge[]>();
  for (const e of kept) from.set(key(e[0]), [...(from.get(key(e[0])) ?? []), e]);
  const used = new Set<Edge>();
  const out: Point[][] = [];
  for (const start of kept) {
    const ring: Point[] = [];
    let e: Edge | undefined = start;
    while (e !== undefined && !used.has(e)) {
      used.add(e);
      ring.push(e[0]);
      e = from.get(key(e[1]))?.find((next) => !used.has(next));
    }
    if (ring.length >= 3) out.push(ring);
  }
  return out;
}

function pathOf(rings: Point[][], dx: number, dy: number): string {
  let out = "";
  let start: Point = [0, 0];
  rings.forEach((ring, k) => {
    const first = ring[0] as Point;
    out +=
      k === 0
        ? `M${fmt(first[0] - dx)} ${fmt(first[1] - dy)}`
        : `m${fmt(first[0] - start[0])} ${fmt(first[1] - start[1])}`;
    start = first;
    const deltas: string[] = [];
    for (let i = 1; i < ring.length; i++) {
      const p = ring[i] as Point;
      const q = ring[i - 1] as Point;
      deltas.push(`${fmt(p[0] - q[0])} ${fmt(p[1] - q[1])}`);
    }
    out += `l${deltas.join(" ")}z`;
  });
  return out;
}

type Rect = [number, number, number, number];

function clipRing(points: Point[], [x0, y0, x1, y1]: Rect): Point[] {
  const edges: [(p: Point) => boolean, (a: Point, b: Point) => Point][] = [
    [(p) => p[0] >= x0, (a, b) => [x0, a[1] + ((b[1] - a[1]) * (x0 - a[0])) / (b[0] - a[0])]],
    [(p) => p[0] <= x1, (a, b) => [x1, a[1] + ((b[1] - a[1]) * (x1 - a[0])) / (b[0] - a[0])]],
    [(p) => p[1] >= y0, (a, b) => [a[0] + ((b[0] - a[0]) * (y0 - a[1])) / (b[1] - a[1]), y0]],
    [(p) => p[1] <= y1, (a, b) => [a[0] + ((b[0] - a[0]) * (y1 - a[1])) / (b[1] - a[1]), y1]],
  ];
  let out = points;
  for (const [inside, cross] of edges) {
    const input = out;
    out = [];
    input.forEach((p, i) => {
      const q = input[(i + input.length - 1) % input.length] as Point;
      if (inside(p)) {
        if (!inside(q)) out.push(cross(q, p));
        out.push(p);
      } else if (inside(q)) out.push(cross(q, p));
    });
    if (out.length === 0) break;
  }
  return out;
}

function insideRing([x, y]: Point, ring: Point[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i] as Point;
    const [xj, yj] = ring[j] as Point;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function edgeDistance([x, y]: Point, ring: Point[]): number {
  let best = Infinity;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, ay] = ring[j] as Point;
    const [bx, by] = ring[i] as Point;
    const len = (bx - ax) ** 2 + (by - ay) ** 2;
    const t =
      len === 0 ? 0 : Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / len));
    best = Math.min(best, Math.hypot(x - (ax + t * (bx - ax)), y - (ay + t * (by - ay))));
  }
  return best;
}

const LABEL_GRID = 24;

/** The point of a polygon farthest from its edges, on a grid over its box. */
function innerPoint(ring: Point[]): Point {
  const [x0, y0, x1, y1] = boxOf(ring);
  let best: Point = [(x0 + x1) / 2, (y0 + y1) / 2];
  let far = -1;
  for (let i = 0; i <= LABEL_GRID; i++)
    for (let j = 0; j <= LABEL_GRID; j++) {
      const p: Point = [x0 + ((x1 - x0) * i) / LABEL_GRID, y0 + ((y1 - y0) * j) / LABEL_GRID];
      if (!insideRing(p, ring)) continue;
      const d = edgeDistance(p, ring);
      if (d > far) {
        far = d;
        best = p;
      }
    }
  return best;
}

/**
 * A context ring cut by the frame is dropped when what shows is thinner than this share of the
 * frame's shorter side.
 */
export const CONTEXT_SLIVER_SHARE = 0.02;

const focusCache = new Map<string, Geography>();

/**
 * world-countries cut to a focus: the focus countries as the geography's regions and the countries
 * around them as context land, every path moved into a frame that starts at 0,0 and is as large as
 * the focus frame. Paths run past the frame; the map clips them. A focus country whose label point
 * falls outside the frame gets one inside its largest visible part, so its symbol and tooltip stay on
 * the map. Context slivers the frame cuts down to almost nothing are left out. The focus's remote regions
 * (remoteRegions) stay regions, marked remote, so a map can name them without drawing them. A focus region named in
 * `joined`, keyed by its id with its whole's id as the value, is drawn as part of that whole.
 */
export function focusGeography(
  world: Geography,
  focus: Focus,
  joined: Readonly<Record<string, string>> = {},
): Geography {
  const key = `${world.id}@${world.version}:${focus.ids.join(",")}:${focus.frame?.join(",") ?? ""}:${Object.keys(joined).sort().join(",")}`;
  const cached = focusCache.get(key);
  if (cached) return cached;
  const [x, y, width, height] = focusFrame(world, focus);
  const rect: Rect = [x, y, x + width, y + height];
  const within = ([px, py]: Point) => px >= x && px <= x + width && py >= y && py <= y + height;
  const tenth = (v: number) => Math.round(v * 10) / 10;
  const ids = new Set(focus.ids);
  const remote = remoteRegions(world, focus);
  const wholeOf = (id: string) => {
    const whole = joined[id];
    return whole !== undefined && ids.has(id) && ids.has(whole) && !remote.has(id)
      ? whole
      : undefined;
  };
  const parts = new Map<string, { rings: Point[][]; area: number }>();
  for (const g of world.regions) {
    const whole = wholeOf(g.id);
    if (whole === undefined) continue;
    const before = parts.get(whole) ?? { rings: [], area: 0 };
    parts.set(whole, { rings: [...before.rings, ...parsed(g).rings], area: before.area + g.area });
  }
  const regions: GeoRegion[] = [];
  const context: string[] = [];
  for (const g of world.regions) {
    if (wholeOf(g.id) !== undefined) continue;
    const { rings, areas } = parsed(g);
    if (ids.has(g.id)) {
      const part = parts.get(g.id);
      let label: Point = g.label;
      if (!within(label)) {
        const visible = rings
          .map((ring) => clipRing(ring, rect))
          .filter((ring) => ring.length >= 3)
          .sort((a, b) => ringArea(b) - ringArea(a))[0];
        if (visible) label = innerPoint(visible);
      }
      regions.push({
        id: g.id,
        name: g.name,
        d: pathOf(part ? dissolve([...rings, ...part.rings]) : rings, x, y),
        label: [tenth(label[0] - x), tenth(label[1] - y)],
        area: g.area + (part?.area ?? 0),
        ...(g.dot ? { dot: true as const } : {}),
        ...(remote.has(g.id) ? { remote: true as const } : {}),
      });
      continue;
    }
    const kept = rings.filter((ring, i) => {
      const clipped = clipRing(ring, rect);
      if (clipped.length < 3) return false;
      if (ringArea(clipped) >= (areas[i] as number) - 1e-6) return true;
      const [x0, y0, x1, y1] = boxOf(clipped);
      return Math.min(x1 - x0, y1 - y0) >= CONTEXT_SLIVER_SHARE * Math.min(width, height);
    });
    if (kept.length > 0) context.push(pathOf(kept, x, y));
  }
  const out: Geography = { ...world, width, height, regions, insets: [], context };
  focusCache.set(key, out);
  return out;
}

/**
 * world-countries with each region named in `joined`, keyed by its id with its whole's id as the
 * value, drawn as part of that whole.
 */
export function foldParts(world: Geography, joined: Readonly<Record<string, string>>): Geography {
  const ids = new Set(world.regions.map((g) => g.id));
  const folded = Object.entries(joined)
    .filter(([part, whole]) => ids.has(part) && ids.has(whole))
    .sort(([a], [b]) => (a < b ? -1 : 1));
  if (folded.length === 0) return world;
  const key = `${world.id}@${world.version}:fold:${folded.map(([part]) => part).join(",")}`;
  const cached = focusCache.get(key);
  if (cached) return cached;
  const parts = new Map<string, GeoRegion[]>();
  for (const [part, whole] of folded) {
    const region = world.regions.find((g) => g.id === part) as GeoRegion;
    parts.set(whole, [...(parts.get(whole) ?? []), region]);
  }
  const gone = new Set(folded.map(([part]) => part));
  const regions = world.regions.flatMap((g): GeoRegion[] => {
    if (gone.has(g.id)) return [];
    const more = parts.get(g.id);
    if (more === undefined) return [g];
    const rings = dissolve([...parsed(g).rings, ...more.flatMap((p) => parsed(p).rings)]);
    return [{ ...g, d: pathOf(rings, 0, 0), area: more.reduce((sum, p) => sum + p.area, g.area) }];
  });
  const out: Geography = { ...world, regions };
  focusCache.set(key, out);
  return out;
}
