import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";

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

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const REGIONS: [name: string, weight: number][] = [
  ["Pacific", 1.3],
  ["Mountain", 0.6],
  ["West North Central", 0.5],
  ["West South Central", 0.9],
  ["East North Central", 1],
  ["East South Central", 0.45],
  ["South Atlantic", 1.2],
  ["Middle Atlantic", 1.1],
  ["New England", 0.55],
];
const HOURLY = [
  0.2, 0.1, 0.06, 0.05, 0.05, 0.08, 0.2, 0.45, 0.7, 0.85, 0.95, 1.05, 1.15, 1.05, 0.95, 0.9, 0.95,
  1.05, 1.2, 1.35, 1.3, 1.05, 0.7, 0.4,
];

function orders(): string {
  const rand = random(548);
  const rows = ["ordered_at,weekday,hour,region,channel,amount"];
  const start = Date.UTC(2026, 5, 1);
  for (let d = 0; d < 181; d++) {
    const day = new Date(start + d * 86_400_000);
    const w = (day.getUTCDay() + 6) % 7;
    const weekend = w >= 5;
    for (let hour = 0; hour < 24; hour++) {
      for (const [region, weight] of REGIONS) {
        const shape = weekend
          ? (HOURLY[hour] as number) * (hour >= 9 && hour <= 16 ? 1.4 : 0.8)
          : (HOURLY[hour] as number);
        const expected = 0.9 * weight * shape;
        let n = Math.floor(expected);
        if (rand() < expected - n) n++;
        for (let i = 0; i < n; i++) {
          const channel = rand() < (hour >= 9 && hour <= 18 ? 0.35 : 0.15) ? "Store" : "Web";
          const minute = Math.floor(rand() * 60);
          const at = `${day.toISOString().slice(0, 10)}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00`;
          const amount = (18 + rand() * rand() * 260).toFixed(2);
          rows.push(`${at},${WEEKDAYS[w]},${hour},${region},${channel},${amount}`);
        }
      }
    }
  }
  return `${rows.join("\n")}\n`;
}

const SERVICES = [
  "Checkout",
  "Search",
  "Recommendations",
  "Payments",
  "Notifications",
  "Accounts",
  "Inventory",
  "Reviews",
  "Shipping",
  "Returns",
];
const CLOUD_REGIONS = [
  "us-east",
  "us-west",
  "us-central",
  "canada",
  "brazil",
  "europe-west",
  "europe-north",
  "india",
  "japan",
  "australia",
];

function rollout(): string {
  const rand = random(777);
  const rows = ["service,region,status"];
  for (const [s, service] of SERVICES.entries()) {
    for (const [r, region] of CLOUD_REGIONS.entries()) {
      const reach = r - s * 0.4;
      if (reach > 7 || rand() < 0.06) continue;
      const draw = rand();
      const status =
        reach < 3
          ? draw < 0.9
            ? "Live"
            : "Paused"
          : draw < 0.6
            ? "Rolling out"
            : draw < 0.85
              ? "Live"
              : draw < 0.95
                ? "Paused"
                : "Rolled back";
      rows.push(`${service},${region},${status}`);
    }
  }
  return `${rows.join("\n")}\n`;
}

const INDUSTRIES = [
  "Software",
  "Retail",
  "Healthcare",
  "Manufacturing",
  "Finance",
  "Education",
  "Media",
  "Logistics",
];
const PLANS = ["Starter", "Team", "Business", "Enterprise"];

function accounts(): string {
  const rand = random(2029);
  const rows = ["account_id,region,industry,plan,seats"];
  let id = 1000;
  for (const [region, weight] of REGIONS) {
    for (const [k, industry] of INDUSTRIES.entries()) {
      if (rand() < 0.12) continue;
      const n = 1 + Math.floor(rand() * 12 * weight);
      const lean = (k + Math.floor(weight * 3)) % PLANS.length;
      for (let i = 0; i < n; i++) {
        const plan = rand() < 0.6 ? PLANS[lean] : PLANS[Math.floor(rand() * PLANS.length)];
        rows.push(`A${id++},${region},${industry},${plan},${5 + Math.floor(rand() * 400)}`);
      }
    }
  }
  return `${rows.join("\n")}\n`;
}

const JOINED: Record<string, Partial<Record<string, number>>> = {
  Belgium: { EU: 1958, "Euro area": 1999, Schengen: 1995, NATO: 1949 },
  France: { EU: 1958, "Euro area": 1999, Schengen: 1995, NATO: 1949 },
  Germany: { EU: 1958, "Euro area": 1999, Schengen: 1995, NATO: 1955 },
  Italy: { EU: 1958, "Euro area": 1999, Schengen: 1997, NATO: 1949 },
  Luxembourg: { EU: 1958, "Euro area": 1999, Schengen: 1995, NATO: 1949 },
  Netherlands: { EU: 1958, "Euro area": 1999, Schengen: 1995, NATO: 1949 },
  Denmark: { EU: 1973, Schengen: 2001, NATO: 1949 },
  Ireland: { EU: 1973, "Euro area": 1999 },
  Greece: { EU: 1981, "Euro area": 2001, Schengen: 2000, NATO: 1952 },
  Spain: { EU: 1986, "Euro area": 1999, Schengen: 1995, NATO: 1982 },
  Portugal: { EU: 1986, "Euro area": 1999, Schengen: 1995, NATO: 1949 },
  Austria: { EU: 1995, "Euro area": 1999, Schengen: 1997 },
  Finland: { EU: 1995, "Euro area": 1999, Schengen: 2001, NATO: 2023 },
  Sweden: { EU: 1995, Schengen: 2001, NATO: 2024 },
  Czechia: { EU: 2004, Schengen: 2007, NATO: 1999 },
  Estonia: { EU: 2004, "Euro area": 2011, Schengen: 2007, NATO: 2004 },
  Hungary: { EU: 2004, Schengen: 2007, NATO: 1999 },
  Latvia: { EU: 2004, "Euro area": 2014, Schengen: 2007, NATO: 2004 },
  Lithuania: { EU: 2004, "Euro area": 2015, Schengen: 2007, NATO: 2004 },
  Poland: { EU: 2004, Schengen: 2007, NATO: 1999 },
  Slovakia: { EU: 2004, "Euro area": 2009, Schengen: 2007, NATO: 2004 },
  Slovenia: { EU: 2004, "Euro area": 2007, Schengen: 2007, NATO: 2004 },
  Cyprus: { EU: 2004, "Euro area": 2008 },
  Malta: { EU: 2004, "Euro area": 2008, Schengen: 2007 },
  Bulgaria: { EU: 2007, "Euro area": 2026, Schengen: 2025, NATO: 2004 },
  Romania: { EU: 2007, Schengen: 2025, NATO: 2004 },
  Croatia: { EU: 2013, "Euro area": 2023, Schengen: 2023, NATO: 2009 },
  Iceland: { EFTA: 1970, EEA: 1994, Schengen: 2001, NATO: 1949 },
  Norway: { EFTA: 1960, EEA: 1994, Schengen: 2001, NATO: 1949 },
  Liechtenstein: { EFTA: 1991, EEA: 1995, Schengen: 2011 },
  Switzerland: { EFTA: 1960, Schengen: 2008 },
  "United Kingdom": { NATO: 1949 },
  Turkey: { NATO: 1952 },
  Albania: { NATO: 2009 },
  Montenegro: { NATO: 2017 },
  "North Macedonia": { NATO: 2020 },
};

function memberships(): string {
  const rows = ["member,club_name,joined_year"];
  for (const [member, clubs] of Object.entries(JOINED)) {
    for (const [club, year] of Object.entries(clubs)) rows.push(`${member},${club},${year}`);
    if (clubs.EU !== undefined) rows.push(`${member},EEA,${Math.max(clubs.EU, 1994)}`);
  }
  return `${rows.join("\n")}\n`;
}

const METRICS: Record<string, unknown> = {
  orders: {
    label: "Orders",
    type: "aggregate",
    table: "orders",
    time: "ordered_at",
    aggregate: "count",
    format: { type: "number" },
    better: "up",
  },
  revenue: {
    label: "Revenue",
    type: "aggregate",
    table: "orders",
    time: "ordered_at",
    aggregate: "sum",
    column: "amount",
    format: { type: "currency", compact: true },
    better: "up",
  },
  average_order: {
    label: "Average order",
    type: "aggregate",
    table: "orders",
    time: "ordered_at",
    aggregate: "avg",
    column: "amount",
    format: { type: "currency" },
    better: "up",
  },
  accounts: {
    label: "Accounts",
    type: "aggregate",
    table: "accounts",
    aggregate: "count",
    format: { type: "number" },
    better: "up",
  },
  member_since: {
    label: "Member since",
    description: "The year a country joined each club.",
    type: "aggregate",
    table: "memberships",
    aggregate: "min",
    column: "joined_year",
    format: { type: "number" },
    better: "neutral",
  },
};

const PERIOD = {
  type: "period",
  id: "period",
  options: ["last_30_days", "last_90_days", { last: 6, unit: "month" }],
  default: "last_90_days",
};

const DASHBOARDS: Record<string, unknown> = {
  store: {
    title: "Store orders by hour",
    description:
      "Synthetic US store orders. Pick a period or a channel, or pick a weekday or a region to filter the other cards.",
    period: { asOf: "latest_data", range: "last_90_days", compare: "none" },
    filters: [PERIOD, { type: "select", id: "channel", label: "Channel", column: "channel" }],
    blocks: [
      {
        type: "heatmap",
        id: "week",
        title: "Evenings are busiest, and weekends peak at midday",
        y: "weekday",
        x: "hour",
        value: "orders",
      },
      {
        type: "heatmap",
        id: "regions",
        title: "Average order by region and weekday",
        y: "region",
        x: "weekday",
        value: "average_order",
        span: 8,
      },
      { type: "bar_list", id: "by_region", metric: "revenue", by: "region", span: 4 },
    ],
  },
  regions: {
    title: "Rollout and accounts by region",
    description:
      "Synthetic data. A status column colours each cell by category; hatched cells have no rows. Below it, a metric shades accounts by region and industry.",
    period: { asOf: "2026-11-30", range: "all_time", compare: "none" },
    blocks: [
      {
        type: "heatmap",
        id: "rollout",
        title: "Most services are live in North America first",
        y: "service",
        x: "region",
        value: "status",
      },
      {
        type: "heatmap",
        id: "accounts",
        title: "Accounts by region and industry",
        y: "region",
        x: "industry",
        value: "accounts",
      },
    ],
  },
  clubs: {
    title: "Who belongs to which club",
    description:
      "European countries by the year they joined each club; the earlier, the darker. Sample data for this preview.",
    period: { asOf: "2026-11-30", range: "all_time", compare: "none" },
    blocks: [
      {
        type: "heatmap",
        id: "quilt",
        title: "No two clubs have the same members",
        y: "member",
        x: "club_name",
        value: "member_since",
      },
    ],
  },
};

/** A project with interactive heatmap dashboards on synthetic data; remove it when done. */
export default function project(): string {
  const root = mkdtempSync(join(tmpdir(), "hatchmark-preview-heatmaps-"));
  for (const dir of ["data", "metrics", "dashboards"]) mkdirSync(join(root, dir));
  writeFileSync(
    join(root, "hatchmark.yaml"),
    stringify({
      version: 1,
      name: "Heatmaps",
      dataDir: "data",
      metricsDir: "metrics",
      dashboardsDir: "dashboards",
      outDir: "dist",
      locale: "en-US",
      currency: "USD",
      timezone: "America/New_York",
      telemetry: false,
      sources: {
        orders: {
          type: "csv",
          path: "data/orders.csv",
          timezone: "America/New_York",
          freshness: { column: "ordered_at" },
        },
        accounts: { type: "csv", path: "data/accounts.csv" },
        rollout: { type: "csv", path: "data/rollout.csv" },
        memberships: { type: "csv", path: "data/memberships.csv" },
      },
    }),
  );
  writeFileSync(join(root, "data", "orders.csv"), orders());
  writeFileSync(join(root, "data", "accounts.csv"), accounts());
  writeFileSync(join(root, "data", "rollout.csv"), rollout());
  writeFileSync(join(root, "data", "memberships.csv"), memberships());
  for (const [name, spec] of Object.entries(METRICS)) {
    writeFileSync(join(root, "metrics", `${name}.yaml`), stringify(spec));
  }
  for (const [name, spec] of Object.entries(DASHBOARDS)) {
    writeFileSync(join(root, "dashboards", `${name}.yaml`), stringify(spec));
  }
  return root;
}
