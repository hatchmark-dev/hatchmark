import {
  countyShortName,
  US_AMBIGUOUS,
  US_NOT_DRAWN,
  US_RETIRED_COUNTIES,
  US_STATE_ENTRIES,
} from "@hatchmark/render/geo/aliases-us.js";
import type { GeoRegion } from "@hatchmark/render/geo/types.js";
import { editDistance } from "../diagnostics/suggest.js";
import { ADMIN1, type Admin1GeoId } from "./aliases-admin1.js";
import { WORLD_ALIASES, WORLD_AMBIGUOUS } from "./aliases-world.js";
import { WORLD_COUNTRY_ENTRIES } from "./world-codes.js";

export type GeoId = "us-states" | "us-counties" | "world-countries" | Admin1GeoId;

export type MatchBy = "iso2" | "iso3" | "numeric" | "usps" | "fips" | "iso3166-2" | "code" | "name";

export type RegionMatch =
  | { kind: "matched"; id: string; by: MatchBy }
  | { kind: "not_drawn"; id: string; name: string }
  | { kind: "ambiguous"; candidates: string[] }
  | { kind: "unmatched"; suggestions: string[] };

const MULTI_FOLD: readonly (readonly [string, string])[] = [
  ["ß", "ss"],
  ["ẞ", "ss"],
  ["æ", "ae"],
  ["Æ", "ae"],
  ["œ", "oe"],
  ["Œ", "oe"],
  ["þ", "th"],
  ["Þ", "th"],
  ["ŉ", "n"],
  ["ﬀ", "ff"],
  ["ﬁ", "fi"],
  ["ﬂ", "fl"],
  ["ﬃ", "ffi"],
  ["ﬄ", "ffl"],
  ["ﬅ", "st"],
  ["ﬆ", "st"],
];

const ASCII_LETTERS = "abcdefghijklmnopqrstuvwxyz";
const FULL_WIDTH = (start: number, to: string) =>
  [...to].map((c, i) => [String.fromCharCode(start + i), c] as const);

const UNKNOWN_MARKS: readonly (readonly [number, number])[] = [
  [0x897, 0x897],
  [0x1acf, 0x1add],
  [0x1ae0, 0x1aeb],
  [0x10d69, 0x10d6d],
  [0x10efa, 0x10efc],
  [0x113b8, 0x113c0],
  [0x113c2, 0x113c2],
  [0x113c5, 0x113c5],
  [0x113c7, 0x113ca],
  [0x113cc, 0x113d0],
  [0x113d2, 0x113d2],
  [0x113e1, 0x113e2],
  [0x11b60, 0x11b67],
  [0x11f5a, 0x11f5a],
  [0x1611e, 0x1612f],
  [0x1e5ee, 0x1e5ef],
  [0x1e6e3, 0x1e6e3],
  [0x1e6e6, 0x1e6e6],
  [0x1e6ee, 0x1e6ef],
  [0x1e6f5, 0x1e6f5],
];

const SINGLE_FOLD: readonly (readonly [string, string])[] = [
  ["ø", "o"],
  ["Ø", "o"],
  ["ł", "l"],
  ["Ł", "l"],
  ["đ", "d"],
  ["Đ", "d"],
  ["ð", "d"],
  ["Ð", "d"],
  ["ı", "i"],
  ["ħ", "h"],
  ["Ħ", "h"],
  ["ŀ", "l"],
  ["Ŀ", "l"],
  ["ĸ", "k"],
  ["ŧ", "t"],
  ["Ŧ", "t"],
  ["＆", "&"],
  ...FULL_WIDTH(0xff10, "0123456789"),
  ...FULL_WIDTH(0xff21, ASCII_LETTERS),
  ...FULL_WIDTH(0xff41, ASCII_LETTERS),
  ...UNKNOWN_MARKS.flatMap(([from, to]) =>
    Array.from({ length: to - from + 1 }, (_, i) => [String.fromCodePoint(from + i), " "] as const),
  ),
];

const FOLD = new Map<string, string>([...MULTI_FOLD, ...SINGLE_FOLD]);
const FOLD_PATTERN = new RegExp(`[${[...FOLD.keys()].join("")}]`, "gu");

const SPACE = "[\\t\\n\\v\\f\\r ]*";
const CODE_PATTERN = `^${SPACE}([0-9]+)(?:[.]0+)?${SPACE}$`;
const CODE = new RegExp(CODE_PATTERN);
const UNICODE_SPACE = String.fromCodePoint(
  0x09,
  0x0a,
  0x0b,
  0x0c,
  0x0d,
  0x20,
  0x85,
  0xa0,
  0x1680,
  ...Array.from({ length: 11 }, (_, i) => 0x2000 + i),
  0x2028,
  0x2029,
  0x202f,
  0x205f,
  0x3000,
  0xfeff,
);
const EDGE_SPACE_PATTERN = `^[${UNICODE_SPACE}]+|[${UNICODE_SPACE}]+$`;
const EDGE_SPACE = new RegExp(EDGE_SPACE_PATTERN, "g");

/**
 * The key a raw region value is matched by. A value of ASCII digits, optionally followed by a zero
 * fraction ("6.0") and padded with ASCII whitespace, is a code: the digits without leading zeros
 * ("006" → "6", "0" stays "0"), so DOUBLE columns match like integer ones. Otherwise the value is
 * a name: a fixed fold table (ß → ss, ø → o, ligatures, full-width forms; combining marks newer
 * than DuckDB's Unicode tables become a space, as DuckDB's strip_accents keeps them), NFD with
 * combining marks removed, lowercase, "&" → " and ", every run of characters other than [a-z0-9]
 * → one space, trimmed. A name without Latin letters ("-6", "(6)", "６", "北海道") is kept as it is with only its
 * edge whitespace removed (any Unicode space, such as U+3000), and never matches a code: a value
 * that trims to digits keeps its spaces. normalizeRegionKeySql computes the same key in DuckDB.
 */
export function normalizeRegionKey(raw: string | number | boolean): string {
  const text = String(raw);
  const code = CODE.exec(text)?.[1];
  if (code !== undefined) return code.replace(/^0+([0-9]+)$/, "$1");
  const key = text
    .replace(FOLD_PATTERN, (c) => FOLD.get(c) ?? c)
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  if (/[a-z]/.test(key)) return key;
  const trimmed = text.replace(EDGE_SPACE, "");
  return CODE.test(trimmed) ? text : trimmed;
}

const literal = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** A DuckDB expression for normalizeRegionKey of a SQL expression of any type; NULL stays NULL. */
export function normalizeRegionKeySql(expr: string): string {
  const text = `CAST((${expr}) AS VARCHAR)`;
  let s = text;
  for (const [from, to] of MULTI_FOLD) s = `replace(${s}, ${literal(from)}, ${literal(to)})`;
  s = `translate(${s}, ${literal(SINGLE_FOLD.map(([f]) => f).join(""))}, ${literal(SINGLE_FOLD.map(([, t]) => t).join(""))})`;
  s = `trim(regexp_replace(replace(lower(strip_accents(${s})), '&', ' and '), '[^a-z0-9]+', ' ', 'g'))`;
  const code = `regexp_replace(regexp_extract(${text}, ${literal(CODE_PATTERN)}, 1), '^0+([0-9]+)$', '\\1')`;
  const name = `list_transform([${s}], lambda k: CASE WHEN regexp_matches(k, '[a-z]') THEN k ELSE list_transform([regexp_replace(${text}, ${literal(EDGE_SPACE_PATTERN)}, '', 'g')], lambda t: CASE WHEN regexp_full_match(t, ${literal(CODE_PATTERN)}) THEN ${text} ELSE t END)[1] END)[1]`;
  return `CASE WHEN regexp_full_match(${text}, ${literal(CODE_PATTERN)}) THEN ${code} ELSE ${name} END`;
}

interface Alias {
  id: string;
  by: MatchBy;
}

interface AliasTable {
  aliases: Map<string, Alias>;
  ambiguous: Map<string, string[]>;
  names: Map<string, string>;
  notDrawn: string[];
  typoCandidates(key: string): Iterable<[string, Alias]>;
}

interface Source {
  id: string;
  name: string;
  keys: [string, MatchBy][];
}

const PRIORITY: readonly MatchBy[] = [
  "usps",
  "iso2",
  "iso3",
  "numeric",
  "fips",
  "iso3166-2",
  "code",
  "name",
];

function buildTable(
  sources: Source[],
  notDrawn: string[],
  handAmbiguous: Readonly<Record<string, readonly string[]>>,
): AliasTable {
  const found = new Map<string, Map<string, MatchBy>>();
  for (const { id, keys } of sources) {
    for (const [raw, by] of keys) {
      const key = normalizeRegionKey(raw);
      if (key === "") continue;
      const ids = found.get(key) ?? new Map<string, MatchBy>();
      const previous = ids.get(id);
      if (previous === undefined || PRIORITY.indexOf(by) < PRIORITY.indexOf(previous))
        ids.set(id, by);
      found.set(key, ids);
    }
  }
  const ambiguous = new Map<string, string[]>();
  for (const [raw, ids] of Object.entries(handAmbiguous)) {
    const key = normalizeRegionKey(raw);
    ambiguous.set(key, [...new Set([...ids, ...(found.get(key)?.keys() ?? [])])].sort());
  }
  const aliases = new Map<string, Alias>();
  for (const [key, ids] of [...found].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (ambiguous.has(key)) continue;
    const [first] = ids;
    if (ids.size > 1 || first === undefined) ambiguous.set(key, [...ids.keys()].sort());
    else aliases.set(key, { id: first[0], by: first[1] });
  }
  return {
    aliases,
    ambiguous,
    names: new Map(sources.map((s) => [s.id, s.name])),
    notDrawn: [...notDrawn].sort(),
    typoCandidates: () => aliases,
  };
}

function usTable(): AliasTable {
  const sources = US_STATE_ENTRIES.map(
    (s): Source => ({
      id: s.usps,
      name: s.name,
      keys: [
        [s.usps, "usps"],
        [s.fips, "fips"],
        [`US-${s.usps}`, "iso3166-2"],
        [s.name, "name"],
        ...s.aliases.map((a): [string, MatchBy] => [a, "name"]),
      ],
    }),
  );
  return buildTable(sources, [...US_NOT_DRAWN], US_AMBIGUOUS);
}

const SAINT: readonly (readonly [RegExp, string])[] = [
  [/\bSt\. /g, "Saint "],
  [/\bSte\. /g, "Sainte "],
];

let countyRegions: (() => readonly Pick<GeoRegion, "id" | "name">[]) | undefined;

/**
 * Sets where us-counties matching reads county names, replacing any earlier registration and the
 * alias table and SQL map built from it. County matching throws until a host has called this.
 */
export function useCountyRegions(regions: () => readonly Pick<GeoRegion, "id" | "name">[]): void {
  countyRegions = regions;
  tables.delete("us-counties");
  sqlCache.delete("us-counties");
}

function usCountyTable(): AliasTable {
  if (countyRegions === undefined) throw new Error("no county names: call useCountyRegions first");
  const states = new Map(US_STATE_ENTRIES.map((s) => [s.usps, s.name]));
  const counties = [...countyRegions(), ...US_RETIRED_COUNTIES.map((c) => ({ id: c.fips, ...c }))];
  const sources = counties.map(({ id: fips, name: label }): Source => {
    const full = label.slice(0, -4);
    const usps = label.slice(-2);
    const names = [...new Set([countyShortName(full), full])].flatMap((n) => [
      n,
      ...SAINT.filter(([pattern]) => n.match(pattern)).map(([pattern, to]) =>
        n.replace(pattern, to),
      ),
    ]);
    const state = states.get(usps) ?? usps;
    return {
      id: fips,
      name: label,
      keys: [
        [fips, "fips"],
        ...names.flatMap((n): [string, MatchBy][] => [
          [`${n}, ${usps}`, "name"],
          [`${n}, ${state}`, "name"],
        ]),
      ],
    };
  });
  const t = buildTable(
    sources,
    US_RETIRED_COUNTIES.map((c) => c.fips),
    {},
  );
  const suffixes = [...states].flatMap(([usps, name]): [string, string][] => [
    [normalizeRegionKey(usps), usps],
    [normalizeRegionKey(name), usps],
  ]);
  const stateOf = new Map(sources.map((s) => [s.id, s.name.slice(-2)]));
  const byState = new Map<string, [string, Alias][]>();
  for (const entry of t.aliases) {
    if (entry[1].by !== "name") continue;
    const usps = stateOf.get(entry[1].id) ?? "";
    const list = byState.get(usps) ?? [];
    list.push(entry);
    byState.set(usps, list);
  }
  return {
    ...t,
    typoCandidates: (key) => {
      const state = suffixes
        .filter(([suffix]) => key.endsWith(` ${suffix}`))
        .sort(([a], [b]) => b.length - a.length)[0];
      return state === undefined ? [] : (byState.get(state[1]) ?? []);
    },
  };
}

function worldTable(): AliasTable {
  const sources = WORLD_COUNTRY_ENTRIES.map(
    (c): Source => ({
      id: c.id,
      name: c.name,
      keys: [
        [c.id, "iso3"],
        ...(c.iso2 === undefined ? [] : [[c.iso2, "iso2"] as [string, MatchBy]]),
        ...(c.numeric === undefined ? [] : [[c.numeric, "numeric"] as [string, MatchBy]]),
        [c.name, "name"],
        ...c.names.map((n): [string, MatchBy] => [n, "name"]),
        ...(WORLD_ALIASES[c.id] ?? []).map((n): [string, MatchBy] => [n, "name"]),
      ],
    }),
  );
  const notDrawn = WORLD_COUNTRY_ENTRIES.filter((c) => !c.drawn).map((c) => c.id);
  return buildTable(sources, notDrawn, WORLD_AMBIGUOUS);
}

const isoSuffix = (code: string): [string, MatchBy][] => {
  const suffix = /^[A-Z]{2}-(.{2,})$/.exec(code)?.[1];
  return suffix === undefined ? [] : [[suffix, "code"]];
};

function admin1Table(geo: Admin1GeoId): AliasTable {
  const { regions, notDrawn } = ADMIN1[geo];
  const sources = [...regions, ...notDrawn].map(
    (r): Source => ({
      id: r.id,
      name: r.name,
      keys: [
        [r.id, r.id.includes("-") ? "iso3166-2" : "code"],
        ...[r.id, ...(r.iso ?? [])].flatMap(isoSuffix),
        ...(r.iso ?? []).map((code): [string, MatchBy] => [code, "iso3166-2"]),
        ...r.codes.map((code): [string, MatchBy] => [code, "code"]),
        [r.name, "name"],
        ...r.names.map((n): [string, MatchBy] => [n, "name"]),
      ],
    }),
  );
  return buildTable(
    sources,
    notDrawn.map((r) => r.id),
    {},
  );
}

const tables = new Map<GeoId, AliasTable>();

function table(geo: GeoId): AliasTable {
  let t = tables.get(geo);
  if (t === undefined) {
    t =
      geo === "us-states"
        ? usTable()
        : geo === "us-counties"
          ? usCountyTable()
          : geo === "world-countries"
            ? worldTable()
            : admin1Table(geo);
    tables.set(geo, t);
  }
  return t;
}

/** Every unambiguous normalized alias of a geography and the region id it names, sorted by alias. */
export function regionAliases(geo: GeoId): readonly (readonly [string, string])[] {
  return [...table(geo).aliases].map(([key, { id }]) => [key, id] as const);
}

/** Normalized aliases that name more than one region, with their candidate ids. */
export function ambiguousRegionAliases(geo: GeoId): ReadonlyMap<string, readonly string[]> {
  return table(geo).ambiguous;
}

/** The English display name of a drawn or not-drawn region id. */
export function regionName(geo: GeoId, id: string): string | undefined {
  return table(geo).names.get(id);
}

/** Ids that rows can name but the geography does not draw, sorted. */
export function notDrawnIds(geo: GeoId): readonly string[] {
  return table(geo).notDrawn;
}

const MAX_SUGGESTIONS = 3;

function suggest(t: AliasTable, key: string): string[] {
  if (key.length < 3) return [];
  const limit = Math.max(1, Math.floor(key.length / 3));
  const best = new Map<string, number>();
  for (const [alias, { id, by }] of t.typoCandidates(key)) {
    if (by !== "name" || Math.abs(alias.length - key.length) > limit) continue;
    const distance = editDistance(key, alias);
    if (distance <= limit && distance < (best.get(id) ?? Number.POSITIVE_INFINITY)) {
      best.set(id, distance);
    }
  }
  return [...best]
    .sort(([a, da], [b, db]) => da - db || (a < b ? -1 : 1))
    .slice(0, MAX_SUGGESTIONS)
    .map(([id]) => id);
}

/**
 * Matches a raw value against a geography's aliases, after normalizeRegionKey. An ambiguous alias
 * ("Congo", "Korea") never matches. Unmatched values carry up to three likely region ids, closest
 * first, from a typo-distance search over region names.
 */
export function matchRegion(geo: GeoId, raw: string | number | boolean | null): RegionMatch {
  if (raw === null) return { kind: "unmatched", suggestions: [] };
  const t = table(geo);
  const key = normalizeRegionKey(raw);
  const alias = t.aliases.get(key);
  if (alias !== undefined) {
    if (t.notDrawn.includes(alias.id)) {
      return { kind: "not_drawn", id: alias.id, name: t.names.get(alias.id) ?? alias.id };
    }
    return { kind: "matched", id: alias.id, by: alias.by };
  }
  const candidates = t.ambiguous.get(key);
  if (candidates !== undefined) return { kind: "ambiguous", candidates: [...candidates] };
  return { kind: "unmatched", suggestions: suggest(t, key) };
}

const sqlCache = new Map<GeoId, string>();

/**
 * A DuckDB expression that evaluates to the region id an expression of any type names, drawn or
 * not drawn, or NULL for NULL, unmatched and ambiguous values; it agrees with matchRegion.
 */
export function regionKeySql(geo: GeoId, expr: string): string {
  let entries = sqlCache.get(geo);
  if (entries === undefined) {
    entries = literal(
      regionAliases(geo)
        .map(([key, id]) => `${key}\t${id}`)
        .join("\n"),
    );
    sqlCache.set(geo, entries);
  }
  // DuckDB binds each entry of a MAP or list literal on every statement (about 0.1 s for the
  // county aliases); one string literal split at run time keeps that to a few milliseconds. Keys
  // compare as bytes, since a VARCHAR comparison takes the column's collation.
  return `(SELECT split_part("__hm_alias", chr(9), 2) FROM unnest(string_split(${entries}, chr(10))) AS "__hm_aliases"("__hm_alias") WHERE encode(split_part("__hm_alias", chr(9), 1)) = encode(${normalizeRegionKeySql(expr)}))`;
}
