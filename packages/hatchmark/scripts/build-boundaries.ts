// Generates src/geo/us-states.ts, src/geo/us-counties.ts, src/geo/world-countries.ts and
// src/geo/world-codes.ts from pinned public-domain boundary files:
// U.S. Census Bureau cartographic boundaries (states via us-atlas, counties from the Census
// Bureau's own file), and Natural Earth admin 0 countries. Downloads are cached in HATCHMARK_GEO_CACHE (default: a
// directory under the system temp dir) and checked against their SHA-256. Run: pnpm gen:boundaries
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync, inflateRawSync } from "node:zlib";
import {
  type ExtendedFeature,
  type GeoProjection,
  geoConicEqualArea,
  geoEqualEarth,
  geoPath,
} from "d3-geo";
import { feature } from "topojson-client";
import type * as UsAliases from "../src/geo/aliases-us.js";
import type { Geography, GeoInset, GeoRegion } from "../src/geo/types.js";

const { countyShortName, US_NOT_DRAWN, US_RETIRED_COUNTIES, US_STATE_ENTRIES }: typeof UsAliases =
  await import(new URL("../src/geo/aliases-us.ts", import.meta.url).href);

const NE_COMMIT = "f1890d9f152c896d250a77557a5751a93d494776";
const NE_BASE = `https://raw.githubusercontent.com/nvkelso/natural-earth-vector/${NE_COMMIT}/geojson`;
const SOURCES = {
  usAtlas: {
    file: "us-atlas-3.0.1-states-10m.json",
    url: "https://cdn.jsdelivr.net/npm/us-atlas@3.0.1/states-10m.json",
    sha256: "d76b391ccfa8bff601d51e3e3da5d43a89fa46cd5caca72ce731b383be5596d0",
  },
  counties: {
    file: "cb_2024_us_county_20m.zip",
    url: "https://www2.census.gov/geo/tiger/GENZ2024/shp/cb_2024_us_county_20m.zip",
    sha256: "c9a54fd95422436b8822e0b070a45a9bc3de08eb13f943cdba66e7a9c2a135ff",
  },
  countyPopulation: {
    file: "cc-est2024-agesex-all.csv",
    url: "https://www2.census.gov/programs-surveys/popest/datasets/2020-2024/counties/asrh/cc-est2024-agesex-all.csv",
    sha256: "fecfb886971c4a3725ed518bfc7e31a0dacbb01c6d815fa5226f1c7c8849120e",
  },
  municipioPopulation: {
    file: "cc-est2024-agesex-72.csv",
    url: "https://www2.census.gov/programs-surveys/popest/datasets/2020-2024/counties/asrh/cc-est2024-agesex-72.csv",
    sha256: "9b480785c7a98b08e6f52cda9e633ee78e76bfa35d34dcba72b006cb3ea96a72",
  },
  ne110: {
    file: "natural-earth-5.1.2-ne_110m_admin_0_countries.geojson",
    url: `${NE_BASE}/ne_110m_admin_0_countries.geojson`,
    sha256: "6866c877d39cba9c357620878839b336d569f8c662d3cfab4cb1dbe2d39c977f",
  },
  ne10: {
    file: "natural-earth-5.1.2-ne_10m_admin_0_countries.geojson",
    url: `${NE_BASE}/ne_10m_admin_0_countries.geojson`,
    sha256: "239eec57ac17f100a11e2536cffc56752c318b50ae765b0918ff7aab4ce8f255",
  },
};

const CACHE = process.env.HATCHMARK_GEO_CACHE ?? join(tmpdir(), "hatchmark-geo-cache");
const OUT = new URL("../src/geo/", import.meta.url);
const BUDGET = 40 * 1024;
const COUNTY_BUDGET = 210 * 1024;

type Source = (typeof SOURCES)[keyof typeof SOURCES];

async function load(source: Source): Promise<unknown> {
  return JSON.parse(Buffer.from(await loadBytes(source)).toString("utf8"));
}

async function loadBytes(source: Source): Promise<Uint8Array> {
  mkdirSync(CACHE, { recursive: true });
  const file = join(CACHE, source.file);
  if (!existsSync(file)) {
    const response = await fetch(source.url);
    if (!response.ok) throw new Error(`${source.url}: HTTP ${response.status}`);
    writeFileSync(file, new Uint8Array(await response.arrayBuffer()));
  }
  const bytes = readFileSync(file);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== source.sha256) {
    throw new Error(`${file}: sha256 ${sha256}, expected ${source.sha256}`);
  }
  return new Uint8Array(bytes);
}

function unzip(bytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error("zip: no end of central directory");
  const files = new Map<string, Uint8Array>();
  let at = view.getUint32(end + 16, true);
  for (let i = view.getUint16(end + 10, true); i > 0; i--) {
    if (view.getUint32(at, true) !== 0x02014b50) throw new Error("zip: bad central directory");
    const method = view.getUint16(at + 10, true);
    const size = view.getUint32(at + 20, true);
    const nameLength = view.getUint16(at + 28, true);
    const local = view.getUint32(at + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const data = bytes.subarray(start, start + size);
    if (method !== 0 && method !== 8) throw new Error(`zip: ${name} uses method ${method}`);
    files.set(name, method === 0 ? data : new Uint8Array(inflateRawSync(data)));
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return files;
}

type Position = [number, number];

function shapefilePolygons(shp: Uint8Array): Position[][][] {
  const view = new DataView(shp.buffer, shp.byteOffset, shp.byteLength);
  const out: Position[][][] = [];
  for (let at = 100; at < shp.length; at += 8 + view.getInt32(at + 4, false) * 2) {
    const type = view.getInt32(at + 8, true);
    if (type !== 5) throw new Error(`shapefile: record type ${type}, expected polygons`);
    const parts = view.getInt32(at + 44, true);
    const count = view.getInt32(at + 48, true);
    const starts = Array.from({ length: parts }, (_, i) => view.getInt32(at + 52 + 4 * i, true));
    const base = at + 52 + 4 * parts;
    out.push(
      starts.map((start, i) =>
        Array.from({ length: (starts[i + 1] ?? count) - start }, (_, j): Position => {
          const p = base + 16 * (start + j);
          return [view.getFloat64(p, true), view.getFloat64(p + 8, true)];
        }),
      ),
    );
  }
  return out;
}

function dbfRecords(dbf: Uint8Array): Record<string, string>[] {
  const view = new DataView(dbf.buffer, dbf.byteOffset, dbf.byteLength);
  const count = view.getUint32(4, true);
  const headerLength = view.getUint16(8, true);
  const recordLength = view.getUint16(10, true);
  const text = new TextDecoder();
  const fields: { name: string; length: number }[] = [];
  for (let at = 32; dbf[at] !== 0x0d; at += 32) {
    const name = text.decode(dbf.subarray(at, at + 11)).replace(/\0.*$/s, "");
    fields.push({ name, length: dbf[at + 16] as number });
  }
  return Array.from({ length: count }, (_, i) => {
    let at = headerLength + i * recordLength + 1;
    const record: Record<string, string> = {};
    for (const f of fields) {
      record[f.name] = text.decode(dbf.subarray(at, at + f.length)).trim();
      at += f.length;
    }
    return record;
  });
}

function planarArea(ring: Position[]): number {
  let sum = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i] as Position;
    const b = ring[(i + 1) % ring.length] as Position;
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum / 2;
}

function insidePositions([x, y]: Position, ring: Position[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i] as Position;
    const [xj, yj] = ring[j] as Position;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Shapefile rings as a GeoJSON MultiPolygon: clockwise rings are outer, each hole joins the smallest outer ring around it. */
function multiPolygon(rings: Position[][]): Shape {
  const outers = rings.filter((r) => planarArea(r) < 0);
  const polygons = outers.map((r) => [r]);
  for (const hole of rings.filter((r) => planarArea(r) > 0)) {
    const owner = outers
      .map((r, i) => ({ i, area: -planarArea(r) }))
      .filter(({ i }) => insidePositions(hole[0] as Position, outers[i] as Position[]))
      .sort((a, b) => a.area - b.area)[0];
    if (owner === undefined) throw new Error("shapefile: a hole outside every outer ring");
    polygons[owner.i]?.push(hole);
  }
  return {
    type: "Feature",
    properties: {},
    geometry: { type: "MultiPolygon", coordinates: polygons },
  };
}

type Point = [number, number];
type Props = Record<string, string | number | null>;
type Shape = ExtendedFeature;

interface Input {
  id: string;
  name: string;
  shape: Shape;
  projection: GeoProjection;
  inset?: GeoInset["id"];
}

interface Ring {
  region: string;
  points: Point[];
}

function projectRings(shape: Shape, projection: GeoProjection): Point[][] {
  const rings: Point[][] = [];
  let ring: Point[] = [];
  const context = {
    beginPath() {},
    moveTo(x: number, y: number) {
      ring = [];
      rings.push(ring);
      ring.push([Math.round(x * 10), Math.round(y * 10)]);
    },
    lineTo(x: number, y: number) {
      ring.push([Math.round(x * 10), Math.round(y * 10)]);
    },
    closePath() {},
    arc() {},
  };
  geoPath(projection, context)(shape);
  return rings
    .map((r) => {
      const deduped = r.filter((p, i) => {
        const q = r[i - 1];
        return q === undefined || q[0] !== p[0] || q[1] !== p[1];
      });
      const first = deduped[0];
      const last = deduped[deduped.length - 1];
      if (first && last && deduped.length > 1 && first[0] === last[0] && first[1] === last[1]) {
        deduped.pop();
      }
      return deduped;
    })
    .filter((r) => r.length >= 3);
}

const key = (p: Point) => `${p[0]},${p[1]}`;

function triangle(a: Point, b: Point, c: Point): number {
  return Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])) / 2;
}

function signedArea(points: Point[]): number {
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i] as Point;
    const b = points[(i + 1) % points.length] as Point;
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum / 2;
}

interface Entry {
  area: number;
  key: string;
  index: number;
  version: number;
}

const before = (a: Entry, b: Entry) => a.area < b.area || (a.area === b.area && a.key < b.key);

class Heap {
  items: Entry[] = [];
  push(e: Entry) {
    const items = this.items;
    items.push(e);
    let i = items.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!before(items[i] as Entry, items[parent] as Entry)) break;
      [items[i], items[parent]] = [items[parent] as Entry, items[i] as Entry];
      i = parent;
    }
  }
  pop(): Entry | undefined {
    const items = this.items;
    const top = items[0];
    const last = items.pop();
    if (items.length > 0 && last) {
      items[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < items.length && before(items[l] as Entry, items[m] as Entry)) m = l;
        if (r < items.length && before(items[r] as Entry, items[m] as Entry)) m = r;
        if (m === i) break;
        [items[i], items[m]] = [items[m] as Entry, items[i] as Entry];
        i = m;
      }
    }
    return top;
  }
}

function visvalingam(points: Point[], pinned: boolean[], tolerance: number): Point[] {
  const n = points.length;
  const prev = points.map((_, i) => (i - 1 + n) % n);
  const next = points.map((_, i) => (i + 1) % n);
  const area = new Array<number>(n).fill(0);
  const version = new Array<number>(n).fill(0);
  const removed = new Array<boolean>(n).fill(false);
  const heap = new Heap();
  const at = (i: number) => points[i] as Point;
  const enqueue = (i: number, floor: number) => {
    if (pinned[i]) return;
    area[i] = Math.max(floor, triangle(at(prev[i] as number), at(i), at(next[i] as number)));
    version[i] = (version[i] as number) + 1;
    heap.push({
      area: area[i] as number,
      key: key(at(i)),
      index: i,
      version: version[i] as number,
    });
  };
  for (let i = 0; i < n; i++) enqueue(i, 0);
  let left = n;
  for (;;) {
    const e = heap.pop();
    if (e === undefined || e.area >= tolerance || left <= 4) break;
    if (removed[e.index] || e.version !== version[e.index]) continue;
    removed[e.index] = true;
    left--;
    const p = prev[e.index] as number;
    const q = next[e.index] as number;
    next[p] = q;
    prev[q] = p;
    enqueue(p, e.area);
    enqueue(q, e.area);
  }
  return points.filter((_, i) => !removed[i]);
}

function simplify(rings: Ring[], tolerance: number): Ring[] {
  const owners = new Map<string, Set<number>>();
  rings.forEach((ring, r) => {
    for (const p of ring.points) {
      const k = key(p);
      const set = owners.get(k) ?? new Set<number>();
      set.add(r);
      owners.set(k, set);
    }
  });
  const signature = (p: Point) => [...(owners.get(key(p)) ?? [])].sort((a, b) => a - b).join(" ");
  return rings.map((ring) => {
    const n = ring.points.length;
    const pinned = ring.points.map((p, i) => {
      if ((owners.get(key(p))?.size ?? 0) < 2) return false;
      const own = signature(p);
      return (
        signature(ring.points[(i - 1 + n) % n] as Point) !== own ||
        signature(ring.points[(i + 1) % n] as Point) !== own
      );
    });
    return { region: ring.region, points: visvalingam(ring.points, pinned, tolerance) };
  });
}

function insideRing(x: number, y: number, ring: Point[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i] as Point;
    const [xj, yj] = ring[j] as Point;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function segmentDistance(x: number, y: number, a: Point, b: Point): number {
  let [px, py] = a;
  let dx = b[0] - px;
  let dy = b[1] - py;
  if (dx !== 0 || dy !== 0) {
    const t = Math.max(0, Math.min(1, ((x - px) * dx + (y - py) * dy) / (dx * dx + dy * dy)));
    px += dx * t;
    py += dy * t;
  }
  dx = x - px;
  dy = y - py;
  return Math.hypot(dx, dy);
}

function polygonDistance(x: number, y: number, polygon: Point[][]): number {
  let inside = false;
  let min = Number.POSITIVE_INFINITY;
  for (const ring of polygon) {
    if (insideRing(x, y, ring)) inside = !inside;
    for (let i = 0; i < ring.length; i++) {
      min = Math.min(
        min,
        segmentDistance(x, y, ring[i] as Point, ring[(i + 1) % ring.length] as Point),
      );
    }
  }
  return inside ? min : -min;
}

function poleOfInaccessibility(polygon: Point[][], precision: number): Point {
  const outer = polygon[0] as Point[];
  const xs = outer.map((p) => p[0]);
  const ys = outer.map((p) => p[1]);
  const x0 = Math.min(...xs);
  const y0 = Math.min(...ys);
  const size = Math.min(Math.max(...xs) - x0, Math.max(...ys) - y0);
  const cell = (x: number, y: number, h: number) => {
    const d = polygonDistance(x, y, polygon);
    return { x, y, h, d, max: d + h * Math.SQRT2 };
  };
  let best = cell(outer[0]?.[0] ?? 0, outer[0]?.[1] ?? 0, 0);
  if (size <= 0) return [best.x, best.y];
  const queue: ReturnType<typeof cell>[] = [];
  const h = size / 2;
  for (let x = x0; x < Math.max(...xs); x += size) {
    for (let y = y0; y < Math.max(...ys); y += size) queue.push(cell(x + h, y + h, h));
  }
  while (queue.length > 0) {
    let top = 0;
    for (let i = 1; i < queue.length; i++)
      if ((queue[i]?.max ?? 0) > (queue[top]?.max ?? 0)) top = i;
    const c = queue.splice(top, 1)[0] as ReturnType<typeof cell>;
    if (c.d > best.d) best = c;
    if (c.max - best.d <= precision) continue;
    const q = c.h / 2;
    queue.push(cell(c.x - q, c.y - q, q), cell(c.x + q, c.y - q, q));
    queue.push(cell(c.x - q, c.y + q, q), cell(c.x + q, c.y + q, q));
  }
  return [best.x, best.y];
}

const tenths = (n: number) => {
  const s = (Math.abs(n) / 10).toString();
  return (n < 0 ? "-" : "") + (s.startsWith("0.") ? s.slice(1) : s);
};

function numbers(values: number[]): string {
  let out = "";
  for (const v of values) {
    const s = tenths(v);
    out += out === "" || s.startsWith("-") ? s : ` ${s}`;
  }
  return out;
}

function pathData(rings: Point[][]): string {
  let out = "";
  let start: Point | undefined;
  for (const ring of rings) {
    const first = ring[0] as Point;
    out +=
      start === undefined
        ? `M${numbers(first)}`
        : `m${numbers([first[0] - start[0], first[1] - start[1]])}`;
    const deltas: number[] = [];
    for (let i = 1; i < ring.length; i++) {
      const p = ring[i] as Point;
      const q = ring[i - 1] as Point;
      deltas.push(p[0] - q[0], p[1] - q[1]);
    }
    out += `l${numbers(deltas)}z`;
    start = first;
  }
  return out;
}

interface Built {
  region: GeoRegion;
  rings: Point[][];
  largest: Point[][];
}

function build(inputs: Input[], tolerance: number, minArea: number): Built[] {
  const rings: Ring[] = inputs.flatMap((input) =>
    projectRings(input.shape, input.projection).map((points) => ({ region: input.id, points })),
  );
  const simplified = simplify(rings, tolerance * 100);
  return inputs.map((input) => {
    const own = simplified
      .filter((r) => r.region === input.id && r.points.length >= 3)
      .map((r) => ({ points: r.points, area: signedArea(r.points) }))
      .filter((r) => r.area !== 0);
    const largest = own.reduce((a, b) => (Math.abs(b.area) > Math.abs(a.area) ? b : a));
    const sign = Math.sign(largest.area);
    const kept = own.filter((r) => r === largest || Math.abs(r.area) >= minArea * 100);
    const outers = kept.filter((r) => Math.sign(r.area) === sign);
    const holes = kept.filter((r) => Math.sign(r.area) !== sign);
    const holesOf = (outer: (typeof kept)[number]) =>
      holes.filter((h) => {
        const [x, y] = h.points[0] as Point;
        const containing = outers
          .filter((o) => insideRing(x, y, o.points))
          .sort((a, b) => Math.abs(a.area) - Math.abs(b.area))[0];
        return containing === outer;
      });
    const polygon = [largest.points, ...holesOf(largest).map((h) => h.points)];
    const inside = (p: Point) => polygonDistance(p[0], p[1], polygon) > 0;
    let label = poleOfInaccessibility(polygon, 2).map((v) => Math.round(v)) as Point;
    if (!inside(label))
      label = poleOfInaccessibility(polygon, 0.05).map((v) => Math.round(v * 10) / 10) as Point;
    if (!inside(label)) {
      throw new Error(`${input.id}: label point falls outside the shape`);
    }
    const area = kept.reduce((sum, r) => sum + r.area * sign, 0) / 100;
    const ordered = [...outers.flatMap((o) => [o, ...holesOf(o)])];
    const region: GeoRegion = {
      id: input.id,
      name: input.name,
      d: pathData(ordered.map((r) => r.points)),
      label: [Math.round(label[0] * 10) / 100, Math.round(label[1] * 10) / 100],
      area: area < 0.1 ? Math.round(area * 100) / 100 : Math.round(area * 10) / 10,
    };
    if (input.inset) region.inset = input.inset;
    return { region, rings: ordered.map((r) => r.points), largest: polygon };
  });
}

function bounds(points: Point[]): [number, number, number, number] {
  const xs = points.map((p) => p[0] / 10);
  const ys = points.map((p) => p[1] / 10);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

const W = 975;
const US_H = 610;
const MARGIN = 10;
const MAP_RIGHT = 868;
const INSET_PAD = 6;
const INSET_GAP = 10;
const LEADER_GAP = 21;
const SMALL_STATES = ["VT", "NH", "MA", "RI", "CT", "NJ", "DE", "MD", "DC"];

interface UsFrame {
  lower48: GeoProjection;
  insetProjections: Record<GeoInset["id"], GeoProjection>;
  insets: GeoInset[];
}

function usFrame(mainland: Shape[], shape: (usps: string) => Shape): UsFrame {
  const lower48 = geoConicEqualArea()
    .parallels([29.5, 45.5])
    .rotate([96, 0])
    .center([-0.6, 38.7])
    .precision(0)
    .fitExtent(
      [
        [MARGIN, MARGIN],
        [MAP_RIGHT, US_H - MARGIN],
      ],
      { type: "FeatureCollection", features: mainland },
    );
  const scale = lower48.scale();
  const insetProjections: Record<GeoInset["id"], GeoProjection> = {
    AK: geoConicEqualArea()
      .rotate([154, 0])
      .center([-2, 58.5])
      .parallels([55, 65])
      .scale(scale * 0.3),
    HI: geoConicEqualArea().rotate([157, 0]).center([-3, 19.9]).parallels([8, 18]).scale(scale),
    PR: geoConicEqualArea()
      .rotate([66, 0])
      .center([0, 18])
      .parallels([8, 18])
      .scale(scale * 1.25),
  };
  const insets: GeoInset[] = [];
  let left = MARGIN;
  for (const id of ["AK", "HI", "PR"] as const) {
    const projection = insetProjections[id].precision(0).translate([0, 0]);
    const [[x0, y0], [x1, y1]] = geoPath(projection).bounds(shape(id));
    const width = Math.ceil(x1 - x0 + 2 * INSET_PAD);
    const height = Math.ceil(y1 - y0 + 2 * INSET_PAD);
    const top = US_H - MARGIN - height;
    projection.translate([left + INSET_PAD - x0, top + INSET_PAD - y0]);
    insets.push({ id, x: left, y: top, width, height });
    left += width + INSET_GAP;
  }
  return { lower48, insetProjections, insets };
}

function checkInsets(
  built: Built[],
  insets: GeoInset[],
  owner: (b: Built) => GeoInset["id"] | undefined,
): void {
  const mainPoints = built.filter((b) => owner(b) === undefined).flatMap((b) => b.rings.flat());
  for (const inset of insets) {
    const clash = mainPoints.find(
      ([x, y]) =>
        x / 10 >= inset.x - 2 &&
        x / 10 <= inset.x + inset.width + 2 &&
        y / 10 >= inset.y - 2 &&
        y / 10 <= inset.y + inset.height + 2,
    );
    if (clash)
      throw new Error(
        `inset ${inset.id} overlaps the main map at ${clash[0] / 10},${clash[1] / 10}`,
      );
    const inside = built.filter((b) => owner(b) === inset.id).flatMap((b) => b.rings.flat());
    const [bx0, by0, bx1, by1] = bounds(inside);
    if (
      bx0 < inset.x ||
      by0 < inset.y ||
      bx1 > inset.x + inset.width ||
      by1 > inset.y + inset.height
    ) {
      throw new Error(`inset ${inset.id} does not enclose its regions`);
    }
  }
}

function usGeography(topology: unknown): { geography: Geography; frame: UsFrame } {
  const topo = topology as Parameters<typeof feature>[0] & {
    objects: Record<string, Parameters<typeof feature>[1]>;
  };
  const states = topo.objects.states;
  if (states === undefined) throw new Error("us-atlas: no states object");
  const collection = feature(topo, states) as unknown as { features: (Shape & { id?: string })[] };
  const byFips = new Map(US_STATE_ENTRIES.map((s) => [s.fips, s]));
  const found = new Set(collection.features.map((f) => String(f.id)));
  const missing = US_STATE_ENTRIES.filter((s) => !found.has(s.fips)).map((s) => s.usps);
  const unknown = [...found].filter((f) => !byFips.has(f));
  if (missing.length > 0 || unknown.length > 0) {
    throw new Error(`us-atlas: missing ${missing.join(",")}, unknown FIPS ${unknown.join(",")}`);
  }
  const shape = (usps: string) => {
    const fips = US_STATE_ENTRIES.find((s) => s.usps === usps)?.fips;
    return collection.features.find((f) => String(f.id) === fips) as Shape;
  };
  const drawn = US_STATE_ENTRIES.filter((s) => !US_NOT_DRAWN.includes(s.usps));
  const insetIds = new Set(["AK", "HI", "PR"]);
  const mainland = drawn.filter((s) => !insetIds.has(s.usps)).map((s) => shape(s.usps));
  const frame = usFrame(mainland, shape);
  const { lower48, insetProjections, insets } = frame;

  const inputs: Input[] = drawn.map((s) => {
    const inset = insetIds.has(s.usps) ? (s.usps as GeoInset["id"]) : undefined;
    const input: Input = {
      id: s.usps,
      name: s.name,
      shape: shape(s.usps),
      projection: inset ? insetProjections[inset] : lower48,
    };
    if (inset) input.inset = inset;
    return input;
  });
  const built = build(inputs, 0.6, 1.5);
  checkInsets(built, insets, (b) => b.region.inset);

  const mainPoints = built
    .filter((b) => b.region.inset === undefined)
    .flatMap((b) => b.rings.flat());
  const right = Math.max(...mainPoints.map((p) => p[0] / 10));
  const column = Math.ceil(right + 14);
  if (W - column < 60) throw new Error(`leader column at x=${column} leaves too little room`);
  const small = SMALL_STATES.map(
    (id) => built.find((b) => b.region.id === id)?.region as GeoRegion,
  ).sort((a, b) => a.label[1] - b.label[1]);
  const ys = small.map((r) => r.label[1]);
  for (let i = 1; i < ys.length; i++)
    ys[i] = Math.max(ys[i] as number, (ys[i - 1] as number) + LEADER_GAP);
  const mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length;
  const shift = mean(small.map((r) => r.label[1])) - mean(ys);
  small.forEach((r, i) => {
    r.leader = { x: column, y: Math.round((ys[i] as number) + shift) };
  });

  const geography: Geography = {
    id: "us-states",
    version: "us-atlas@3.0.1+hm1",
    source:
      "U.S. Census Bureau cartographic boundary files (public domain), via us-atlas 3.0.1 states-10m",
    projection: "Albers USA composite (Alaska, Hawaii, Puerto Rico insets)",
    width: W,
    height: US_H,
    regions: built.map((b) => b.region).sort((a, b) => (a.id < b.id ? -1 : 1)),
    insets,
    notDrawn: US_STATE_ENTRIES.filter((s) => US_NOT_DRAWN.includes(s.usps))
      .map((s) => ({ id: s.usps, name: s.name }))
      .sort((a, b) => (a.id < b.id ? -1 : 1)),
  };
  return { geography, frame };
}

interface County {
  fips: string;
  name: string;
  full: string;
  usps: string;
}

function bordersBetweenGroups(built: Built[], group: (id: string) => string): string {
  const edges = new Map<string, { a: Point; b: Point; groups: Set<string> }>();
  for (const b of built) {
    for (const ring of b.rings) {
      ring.forEach((p, i) => {
        const q = ring[(i + 1) % ring.length] as Point;
        const [a, c] = key(p) < key(q) ? [p, q] : [q, p];
        const k = `${key(a)} ${key(c)}`;
        const edge = edges.get(k) ?? { a, b: c, groups: new Set<string>() };
        edge.groups.add(group(b.region.id));
        edges.set(k, edge);
      });
    }
  }
  const next = new Map<string, Point[]>();
  const link = (p: Point, q: Point) => {
    const list = next.get(key(p)) ?? [];
    list.push(q);
    next.set(key(p), list);
  };
  const kept = [...edges.values()].filter((e) => e.groups.size > 1);
  for (const e of kept) {
    link(e.a, e.b);
    link(e.b, e.a);
  }
  const used = new Set<string>();
  const edgeKey = (p: Point, q: Point) =>
    key(p) < key(q) ? `${key(p)} ${key(q)}` : `${key(q)} ${key(p)}`;
  const walk = (start: Point, first: Point): Point[] => {
    const line = [start];
    let from = start;
    let to: Point | undefined = first;
    while (to !== undefined) {
      used.add(edgeKey(from, to));
      line.push(to);
      const here: Point = to;
      to = (next.get(key(here)) ?? []).find((q) => !used.has(edgeKey(here, q)));
      from = here;
    }
    return line;
  };
  const lines: Point[][] = [];
  const ends = [...next].filter(([, list]) => list.length !== 2).map(([k]) => k);
  for (const k of [...ends.sort(), ...[...next.keys()].sort()]) {
    for (const q of next.get(k) ?? []) {
      const p = k.split(",").map(Number) as Point;
      if (!used.has(edgeKey(p, q))) lines.push(walk(p, q));
    }
  }
  let out = "";
  let start: Point | undefined;
  for (const line of lines) {
    const first = line[0] as Point;
    out +=
      start === undefined
        ? `M${numbers(first)}`
        : `m${numbers([first[0] - start[0], first[1] - start[1]])}`;
    const deltas: number[] = [];
    for (let i = 1; i < line.length; i++) {
      const p = line[i] as Point;
      const q = line[i - 1] as Point;
      deltas.push(p[0] - q[0], p[1] - q[1]);
    }
    out += `l${numbers(deltas)}`;
    start = line[line.length - 1];
  }
  return out;
}

const JULY_2024 = "6";

function populations(csv: Uint8Array, state?: string): Map<string, number> {
  const [header = "", ...lines] = Buffer.from(csv).toString("latin1").trim().split(/\r?\n/);
  const column = Object.fromEntries(header.split(",").map((name, i) => [name, i]));
  const out = new Map<string, number>();
  for (const line of lines) {
    const cells = line.split(",");
    const at = (name: string) => cells[column[name] as number] ?? "";
    if (at("SUMLEV") !== "050" || at("YEAR") !== JULY_2024) continue;
    out.set(`${state ?? at("STATE")}${at("COUNTY")}`, Number(at("POPESTIMATE")));
  }
  return out;
}

function countiesGeography(
  zip: Uint8Array,
  frame: UsFrame,
  population: Map<string, number>,
): Geography {
  const files = unzip(zip);
  const shp = files.get("cb_2024_us_county_20m.shp");
  const dbf = files.get("cb_2024_us_county_20m.dbf");
  if (shp === undefined || dbf === undefined)
    throw new Error("counties: no .shp or .dbf in the zip");
  const shapes = shapefilePolygons(shp);
  const records = dbfRecords(dbf);
  if (shapes.length !== records.length) throw new Error("counties: .shp and .dbf disagree");
  const states = new Set(
    US_STATE_ENTRIES.filter((s) => !US_NOT_DRAWN.includes(s.usps)).map((s) => s.usps),
  );
  const counties: County[] = records.map((r) => ({
    fips: String(r.GEOID),
    name: String(r.NAME),
    full: String(r.NAMELSAD),
    usps: String(r.STUSPS),
  }));
  const unknown = counties.filter(
    (c) => !states.has(c.usps) || !/^[0-9]{5}$/.test(c.fips) || countyShortName(c.full) !== c.name,
  );
  if (unknown.length > 0)
    throw new Error(`counties: unexpected ${unknown.map((c) => c.fips).join(",")}`);
  const retired = new Set(US_RETIRED_COUNTIES.map((c) => c.fips));
  const clash = counties.filter((c) => retired.has(c.fips));
  if (clash.length > 0)
    throw new Error(`counties: ${clash.map((c) => c.fips).join(",")} are listed as retired`);
  const inputs: Input[] = counties.map((c, i) => {
    const inset = c.usps === "AK" || c.usps === "HI" || c.usps === "PR" ? c.usps : undefined;
    const input: Input = {
      id: c.fips,
      name: `${c.full}, ${c.usps}`,
      shape: multiPolygon(shapes[i] as Position[][]),
      projection: inset ? frame.insetProjections[inset] : frame.lower48,
    };
    if (inset) input.inset = inset;
    return input;
  });
  const unpopulated = counties.filter((c) => !Number.isInteger(population.get(c.fips)));
  if (unpopulated.length > 0 || population.size !== counties.length)
    throw new Error(
      `counties: ${population.size} population estimates for ${counties.length} counties, none for ${unpopulated.map((c) => c.fips).join(",")}`,
    );
  const built = build(inputs, 0.3, 0.4);
  for (const b of built) b.region.population = population.get(b.region.id) as number;
  checkInsets(built, frame.insets, (b) => b.region.inset);
  const stateOf = new Map(counties.map((c) => [c.fips, c.usps]));
  return {
    id: "us-counties",
    version: "census-cb-2024-20m+hm1",
    source:
      "U.S. Census Bureau 2024 cartographic boundary file, counties 1:20,000,000, and Vintage 2024 county population estimates for July 1, 2024 (public domain)",
    projection: "Albers USA composite (Alaska, Hawaii, Puerto Rico insets)",
    width: W,
    height: US_H,
    regions: built.map((b) => b.region).sort((a, b) => (a.id < b.id ? -1 : 1)),
    insets: frame.insets,
    notDrawn: [...US_RETIRED_COUNTIES]
      .map((c) => ({ id: c.fips, name: c.name }))
      .sort((a, b) => (a.id < b.id ? -1 : 1)),
    outlines: bordersBetweenGroups(built, (id) => stateOf.get(id) ?? id),
  };
}

const NAME_OVERRIDES: Record<string, string> = {
  BRN: "Brunei",
  CPV: "Cabo Verde",
  CZE: "Czechia",
  FLK: "Falkland Islands",
  FRO: "Faroe Islands",
  FSM: "Micronesia",
  HMD: "Heard Island and McDonald Islands",
  KOR: "South Korea",
  LAO: "Laos",
  PRK: "North Korea",
  RUS: "Russia",
  SGS: "South Georgia and the South Sandwich Islands",
  SWZ: "Eswatini",
  WLF: "Wallis and Futuna",
};

const NE_NAME_FIELDS = [
  "NAME",
  "NAME_LONG",
  "ADMIN",
  "FORMAL_EN",
  "NAME_SORT",
  "BRK_NAME",
  "NAME_ALT",
  "NAME_EN",
];

const ISO_NOT_IN_NATURAL_EARTH: Country[] = [
  {
    id: "BES",
    name: "Bonaire, Sint Eustatius and Saba",
    drawn: false,
    iso2: "BQ",
    numeric: "535",
    names: ["Caribbean Netherlands"],
  },
  { id: "BVT", name: "Bouvet Island", drawn: false, iso2: "BV", numeric: "074", names: [] },
  {
    id: "CCK",
    name: "Cocos (Keeling) Islands",
    drawn: false,
    iso2: "CC",
    numeric: "166",
    names: [],
  },
  { id: "CXR", name: "Christmas Island", drawn: false, iso2: "CX", numeric: "162", names: [] },
  { id: "GLP", name: "Guadeloupe", drawn: false, iso2: "GP", numeric: "312", names: [] },
  { id: "GUF", name: "French Guiana", drawn: false, iso2: "GF", numeric: "254", names: [] },
  { id: "MTQ", name: "Martinique", drawn: false, iso2: "MQ", numeric: "474", names: [] },
  { id: "MYT", name: "Mayotte", drawn: false, iso2: "YT", numeric: "175", names: [] },
  { id: "REU", name: "Réunion", drawn: false, iso2: "RE", numeric: "638", names: [] },
  {
    id: "SJM",
    name: "Svalbard and Jan Mayen",
    drawn: false,
    iso2: "SJ",
    numeric: "744",
    names: [],
  },
  { id: "TKL", name: "Tokelau", drawn: false, iso2: "TK", numeric: "772", names: [] },
];

interface Country {
  id: string;
  name: string;
  drawn: boolean;
  iso2?: string;
  numeric?: string;
  names: string[];
}

const code = (p: Props, field: string) => {
  for (const f of [field, `${field}_EH`]) {
    const v = p[f];
    if (v !== null && v !== undefined && String(v) !== "-99") return String(v);
  }
  return undefined;
};
const countryId = (p: Props) => code(p, "ISO_A3") ?? String(p.ADM0_A3);

function country(p: Props, drawn: boolean): Country {
  const id = countryId(p);
  const name = NAME_OVERRIDES[id] ?? String(p.NAME_LONG);
  const names = [
    ...new Set(
      NE_NAME_FIELDS.map((f) => p[f]).filter((v): v is string => typeof v === "string" && v !== ""),
    ),
  ].filter((n) => n !== name);
  const c: Country = { id, name, drawn, names };
  const iso2 = code(p, "ISO_A2");
  const numeric = code(p, "ISO_N3");
  if (iso2) c.iso2 = iso2;
  if (numeric) c.numeric = numeric;
  return c;
}

interface NaturalEarth {
  features: (Shape & { properties: Props })[];
}

function worldGeography(
  ne110: NaturalEarth,
  ne10: NaturalEarth,
): { geography: Geography; countries: Country[] } {
  const drawnFeatures = ne110.features.filter((f) => countryId(f.properties) !== "ATA");
  const projection = geoEqualEarth().precision(0);
  projection.fitWidth(W - 2 * MARGIN, { type: "FeatureCollection", features: drawnFeatures });
  const [[x0, y0], [, y1]] = geoPath(projection).bounds({
    type: "FeatureCollection",
    features: drawnFeatures,
  });
  const [tx, ty] = projection.translate();
  projection.translate([tx + MARGIN - x0, ty + MARGIN - y0]);
  const height = Math.ceil(y1 - y0 + 2 * MARGIN);
  const inputs: Input[] = drawnFeatures.map((f) => {
    const c = country(f.properties, true);
    return { id: c.id, name: c.name, shape: f, projection };
  });
  const built = build(inputs, 0.5, 1);
  const countries = ne110.features.map((f) =>
    country(f.properties, countryId(f.properties) !== "ATA"),
  );
  const seen = new Set(countries.map((c) => c.id));
  for (const f of ne10.features) {
    const id = countryId(f.properties);
    if (seen.has(id) || code(f.properties, "ISO_A2") === undefined) continue;
    seen.add(id);
    countries.push(country(f.properties, false));
  }
  for (const c of ISO_NOT_IN_NATURAL_EARTH) {
    if (seen.has(c.id))
      throw new Error(`${c.id} is in Natural Earth now; drop it from the extra ISO list`);
    countries.push(c);
  }
  countries.sort((a, b) => (a.id < b.id ? -1 : 1));
  return {
    countries,
    geography: {
      id: "world-countries",
      version: "natural-earth@5.1.2+hm1",
      source: "Natural Earth 1:110m admin 0 countries 5.1.2 (public domain)",
      projection: "Equal Earth",
      width: W,
      height,
      regions: built.map((b) => b.region).sort((a, b) => (a.id < b.id ? -1 : 1)),
      insets: [],
      notDrawn: countries.filter((c) => !c.drawn).map((c) => ({ id: c.id, name: c.name })),
    },
  };
}

const HEADER = (from: string) => [
  `// Generated by scripts/build-boundaries.ts from ${from}.`,
  "// Do not edit; run pnpm gen:boundaries.",
  "",
];

function geographyModule(name: string, from: string, g: Geography): string {
  const region = (r: GeoRegion) => {
    const fields = [
      `id: ${JSON.stringify(r.id)}`,
      `name: ${JSON.stringify(r.name)}`,
      ...(r.inset ? [`inset: ${JSON.stringify(r.inset)}`] : []),
      ...(r.population === undefined ? [] : [`population: ${r.population}`]),
      `area: ${r.area}`,
      `label: [${r.label[0]}, ${r.label[1]}]`,
      ...(r.leader ? [`leader: { x: ${r.leader.x}, y: ${r.leader.y} }`] : []),
      `d: ${JSON.stringify(r.d)}`,
    ];
    return `    { ${fields.join(", ")} },`;
  };
  if (g.regions.length > TS_ARRAY_LIMIT) {
    const chunks = Array.from({ length: Math.ceil(g.regions.length / TS_ARRAY_LIMIT) }, (_, i) =>
      g.regions.slice(i * TS_ARRAY_LIMIT, (i + 1) * TS_ARRAY_LIMIT),
    );
    return [
      ...HEADER(from),
      'import type { Geography, GeoRegion } from "./types.js";',
      "",
      ...chunks.flatMap((chunk, i) => [
        `const REGIONS_${i}: GeoRegion[] = [`,
        ...chunk.map(region),
        "];",
        "",
      ]),
      `export const ${name}: Geography = {`,
      ...geographyFields(g),
      `  regions: [${chunks.map((_, i) => `...REGIONS_${i}`).join(", ")}],`,
      "};",
      "",
    ].join("\n");
  }
  return [
    ...HEADER(from),
    'import type { Geography } from "./types.js";',
    "",
    `export const ${name}: Geography = {`,
    ...geographyFields(g),
    "  regions: [",
    ...g.regions.map(region),
    "  ],",
    "};",
    "",
  ].join("\n");
}

/** TypeScript gives up on one array literal of a few thousand region objects (TS2590). */
const TS_ARRAY_LIMIT = 1000;

function geographyFields(g: Geography): string[] {
  return [
    `  id: ${JSON.stringify(g.id)},`,
    `  version: ${JSON.stringify(g.version)},`,
    `  source: ${JSON.stringify(g.source)},`,
    `  projection: ${JSON.stringify(g.projection)},`,
    `  width: ${g.width},`,
    `  height: ${g.height},`,
    `  insets: ${JSON.stringify(g.insets)},`,
    `  notDrawn: [${g.notDrawn.map((n) => JSON.stringify(n)).join(", ")}],`,
    ...(g.outlines === undefined ? [] : [`  outlines: ${JSON.stringify(g.outlines)},`]),
  ];
}

function codesModule(countries: Country[]): string {
  return [
    ...HEADER("Natural Earth 5.1.2 admin 0 countries (1:110m and 1:10m attributes, public domain)"),
    "export interface WorldCountryEntry {",
    "  id: string;",
    "  name: string;",
    "  drawn: boolean;",
    "  iso2?: string;",
    "  numeric?: string;",
    "  names: readonly string[];",
    "}",
    "",
    "export const WORLD_COUNTRY_ENTRIES: readonly WorldCountryEntry[] = [",
    ...countries.map((c) => `  ${JSON.stringify(c)},`),
    "];",
    "",
  ].join("\n");
}

function write(file: string, text: string): void {
  writeFileSync(new URL(file, OUT), text);
  const raw = Buffer.byteLength(text);
  const gz = gzipSync(text, { level: 9 }).length;
  console.log(`${file}: ${(raw / 1024).toFixed(1)} KB, ${(gz / 1024).toFixed(1)} KB gzipped`);
  const budget = file === "us-counties.ts" ? COUNTY_BUDGET : BUDGET;
  if (file !== "world-codes.ts" && gz > budget)
    throw new Error(`${file} is over the ${budget / 1024} KB gzip budget`);
}

const [usTopology, countyZip, countyPopulation, municipioPopulation, ne110, ne10] =
  await Promise.all([
    load(SOURCES.usAtlas),
    loadBytes(SOURCES.counties),
    loadBytes(SOURCES.countyPopulation),
    loadBytes(SOURCES.municipioPopulation),
    load(SOURCES.ne110) as Promise<NaturalEarth>,
    load(SOURCES.ne10) as Promise<NaturalEarth>,
  ]);
const us = usGeography(usTopology);
const counties = countiesGeography(
  countyZip,
  us.frame,
  new Map([...populations(countyPopulation), ...populations(municipioPopulation, "72")]),
);
const world = worldGeography(ne110, ne10);
write(
  "us-states.ts",
  geographyModule(
    "US_STATES",
    "us-atlas 3.0.1 states-10m (U.S. Census Bureau, public domain)",
    us.geography,
  ),
);
write(
  "us-counties.ts",
  geographyModule(
    "US_COUNTIES",
    "the U.S. Census Bureau 2024 cartographic boundary file of counties, 1:20m (public domain)",
    counties,
  ),
);
write(
  "world-countries.ts",
  geographyModule(
    "WORLD_COUNTRIES",
    "Natural Earth 5.1.2 1:110m admin 0 countries (public domain)",
    world.geography,
  ),
);
write("world-codes.ts", codesModule(world.countries));
