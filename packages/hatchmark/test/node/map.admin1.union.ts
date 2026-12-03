import { readFile } from "node:fs/promises";
import path from "node:path";
import type { DashboardData, MapData } from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { customRangeDashboard, type PeriodData } from "../../src/compiler/period-data.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { Oracle, removeProjects, writeProject } from "./fixture.js";

type Status = "matched" | "not_drawn" | "unmatched";
type T = [Status, string | null];
const M = (id: string): T => ["matched", id];
const ND = (id: string): T => ["not_drawn", id];
const U: T = ["unmatched", null];

const many = (raws: string[], t: T): [string, T][] => raws.map((r) => [r, t]);

const FR: [string, T][] = [
  ...many(
    ["FR-IDF", "Île-de-France", "ILE DE FRANCE", "ile-de-france", "11", "IDF", "Paris Region"],
    M("FR-IDF"),
  ),
  ...many(["Auvergne-Rhône-Alpes", "84", "FR-ARA", "auvergne rhone alpes"], M("FR-ARA")),
  ...many(["Corse", "FR-COR", "FR-20R", "94", "Corsica"], M("FR-20R")),
  ...many(["Guadeloupe", "FR-971", "01", "1", "971"], M("FR-971")),
  ...many(["La Réunion", "Reunion", "04", "FR-974"], M("FR-974")),
  ...many(["Grand Est", "Grand-Est", "44"], M("FR-GES")),
  ...many(["PACA", "Provence-Alpes-Côte d'Azur", "Provence-Alpes-Côte d’Azur", "93"], M("FR-PAC")),
  ...many(["Centre", "Centre-Val de Loire", "24"], M("FR-CVL")),
  ...many(["Alsace", "42"], ND("42")),
  ...many(["Rhône-Alpes", "82"], ND("82")),
  ...many(["Picardie", "Picardy"], ND("22")),
  ...many(["Haute-Normandie"], ND("23")),
  ...many(["FR-GP", "GP"], M("FR-971")),
  ...many(["FR-J"], M("FR-IDF")),
  ...many(["FR-E", "Bretagne"], M("FR-BRE")),
  ...many(["FR-A"], ND("42")),
  ...many(["FR-V"], ND("82")),
  ...many(["Paris", "Atlantis", "05", "A", "E", "J"], U),
];
const JP: [string, T][] = [
  ...many(
    ["東京都", " 東京都 ", "Tokyo", "TOKYO", "Tōkyō", "13", "JP-13", "Tokyo-to", "東京"],
    M("JP-13"),
  ),
  ...many(["大阪府", "Osaka", "Ōsaka", "27", "JP-27", "Osaka-fu"], M("JP-27")),
  ...many(["北海道", " 北海道\t", "Hokkaido", "1", "01", "JP-01"], M("JP-01")),
  ...many(["愛知県", "Aichi", "Aichi-ken", "23"], M("JP-23")),
  ...many(["沖縄県", "Okinawa", "47"], M("JP-47")),
  ...many(["京都府", "京都", "Kyoto"], M("JP-26")),
  ...many(["　北海道", "\u00a0北海道\u3000"], M("JP-01")),
  ...many(["Kouchi", "48", "JP-1", "とうきょう", "\u300013\u3000", "\u00a001"], U),
];
const IND: [string, T][] = [
  ...many(["Odisha", "Orissa", "IN-OR", "IN-OD", "OR", "OD"], M("IN-OD")),
  ...many(["Telangana", "IN-TG", "TG", "IN-TS"], M("IN-TS")),
  ...many(["Uttarakhand", "Uttaranchal", "IN-UT", "UT", "IN-UK"], M("IN-UK")),
  ...many(["Maharashtra", "MAHARASHTRA", "IN-MH", "MH", "Mahārāshtra"], M("IN-MH")),
  ...many(["Delhi", "NCT of Delhi", "New Delhi", "IN-DL"], M("IN-DL")),
  ...many(["Dadra and Nagar Haveli and Daman and Diu", "IN-DH", "DNHDD"], M("IN-DH")),
  ...many(["Jammu and Kashmir", "J&K", "Jammu & Kashmir"], M("IN-JK")),
  ...many(["Daman and Diu", "IN-DD"], ND("IN-DD")),
  ...many(["Dadra and Nagar Haveli", "DN"], ND("IN-DN")),
  ...many(["Tamilnadu", "महाराष्ट्र"], U),
];
const MX: [string, T][] = [
  ...many(
    ["CDMX", "Ciudad de México", "Mexico City", "MX-DIF", "DF", "09", "Distrito Federal"],
    M("MX-CMX"),
  ),
  ...many(["México", "Estado de México", "Edomex", "15", "MX-MEX"], M("MX-MEX")),
  ...many(["Nuevo León", "NL", "19"], M("MX-NLE")),
  ...many(["Jalisco", "14"], M("MX-JAL")),
  ...many(["Brasília", "33"], U),
];
const DE: [string, T][] = [
  ...many(["Bayern", "Bavaria", "09", "9", "DE-BY", "BY"], M("DE-BY")),
  ...many(["Baden-Württemberg", "Baden-Wuerttemberg", "BADEN-WURTTEMBERG", "08", "8"], M("DE-BW")),
  ...many(["NRW", "Nordrhein-Westfalen", "05"], M("DE-NW")),
  ...many(["Berlin", "11", "BE"], M("DE-BE")),
  ...many(["Thüringen", "Thueringen", "16"], M("DE-TH")),
  ...many(["17", "Preußen"], U),
];
const AGS: [string, T][] = [
  ["9.0", M("DE-BY")],
  ["1.0", M("DE-SH")],
  ["16.0", M("DE-TH")],
  ["17.0", U],
  ["8.5", U],
];
const JIS: [string, T][] = [
  ["1", M("JP-01")],
  ["13", M("JP-13")],
  ["47", M("JP-47")],
  ["48", U],
  ["0", U],
];
type UK = [string, T, T];
const UKV: UK[] = [
  ["England", M("GB-ENG"), U],
  ["GB-ENG", M("GB-ENG"), U],
  ["E92000001", M("GB-ENG"), U],
  ["London", U, M("TLI")],
  ["TLI", U, M("TLI")],
  ["UKI", U, M("TLI")],
  ["E12000007", U, M("TLI")],
  ["North East", U, M("TLC")],
  ["Yorkshire & The Humber", U, M("TLE")],
  ["East of England", U, M("TLH")],
  ["Wales", M("GB-WLS"), M("TLL")],
  ["Cymru", M("GB-WLS"), M("TLL")],
  ["GB-WLS", M("GB-WLS"), M("TLL")],
  ["W92000004", M("GB-WLS"), M("TLL")],
  ["Scotland", M("GB-SCT"), M("TLM")],
  ["TLM", M("GB-SCT"), M("TLM")],
  ["UKM", M("GB-SCT"), M("TLM")],
  ["NI", M("GB-NIR"), M("TLN")],
  ["Northern Ireland", M("GB-NIR"), M("TLN")],
  ["United Kingdom", U, U],
];

const COLS: Record<string, { geo: string; truth: [string, T][] }[]> = {
  fr: [{ geo: "france-regions", truth: FR }],
  jp: [{ geo: "japan-prefectures", truth: JP }],
  ind: [{ geo: "india-states", truth: IND }],
  mx: [{ geo: "mexico-states", truth: MX }],
  de: [{ geo: "germany-states", truth: DE }],
  ags: [{ geo: "germany-states", truth: AGS }],
  jis: [{ geo: "japan-prefectures", truth: JIS }],
  uk: [
    { geo: "uk-nations", truth: UKV.map(([r, n]) => [r, n]) },
    { geo: "uk-regions", truth: UKV.map(([r, , g]) => [r, g]) },
  ],
};
const SESSION_COLS = ["fr", "jp", "ind"];

function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = seeded(314);
const pick = <X>(l: readonly X[]) => l[Math.floor(rand() * l.length)] as X;
const cell = (v: string | null) =>
  v === null ? "" : /[",\s]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v;
const DAY = 86_400_000;
const addDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const FIRST = "2026-09-01";
const LAST = "2026-11-29";
const span = (Date.parse(LAST) - Date.parse(FIRST)) / DAY + 1;
const day = () => addDays(FIRST, Math.floor(rand() * span));
const raw = (col: string) =>
  rand() < 0.03 ? null : pick((COLS[col] as { truth: [string, T][] }[])[0]!.truth)[0];

const SWEEP = process.env.HM_SWEEP === "full";
const N = SWEEP ? 40000 : 1500;
const LIMIT = SWEEP ? 3_600_000 : 600_000;
function generate() {
  const cols = Object.keys(COLS);
  const orders = [
    ["order_id", "ordered_at", "status", "channel", "customer_id", "amount", ...cols].join(","),
  ];
  for (let i = 1; i <= N; i++) {
    const amount =
      rand() < 0.03 ? null : ((rand() < 0.05 ? -1 : 1) * (1 + rand() * 500)).toFixed(2);
    orders.push(
      [
        String(i),
        i === 1 ? LAST : day(),
        rand() < 0.85 ? "paid" : "refunded",
        pick(["web", "store", "app"]),
        `c${Math.floor(rand() * 250)}`,
        amount,
        ...cols.map(raw),
      ]
        .map(cell)
        .join(","),
    );
  }
  const sessions = [["session_id", "started_at", "channel", ...SESSION_COLS].join(",")];
  for (let i = 1; i <= Math.round(N * 0.8); i++)
    sessions.push(
      [String(i), i === 1 ? LAST : day(), pick(["web", "store", "app"]), ...SESSION_COLS.map(raw)]
        .map(cell)
        .join(","),
    );
  return { orders: `${orders.join("\n")}\n`, sessions: `${sessions.join("\n")}\n` };
}

const paid = [{ column: "status", op: "eq", value: "paid" }];
const m = (s: Record<string, unknown>) => ({
  label: "Metric",
  format: { type: "number" },
  better: "up",
  ...s,
});
const O = { type: "aggregate", table: "orders", time: "ordered_at" };
const METRICS: Record<string, Record<string, unknown>> = {
  revenue: m({ ...O, aggregate: "sum", column: "amount", filters: paid }),
  orders: m({ ...O, aggregate: "count", filters: paid }),
  customers: m({ ...O, aggregate: "count_distinct", column: "customer_id", filters: paid }),
  largest: m({ ...O, aggregate: "max", column: "amount", filters: paid }),
  avg_sale: m({ ...O, aggregate: "avg", column: "amount", filters: paid }),
  sessions: m({ type: "aggregate", table: "sessions", time: "started_at", aggregate: "count" }),
  aov: m({ type: "ratio", numerator: "revenue", denominator: "orders" }),
  rpc: m({ type: "ratio", numerator: "revenue", denominator: "customers" }),
  conversion: m({ type: "ratio", numerator: "orders", denominator: "sessions" }),
};
const P = "x.status = 'paid'";
const LEAF: Record<
  string,
  { table: string; time: string; agg: string; filter: string; additive: boolean; zero: boolean }
> = {
  revenue: {
    table: "orders",
    time: "ordered_at",
    agg: "sum(x.amount::DOUBLE)",
    filter: P,
    additive: true,
    zero: true,
  },
  orders: {
    table: "orders",
    time: "ordered_at",
    agg: "count(*)",
    filter: P,
    additive: true,
    zero: true,
  },
  customers: {
    table: "orders",
    time: "ordered_at",
    agg: "count(DISTINCT x.customer_id)",
    filter: P,
    additive: false,
    zero: true,
  },
  largest: {
    table: "orders",
    time: "ordered_at",
    agg: "max(x.amount::DOUBLE)",
    filter: P,
    additive: false,
    zero: false,
  },
  avg_sale: {
    table: "orders",
    time: "ordered_at",
    agg: "avg(x.amount::DOUBLE)",
    filter: P,
    additive: false,
    zero: false,
  },
  sessions: {
    table: "sessions",
    time: "started_at",
    agg: "count(*)",
    filter: "TRUE",
    additive: true,
    zero: true,
  },
};
const RATIO: Record<string, [string, string]> = {
  aov: ["revenue", "orders"],
  rpc: ["revenue", "customers"],
  conversion: ["orders", "sessions"],
};
const leaves = (v: string) => RATIO[v] ?? [v];

interface MapSpec {
  id: string;
  geo: string;
  column: string;
  value: string;
}
const ms = (column: string, geo: string, values: string[]): MapSpec[] =>
  values.map((value) => ({
    id: `${column}_${geo.replaceAll("-", "_")}_${value}`,
    geo,
    column,
    value,
  }));
const FULL = ["revenue", "orders", "customers", "largest", "avg_sale", "aov", "rpc", "conversion"];
const MAPS: MapSpec[] = [
  ...ms("fr", "france-regions", FULL),
  ...ms("jp", "japan-prefectures", FULL),
  ...ms("ind", "india-states", FULL),
  ...ms("uk", "uk-nations", ["revenue", "customers"]),
  ...ms("uk", "uk-regions", ["revenue", "rpc"]),
  ...ms("mx", "mexico-states", ["revenue", "customers", "aov"]),
  ...ms("de", "germany-states", ["revenue", "aov"]),
  ...ms("ags", "germany-states", ["revenue"]),
  ...ms("jis", "japan-prefectures", ["revenue", "customers"]),
];
const PERIOD = {
  type: "period",
  id: "period",
  options: [
    { last: 7, unit: "day" },
    { last: 30, unit: "day" },
    { to_date: "month" },
    { last: 90, unit: "day" },
  ],
  default: { last: 30, unit: "day" },
};
interface Sel {
  column: string;
  geo: string;
  values: string[];
}
interface Dash {
  maps: MapSpec[];
  sel: Sel[];
  channels?: string[];
  filters: unknown[];
}
const UKMAPS = [
  ...ms(
    "uk",
    "uk-nations",
    ["revenue", "customers", "conversion_x"].filter((v) => v !== "conversion_x"),
  ),
  ...ms("uk", "uk-regions", ["revenue", "rpc", "customers"]),
];
const ukSel = (v: string): Dash => ({
  maps: [...UKMAPS, ...ms("fr", "france-regions", ["revenue"])],
  sel: [{ column: "uk", geo: "any", values: [v] }],
  filters: [PERIOD, { type: "select", id: "uk", column: "uk", default: v }],
});
const DASH: Record<string, Dash> = {
  all: {
    maps: [
      ...UKMAPS,
      ...ms("fr", "france-regions", ["revenue", "customers", "aov"]),
      ...ms("jis", "japan-prefectures", ["revenue"]),
      ...ms("mx", "mexico-states", ["revenue"]),
      ...(SWEEP ? ms("ind", "india-states", ["revenue", "rpc"]) : []),
    ],
    sel: [],
    filters: [PERIOD],
  },
  uk_wales: ukSel("Wales"),
  uk_london: ukSel("London"),
  ...(SWEEP
    ? { uk_england: ukSel("England"), uk_tlm: ukSel("TLM"), uk_cymru: ukSel("Cymru") }
    : {}),
  fr_sel: {
    maps: [...ms("fr", "france-regions", ["revenue", "customers", "rpc", "conversion"]), ...UKMAPS],
    sel: [{ column: "fr", geo: "any", values: ["Île-de-France"] }],
    filters: [PERIOD, { type: "select", id: "fr", column: "fr", default: "Île-de-France" }],
  },
  jis_sel: {
    maps: [
      ...ms("jis", "japan-prefectures", ["revenue", "customers"]),
      ...ms("jp", "japan-prefectures", ["revenue"]),
    ],
    sel: [{ column: "jis", geo: "any", values: ["13"] }],
    filters: [PERIOD, { type: "select", id: "jis", column: "jis", default: 13 }],
  },
  jp_sel: {
    maps: [
      ...ms("jp", "japan-prefectures", SWEEP ? FULL : ["revenue", "customers", "conversion"]),
      ...ms("fr", "france-regions", ["revenue", "conversion"]),
    ],
    sel: [{ column: "jp", geo: "any", values: ["東京都"] }],
    channels: ["web", "app"],
    filters: [
      PERIOD,
      { type: "select", id: "jp", column: "jp", default: "東京都" },
      { type: "select", id: "channel", column: "channel", multiple: true, default: ["web", "app"] },
    ],
  },
  mx_sel: {
    maps: ms("mx", "mexico-states", ["revenue", "customers", "aov"]),
    sel: [{ column: "mx", geo: "any", values: ["DF"] }],
    filters: [PERIOD, { type: "select", id: "mx", column: "mx", default: "DF" }],
  },
  ...(SWEEP
    ? {
        ind_sel: {
          maps: [...ms("ind", "india-states", FULL), ...ms("mx", "mexico-states", ["revenue"])],
          sel: [{ column: "ind", geo: "any", values: ["Orissa"] }],
          filters: [PERIOD, { type: "select", id: "ind", column: "ind", default: "Orissa" }],
        },
        nd_sel: {
          maps: [
            ...ms("ind", "india-states", ["revenue", "customers", "conversion"]),
            ...ms("mx", "mexico-states", ["revenue"]),
          ],
          sel: [{ column: "ind", geo: "any", values: ["Daman and Diu"] }],
          filters: [PERIOD, { type: "select", id: "ind", column: "ind", default: "Daman and Diu" }],
        },
      }
    : {}),
};

let root = "";
let db: Oracle;
let report: { diagnostics: { code: string; message: string }[] };
const payloads: Record<string, PeriodData> = {};
const exec = async (args: string[]) => {
  let out = "";
  const code = await cli([...args, "--cwd", root], {
    stdout: (t) => {
      out += t;
    },
    stderr: () => {},
    cwd: root,
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, json: JSON.parse(out.trim().split("\n").pop() ?? "null") };
};

interface Win {
  start: string;
  end: string;
}
const NUMERIC = new Set(["ags", "jis"]);
const keyOf = (col: string, k: unknown) =>
  k === null || k === undefined ? null : NUMERIC.has(col) ? String(Number(k)) : String(k);

function where(table: string, time: string, w: Win, d: Dash): string {
  const parts = [`x.${time}::DATE >= DATE '${w.start}'`, `x.${time}::DATE < DATE '${w.end}'`];
  if (d.channels) parts.push(`x.channel IN (${d.channels.map((c) => `'${c}'`).join(", ")})`);
  for (const s of d.sel) {
    if (table === "sessions" && !SESSION_COLS.includes(s.column)) continue;
    const vals = s.values.map((v) => `'${v.replaceAll("'", "''")}'`).join(", ");
    const c = `'${s.column}'`;
    parts.push(
      "(x." +
        s.column +
        " IN (SELECT t.raw FROM truth t JOIN truth p ON p.col = t.col AND p.geo = t.geo AND p.id = t.id WHERE t.col = " +
        c +
        " AND t.status <> 'unmatched' AND p.raw IN (" +
        vals +
        "))" +
        " OR x." +
        s.column +
        " IN (SELECT v FROM (VALUES " +
        s.values.map((v) => `('${v.replaceAll("'", "''")}')`).join(", ") +
        ") q(v) WHERE v NOT IN (SELECT raw FROM truth WHERE col = " +
        c +
        " AND status <> 'unmatched' AND raw IS NOT NULL)))",
    );
  }
  return parts.join(" AND ");
}

async function leafBy(s: MapSpec, leaf: string, w: Win, d: Dash) {
  const L = LEAF[leaf]!;
  const rows = await db.rows(
    "SELECT t.id, " +
      L.agg +
      " AS v FROM " +
      L.table +
      " x JOIN truth t ON t.col = '" +
      s.column +
      "' AND t.geo = '" +
      s.geo +
      "' AND t.raw IS NOT DISTINCT FROM x." +
      s.column +
      " WHERE t.status = 'matched' AND " +
      L.filter +
      " AND " +
      where(L.table, L.time, w, d) +
      " GROUP BY ROLLUP (t.id)",
  );
  const by = new Map<string | null, number | null>();
  for (const r of rows) by.set((r.id as string | null) ?? null, r.v === null ? null : Number(r.v));
  if (!by.has(null)) by.set(null, L.zero ? 0 : null);
  return by;
}

async function expected(s: MapSpec, w: Win, d: Dash) {
  const [a, b] = leaves(s.value) as [string, string | undefined];
  const num = await leafBy(s, a, w, d);
  const den = b === undefined ? undefined : await leafBy(s, b, w, d);
  const ids = new Set([...num.keys(), ...(den?.keys() ?? [])]);
  const regions = new Map<string, number | null>();
  let total: number | null = null;
  for (const id of ids) {
    let v = num.get(id) ?? (LEAF[a]!.zero ? 0 : null);
    if (den !== undefined) {
      const dv = den.get(id) ?? (LEAF[b as string]!.zero ? 0 : null);
      v = v === null || dv === null || dv === 0 ? null : v / dv;
    }
    if (id === null) total = v;
    else regions.set(id, v);
  }
  const match = new Map<string | null, { rows: number; status: Status; id: string | null }>();
  const tables = [...new Set(leaves(s.value).map((l) => LEAF[l]!.table))];
  for (const table of tables) {
    const own = leaves(s.value).filter((l) => LEAF[l]!.table === table);
    const L = LEAF[own[0]!]!;
    const filt = own.map((l) => LEAF[l]!.filter).join(" OR ");
    const rows = await db.rows(
      "SELECT x." +
        s.column +
        " AS k, t.status, t.id, count(*) AS n FROM " +
        table +
        " x LEFT JOIN truth t ON t.col = '" +
        s.column +
        "' AND t.geo = '" +
        s.geo +
        "' AND t.raw IS NOT DISTINCT FROM x." +
        s.column +
        " WHERE " +
        where(table, L.time, w, d) +
        " AND (" +
        filt +
        ") GROUP BY ALL",
    );
    for (const r of rows) {
      if (r.status === null) throw new Error(`no truth for ${String(r.k)} in ${s.column}`);
      const k = keyOf(s.column, r.k);
      const prev = match.get(k);
      match.set(k, {
        rows: (prev?.rows ?? 0) + Number(r.n),
        status: r.status as Status,
        id: (r.id as string | null) ?? null,
      });
    }
  }
  return { regions, total, additive: b === undefined && LEAF[a]!.additive, match };
}

const close = (x: unknown, y: unknown) =>
  (x ?? null) === null || (y ?? null) === null
    ? (x ?? null) === (y ?? null)
    : Math.abs((x as number) - (y as number)) <= 1e-9 * Math.max(1, Math.abs(y as number));

async function compare(
  map: MapData | undefined,
  s: MapSpec,
  w: Win,
  d: Dash,
  distinctNull = false,
): Promise<string[]> {
  if (map === undefined) return ["no map"];
  const e = await expected(s, w, d);
  const out: string[] = [];
  const got = new Map(map.regions.map((r) => [r.id, r]));
  for (const [id, v] of e.regions) {
    const g = got.get(id);
    const want = distinctNull ? null : v;
    if (g === undefined) {
      if (want !== null && want !== 0) out.push(`${id}: missing, oracle ${want}`);
    } else if (!close(g.value, want)) out.push(`${id}: ${g.value} oracle ${want}`);
  }
  for (const id of got.keys())
    if (!e.regions.has(id) && got.get(id)?.value !== null && got.get(id)?.value !== 0)
      out.push(`${id}: on map, oracle none (${got.get(id)?.value})`);
  if (!close(map.total, distinctNull ? null : e.total))
    out.push(`total ${map.total} oracle ${e.total}`);
  if (!distinctNull) {
    if (map.additive !== e.additive) out.push(`additive ${map.additive}`);
    for (const r of map.regions)
      if (e.additive && typeof r.value === "number" && e.total) {
        if (!close(r.share, r.value / e.total))
          out.push(`${r.id}: share ${r.share} oracle ${r.value / e.total}`);
      }
  }
  const rep = new Map(map.match.map((x) => [keyOf(s.column, x.key), x]));
  for (const [k, x] of e.match) {
    const g = rep.get(k);
    if (g === undefined) {
      out.push(`${JSON.stringify(k)}: ${x.rows} rows missing from match report`);
      continue;
    }
    if (g.rows !== x.rows) out.push(`${JSON.stringify(k)}: report rows ${g.rows} oracle ${x.rows}`);
    const want = x.status === "matched" ? x.id : null;
    if (g.region !== want)
      out.push(`${JSON.stringify(k)}: report region ${g.region} oracle ${want} (${x.status})`);
  }
  for (const [k, g] of rep)
    if (!e.match.has(k) && g.rows !== 0)
      out.push(`${JSON.stringify(k)}: report has ${g.rows} rows, oracle none`);
  return out;
}

const mapsOf = (data: DashboardData) =>
  new Map(data.blocks.filter((b): b is MapData => b.type === "map").map((b) => [b.id, b]));

export const PARTS = {
  uk: ["uk_wales", "uk_london", "uk_england", "uk_tlm", "uk_cymru"],
  japanMexico: ["jp_sel", "jis_sel", "mx_sel"],
  allFranceIndia: ["all", "fr_sel", "ind_sel", "nd_sel"],
} as const;
const SWEEP_ONLY = new Set(["uk_england", "uk_tlm", "uk_cymru", "ind_sel", "nd_sel"]);
const owners = Object.values(PARTS).flat() as string[];
for (const name of Object.keys(DASH))
  if (owners.filter((n) => n === name).length !== 1)
    throw new Error(`dashboard ${name} must belong to exactly one part`);

export function defineUnionSuite(part: readonly string[]): void {
  const owned = Object.fromEntries(Object.entries(DASH).filter(([n]) => part.includes(n)));
  const buildable = Object.fromEntries(
    Object.entries(DASH).filter(([n]) => n === "all" || n in owned),
  );
  beforeAll(async () => {
    const data = generate();
    const files: Record<string, unknown> = {
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Admin1 oracle",
        timezone: "UTC",
        sources: {
          orders: { type: "csv", path: "orders.csv" },
          sessions: { type: "csv", path: "sessions.csv" },
        },
      },
      "orders.csv": data.orders,
      "sessions.csv": data.sessions,
    };
    for (const [n, s] of Object.entries(METRICS)) files[`metrics/${n}.yaml`] = s;
    for (const [n, d] of Object.entries(buildable))
      files[`dashboards/${n}.yaml`] = {
        title: n,
        period: { asOf: "latest_data", range: "last_30_days", compare: "none" },
        filters: d.filters,
        blocks: d.maps.map((s) => ({
          type: "map",
          id: s.id,
          geo: s.geo,
          region: s.column,
          value: s.value,
        })),
      };
    root = (await writeProject(files)).root;
    const built = await exec(["build", "--json"]);
    report = built.json;
    if (built.code !== 0)
      throw new Error(
        JSON.stringify(
          report.diagnostics.filter((x) => (x as { severity?: string }).severity === "error"),
        ).slice(0, 4000),
      );
    for (const n of Object.keys(buildable)) {
      const page = await readFile(path.join(root, "dist", n, "index.html"), "utf8");
      const p = /<script type="application\/json" data-hm-periods>(.*?)<\/script>/s.exec(page);
      if (!p) throw new Error(`no periods payload in ${n}`);
      payloads[n] = JSON.parse(p[1] as string);
    }
    db = await Oracle.open();
    for (const t of ["orders", "sessions"])
      await db.run(
        `CREATE TABLE ${t} AS SELECT * FROM read_csv('${path.join(root, `${t}.csv`)}', all_varchar = true)`,
      );
    await db.run(
      "CREATE TABLE truth (col VARCHAR, geo VARCHAR, raw VARCHAR, status VARCHAR, id VARCHAR)",
    );
    const lit = (v: unknown) => (v === null ? "NULL" : `'${String(v).replaceAll("'", "''")}'`);
    const rows: string[] = [];
    for (const [col, gs] of Object.entries(COLS))
      for (const { geo, truth } of gs) {
        for (const [r, [st, id]] of truth)
          rows.push(`(${[col, geo, r, st, id].map(lit).join(", ")})`);
        rows.push(`(${[col, geo, null, "unmatched", null].map(lit).join(", ")})`);
      }
    await db.run(`INSERT INTO truth VALUES ${rows.join(", ")}`);
    const dupes = await db.rows(
      "SELECT col, geo, raw, count(*) n FROM truth GROUP BY ALL HAVING n > 1",
    );
    if (dupes.length) throw new Error(`truth dupes ${JSON.stringify(dupes)}`);
  }, LIMIT);

  afterAll(async () => {
    db?.close();
    await removeProjects();
  });

  describe("admin-1 maps against an independent union oracle", () => {
    it(
      "every dashboard, every preset: values, totals, shares and the match report",
      async () => {
        const problems: string[] = [];
        for (const [name, d] of Object.entries(owned)) {
          for (const [key, data] of Object.entries(payloads[name]!.presets)) {
            for (const s of d.maps) {
              const map = mapsOf(data as DashboardData).get(s.id);
              const w = map?.window as Win | undefined;
              if (w === undefined) {
                problems.push(`${name}/${key}/${s.id}: no window`);
                continue;
              }
              for (const p of await compare(map, s, w, d))
                problems.push(`${name}/${key}/${s.id}: ${p}`);
            }
          }
        }
        expect(problems.slice(0, 80)).toEqual([]);
      },
      LIMIT,
    );

    it(
      "custom ranges recompute from day cubes like the oracle",
      async () => {
        const problems: string[] = [];
        for (const name of Object.keys(owned)) {
          const p = payloads[name]!;
          if (!p.custom) {
            problems.push(`${name}: no custom`);
            continue;
          }
          const sp = p.custom.span;
          const wins: Win[] = [
            { start: "2026-11-01", end: "2026-11-15" },
            { start: "2026-10-10", end: "2026-10-11" },
            { start: sp.start, end: sp.end },
            { start: "2026-11-29", end: "2026-11-30" },
          ].filter((w) => w.start >= sp.start && w.end <= sp.end && w.start < w.end);
          for (const w of wins) {
            const data = customRangeDashboard(p.custom, p.filter, w);
            for (const s of owned[name]!.maps) {
              const distinct = leaves(s.value).includes("customers");
              for (const x of await compare(mapsOf(data).get(s.id), s, w, owned[name]!, distinct))
                problems.push(`${name} ${w.start}..${w.end}/${s.id}: ${x}`);
            }
          }
        }
        expect(problems.slice(0, 80)).toEqual([]);
      },
      LIMIT,
    );

    it("selected region equals the unfiltered value in every geography that reads the column", () => {
      const all = mapsOf(payloads.all!.presets.last_30_days as DashboardData);
      const out: string[] = [];
      const chk = (dash: string, id: string, region: string) => {
        if (!(dash in DASH)) {
          if (!SWEEP_ONLY.has(dash) || SWEEP) out.push(`BAD ${dash}: no such dashboard`);
          return;
        }
        if (!(dash in owned)) return;
        if (payloads[dash] === undefined) {
          out.push(`BAD ${dash}: not built`);
          return;
        }
        const sel = mapsOf(payloads[dash]!.presets.last_30_days as DashboardData)
          .get(id)
          ?.regions.find((r) => r.id === region)?.value;
        const base = all.get(id)?.regions.find((r) => r.id === region)?.value;
        out.push(
          `${(close(sel, base) ? "ok " : "BAD ") + dash}/${id}/${region}: ${sel} vs ${base}`,
        );
      };
      for (const d of ["uk_wales", "uk_cymru"]) {
        chk(d, "uk_uk_nations_revenue", "GB-WLS");
        chk(d, "uk_uk_regions_revenue", "TLL");
        chk(d, "uk_uk_regions_rpc", "TLL");
        chk(d, "uk_uk_nations_customers", "GB-WLS");
      }
      chk("uk_london", "uk_uk_regions_revenue", "TLI");
      chk("uk_england", "uk_uk_nations_revenue", "GB-ENG");
      chk("uk_tlm", "uk_uk_nations_revenue", "GB-SCT");
      chk("uk_tlm", "uk_uk_regions_revenue", "TLM");
      chk("fr_sel", "fr_france_regions_revenue", "FR-IDF");
      chk("fr_sel", "fr_france_regions_customers", "FR-IDF");
      chk("mx_sel", "mx_mexico_states_revenue", "MX-CMX");
      chk("ind_sel", "ind_india_states_revenue", "IN-OD");
      chk("ind_sel", "ind_india_states_rpc", "IN-OD");
      expect(out.filter((x) => x.startsWith("BAD"))).toEqual([]);
      expect(out.length).toBeGreaterThan(0);
    });
  });
}
