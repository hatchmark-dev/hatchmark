import { editDistance } from "../diagnostics/suggest.js";
import { matchRegion } from "./aliases.js";
import type { Bounds, Focus } from "./focus.js";
import { WORLD_COUNTRY_ENTRIES } from "./world-codes.js";
import { M49_AREAS, M49_COUNTRIES } from "./world-m49.js";

export interface FocusPreset {
  name: string;
  source: string;
  ids: readonly string[];
  frame?: Bounds;
}

const M49_SOURCE = "UN M49 (United Nations Statistics Division)";

const EU27 = [
  "AUT",
  "BEL",
  "BGR",
  "CYP",
  "CZE",
  "DEU",
  "DNK",
  "ESP",
  "EST",
  "FIN",
  "FRA",
  "GRC",
  "HRV",
  "HUN",
  "IRL",
  "ITA",
  "LTU",
  "LUX",
  "LVA",
  "MLT",
  "NLD",
  "POL",
  "PRT",
  "ROU",
  "SVK",
  "SVN",
  "SWE",
];

const MENA = [
  "ARE",
  "BHR",
  "DJI",
  "DZA",
  "EGY",
  "IRN",
  "IRQ",
  "JOR",
  "KWT",
  "LBN",
  "LBY",
  "MAR",
  "MRT",
  "OMN",
  "PSE",
  "QAT",
  "SAU",
  "SDN",
  "SOM",
  "SYR",
  "TUN",
  "YEM",
];

const PLACED_WITH_NEIGHBOUR: Readonly<Record<string, string>> = {
  CYN: "CYP",
  KOS: "SRB",
  SOL: "SOM",
  TWN: "CHN",
};

/** Regions the world map draws inside another country's borders, keyed by id, with that country's id. */
export const SPLIT_FROM: Readonly<Record<string, string>> = {
  CYN: "CYP",
  SOL: "SOM",
};

/**
 * Territories the world map draws apart from their country, keyed by id, with that country's id: a
 * map with no rows of its own for one draws it as part of its country.
 */
export const OVERSEAS_OF: Readonly<Record<string, string>> = {
  GUF: "FRA",
  SJM: "NOR",
};

function withSplitParts(ids: Iterable<string>): string[] {
  const set = new Set(ids);
  for (const [part, whole] of Object.entries(SPLIT_FROM)) if (set.has(whole)) set.add(part);
  return [...set].sort();
}

const FRAMES: Readonly<Record<string, Bounds>> = {
  europe: [-25, 34, 44, 72],
  "eastern-europe": [12, 41, 60, 66],
  eu27: [-24, 34, 36, 70.5],
};

const slug = (name: string) =>
  name
    .toLowerCase()
    .replaceAll("&", " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

function m49Members(code: string): string[] {
  const areas = (id: string) => M49_COUNTRIES[PLACED_WITH_NEIGHBOUR[id] ?? id] ?? [];
  const ids = [...Object.keys(M49_COUNTRIES), ...Object.keys(PLACED_WITH_NEIGHBOUR)];
  return ids.filter((id) => areas(id).includes(code)).sort();
}

function buildPresets(): Map<string, FocusPreset> {
  const shaped = new Set(WORLD_COUNTRY_ENTRIES.filter((c) => c.drawn && !c.dot).map((c) => c.id));
  const presets = new Map<string, FocusPreset>();
  for (const [code, name] of Object.entries(M49_AREAS)) {
    const ids = m49Members(code);
    if (!ids.some((id) => shaped.has(id))) continue;
    presets.set(slug(name), { name, source: M49_SOURCE, ids });
  }
  presets.set("eu27", {
    name: "EU27",
    source: "European Union member states (european-union.europa.eu)",
    ids: withSplitParts(EU27),
  });
  presets.set("mena", {
    name: "Middle East and North Africa",
    source: "IMF Regional Economic Outlook: Middle East and Central Asia, October 2025",
    ids: withSplitParts(MENA),
  });
  for (const [key, frame] of Object.entries(FRAMES)) {
    const preset = presets.get(key);
    if (preset) presets.set(key, { ...preset, frame });
  }
  return new Map([...presets].sort(([a], [b]) => (a < b ? -1 : 1)));
}

let presetCache: Map<string, FocusPreset> | undefined;

/** Every focus preset, by the name a spec gives it, sorted. */
export function focusPresets(): ReadonlyMap<string, FocusPreset> {
  presetCache ??= buildPresets();
  return presetCache;
}

export type FocusProblem =
  | { kind: "preset"; value: string; suggestions: string[] }
  | { kind: "country"; index: number; value: string; candidates: string[]; suggestions: string[] }
  | { kind: "repeated"; index: number; value: string; id: string };

/**
 * The countries a map's focus names: a preset, or a list of countries matched the way the map
 * matches its rows (any ISO code or a name). Ambiguous and unknown entries are problems.
 */
export function resolveFocus(
  spec: string | readonly string[],
): { focus: Focus } | { problems: FocusProblem[] } {
  if (typeof spec === "string") {
    const key = slug(spec);
    const preset = focusPresets().get(key);
    if (preset === undefined) {
      const names = [...focusPresets().keys()];
      const near = names
        .map((k) => [k, editDistance(k, key)] as const)
        .filter(([, d]) => d <= Math.max(1, Math.floor(key.length / 3)))
        .sort((a, b) => a[1] - b[1])
        .map(([k]) => k);
      const suggestions =
        near.length > 0 ? near : names.filter((k) => k.includes(key) || key.includes(k));
      return { problems: [{ kind: "preset", value: spec, suggestions: suggestions.slice(0, 3) }] };
    }
    return {
      focus: {
        name: preset.name,
        ids: [...preset.ids],
        ...(preset.frame ? { frame: preset.frame } : {}),
      },
    };
  }
  const problems: FocusProblem[] = [];
  const ids = new Set<string>();
  spec.forEach((value, index) => {
    const found = matchRegion("world-countries", value);
    if (found.kind === "ambiguous" || found.kind === "unmatched") {
      problems.push({
        kind: "country",
        index,
        value,
        candidates: found.kind === "ambiguous" ? found.candidates : [],
        suggestions: found.kind === "unmatched" ? found.suggestions : [],
      });
      return;
    }
    if (ids.has(found.id)) {
      problems.push({ kind: "repeated", index, value, id: found.id });
      return;
    }
    ids.add(found.id);
  });
  if (problems.length > 0) return { problems };
  return { focus: { ids: withSplitParts(ids) } };
}

/** A map block's focus, or undefined when it has none or names a country no region matches. */
export function mapFocus(block: {
  geo: string;
  shape?: string | undefined;
  focus?: string | readonly string[] | undefined;
}): Focus | undefined {
  if (block.focus === undefined || block.geo !== "world-countries" || block.shape === "tiles") {
    return undefined;
  }
  const found = resolveFocus(block.focus);
  return "focus" in found ? found.focus : undefined;
}
