// Generates the boundary modules in packages/render/src/geo and src/geo/world-codes.ts from pinned public-domain boundary files:
// U.S. Census Bureau cartographic boundaries (states via us-atlas, counties from the Census
// Bureau's own file), and Natural Earth admin 0 countries. Downloads are cached in HATCHMARK_GEO_CACHE (default: a
// directory under the system temp dir) and checked against their SHA-256. Run: pnpm gen:boundaries
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync, inflateRawSync } from "node:zlib";
import type * as UsAliases from "@hatchmark/render/geo/aliases-us.js";
import type { Geography, GeoInset, GeoRegion } from "@hatchmark/render/geo/types.js";
import {
  type ExtendedFeature,
  type GeoProjection,
  geoAzimuthalEqualArea,
  geoCentroid,
  geoConicEqualArea,
  geoEqualEarth,
  geoPath,
  geoTransverseMercator,
} from "d3-geo";
import { feature } from "topojson-client";
import type * as Admin1Aliases from "../src/geo/aliases-admin1.js";
import type { Admin1GeoId } from "../src/geo/aliases-admin1.js";

const { countyShortName, US_NOT_DRAWN, US_RETIRED_COUNTIES, US_STATE_ENTRIES }: typeof UsAliases =
  await import(new URL("../../render/src/geo/aliases-us.ts", import.meta.url).href);
const { ADMIN1 }: typeof Admin1Aliases = await import(
  new URL("../src/geo/aliases-admin1.ts", import.meta.url).href
);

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
  ne10Admin1: {
    file: "natural-earth-5.1.2-ne_10m_admin_1_states_provinces.geojson",
    url: `${NE_BASE}/ne_10m_admin_1_states_provinces.geojson`,
    sha256: "22d0e3ad85eb3e27f17cabf8ba2d50e554fbc27a87796ff891d958185da62fb5",
  },
};

const CACHE = process.env.HATCHMARK_GEO_CACHE ?? join(tmpdir(), "hatchmark-geo-cache");
const ENGINE_GEO = new URL("../src/geo/", import.meta.url);
const RENDER_GEO = new URL("../../render/src/geo/", import.meta.url);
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
const LEADER_COLUMN = 60;
const LEADER_OFFSET = 14;

const LEADER_START = 6;
const LEADER_LABEL = { width: 56, height: 18, clear: 3, scale: 0.42 };

function nearLeaders(built: Built[], ids: string[], width: number, height: number) {
  const rings = built
    .filter((b) => b.region.inset === undefined)
    .flatMap((b) => b.rings)
    .map((ring) => {
      const xs = ring.map((p) => p[0] / 10);
      const ys = ring.map((p) => p[1] / 10);
      return {
        ring,
        x0: Math.min(...xs),
        x1: Math.max(...xs),
        y0: Math.min(...ys),
        y1: Math.max(...ys),
      };
    });
  const land = (x: number, y: number) => {
    let inside = false;
    for (const r of rings) {
      if (x < r.x0 || x > r.x1 || y < r.y0 || y > r.y1) continue;
      const pts = r.ring;
      for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        const [xi, yi] = [(pts[i] as Point)[0] / 10, (pts[i] as Point)[1] / 10];
        const [xj, yj] = [(pts[j] as Point)[0] / 10, (pts[j] as Point)[1] / 10];
        if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
      }
    }
    return inside;
  };
  const taken: [number, number, number, number][] = [];
  const lw = LEADER_LABEL.width / LEADER_LABEL.scale;
  const lh = LEADER_LABEL.height / LEADER_LABEL.scale;
  const clear = LEADER_LABEL.clear / LEADER_LABEL.scale;
  for (const id of ids) {
    const region = built.find((b) => b.region.id === id)?.region as GeoRegion;
    const [cx, cy] = region.label;
    const overSea = (x: number, y: number) => {
      const steps = Math.ceil(Math.hypot(x - cx, y - cy) / 2);
      for (let i = 0; i <= steps; i++) {
        const px = cx + ((x - cx) * i) / steps;
        const py = cy + ((y - cy) * i) / steps;
        if (Math.hypot(px - cx, py - cy) <= LEADER_START) continue;
        for (const [ox, oy] of [
          [0, 0],
          [clear, 0],
          [-clear, 0],
          [0, clear],
          [0, -clear],
        ] as const)
          if (land(px + ox, py + oy)) return false;
      }
      return true;
    };
    let best: { x: number; y: number; left: boolean } | undefined;
    for (const sea of [true, false])
      for (let d = 20; d <= 500 && best === undefined; d += 4)
        for (let k = 0; k < 16 && best === undefined; k++) {
          const a = (k * Math.PI) / 8;
          const x = Math.round(cx + d * Math.cos(a));
          const y = Math.round(cy + d * Math.sin(a));
          const left = x < cx;
          const bx0 = (left ? x - lw : x) - clear;
          const bx1 = (left ? x : x + lw) + clear;
          const by0 = y - lh / 2 - clear;
          const by1 = y + lh / 2 + clear;
          if (bx0 < 0 || by0 < 0 || bx1 > width || by1 > height) continue;
          if (sea && !overSea(x, y)) continue;
          if (taken.some(([a0, b0, a1, b1]) => bx0 < a1 && bx1 > a0 && by0 < b1 && by1 > b0))
            continue;
          let free = true;
          for (let px = bx0; px <= bx1 && free; px += 4)
            for (let py = by0; py <= by1 && free; py += 4) if (land(px, py)) free = false;
          if (free) {
            best = { x, y, left };
            taken.push([bx0, by0, bx1, by1]);
          }
        }
    if (best === undefined) throw new Error(`no free spot for the leader label of ${id}`);
    region.leader = { x: best.x, y: best.y };
    if (best.left) region.leader.side = "left";
  }
}

function placeLeaders(built: Built[], ids: string[], side: "left" | "right"): number {
  const main = built.filter((b) => b.region.inset === undefined).flatMap((b) => b.rings.flat());
  const xs = main.map((p) => p[0] / 10);
  const column =
    side === "right"
      ? Math.ceil(Math.max(...xs) + LEADER_OFFSET)
      : Math.floor(Math.min(...xs) - LEADER_OFFSET);
  const small = ids
    .map((id) => built.find((b) => b.region.id === id)?.region as GeoRegion)
    .sort((a, b) => a.label[1] - b.label[1]);
  const ys = small.map((r) => r.label[1]);
  for (let i = 1; i < ys.length; i++)
    ys[i] = Math.max(ys[i] as number, (ys[i - 1] as number) + LEADER_GAP);
  const mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length;
  const shift = mean(small.map((r) => r.label[1])) - mean(ys);
  small.forEach((r, i) => {
    r.leader = { x: column, y: Math.round((ys[i] as number) + shift) };
    if (side === "left") r.leader.side = "left";
  });
  return column;
}
const SMALL_STATES = ["VT", "NH", "MA", "RI", "CT", "NJ", "DE", "MD", "DC"];

type UsInset = "AK" | "HI" | "PR";

interface UsFrame {
  lower48: GeoProjection;
  insetProjections: Record<UsInset, GeoProjection>;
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
  const insetProjections: Record<UsInset, GeoProjection> = {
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
    const inset = insetIds.has(s.usps) ? (s.usps as UsInset) : undefined;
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

  const column = placeLeaders(built, SMALL_STATES, "right");
  if (W - column < LEADER_COLUMN)
    throw new Error(`leader column at x=${column} leaves too little room`);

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

const ISO_NOT_IN_NATURAL_EARTH_AT: Record<string, [lon: number, lat: number]> = {
  BES: [-68.27, 12.15],
  BVT: [3.36, -54.42],
  CCK: [96.83, -12.19],
  CXR: [105.68, -10.45],
  GLP: [-61.55, 16.25],
  MTQ: [-61.02, 14.64],
  MYT: [45.15, -12.83],
  REU: [55.53, -21.12],
  TKL: [-171.85, -9.2],
};

/**
 * ISO territories Natural Earth's 1:110m file draws inside another country's multipolygon: the
 * polygons whose first point falls in the box (west, south, east, north) are split out and drawn as
 * the territory's own shape.
 */
const SPLIT_FROM_PARENT: Record<string, { parent: string; box: [number, number, number, number] }> =
  {
    GUF: { parent: "FRA", box: [-55, 1, -51, 6.5] },
    SJM: { parent: "NOR", box: [5, 76, 35, 82] },
  };

interface Country {
  id: string;
  name: string;
  drawn: boolean;
  iso2?: string;
  numeric?: string;
  names: string[];
  dot?: true;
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
  const inputs: Input[] = drawnFeatures.flatMap((f) => {
    const c = country(f.properties, true);
    const splits = Object.entries(SPLIT_FROM_PARENT).filter(([, s]) => s.parent === c.id);
    if (splits.length === 0) return [{ id: c.id, name: c.name, shape: f, projection }];
    if (f.geometry?.type !== "MultiPolygon") throw new Error(`${c.id} is no longer a multipolygon`);
    let rest = f.geometry.coordinates;
    const parts = splits.map(
      ([
        id,
        {
          box: [w, s, e, n],
        },
      ]) => {
        const inBox = (polygon: number[][][]) => {
          const [lon = Number.NaN, lat = Number.NaN] = polygon[0]?.[0] ?? [];
          return lon >= w && lon <= e && lat >= s && lat <= n;
        };
        const own = rest.filter(inBox);
        if (own.length === 0) throw new Error(`no polygon of ${c.id} in the box of ${id}`);
        rest = rest.filter((p) => !inBox(p));
        const territory = ISO_NOT_IN_NATURAL_EARTH.find((t) => t.id === id);
        if (territory === undefined) throw new Error(`${id} is not in the extra ISO list`);
        const shape: Shape = { ...f, geometry: { type: "MultiPolygon", coordinates: own } };
        return { id, name: territory.name, shape, projection };
      },
    );
    const shape: Shape = { ...f, geometry: { type: "MultiPolygon", coordinates: rest } };
    return [{ id: c.id, name: c.name, shape, projection }, ...parts];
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
    countries.push(c.id in SPLIT_FROM_PARENT ? { ...c, drawn: true } : c);
  }
  countries.sort((a, b) => (a.id < b.id ? -1 : 1));
  const at = new Map<string, [number, number]>(Object.entries(ISO_NOT_IN_NATURAL_EARTH_AT));
  for (const f of ne10.features) {
    const { LABEL_X: lon, LABEL_Y: lat } = f.properties;
    const id = countryId(f.properties);
    if (typeof lon === "number" && typeof lat === "number" && !at.has(id)) at.set(id, [lon, lat]);
  }
  const tenth = (v: number) => Math.round(v * 10) / 10;
  const dots: GeoRegion[] = countries.flatMap((c) => {
    const lonLat = at.get(c.id);
    const projected = c.drawn || lonLat === undefined ? null : projection(lonLat);
    if (!projected) return [];
    const [x, y] = projected.map(tenth) as [number, number];
    if (x < 0 || x > W || y < 0 || y > height) return [];
    c.drawn = true;
    c.dot = true;
    return [{ id: c.id, name: c.name, d: "", label: [x, y], area: 0, dot: true as const }];
  });
  return {
    countries,
    geography: {
      id: "world-countries",
      version: "natural-earth@5.1.2+hm3",
      source:
        "Natural Earth 1:110m admin 0 countries 5.1.2, with 1:10m label points for the countries too small to draw (public domain)",
      projection: "Equal Earth",
      width: W,
      height,
      regions: [...built.map((b) => b.region), ...dots].sort((a, b) => (a.id < b.id ? -1 : 1)),
      insets: [],
      notDrawn: countries.filter((c) => !c.drawn).map((c) => ({ id: c.id, name: c.name })),
    },
  };
}

type Box = [lon0: number, lat0: number, lon1: number, lat1: number];

interface Admin1Spec {
  geo: Admin1GeoId;
  constant: string;
  country: string;
  source: string;
  projection: string;
  project: () => GeoProjection;
  regionOf: (p: Props) => string | undefined;
  skip?: string[];
  drop?: Box[];
  move?: { box: Box; to: string }[];
  insets?: { layout: "column" | "corner"; ids: string[] };
  leaders?: string[];
  leaderRoom?: number;
}

const ISO_RENAMES: Record<string, string> = {
  "IN-CT": "IN-CG",
  "IN-OR": "IN-OD",
  "IN-TG": "IN-TS",
  "IN-UT": "IN-UK",
  "MX-DIF": "MX-CMX",
};

const isoOf = (p: Props) => {
  const code = String(p.iso_3166_2);
  return ISO_RENAMES[code] ?? code;
};

const UK_NATION_IDS: Record<string, string> = {
  England: "GB-ENG",
  Scotland: "GB-SCT",
  Wales: "GB-WLS",
  "Northern Ireland": "GB-NIR",
};

const ITL1_IDS: Record<string, string> = {
  "North East": "TLC",
  "North West": "TLD",
  "Yorkshire and the Humber": "TLE",
  "East Midlands": "TLF",
  "West Midlands": "TLG",
  East: "TLH",
  "Greater London": "TLI",
  "South East": "TLJ",
  "South West": "TLK",
};

const ITL1_NATIONS: Record<string, string> = {
  Wales: "TLL",
  Scotland: "TLM",
  "Northern Ireland": "TLN",
};

const FRANCE_REGION_IDS: Record<string, string> = {
  "Auvergne-Rhône-Alpes": "FR-ARA",
  "Bourgogne-Franche-Comté": "FR-BFC",
  Bretagne: "FR-BRE",
  "Centre-Val de Loire": "FR-CVL",
  Corse: "FR-20R",
  "Grand Est": "FR-GES",
  "Hauts-de-France": "FR-HDF",
  "Île-de-France": "FR-IDF",
  Normandie: "FR-NOR",
  "Nouvelle-Aquitaine": "FR-NAQ",
  Occitanie: "FR-OCC",
  "Pays de la Loire": "FR-PDL",
  "Provence-Alpes-Côte-d'Azur": "FR-PAC",
  Guadeloupe: "FR-971",
  Martinique: "FR-972",
  "Guyane française": "FR-973",
  Réunion: "FR-974",
  Mayotte: "FR-976",
};

const conic = (parallels: [number, number], meridian: number) => () =>
  geoConicEqualArea().parallels(parallels).rotate([-meridian, 0]);

const NE_ADMIN1 = "Natural Earth 1:10m admin 1 states and provinces 5.1.2 (public domain)";

const ADMIN1_SPECS: Admin1Spec[] = [
  {
    geo: "canada-provinces",
    constant: "CANADA_PROVINCES",
    country: "CAN",
    source: NE_ADMIN1,
    projection: "Albers equal-area conic, standard parallels 50° and 70° N, centred on 96° W",
    project: conic([50, 70], -96),
    regionOf: isoOf,
  },
  {
    geo: "uk-nations",
    constant: "UK_NATIONS",
    country: "GBR",
    source: `${NE_ADMIN1}, local authorities dissolved into the four nations`,
    projection: "Transverse Mercator centred on 2° W, as the British National Grid",
    project: () => geoTransverseMercator().rotate([2, 0]),
    regionOf: (p) => UK_NATION_IDS[String(p.geonunit)],
  },
  {
    geo: "uk-regions",
    constant: "UK_REGIONS",
    country: "GBR",
    source: `${NE_ADMIN1}, local authorities dissolved into the 12 ITL1 regions`,
    projection: "Transverse Mercator centred on 2° W, as the British National Grid",
    project: () => geoTransverseMercator().rotate([2, 0]),
    regionOf: (p) =>
      p.geonunit === "England" ? ITL1_IDS[String(p.region)] : ITL1_NATIONS[String(p.geonunit)],
  },
  {
    geo: "germany-states",
    constant: "GERMANY_STATES",
    country: "DEU",
    source: NE_ADMIN1,
    projection: "Albers equal-area conic, standard parallels 48.5° and 53.5° N, centred on 10.5° E",
    project: conic([48.5, 53.5], 10.5),
    regionOf: isoOf,
  },
  {
    geo: "france-regions",
    constant: "FRANCE_REGIONS",
    country: "FRA",
    source: `${NE_ADMIN1}, departments dissolved into the 18 regions`,
    projection:
      "Albers equal-area conic, standard parallels 44° and 49° N, centred on 3° E; overseas regions in boxed insets, each at its own scale",
    project: conic([44, 49], 3),
    regionOf: (p) => FRANCE_REGION_IDS[String(p.region)],
    insets: { layout: "column", ids: ["FR-971", "FR-972", "FR-973", "FR-974", "FR-976"] },
  },
  {
    geo: "australia-states",
    constant: "AUSTRALIA_STATES",
    country: "AUS",
    source: NE_ADMIN1,
    projection: "Albers equal-area conic, standard parallels 18° and 36° S, centred on 132° E",
    project: conic([-18, -36], 132),
    regionOf: isoOf,
    skip: ["AU-X02~", "AU-X03~"],
    drop: [[158, -32, 160, -31]],
    leaders: ["AU-ACT"],
  },
  {
    geo: "india-states",
    constant: "INDIA_STATES",
    country: "IND",
    source: NE_ADMIN1,
    projection: "Albers equal-area conic, standard parallels 12° and 28° N, centred on 80° E",
    project: conic([12, 28], 80),
    regionOf: isoOf,
    leaders: ["IN-CH", "IN-DL", "IN-DH", "IN-LD"],
    leaderRoom: 40,
  },
  {
    geo: "brazil-states",
    constant: "BRAZIL_STATES",
    country: "BRA",
    source: NE_ADMIN1,
    projection: "Lambert azimuthal equal-area centred on 54° W, 14° S",
    project: () => geoAzimuthalEqualArea().rotate([54, 14]),
    regionOf: isoOf,
    drop: [[-34.7, -30, -25, 5]],
    leaders: ["BR-DF"],
  },
  {
    geo: "mexico-states",
    constant: "MEXICO_STATES",
    country: "MEX",
    source: NE_ADMIN1,
    projection: "Albers equal-area conic, standard parallels 17.5° and 29.5° N, centred on 102° W",
    project: conic([17.5, 29.5], -102),
    regionOf: isoOf,
    skip: ["MX-X01~"],
    drop: [
      [-119, 28, -117.6, 30],
      [-115.5, 18, -110, 19.5],
    ],
    leaders: ["MX-CMX"],
  },
  {
    geo: "japan-prefectures",
    constant: "JAPAN_PREFECTURES",
    country: "JPN",
    source: NE_ADMIN1,
    projection:
      "Albers equal-area conic, standard parallels 33° and 43° N, centred on 137° E; Okinawa Island and its neighbours in a boxed inset; the Daitō, Miyako and Yaeyama Islands omitted, and the Amami Islands drawn with Kagoshima",
    project: conic([33, 43], 137),
    regionOf: isoOf,
    drop: [
      [135, 20, 155, 31],
      [130.5, 24, 132, 27],
      [122, 23.5, 126.3, 26.2],
      [128, 27.6, 128.29, 28],
    ],
    move: [{ box: [128.3, 26.95, 130.2, 28.6], to: "JP-46" }],
    insets: { layout: "corner", ids: ["JP-47"] },
  },
];

const positionKey = (p: Position) => `${p[0]},${p[1]}`;

/** Polygons merged along their shared edges into shapefile-style rings: outer rings clockwise, holes counter-clockwise. A ring keeps its own order where it touches itself. */
function dissolve(polygons: Position[][][]): Position[][] {
  const edgeKey = (from: Position, to: Position) => `${positionKey(from)} ${positionKey(to)}`;
  const edges = new Map<string, { from: Position; to: Position; next?: string }>();
  for (const polygon of polygons) {
    polygon.forEach((ring, i) => {
      const closed = positionKey(ring[0] as Position) === positionKey(ring.at(-1) as Position);
      const open = (closed ? ring.slice(0, -1) : ring).filter(
        (p, j, all) => j === 0 || positionKey(p) !== positionKey(all[j - 1] as Position),
      );
      const oriented = planarArea(open) < 0 === (i === 0) ? open : [...open].reverse();
      const keys = oriented.map((from, j) =>
        edgeKey(from, oriented[(j + 1) % oriented.length] as Position),
      );
      oriented.forEach((from, j) => {
        const to = oriented[(j + 1) % oriented.length] as Position;
        const k = keys[j] as string;
        const back = edgeKey(to, from);
        if (edges.has(back)) {
          edges.delete(back);
          return;
        }
        if (edges.has(k)) throw new Error(`dissolve: edge ${k} is used twice`);
        edges.set(k, { from, to, next: keys[(j + 1) % keys.length] as string });
      });
    });
  }
  const outgoing = new Map<string, string[]>();
  for (const [k, { from }] of edges) {
    const list = outgoing.get(positionKey(from)) ?? [];
    list.push(k);
    outgoing.set(positionKey(from), list);
  }
  const take = (k: string) => {
    const edge = edges.get(k) as { from: Position; to: Position; next?: string };
    const list = outgoing.get(positionKey(edge.from)) as string[];
    list.splice(list.indexOf(k), 1);
    edges.delete(k);
    return edge;
  };
  const rings: Position[][] = [];
  for (const start of [...edges.keys()]) {
    if (!edges.has(start)) continue;
    let edge = take(start);
    const ring: Position[] = [edge.from];
    while (positionKey(edge.to) !== positionKey(ring[0] as Position)) {
      ring.push(edge.to);
      const next =
        edge.next !== undefined && edges.has(edge.next)
          ? edge.next
          : outgoing.get(positionKey(edge.to))?.[0];
      if (next === undefined) throw new Error(`dissolve: open ring at ${positionKey(edge.to)}`);
      edge = take(next);
    }
    if (ring.length >= 3) rings.push([...ring, ring[0] as Position]);
  }
  return rings;
}
const inBox = ([x, y]: Position, [x0, y0, x1, y1]: Box) => x >= x0 && x <= x1 && y >= y0 && y <= y1;

function ringCentroid(ring: Position[]): Position {
  const n = ring.length;
  return [ring.reduce((s, p) => s + p[0], 0) / n, ring.reduce((s, p) => s + p[1], 0) / n];
}

interface NaturalEarthAdmin1 {
  features: (Shape & { properties: Props; geometry: { type: string; coordinates: unknown } })[];
}

function admin1Shapes(spec: Admin1Spec, ne: NaturalEarthAdmin1): Map<string, Shape> {
  const table = ADMIN1[spec.geo];
  const known = new Set(table.regions.map((r) => r.id));
  const parts = new Map<string, Position[][][]>();
  for (const f of ne.features) {
    if (f.properties.adm0_a3 !== spec.country) continue;
    if (spec.skip?.includes(String(f.properties.iso_3166_2))) continue;
    const id = spec.regionOf(f.properties);
    if (id === undefined || !known.has(id))
      throw new Error(`${spec.geo}: no region for ${f.properties.iso_3166_2} ${f.properties.name}`);
    const g = f.geometry;
    const polygons =
      g.type === "Polygon"
        ? [g.coordinates as Position[][]]
        : g.type === "MultiPolygon"
          ? (g.coordinates as Position[][][])
          : [];
    if (polygons.length === 0) throw new Error(`${spec.geo}: ${id} has a ${g.type}`);
    for (const polygon of polygons) {
      const centroid = ringCentroid(polygon[0] as Position[]);
      const owner = spec.move?.find((m) => inBox(centroid, m.box))?.to ?? id;
      parts.set(owner, [...(parts.get(owner) ?? []), polygon]);
    }
  }
  const missing = [...known].filter((id) => !parts.has(id));
  if (missing.length > 0) throw new Error(`${spec.geo}: no boundaries for ${missing.join(",")}`);
  const shapes = new Map<string, Shape>();
  for (const [id, polygons] of [...parts].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const shape = multiPolygon(dissolve(polygons));
    const geometry = shape.geometry as unknown as { coordinates: Position[][][] };
    geometry.coordinates = geometry.coordinates.filter(
      (polygon) =>
        !(spec.drop ?? []).some((box) => inBox(ringCentroid(polygon[0] as Position[]), box)),
    );
    shapes.set(id, shape);
  }
  return shapes;
}

const ADMIN1_INSET_COLUMN = 130;
const INSET_CAPTION_GAP = 30;

function fitInset(id: string, shape: Shape, x: number, y: number, width: number, height: number) {
  const projection = geoAzimuthalEqualArea()
    .rotate(geoCentroid(shape).map((v) => -v) as [number, number])
    .precision(0)
    .fitExtent(
      [
        [x + INSET_PAD, y + INSET_PAD],
        [x + width - INSET_PAD, y + height - INSET_PAD],
      ],
      shape,
    );
  return { projection, inset: { id, x, y, width, height } as GeoInset };
}

function admin1Geography(spec: Admin1Spec, ne: NaturalEarthAdmin1): Geography {
  const shapes = admin1Shapes(spec, ne);
  const insetIds = new Set(spec.insets?.ids ?? []);
  const main = [...shapes].filter(([id]) => !insetIds.has(id)).map(([, s]) => s);
  const collection = { type: "FeatureCollection" as const, features: main };
  const left =
    (spec.insets?.layout === "column" ? MARGIN + ADMIN1_INSET_COLUMN + INSET_GAP : MARGIN) +
    (spec.leaderRoom ?? 0);
  const projection = spec
    .project()
    .precision(0)
    .fitExtent(
      [
        [left, MARGIN],
        [W - MARGIN, W - MARGIN],
      ],
      collection,
    );
  const [[x0, y0], [x1, y1]] = geoPath(projection).bounds(collection);
  const [tx, ty] = projection.translate();
  projection.translate([tx + left - x0, ty + MARGIN - y0]);
  const width = Math.ceil(x1 - x0 + left + MARGIN);
  const height = Math.ceil(y1 - y0 + 2 * MARGIN);
  const placed = new Map<string, { projection: GeoProjection; inset: GeoInset }>();
  const ids = spec.insets?.ids ?? [];
  if (spec.insets?.layout === "column") {
    const box = (height - 2 * MARGIN - ids.length * INSET_CAPTION_GAP) / ids.length;
    ids.forEach((id, i) => {
      const y = Math.round(MARGIN + i * (box + INSET_CAPTION_GAP));
      const fit = fitInset(
        id,
        shapes.get(id) as Shape,
        MARGIN,
        y,
        ADMIN1_INSET_COLUMN,
        Math.floor(box),
      );
      fit.inset.caption = "below";
      placed.set(id, fit);
    });
  } else if (spec.insets?.layout === "corner") {
    for (const id of ids) {
      const shape = shapes.get(id) as Shape;
      const boxWidth = Math.round(width * 0.48);
      const probe = geoAzimuthalEqualArea()
        .rotate(geoCentroid(shape).map((v) => -v) as [number, number])
        .fitWidth(boxWidth - 2 * INSET_PAD, shape);
      const [[, py0], [, py1]] = geoPath(probe).bounds(shape);
      const fit = fitInset(
        id,
        shape,
        MARGIN,
        MARGIN,
        boxWidth,
        Math.ceil(py1 - py0 + 2 * INSET_PAD),
      );
      fit.inset.caption = "inside";
      placed.set(id, fit);
    }
  }
  const names = new Map(ADMIN1[spec.geo].regions.map((r) => [r.id, r.name]));
  const inputs: Input[] = [...shapes].map(([id, shape]) => {
    const inset = placed.get(id);
    const input: Input = {
      id,
      name: names.get(id) ?? id,
      shape,
      projection: inset?.projection ?? projection,
    };
    if (inset) input.inset = inset.inset.id;
    return input;
  });
  const built = build(inputs, 0.5, 1.5);
  const insets = [...placed.values()].map((p) => p.inset);
  checkInsets(built, insets, (b) => b.region.inset);
  if (spec.leaders) nearLeaders(built, spec.leaders, width, height);
  return {
    id: spec.geo,
    version: "natural-earth@5.1.2+hm1",
    source: spec.source,
    projection: spec.projection,
    width,
    height,
    regions: built.map((b) => b.region).sort((a, b) => (a.id < b.id ? -1 : 1)),
    insets,
    notDrawn: ADMIN1[spec.geo].notDrawn.map((r) => ({ id: r.id, name: r.name })),
    ...(spec.leaders ? { leaderScale: LEADER_LABEL.scale } : {}),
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
      ...(r.leader
        ? [
            `leader: { x: ${r.leader.x}, y: ${r.leader.y}${r.leader.side ? `, side: "${r.leader.side}"` : ""} }`,
          ]
        : []),
      ...(r.dot ? ["dot: true"] : []),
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
    ...(g.leaderScale === undefined ? [] : [`  leaderScale: ${g.leaderScale},`]),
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
    "  /** Drawn as a dot at its location: too small for the map's scale. */",
    "  dot?: true;",
    "}",
    "",
    "export const WORLD_COUNTRY_ENTRIES: readonly WorldCountryEntry[] = [",
    ...countries.map((c) => `  ${JSON.stringify(c)},`),
    "];",
    "",
  ].join("\n");
}

function write(file: string, text: string): void {
  writeFileSync(new URL(file, file === "world-codes.ts" ? ENGINE_GEO : RENDER_GEO), text);
  const raw = Buffer.byteLength(text);
  const gz = gzipSync(text, { level: 9 }).length;
  console.log(`${file}: ${(raw / 1024).toFixed(1)} KB, ${(gz / 1024).toFixed(1)} KB gzipped`);
  const budget = file === "us-counties.ts" ? COUNTY_BUDGET : BUDGET;
  if (file !== "world-codes.ts" && gz > budget)
    throw new Error(`${file} is over the ${budget / 1024} KB gzip budget`);
}

const [usTopology, countyZip, countyPopulation, municipioPopulation, ne110, ne10, neAdmin1] =
  await Promise.all([
    load(SOURCES.usAtlas),
    loadBytes(SOURCES.counties),
    loadBytes(SOURCES.countyPopulation),
    loadBytes(SOURCES.municipioPopulation),
    load(SOURCES.ne110) as Promise<NaturalEarth>,
    load(SOURCES.ne10) as Promise<NaturalEarth>,
    load(SOURCES.ne10Admin1) as Promise<NaturalEarthAdmin1>,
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
for (const spec of ADMIN1_SPECS)
  write(
    `${spec.geo}.ts`,
    geographyModule(spec.constant, spec.source, admin1Geography(spec, neAdmin1)),
  );
