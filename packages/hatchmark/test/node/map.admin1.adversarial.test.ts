import { readFile } from "node:fs/promises";
import path from "node:path";
import type { DashboardData, MapData } from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { matchReports } from "../../src/compiler/map-report.js";
import { matchRegion, regionKeySql } from "../../src/geo/aliases.js";
import { GEOGRAPHY_DATA } from "../../src/geo/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import NATURAL_EARTH from "../fixtures/natural-earth-admin1.json" with { type: "json" };
import { buildProject, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const SWEEP = process.env.HM_SWEEP === "full";

type Geo =
  | "canada-provinces"
  | "uk-nations"
  | "uk-regions"
  | "germany-states"
  | "france-regions"
  | "australia-states"
  | "india-states"
  | "brazil-states"
  | "mexico-states"
  | "japan-prefectures";

type Iso = [id: string, names: string[], code?: string];

const ISO: Record<Geo, Iso[]> = {
  "canada-provinces": [
    ["CA-AB", ["Alberta"], "48"],
    ["CA-BC", ["British Columbia", "Colombie-Britannique"], "59"],
    ["CA-MB", ["Manitoba"], "46"],
    ["CA-NB", ["New Brunswick", "Nouveau-Brunswick"], "13"],
    ["CA-NL", ["Newfoundland and Labrador", "Terre-Neuve-et-Labrador"], "10"],
    ["CA-NS", ["Nova Scotia", "Nouvelle-Écosse"], "12"],
    ["CA-NT", ["Northwest Territories", "Territoires du Nord-Ouest"], "61"],
    ["CA-NU", ["Nunavut"], "62"],
    ["CA-ON", ["Ontario"], "35"],
    ["CA-PE", ["Prince Edward Island", "Île-du-Prince-Édouard"], "11"],
    ["CA-QC", ["Quebec", "Québec"], "24"],
    ["CA-SK", ["Saskatchewan"], "47"],
    ["CA-YT", ["Yukon"], "60"],
  ],
  "uk-nations": [
    ["GB-ENG", ["England", "E92000001"]],
    ["GB-NIR", ["Northern Ireland", "N92000002"]],
    ["GB-SCT", ["Scotland", "S92000003"]],
    ["GB-WLS", ["Wales", "Cymru", "W92000004"]],
  ],
  "uk-regions": [
    ["TLC", ["North East (England)", "North East", "E12000001", "UKC"]],
    ["TLD", ["North West (England)", "North West", "E12000002", "UKD"]],
    ["TLE", ["Yorkshire and The Humber", "E12000003", "UKE"]],
    ["TLF", ["East Midlands (England)", "East Midlands", "E12000004", "UKF"]],
    ["TLG", ["West Midlands (England)", "West Midlands", "E12000005", "UKG"]],
    ["TLH", ["East", "East of England", "E12000006", "UKH"]],
    ["TLI", ["London", "E12000007", "UKI"]],
    ["TLJ", ["South East (England)", "South East", "E12000008", "UKJ"]],
    ["TLK", ["South West (England)", "South West", "E12000009", "UKK"]],
    ["TLL", ["Wales", "W92000004", "UKL"]],
    ["TLM", ["Scotland", "S92000003", "UKM"]],
    ["TLN", ["Northern Ireland", "N92000002", "UKN"]],
  ],
  "germany-states": [
    ["DE-BB", ["Brandenburg"], "12"],
    ["DE-BE", ["Berlin"], "11"],
    ["DE-BW", ["Baden-Württemberg"], "08"],
    ["DE-BY", ["Bayern", "Bavaria"], "09"],
    ["DE-HB", ["Bremen"], "04"],
    ["DE-HE", ["Hessen", "Hesse"], "06"],
    ["DE-HH", ["Hamburg"], "02"],
    ["DE-MV", ["Mecklenburg-Vorpommern"], "13"],
    ["DE-NI", ["Niedersachsen", "Lower Saxony"], "03"],
    ["DE-NW", ["Nordrhein-Westfalen", "North Rhine-Westphalia"], "05"],
    ["DE-RP", ["Rheinland-Pfalz", "Rhineland-Palatinate"], "07"],
    ["DE-SH", ["Schleswig-Holstein"], "01"],
    ["DE-SL", ["Saarland"], "10"],
    ["DE-SN", ["Sachsen", "Saxony"], "14"],
    ["DE-ST", ["Sachsen-Anhalt", "Saxony-Anhalt"], "15"],
    ["DE-TH", ["Thüringen", "Thuringia"], "16"],
  ],
  "france-regions": [
    ["FR-ARA", ["Auvergne-Rhône-Alpes"], "84"],
    ["FR-BFC", ["Bourgogne-Franche-Comté"], "27"],
    ["FR-BRE", ["Bretagne", "Brittany", "FR-E"], "53"],
    ["FR-CVL", ["Centre-Val de Loire", "FR-F"], "24"],
    ["FR-20R", ["Corse", "Corsica", "FR-COR", "FR-H"], "94"],
    ["FR-GES", ["Grand Est"], "44"],
    ["FR-HDF", ["Hauts-de-France"], "32"],
    ["FR-IDF", ["Île-de-France", "FR-J"], "11"],
    ["FR-NOR", ["Normandie", "Normandy"], "28"],
    ["FR-NAQ", ["Nouvelle-Aquitaine"], "75"],
    ["FR-OCC", ["Occitanie", "Occitania"], "76"],
    ["FR-PDL", ["Pays-de-la-Loire", "Pays de la Loire", "FR-R"], "52"],
    ["FR-PAC", ["Provence-Alpes-Côte-d’Azur", "FR-U"], "93"],
    ["FR-971", ["Guadeloupe", "FR-GP"], "01"],
    ["FR-972", ["Martinique", "FR-MQ"], "02"],
    ["FR-973", ["Guyane", "French Guiana", "FR-GF"], "03"],
    ["FR-974", ["La Réunion", "Réunion", "FR-RE"], "04"],
    ["FR-976", ["Mayotte", "FR-YT"], "06"],
  ],
  "australia-states": [
    ["AU-NSW", ["New South Wales"], "1"],
    ["AU-VIC", ["Victoria"], "2"],
    ["AU-QLD", ["Queensland"], "3"],
    ["AU-SA", ["South Australia"], "4"],
    ["AU-WA", ["Western Australia"], "5"],
    ["AU-TAS", ["Tasmania"], "6"],
    ["AU-NT", ["Northern Territory"], "7"],
    ["AU-ACT", ["Australian Capital Territory"], "8"],
  ],
  "india-states": [
    ["IN-AN", ["Andaman and Nicobar Islands"]],
    ["IN-AP", ["Andhra Pradesh"]],
    ["IN-AR", ["Arunāchal Pradesh"]],
    ["IN-AS", ["Assam"]],
    ["IN-BR", ["Bihār"]],
    ["IN-CH", ["Chandigarh"]],
    ["IN-CG", ["Chhattīsgarh"]],
    ["IN-DH", ["Dādra and Nagar Haveli and Damān and Diu"]],
    ["IN-DL", ["Delhi"]],
    ["IN-GA", ["Goa"]],
    ["IN-GJ", ["Gujarāt"]],
    ["IN-HR", ["Haryāna"]],
    ["IN-HP", ["Himāchal Pradesh"]],
    ["IN-JK", ["Jammu and Kashmīr"]],
    ["IN-JH", ["Jhārkhand"]],
    ["IN-KA", ["Karnātaka"]],
    ["IN-KL", ["Kerala"]],
    ["IN-LA", ["Ladākh"]],
    ["IN-LD", ["Lakshadweep"]],
    ["IN-MP", ["Madhya Pradesh"]],
    ["IN-MH", ["Mahārāshtra"]],
    ["IN-MN", ["Manipur"]],
    ["IN-ML", ["Meghālaya"]],
    ["IN-MZ", ["Mizoram"]],
    ["IN-NL", ["Nāgāland"]],
    ["IN-OD", ["Odisha"]],
    ["IN-PY", ["Puducherry", "Pondicherry"]],
    ["IN-PB", ["Punjab"]],
    ["IN-RJ", ["Rājasthān"]],
    ["IN-SK", ["Sikkim"]],
    ["IN-TN", ["Tamil Nādu"]],
    ["IN-TS", ["Telangāna"]],
    ["IN-TR", ["Tripura"]],
    ["IN-UP", ["Uttar Pradesh"]],
    ["IN-UK", ["Uttarākhand"]],
    ["IN-WB", ["West Bengal"]],
  ],
  "brazil-states": [
    ["BR-AC", ["Acre"], "12"],
    ["BR-AL", ["Alagoas"], "27"],
    ["BR-AP", ["Amapá"], "16"],
    ["BR-AM", ["Amazonas"], "13"],
    ["BR-BA", ["Bahia"], "29"],
    ["BR-CE", ["Ceará"], "23"],
    ["BR-DF", ["Distrito Federal"], "53"],
    ["BR-ES", ["Espírito Santo"], "32"],
    ["BR-GO", ["Goiás"], "52"],
    ["BR-MA", ["Maranhão"], "21"],
    ["BR-MT", ["Mato Grosso"], "51"],
    ["BR-MS", ["Mato Grosso do Sul"], "50"],
    ["BR-MG", ["Minas Gerais"], "31"],
    ["BR-PA", ["Pará"], "15"],
    ["BR-PB", ["Paraíba"], "25"],
    ["BR-PR", ["Paraná"], "41"],
    ["BR-PE", ["Pernambuco"], "26"],
    ["BR-PI", ["Piauí"], "22"],
    ["BR-RJ", ["Rio de Janeiro"], "33"],
    ["BR-RN", ["Rio Grande do Norte"], "24"],
    ["BR-RS", ["Rio Grande do Sul"], "43"],
    ["BR-RO", ["Rondônia"], "11"],
    ["BR-RR", ["Roraima"], "14"],
    ["BR-SC", ["Santa Catarina"], "42"],
    ["BR-SP", ["São Paulo"], "35"],
    ["BR-SE", ["Sergipe"], "28"],
    ["BR-TO", ["Tocantins"], "17"],
  ],
  "mexico-states": [
    ["MX-AGU", ["Aguascalientes"], "01"],
    ["MX-BCN", ["Baja California"], "02"],
    ["MX-BCS", ["Baja California Sur"], "03"],
    ["MX-CAM", ["Campeche"], "04"],
    ["MX-COA", ["Coahuila de Zaragoza", "Coahuila"], "05"],
    ["MX-COL", ["Colima"], "06"],
    ["MX-CHP", ["Chiapas"], "07"],
    ["MX-CHH", ["Chihuahua"], "08"],
    ["MX-CMX", ["Ciudad de México", "Mexico City"], "09"],
    ["MX-DUR", ["Durango"], "10"],
    ["MX-GUA", ["Guanajuato"], "11"],
    ["MX-GRO", ["Guerrero"], "12"],
    ["MX-HID", ["Hidalgo"], "13"],
    ["MX-JAL", ["Jalisco"], "14"],
    ["MX-MEX", ["México", "Estado de México"], "15"],
    ["MX-MIC", ["Michoacán de Ocampo", "Michoacán"], "16"],
    ["MX-MOR", ["Morelos"], "17"],
    ["MX-NAY", ["Nayarit"], "18"],
    ["MX-NLE", ["Nuevo León"], "19"],
    ["MX-OAX", ["Oaxaca"], "20"],
    ["MX-PUE", ["Puebla"], "21"],
    ["MX-QUE", ["Querétaro"], "22"],
    ["MX-ROO", ["Quintana Roo"], "23"],
    ["MX-SLP", ["San Luis Potosí"], "24"],
    ["MX-SIN", ["Sinaloa"], "25"],
    ["MX-SON", ["Sonora"], "26"],
    ["MX-TAB", ["Tabasco"], "27"],
    ["MX-TAM", ["Tamaulipas"], "28"],
    ["MX-TLA", ["Tlaxcala"], "29"],
    ["MX-VER", ["Veracruz de Ignacio de la Llave", "Veracruz"], "30"],
    ["MX-YUC", ["Yucatán"], "31"],
    ["MX-ZAC", ["Zacatecas"], "32"],
  ],
  "japan-prefectures": [
    ["JP-01", ["Hokkaido", "北海道"]],
    ["JP-02", ["Aomori", "青森県"]],
    ["JP-03", ["Iwate", "岩手県"]],
    ["JP-04", ["Miyagi", "宮城県"]],
    ["JP-05", ["Akita", "秋田県"]],
    ["JP-06", ["Yamagata", "山形県"]],
    ["JP-07", ["Fukushima", "福島県"]],
    ["JP-08", ["Ibaraki", "茨城県"]],
    ["JP-09", ["Tochigi", "栃木県"]],
    ["JP-10", ["Gunma", "群馬県"]],
    ["JP-11", ["Saitama", "埼玉県"]],
    ["JP-12", ["Chiba", "千葉県"]],
    ["JP-13", ["Tokyo", "東京都"]],
    ["JP-14", ["Kanagawa", "神奈川県"]],
    ["JP-15", ["Niigata", "新潟県"]],
    ["JP-16", ["Toyama", "富山県"]],
    ["JP-17", ["Ishikawa", "石川県"]],
    ["JP-18", ["Fukui", "福井県"]],
    ["JP-19", ["Yamanashi", "山梨県"]],
    ["JP-20", ["Nagano", "長野県"]],
    ["JP-21", ["Gifu", "岐阜県"]],
    ["JP-22", ["Shizuoka", "静岡県"]],
    ["JP-23", ["Aichi", "愛知県"]],
    ["JP-24", ["Mie", "三重県"]],
    ["JP-25", ["Shiga", "滋賀県"]],
    ["JP-26", ["Kyoto", "京都府"]],
    ["JP-27", ["Osaka", "大阪府"]],
    ["JP-28", ["Hyogo", "兵庫県"]],
    ["JP-29", ["Nara", "奈良県"]],
    ["JP-30", ["Wakayama", "和歌山県"]],
    ["JP-31", ["Tottori", "鳥取県"]],
    ["JP-32", ["Shimane", "島根県"]],
    ["JP-33", ["Okayama", "岡山県"]],
    ["JP-34", ["Hiroshima", "広島県"]],
    ["JP-35", ["Yamaguchi", "山口県"]],
    ["JP-36", ["Tokushima", "徳島県"]],
    ["JP-37", ["Kagawa", "香川県"]],
    ["JP-38", ["Ehime", "愛媛県"]],
    ["JP-39", ["Kochi", "高知県"]],
    ["JP-40", ["Fukuoka", "福岡県"]],
    ["JP-41", ["Saga", "佐賀県"]],
    ["JP-42", ["Nagasaki", "長崎県"]],
    ["JP-43", ["Kumamoto", "熊本県"]],
    ["JP-44", ["Oita", "大分県"]],
    ["JP-45", ["Miyazaki", "宮崎県"]],
    ["JP-46", ["Kagoshima", "鹿児島県"]],
    ["JP-47", ["Okinawa", "沖縄県"]],
  ],
};

const GEOS = Object.keys(ISO) as Geo[];

const RETIRED: Record<Geo, Iso[]> = {
  "canada-provinces": [],
  "uk-nations": [],
  "uk-regions": [],
  "germany-states": [],
  "france-regions": [
    ["21", ["Champagne-Ardenne", "FR-G"]],
    ["22", ["Picardie", "FR-S"]],
    ["23", ["Haute-Normandie", "FR-Q"]],
    ["25", ["Basse-Normandie", "FR-P"]],
    ["26", ["Bourgogne", "FR-D"]],
    ["31", ["Nord-Pas-de-Calais", "FR-O"]],
    ["41", ["Lorraine", "FR-M"]],
    ["42", ["Alsace", "FR-A"]],
    ["43", ["Franche-Comté", "FR-I"]],
    ["54", ["Poitou-Charentes", "FR-T"]],
    ["72", ["Aquitaine", "FR-B"]],
    ["73", ["Midi-Pyrénées", "FR-N"]],
    ["74", ["Limousin", "FR-L"]],
    ["82", ["Rhône-Alpes", "FR-V"]],
    ["83", ["Auvergne", "FR-C"]],
    ["91", ["Languedoc-Roussillon", "FR-K"]],
  ],
  "australia-states": [],
  "india-states": [
    ["IN-DD", ["Daman and Diu"]],
    ["IN-DN", ["Dadra and Nagar Haveli"]],
  ],
  "brazil-states": [],
  "mexico-states": [],
  "japan-prefectures": [],
};

const COUNTRY: Record<Geo, string> = {
  "canada-provinces": "CAN",
  "uk-nations": "GBR",
  "uk-regions": "GBR",
  "germany-states": "DEU",
  "france-regions": "FRA",
  "australia-states": "AUS",
  "india-states": "IND",
  "brazil-states": "BRA",
  "mexico-states": "MEX",
  "japan-prefectures": "JPN",
};

const REISSUED: Record<string, string> = {
  "IN-CT": "IN-CG",
  "IN-OR": "IN-OD",
  "IN-TG": "IN-TS",
  "IN-UT": "IN-UK",
  "MX-DIF": "MX-CMX",
};

const NOT_SUBDIVISIONS = new Set(["AU-X02~", "AU-X03~", "MX-X01~"]);

const NATURAL_EARTH_ODDITIES = new Set([
  "Federal",
  "Mexico",
  "Free Hanseatic Bremen",
  "Lord Howe Island",
]);

type Row = { [K in (typeof NATURAL_EARTH.columns)[number]]: string | null };
const NE_ROWS: Row[] = NATURAL_EARTH.rows.map(
  (r) => Object.fromEntries(NATURAL_EARTH.columns.map((c, i) => [c, r[i] ?? null])) as Row,
);

function naturalEarthNames(geo: Geo): [string, string][] {
  const rows = NE_ROWS.filter((r) => r.adm0_a3 === COUNTRY[geo]);
  if (geo === "uk-nations")
    return [...new Set(rows.map((r) => r.geonunit as string))].map((n) => [
      n,
      ISO[geo].find(([, names]) => names.includes(n))?.[0] as string,
    ]);
  if (geo === "uk-regions" || geo === "france-regions") return [];
  return rows.flatMap((r) => {
    const iso = r.iso_3166_2 as string;
    if (NOT_SUBDIVISIONS.has(iso)) return [];
    const id = REISSUED[iso] ?? iso;
    return [r.name, r.name_en, r.name_local]
      .filter(
        (n): n is string => typeof n === "string" && n !== "" && !NATURAL_EARTH_ODDITIES.has(n),
      )
      .map((n): [string, string] => [n, id]);
  });
}

const stripAccents = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "");

function spellings(raw: string, code: boolean): string[] {
  if (code) {
    const digits = /^[0-9]+$/.test(raw);
    return digits
      ? [raw, raw.replace(/^0+(?=.)/, ""), ` ${raw} `, `${raw}.0`, raw.padStart(3, "0")]
      : [raw, raw.toLowerCase(), raw.replace("-", "_"), raw.replace("-", " "), ` ${raw}\t`];
  }
  return [
    raw,
    raw.toUpperCase(),
    raw.toLowerCase(),
    stripAccents(raw),
    stripAccents(raw).toUpperCase(),
    raw.replaceAll("-", " "),
    raw.replaceAll(" ", "-"),
    `  ${raw} `,
    raw.replaceAll(" and ", " & "),
    raw.replace(/['’]/g, " "),
    `\u3000${raw}\u3000`,
    `\u00a0${raw}\u00a0`,
  ];
}

type Status = "matched" | "not_drawn" | "unmatched";
type Truth = [raw: string, status: Status, id: string | null];

function truth(geo: Geo): Truth[] {
  const out = new Map<string, Truth>();
  const add = (raw: string, status: Status, id: string | null) => {
    const seen = out.get(raw);
    if (seen !== undefined && (seen[1] !== status || seen[2] !== id))
      throw new Error(`${geo}: the oracle gives ${raw} two answers`);
    out.set(raw, [raw, status, id]);
  };
  for (const [entries, status] of [
    [ISO[geo], "matched"],
    [RETIRED[geo], "not_drawn"],
  ] as const) {
    for (const [id, names, code] of entries) {
      for (const s of spellings(id, true)) add(s, status, id);
      const suffix = /^[A-Z]{2}-(.+)$/.exec(id)?.[1];
      if (suffix !== undefined) for (const s of spellings(suffix, true)) add(s, status, id);
      if (code !== undefined) for (const s of spellings(code, true)) add(s, status, id);
      for (const name of names)
        for (const s of spellings(name, /^[A-Z]{1,3}[0-9]+$|^[A-Z]{3}$/.test(name)))
          add(s, status, id);
    }
  }
  for (const [name, id] of naturalEarthNames(geo))
    for (const s of spellings(name, false)) add(s, "matched", id);
  for (const other of GEOS)
    if (COUNTRY[other] !== COUNTRY[geo])
      for (const [, names] of ISO[other].slice(0, 3))
        for (const name of names) if (!out.has(name)) add(name, "unmatched", null);
  for (const typo of [
    "Atlantis",
    "Nowhere",
    "XX-YY",
    "999",
    "A",
    "E",
    "\u300013\u3000",
    "\u00a001",
    "\u3000 13",
  ])
    add(typo, "unmatched", null);
  return [...out.values()];
}

const TRUTH = Object.fromEntries(GEOS.map((g) => [g, truth(g)])) as Record<Geo, Truth[]>;

const idOf = (geo: Geo, raw: string) => {
  const m = matchRegion(geo, raw);
  return m.kind === "matched" || m.kind === "not_drawn" ? [m.kind, m.id] : [m.kind, null];
};

let db: Oracle;

describe("country geographies against an independent join oracle", () => {
  beforeAll(async () => {
    db = await Oracle.open();
  });

  it("covers every code and name form in the oracle", () => {
    const inputs = GEOS.reduce((n, g) => n + TRUTH[g].length, 0);
    expect(inputs).toBeGreaterThan(4000);
    for (const geo of GEOS) {
      const ids = new Set(TRUTH[geo].filter((t) => t[1] === "matched").map((t) => t[2]));
      expect([...ids].sort(), geo).toEqual(GEOGRAPHY_DATA[geo].regions.map((r) => r.id));
    }
  });

  it.each(GEOS)("%s: matchRegion gives the oracle's region for every input", (geo) => {
    const wrong = TRUTH[geo].flatMap(([raw, status, id]) => {
      const [kind, got] = idOf(geo, raw);
      return kind === status && got === id
        ? []
        : [`${JSON.stringify(raw)}: ${kind} ${got}, oracle ${status} ${id}`];
    });
    expect(wrong).toEqual([]);
  });

  it.each(GEOS)("%s: the SQL region key agrees with the oracle for every input", async (geo) => {
    const rows = TRUTH[geo];
    const values = rows.map(([raw], i) => `(${i}, '${raw.replaceAll("'", "''")}')`).join(", ");
    const got = await db.rows(
      `SELECT i, ${regionKeySql(geo, "v")} AS id FROM (VALUES ${values}) t(i, v) ORDER BY i`,
    );
    const wrong = got.flatMap((r) => {
      const [raw, status, id] = rows[r.i as number] as Truth;
      const want = status === "unmatched" ? null : id;
      return r.id === want ? [] : [`${JSON.stringify(raw)}: sql ${r.id}, oracle ${want}`];
    });
    expect(wrong).toEqual([]);
  });

  it("reads Mexico and México as the State of Mexico, as INEGI does, and Natural Earth's other odd names as nothing", () => {
    expect(matchRegion("mexico-states", "Mexico")).toMatchObject({ id: "MX-MEX" });
    expect(matchRegion("mexico-states", "México")).toMatchObject({ id: "MX-MEX" });
    expect(matchRegion("brazil-states", "Federal").kind).toBe("unmatched");
  });
});

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = seeded(2026);
const pick = <T>(list: readonly T[]) => list[Math.floor(rand() * list.length)] as T;
const cell = (v: string | number | null) => {
  if (v === null) return "";
  const s = String(v);
  return /[",\n\s]/.test(s) || s === "" ? `"${s.replaceAll('"', '""')}"` : s;
};
const column = (geo: Geo) => geo.replaceAll("-", "_");

function sample(geo: Geo): string | null {
  const x = rand();
  if (x < 0.02) return null;
  const rows = TRUTH[geo];
  const status: Status =
    x < 0.9 ? "matched" : x < 0.95 && RETIRED[geo].length > 0 ? "not_drawn" : "unmatched";
  const choices = rows.filter((t) => t[1] === status && t[0].trim() !== "");
  return pick(choices.length > 0 ? choices : rows)[0];
}

const MAPS = [
  ...GEOS.map((geo) => ({ id: `sum_${column(geo)}`, geo, value: "revenue", agg: "sum" })),
  { id: "avg_france", geo: "france-regions" as Geo, value: "average_sale", agg: "avg" },
  { id: "avg_japan", geo: "japan-prefectures" as Geo, value: "average_sale", agg: "avg" },
  { id: "max_india", geo: "india-states" as Geo, value: "largest_sale", agg: "max" },
];

let data: DashboardData;
let page = "";
let report: { diagnostics: { code: string; message: string }[] };

const metric = (spec: Record<string, unknown>) => ({
  label: "Metric",
  format: { type: "number" },
  better: "up",
  type: "aggregate",
  table: "sales",
  time: "sold_on",
  column: "amount",
  ...spec,
});

describe("country maps against an independent DuckDB oracle", () => {
  beforeAll(async () => {
    const n = SWEEP ? 30000 : 3000;
    const lines = [["sale_id", "sold_on", "amount", ...GEOS.map(column)].join(",")];
    for (let i = 1; i <= n; i++) {
      const amount =
        rand() < 0.03 ? null : ((rand() < 0.03 ? -1 : 1) * (5 + rand() * 400)).toFixed(2);
      const day = `2026-11-${String(1 + Math.floor(rand() * 28)).padStart(2, "0")}`;
      lines.push([i, day, amount, ...GEOS.map(sample)].map(cell).join(","));
    }
    const written = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Country joins",
        timezone: "UTC",
        sources: { sales: { type: "csv", path: "sales.csv" } },
      },
      "sales.csv": `${lines.join("\n")}\n`,
      "metrics/revenue.yaml": metric({ aggregate: "sum" }),
      "metrics/average_sale.yaml": metric({ aggregate: "avg" }),
      "metrics/largest_sale.yaml": metric({ aggregate: "max" }),
      "dashboards/countries.yaml": {
        title: "Countries",
        period: { asOf: "latest_data", range: "all_time", compare: "none" },
        blocks: MAPS.map((m) => ({
          type: "map",
          id: m.id,
          geo: m.geo,
          region: column(m.geo),
          value: m.value,
        })),
      },
    });
    const ran = await run(written.root, written.project, "countries");
    if (ran.data === undefined) throw new Error(JSON.stringify(ran.diagnostics).slice(0, 2000));
    data = ran.data;
    const built = await buildProject(written.root);
    report = built.report as typeof report;
    if (built.code !== 0) throw new Error(JSON.stringify(report).slice(0, 2000));
    page = await readFile(path.join(written.root, "dist", "countries", "index.html"), "utf8");
    await db.run(
      `CREATE TABLE sales AS SELECT * FROM read_csv('${path.join(written.root, "sales.csv").replaceAll("'", "''")}', all_varchar = true)`,
    );
    await db.run("CREATE TABLE truth (geo VARCHAR, raw VARCHAR, status VARCHAR, id VARCHAR)");
    const lit = (v: unknown) => (v === null ? "NULL" : `'${String(v).replaceAll("'", "''")}'`);
    const rows = GEOS.flatMap((g) => TRUTH[g].map((t) => `(${[g, ...t].map(lit).join(", ")})`));
    await db.run(`INSERT INTO truth VALUES ${rows.join(", ")}`);
  }, 300_000);

  afterAll(async () => {
    db?.close();
    await removeProjects();
  });

  const mapOf = (id: string) => data.blocks.find((b) => b.type === "map" && b.id === id) as MapData;
  const close = (a: number | null | undefined, b: number | null | undefined) =>
    a === b ||
    (typeof a === "number" &&
      typeof b === "number" &&
      Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(b)));

  it.each(MAPS)(
    "$id: region values and the total match SQL ROLLUP over oracle-matched rows",
    async (m) => {
      const rows = await db.rows(
        `SELECT t.id, ${m.agg}(x.amount::DOUBLE) AS v FROM sales x JOIN truth t ON t.geo = '${m.geo}' AND t.raw = x.${column(m.geo)} WHERE t.status = 'matched' GROUP BY ROLLUP (t.id)`,
      );
      const map = mapOf(m.id);
      const expected = new Map(
        rows
          .filter((r) => r.id !== null)
          .map((r) => [r.id as string, r.v === null ? null : Number(r.v)]),
      );
      const got = new Map(map.regions.map((r) => [r.id, r.value]));
      expect([...got.keys()].sort()).toEqual([...expected.keys()].sort());
      for (const [id, v] of expected)
        expect(close(got.get(id), v), `${m.id}/${id}: ${got.get(id)} vs ${v}`).toBe(true);
      if (m.agg === "sum") {
        const total = rows.find((r) => r.id === null)?.v;
        expect(close(map.total, total === null || total === undefined ? null : Number(total))).toBe(
          true,
        );
      }
    },
  );

  it.each(MAPS)(
    "$id: the match report counts every row once, by the oracle's status",
    async (m) => {
      const rows = await db.rows(
        `SELECT coalesce(t.status, 'unmatched') AS status, count(*) AS n FROM sales x LEFT JOIN truth t ON t.geo = '${m.geo}' AND t.raw = x.${column(m.geo)} GROUP BY 1`,
      );
      const by = Object.fromEntries(rows.map((r) => [r.status as string, Number(r.n)]));
      const got = matchReports(data).find((r) => r.block === m.id);
      expect(got?.rows).toEqual({
        total: Object.values(by).reduce((a, b) => a + b, 0),
        matched: by.matched ?? 0,
        notDrawn: by.not_drawn ?? 0,
        ambiguous: 0,
        unmatched: by.unmatched ?? 0,
      });
      for (const entry of got?.entries ?? []) {
        if (entry.key === null) continue;
        const t = TRUTH[m.geo].find(([raw]) => raw === String(entry.key));
        expect(t, String(entry.key)).toBeDefined();
        expect(entry.status, String(entry.key)).toBe(t?.[1]);
        if (t?.[1] !== "unmatched") expect(entry.region, String(entry.key)).toBe(t?.[2]);
      }
    },
  );

  it("names the former regions in the not-drawn warning", () => {
    const messages = report.diagnostics
      .filter((d) => d.code === "HM5043")
      .map((d) => d.message)
      .join(" ");
    expect(messages).toMatch(
      /Alsace|Rhône-Alpes|Lorraine|Aquitaine|Daman and Diu|Dadra and Nagar Haveli/,
    );
  });

  it("draws every region of each geography once and lists each in the table and the tooltip data", () => {
    for (const m of MAPS) {
      const fig =
        new RegExp(
          `<figure class="hm-chart hm-map" data-hm-map="${m.id}">(.*?)</figure>`,
          "s",
        ).exec(page)?.[1] ?? "";
      const svg = /<svg class="hm-map-svg[^"]*".*?<\/svg>/s.exec(fig)?.[0] ?? "";
      const drawn = [...svg.matchAll(/<path id="hm-[^"]+" d="[^"]*" data-hm-r="([^"]+)"/g)].map(
        (x) => x[1],
      );
      const ids = GEOGRAPHY_DATA[m.geo].regions.map((r) => r.id);
      expect([...drawn].sort(), m.id).toEqual(ids);
      const json = JSON.parse(
        /<script type="application\/json">(.*?)<\/script>/s.exec(fig)?.[1] ?? "{}",
      ) as {
        regions: Record<string, { n: string }>;
      };
      expect(Object.keys(json.regions).sort(), m.id).toEqual(ids);
      const table = [
        ...(/<tbody>(.*?)<\/tbody>/s.exec(fig)?.[1] ?? "").matchAll(/<tr><th scope="row">/g),
      ];
      expect(table.length, m.id).toBe(mapOf(m.id).regions.length);
    }
  });
});
