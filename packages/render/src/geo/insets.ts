import type { GeographyId } from "../render/spec-types.js";
import { boxOf, parsed } from "./focus.js";
import type { Geography, GeoInset, GeoRegion } from "./types.js";

/** The inset frames of each geography that has them, by inset id. */
export const INSETS: Partial<Record<GeographyId, readonly string[]>> = {
  "us-states": ["AK", "HI", "PR"],
  "us-counties": ["AK", "HI", "PR"],
  "france-regions": ["FR-971", "FR-972", "FR-973", "FR-974", "FR-976"],
  "japan-prefectures": ["JP-47"],
};

const COUNTY_INSETS: Readonly<Record<string, string>> = { "02": "AK", "15": "HI", "72": "PR" };

/** The inset a region is drawn in, by its id, drawn or not; a us-counties id by its state's FIPS code. */
export function insetOf(geo: GeographyId, id: string): string | undefined {
  if (geo === "us-counties") return COUNTY_INSETS[id.slice(0, 2)];
  return INSETS[geo]?.includes(id) ? id : undefined;
}

type Box = [number, number, number, number];

function contentBox(regions: readonly GeoRegion[], insets: readonly GeoInset[]): Box {
  const box: Box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const g of regions) {
    for (const ring of parsed(g).rings) boxOf(ring, box);
    if (g.leader) boxOf([[g.leader.x, g.leader.y]], box);
  }
  for (const f of insets) {
    boxOf(
      [
        [f.x, f.y],
        [f.x + f.width, f.y + f.height],
      ],
      box,
    );
  }
  return box;
}

const tenth = (v: number) => Math.round(v * 10) / 10;

function shifted(d: string, dx: number, dy: number): string {
  return d.replace(/([ML])([^MmLlZz]*)/g, (_, command: string, args: string) => {
    const n = (args.match(/-?(?:\d+\.?\d*|\.\d+)/g) ?? []).map(Number);
    const moved = n.map((v, i) => tenth(v - (i % 2 === 0 ? dx : dy)));
    return `${command}${moved.join(" ")}`;
  });
}

const cache = new Map<string, Geography>();

/**
 * The geography without the named inset frames and the regions drawn in them, its frame cropped to
 * what is left with the margins it had, so the rest of the map grows into the space they took.
 */
export function withoutInsets(geography: Geography, hidden: readonly string[]): Geography {
  const gone = new Set(hidden);
  if (!geography.insets.some((f) => gone.has(f.id))) return geography;
  const key = `${geography.id}@${geography.version}:${[...gone].sort().join(",")}`;
  const cached = cache.get(key);
  if (cached) return cached;
  const regions = geography.regions.filter((g) => g.inset === undefined || !gone.has(g.inset));
  const insets = geography.insets.filter((f) => !gone.has(f.id));
  const before = contentBox(geography.regions, geography.insets);
  const after = contentBox(regions, insets);
  const x = Math.max(0, Math.floor(after[0] - before[0]));
  const y = Math.max(0, Math.floor(after[1] - before[1]));
  const width = Math.min(geography.width, Math.ceil(after[2] + geography.width - before[2])) - x;
  const height = Math.min(geography.height, Math.ceil(after[3] + geography.height - before[3])) - y;
  const out: Geography = {
    ...geography,
    width,
    height,
    regions: regions.map((g) => ({
      ...g,
      d: shifted(g.d, x, y),
      label: [tenth(g.label[0] - x), tenth(g.label[1] - y)],
      ...(g.leader ? { leader: { x: tenth(g.leader.x - x), y: tenth(g.leader.y - y) } } : {}),
    })),
    insets: insets.map((f) => ({ ...f, x: f.x - x, y: f.y - y })),
    ...(geography.outlines === undefined ? {} : { outlines: shifted(geography.outlines, x, y) }),
  };
  cache.set(key, out);
  return out;
}
