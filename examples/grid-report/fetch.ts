import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

const SOURCE_URL = "https://www.eia.gov/electricity/data/state/annual_generation_state.xlsx";
const FIRST_YEAR = 2001;
const LAST_YEAR = 2025;

const STATES: Record<string, string> = {
  AK: "Alaska",
  AL: "Alabama",
  AR: "Arkansas",
  AZ: "Arizona",
  CA: "California",
  CO: "Colorado",
  CT: "Connecticut",
  DC: "District of Columbia",
  DE: "Delaware",
  FL: "Florida",
  GA: "Georgia",
  HI: "Hawaii",
  IA: "Iowa",
  ID: "Idaho",
  IL: "Illinois",
  IN: "Indiana",
  KS: "Kansas",
  KY: "Kentucky",
  LA: "Louisiana",
  MA: "Massachusetts",
  MD: "Maryland",
  ME: "Maine",
  MI: "Michigan",
  MN: "Minnesota",
  MO: "Missouri",
  MS: "Mississippi",
  MT: "Montana",
  NC: "North Carolina",
  ND: "North Dakota",
  NE: "Nebraska",
  NH: "New Hampshire",
  NJ: "New Jersey",
  NM: "New Mexico",
  NV: "Nevada",
  NY: "New York",
  OH: "Ohio",
  OK: "Oklahoma",
  OR: "Oregon",
  PA: "Pennsylvania",
  RI: "Rhode Island",
  SC: "South Carolina",
  SD: "South Dakota",
  TN: "Tennessee",
  TX: "Texas",
  UT: "Utah",
  VA: "Virginia",
  VT: "Vermont",
  WA: "Washington",
  WI: "Wisconsin",
  WV: "West Virginia",
  WY: "Wyoming",
};

const SOURCES: Record<string, string> = {
  Coal: "Coal",
  "Natural Gas": "Natural gas",
  Nuclear: "Nuclear",
  "Hydroelectric Conventional": "Hydro",
  Wind: "Wind",
  "Solar Thermal and Photovoltaic": "Solar",
  Petroleum: "Other",
  "Other Gases": "Other",
  Other: "Other",
  "Wood and Wood Derived Fuels": "Other",
  "Other Biomass": "Other",
  Geothermal: "Other",
  "Pumped Storage": "Other",
};

const SOURCE_ORDER = ["Coal", "Natural gas", "Nuclear", "Hydro", "Wind", "Solar", "Other"];

function unzip(archive: Buffer): Map<string, Buffer> {
  let end = archive.length - 22;
  while (end >= 0 && archive.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error("Not a zip archive");
  const count = archive.readUInt16LE(end + 10);
  let offset = archive.readUInt32LE(end + 16);
  const files = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    const method = archive.readUInt16LE(offset + 10);
    const size = archive.readUInt32LE(offset + 20);
    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const local = archive.readUInt32LE(offset + 42);
    const name = archive.toString("utf8", offset + 46, offset + 46 + nameLength);
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const data = archive.subarray(start, start + size);
    files.set(name, method === 8 ? inflateRawSync(data) : Buffer.from(data));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return files;
}

function decode(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function readSheet(files: Map<string, Buffer>): string[][] {
  const shared = files.get("xl/sharedStrings.xml")?.toString("utf8") ?? "";
  const strings = [...shared.matchAll(/<si>(.*?)<\/si>/gs)].map((item) =>
    decode([...(item[1] ?? "").matchAll(/<t[^>]*>(.*?)<\/t>/gs)].map((t) => t[1]).join("")),
  );
  const sheet = files.get("xl/worksheets/sheet1.xml")?.toString("utf8");
  if (!sheet) throw new Error("The workbook has no first sheet");
  const rows: string[][] = [];
  for (const row of sheet.matchAll(/<row[^>]*>(.*?)<\/row>/gs)) {
    const cells: string[] = [];
    for (const cell of (row[1] ?? "").matchAll(/<c r="([A-Z]+)\d+"([^>]*?)(?:\/>|>(.*?)<\/c>)/gs)) {
      const value = /<v>(.*?)<\/v>/s.exec(cell[3] ?? "")?.[1];
      if (value === undefined) continue;
      const column = (cell[1] ?? "A").charCodeAt(0) - 65;
      cells[column] = (cell[2] ?? "").includes('t="s"')
        ? (strings[Number(value)] ?? "")
        : decode(value);
    }
    rows.push(cells);
  }
  return rows;
}

const response = await fetch(SOURCE_URL, { headers: { "user-agent": "Mozilla/5.0" } });
if (!response.ok) throw new Error(`${SOURCE_URL}: HTTP ${response.status}`);
const rows = readSheet(unzip(Buffer.from(await response.arrayBuffer())));

const totals = new Map<string, number>();
for (const [year, state, producer, source, generation] of rows) {
  const name = STATES[state ?? ""];
  const group = SOURCES[source ?? ""];
  if (!name || !group || producer !== "Total Electric Power Industry") continue;
  const y = Number(year);
  if (y < FIRST_YEAR || y > LAST_YEAR) continue;
  const key = `${y}|${name}|${group}`;
  totals.set(key, (totals.get(key) ?? 0) + Number(generation));
}

const lines = ["date,state,source,mwh"];
for (let year = FIRST_YEAR; year <= LAST_YEAR; year++) {
  for (const state of Object.values(STATES).sort()) {
    for (const source of SOURCE_ORDER) {
      const mwh = totals.get(`${year}|${state}|${source}`);
      if (mwh === undefined) continue;
      lines.push(`${year}-12-31,${state},${source},${Math.round(mwh)}`);
    }
  }
}

const out = join(dirname(fileURLToPath(import.meta.url)), "data", "generation.csv");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${lines.join("\n")}\n`);
console.log(`Wrote ${lines.length - 1} rows to ${out}`);
