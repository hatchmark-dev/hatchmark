import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";

const STATES: [state: string, zone: string, weight: number][] = [
  ["Alabama", "Central", 5.1],
  ["Alaska", "Alaska", 0.7],
  ["Arizona", "Mountain", 7.4],
  ["Arkansas", "Central", 3.1],
  ["California", "Pacific", 39],
  ["Colorado", "Mountain", 5.9],
  ["Connecticut", "Eastern", 3.6],
  ["Delaware", "Eastern", 1],
  ["District of Columbia", "Eastern", 0.7],
  ["Florida", "Eastern", 22.6],
  ["Georgia", "Eastern", 11],
  ["Hawaii", "Hawaii", 1.4],
  ["Idaho", "Mountain", 1.9],
  ["Illinois", "Central", 12.5],
  ["Indiana", "Eastern", 6.9],
  ["Iowa", "Central", 3.2],
  ["Kansas", "Central", 2.9],
  ["Kentucky", "Eastern", 4.5],
  ["Louisiana", "Central", 4.6],
  ["Maine", "Eastern", 1.4],
  ["Maryland", "Eastern", 6.2],
  ["Massachusetts", "Eastern", 7],
  ["Michigan", "Eastern", 10],
  ["Minnesota", "Central", 5.7],
  ["Mississippi", "Central", 2.9],
  ["Missouri", "Central", 6.2],
  ["Montana", "Mountain", 1.1],
  ["Nebraska", "Central", 2],
  ["Nevada", "Pacific", 3.2],
  ["New Hampshire", "Eastern", 1.4],
  ["New Jersey", "Eastern", 9.3],
  ["New Mexico", "Mountain", 2.1],
  ["New York", "Eastern", 19.6],
  ["North Carolina", "Eastern", 10.8],
  ["North Dakota", "Central", 0.8],
  ["Ohio", "Eastern", 11.8],
  ["Oklahoma", "Central", 4],
  ["Oregon", "Pacific", 4.2],
  ["Pennsylvania", "Eastern", 13],
  ["Rhode Island", "Eastern", 1.1],
  ["South Carolina", "Eastern", 5.4],
  ["South Dakota", "Central", 0.9],
  ["Tennessee", "Central", 7.1],
  ["Texas", "Central", 30.5],
  ["Utah", "Mountain", 3.4],
  ["Vermont", "Eastern", 0.6],
  ["Virginia", "Eastern", 8.7],
  ["Washington", "Pacific", 7.8],
  ["West Virginia", "Eastern", 1.8],
  ["Wisconsin", "Central", 5.9],
  ["Wyoming", "Mountain", 0.6],
];

const EUROPE: [iso3: string, country: string, status: string][] = [
  ["AUT", "Austria", "Euro area"],
  ["BEL", "Belgium", "Euro area"],
  ["BGR", "Bulgaria", "Euro area"],
  ["HRV", "Croatia", "Euro area"],
  ["CYP", "Cyprus", "Euro area"],
  ["EST", "Estonia", "Euro area"],
  ["FIN", "Finland", "Euro area"],
  ["FRA", "France", "Euro area"],
  ["DEU", "Germany", "Euro area"],
  ["GRC", "Greece", "Euro area"],
  ["IRL", "Ireland", "Euro area"],
  ["ITA", "Italy", "Euro area"],
  ["LVA", "Latvia", "Euro area"],
  ["LTU", "Lithuania", "Euro area"],
  ["LUX", "Luxembourg", "Euro area"],
  ["MLT", "Malta", "Euro area"],
  ["NLD", "Netherlands", "Euro area"],
  ["PRT", "Portugal", "Euro area"],
  ["SVK", "Slovakia", "Euro area"],
  ["SVN", "Slovenia", "Euro area"],
  ["ESP", "Spain", "Euro area"],
  ["DNK", "Denmark", "EU, opt-out"],
  ["CZE", "Czechia", "EU, not yet in the euro"],
  ["HUN", "Hungary", "EU, not yet in the euro"],
  ["POL", "Poland", "EU, not yet in the euro"],
  ["ROU", "Romania", "EU, not yet in the euro"],
  ["SWE", "Sweden", "EU, not yet in the euro"],
  ["MNE", "Montenegro", "Uses the euro, not a member"],
  ["XKX", "Kosovo", "Uses the euro, not a member"],
  ["AND", "Andorra", "Uses the euro, not a member"],
  ["NOR", "Norway", "Outside the EU"],
  ["ISL", "Iceland", "Outside the EU"],
  ["CHE", "Switzerland", "Outside the EU"],
  ["GBR", "United Kingdom", "Outside the EU"],
  ["SRB", "Serbia", "Outside the EU"],
  ["ALB", "Albania", "Outside the EU"],
  ["MKD", "North Macedonia", "Outside the EU"],
  ["BIH", "Bosnia and Herzegovina", "Outside the EU"],
  ["MDA", "Moldova", "Outside the EU"],
  ["UKR", "Ukraine", "Outside the EU"],
];
const EUROPE_FOCUS = [...EUROPE.map(([iso3]) => iso3), "BLR"];

const WORLD: [country: string, subregion: string, exports: number][] = [
  ["United States", "Northern America", 2020],
  ["Canada", "Northern America", 569],
  ["Mexico", "Central America", 593],
  ["Guatemala", "Central America", 16],
  ["Brazil", "South America", 339],
  ["Argentina", "South America", 67],
  ["Chile", "South America", 95],
  ["Colombia", "South America", 50],
  ["Peru", "South America", 67],
  ["Germany", "Western Europe", 1690],
  ["France", "Western Europe", 648],
  ["Netherlands", "Western Europe", 935],
  ["United Kingdom", "Northern Europe", 521],
  ["Sweden", "Northern Europe", 198],
  ["Norway", "Northern Europe", 175],
  ["Italy", "Southern Europe", 677],
  ["Spain", "Southern Europe", 423],
  ["Poland", "Eastern Europe", 381],
  ["Czechia", "Eastern Europe", 248],
  ["China", "Eastern Asia", 3380],
  ["Japan", "Eastern Asia", 717],
  ["South Korea", "Eastern Asia", 632],
  ["Vietnam", "South-eastern Asia", 354],
  ["Indonesia", "South-eastern Asia", 259],
  ["Thailand", "South-eastern Asia", 284],
  ["India", "Southern Asia", 432],
  ["Bangladesh", "Southern Asia", 55],
  ["Turkey", "Western Asia", 256],
  ["Saudi Arabia", "Western Asia", 322],
  ["United Arab Emirates", "Western Asia", 488],
  ["Egypt", "Northern Africa", 40],
  ["Morocco", "Northern Africa", 43],
  ["Nigeria", "Sub-Saharan Africa", 54],
  ["South Africa", "Sub-Saharan Africa", 108],
  ["Kenya", "Sub-Saharan Africa", 7],
  ["Australia", "Australia and New Zealand", 371],
  ["New Zealand", "Australia and New Zealand", 45],
  ["Kazakhstan", "Central Asia", 78],
];

const CHANNELS: [name: string, share: number][] = [
  ["Online", 0.5],
  ["Retail", 0.35],
  ["Wholesale", 0.15],
];

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sales(): string {
  const rand = random(543);
  const rows = ["date,state,channel,amount"];
  for (let month = 1; month <= 11; month++) {
    const date = `2026-${String(month).padStart(2, "0")}-15`;
    for (const [state, , weight] of STATES) {
      for (const [channel, share] of CHANNELS) {
        const amount = Math.round(weight * share * 4000 * (0.8 + rand() * 0.4));
        rows.push(`${date},${state},${channel},${amount}`);
      }
    }
  }
  return `${rows.join("\n")}\n`;
}

function csv(header: string, rows: readonly (readonly (string | number)[])[]): string {
  const cell = (v: string | number) => (String(v).includes(",") ? `"${v}"` : String(v));
  return `${[header, ...rows.map((r) => r.map(cell).join(","))].join("\n")}\n`;
}

const METRICS: Record<string, unknown> = {
  revenue: {
    label: "Revenue",
    type: "aggregate",
    table: "sales",
    aggregate: "sum",
    column: "amount",
    time: "date",
    format: { type: "currency", currency: "USD", compact: true },
    better: "up",
  },
  exports: {
    label: "Goods exports",
    type: "aggregate",
    table: "countries",
    aggregate: "sum",
    column: "exports_usd_bn",
    format: { type: "number", decimals: 0 },
    better: "neutral",
  },
};

const DASHBOARDS: Record<string, unknown> = {
  "us-time-zones": {
    title: "Sales by time zone",
    description:
      "Maps coloured by each state's time zone beside sales. Click a state on a map, a bar or a table row to filter the other blocks.",
    period: { asOf: "latest_data", range: "year_to_date", compare: "none" },
    blocks: [
      { type: "kpi", id: "revenue", metric: "revenue" },
      {
        type: "map",
        id: "zones",
        title: "Time zone of each state",
        geo: "us-states",
        region: "state",
        value: "time_zone",
        span: 12,
      },
      {
        type: "map",
        id: "zone_tiles",
        title: "Time zones as tiles",
        geo: "us-states",
        region: "state",
        value: "time_zone",
        shape: "tiles",
        pair: "none",
        span: 6,
      },
      {
        type: "bar",
        id: "by_channel",
        title: "Revenue by channel",
        metrics: ["revenue"],
        by: "channel",
        span: 6,
      },
      {
        type: "table",
        id: "states",
        title: "Revenue by state",
        by: ["state"],
        metrics: ["revenue"],
        limit: 10,
        span: 12,
      },
    ],
  },
  euro: {
    title: "Who uses the euro",
    description:
      "Countries of Europe by their status with the euro. Belarus has no row, so it is drawn as no data.",
    period: { asOf: "2026-11-30", range: "all_time", compare: "none" },
    blocks: [
      {
        type: "map",
        id: "euro_status",
        title: "Status with the euro",
        geo: "world-countries",
        region: "iso3",
        value: "euro_status",
        focus: EUROPE_FOCUS,
        span: 12,
      },
    ],
  },
  "world-regions": {
    title: "Countries by sub-region",
    description:
      "Fourteen sub-regions: the seven with the most countries keep their own colour and the rest share Other. The second map sizes the same countries by goods exports, in billions of US dollars.",
    period: { asOf: "2026-11-30", range: "all_time", compare: "none" },
    blocks: [
      {
        type: "map",
        id: "subregions",
        title: "UN sub-region of each country",
        geo: "world-countries",
        region: "country",
        value: "subregion",
        span: 12,
      },
      {
        type: "map",
        id: "exports",
        title: "Goods exports by country",
        geo: "world-countries",
        region: "country",
        value: "exports",
        shape: "symbols",
        span: 12,
      },
    ],
  },
};

/** A project with maps coloured by a category column next to metric maps and charts. */
export default function project(): string {
  const root = mkdtempSync(join(tmpdir(), "hatchmark-preview-category-maps-"));
  for (const dir of ["data", "metrics", "dashboards"]) mkdirSync(join(root, dir));
  writeFileSync(
    join(root, "hatchmark.yaml"),
    stringify({
      version: 1,
      name: "Category maps",
      dataDir: "data",
      metricsDir: "metrics",
      dashboardsDir: "dashboards",
      outDir: "dist",
      locale: "en-US",
      currency: "USD",
      timezone: "America/New_York",
      telemetry: false,
      sources: {
        sales: { type: "csv", path: "data/sales.csv", freshness: { column: "date" } },
        states: { type: "csv", path: "data/states.csv" },
        europe: { type: "csv", path: "data/europe.csv" },
        countries: { type: "csv", path: "data/countries.csv" },
      },
    }),
  );
  writeFileSync(join(root, "data", "sales.csv"), sales());
  writeFileSync(
    join(root, "data", "states.csv"),
    csv(
      "state,time_zone",
      STATES.map(([state, zone]) => [state, zone]),
    ),
  );
  writeFileSync(join(root, "data", "europe.csv"), csv("iso3,country,euro_status", EUROPE));
  writeFileSync(
    join(root, "data", "countries.csv"),
    csv("country,subregion,exports_usd_bn", WORLD),
  );
  for (const [name, spec] of Object.entries(METRICS)) {
    writeFileSync(join(root, "metrics", `${name}.yaml`), stringify(spec));
  }
  for (const [name, spec] of Object.entries(DASHBOARDS)) {
    writeFileSync(join(root, "dashboards", `${name}.yaml`), stringify(spec));
  }
  return root;
}
