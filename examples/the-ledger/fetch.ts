import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const API = "https://api.bls.gov/publicAPI/v1/timeseries/data/";
const LAST_YEAR = 2026;

const STATES: Record<string, string> = {
  "01": "Alabama",
  "02": "Alaska",
  "04": "Arizona",
  "05": "Arkansas",
  "06": "California",
  "08": "Colorado",
  "09": "Connecticut",
  "10": "Delaware",
  "11": "District of Columbia",
  "12": "Florida",
  "13": "Georgia",
  "15": "Hawaii",
  "16": "Idaho",
  "17": "Illinois",
  "18": "Indiana",
  "19": "Iowa",
  "20": "Kansas",
  "21": "Kentucky",
  "22": "Louisiana",
  "23": "Maine",
  "24": "Maryland",
  "25": "Massachusetts",
  "26": "Michigan",
  "27": "Minnesota",
  "28": "Mississippi",
  "29": "Missouri",
  "30": "Montana",
  "31": "Nebraska",
  "32": "Nevada",
  "33": "New Hampshire",
  "34": "New Jersey",
  "35": "New Mexico",
  "36": "New York",
  "37": "North Carolina",
  "38": "North Dakota",
  "39": "Ohio",
  "40": "Oklahoma",
  "41": "Oregon",
  "42": "Pennsylvania",
  "44": "Rhode Island",
  "45": "South Carolina",
  "46": "South Dakota",
  "47": "Tennessee",
  "48": "Texas",
  "49": "Utah",
  "50": "Vermont",
  "51": "Virginia",
  "53": "Washington",
  "54": "West Virginia",
  "55": "Wisconsin",
  "56": "Wyoming",
};

const SECTORS: Record<string, string> = {
  CES1000000001: "Mining and logging",
  CES2000000001: "Construction",
  CES3000000001: "Manufacturing",
  CES4000000001: "Trade, transportation, utilities",
  CES5000000001: "Information",
  CES5500000001: "Financial activities",
  CES6000000001: "Professional and business services",
  CES6500000001: "Education and health services",
  CES7000000001: "Leisure and hospitality",
  CES8000000001: "Other services",
  CES9000000001: "Government",
};

type Observation = { year: string; period: string; value: string };
type Response = {
  status: string;
  message: string[];
  Results?: { series: { seriesID: string; data: Observation[] }[] };
};

async function series(ids: string[], startYear: number, endYear: number) {
  const response = await fetch(API, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ seriesid: ids, startyear: String(startYear), endyear: String(endYear) }),
  });
  if (!response.ok) throw new Error(`BLS API: HTTP ${response.status}`);
  const body = (await response.json()) as Response;
  if (body.status !== "REQUEST_SUCCEEDED" || !body.Results) {
    throw new Error(`BLS API: ${body.status} ${body.message.join(" ")}`);
  }
  const values = new Map<string, Map<string, number>>();
  for (const { seriesID, data } of body.Results.series) {
    const months = new Map<string, number>();
    for (const { year, period, value } of data) {
      const number = Number(value);
      if (!/^M(0[1-9]|1[0-2])$/.test(period) || value.trim() === "" || !Number.isFinite(number))
        continue;
      months.set(`${year}-${period.slice(1)}`, number);
    }
    values.set(seriesID, months);
  }
  return values;
}

function monthEnd(month: string): string {
  const [year, m] = month.split("-").map(Number);
  const last = new Date(Date.UTC(year ?? 0, m ?? 0, 0)).getUTCDate();
  return `${month}-${String(last).padStart(2, "0")}`;
}

function months(from: string, to: string): string[] {
  const list: string[] = [];
  let [year, month] = from.split("-").map(Number) as [number, number];
  while (`${year}-${String(month).padStart(2, "0")}` <= to) {
    list.push(`${year}-${String(month).padStart(2, "0")}`);
    month++;
    if (month > 12) {
      month = 1;
      year++;
    }
  }
  return list;
}

function percent(value: number): string {
  return (value / 100).toFixed(3);
}

const out = join(dirname(fileURLToPath(import.meta.url)), "data");
mkdirSync(out, { recursive: true });
function write(name: string, lines: string[]) {
  writeFileSync(join(out, name), `${lines.join("\n")}\n`);
  console.log(`Wrote ${lines.length - 1} rows to data/${name}`);
}

const national = new Map<string, number>();
for (const [start, end] of [
  [2007, 2016],
  [2017, LAST_YEAR],
] as const) {
  for (const [month, value] of (await series(["LNS14000000"], start, end)).get("LNS14000000") ??
    []) {
    national.set(month, value);
  }
}
const latest = [...national.keys()].sort().at(-1);
if (!latest) throw new Error("LNS14000000 returned no data");
write("unemployment.csv", [
  "date,rate",
  ...[...national]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, value]) => `${monthEnd(month)},${percent(value)}`),
]);

const fips = Object.keys(STATES).sort((a, b) => (STATES[a] ?? a).localeCompare(STATES[b] ?? b));
const stateRates = new Map<string, Map<string, number>>();
for (let i = 0; i < fips.length; i += 25) {
  const ids = fips.slice(i, i + 25).map((code) => `LASST${code}0000000000003`);
  for (const [id, values] of await series(ids, LAST_YEAR - 1, LAST_YEAR))
    stateRates.set(id, values);
}
const stateLines = ["date,state,rate"];
for (const month of months(`${LAST_YEAR - 1}-01`, latest)) {
  for (const code of fips) {
    const value = stateRates.get(`LASST${code}0000000000003`)?.get(month);
    if (value !== undefined)
      stateLines.push(`${monthEnd(month)},${STATES[code]},${percent(value)}`);
  }
}
write("state_unemployment.csv", stateLines);

const payrolls = await series(Object.keys(SECTORS), LAST_YEAR - 3, LAST_YEAR);
const payrollLines = ["date,sector,jobs,jobs_year_ago,jobs_change"];
for (const month of months(`${LAST_YEAR - 2}-01`, latest)) {
  const [year, m] = month.split("-");
  const yearAgo = `${Number(year) - 1}-${m}`;
  for (const [id, sector] of Object.entries(SECTORS)) {
    const jobs = payrolls.get(id)?.get(month);
    const before = payrolls.get(id)?.get(yearAgo);
    if (jobs === undefined || before === undefined) continue;
    const now = Math.round(jobs * 1000);
    const then = Math.round(before * 1000);
    payrollLines.push(`${monthEnd(month)},"${sector}",${now},${then},${now - then}`);
  }
}
write("payrolls.csv", payrollLines);
