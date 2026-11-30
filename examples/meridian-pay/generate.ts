import { mkdirSync, writeFileSync } from "node:fs";

let seed = 20261130;
function random(): number {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function normal(): number {
  return Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
}

function jitter(sd: number): number {
  return Math.exp(sd * normal());
}

function item<T>(list: readonly T[], index: number): T {
  const value = list[index];
  if (value === undefined) throw new Error(`no item at ${index}`);
  return value;
}

function split(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((s, w) => s + w, 0);
  const exact = weights.map((w) => (total * w) / sum);
  const parts = exact.map(Math.floor);
  let left = total - parts.reduce((s, p) => s + p, 0);
  const order = exact.map((e, i) => ({ i, r: e - Math.floor(e) })).sort((a, b) => b.r - a.r);
  for (const { i } of order) {
    if (left <= 0) break;
    parts[i] = item(parts, i) + 1;
    left--;
  }
  return parts;
}

const REGIONS = {
  "North America": { growth: 0.097, holiday: 1, networks: [0.52, 0.3, 0.18] },
  Europe: { growth: 0.12, holiday: 0.75, networks: [0.55, 0.4, 0.05] },
  "Asia Pacific": { growth: 0.14, holiday: 0.45, networks: [0.5, 0.4, 0.1] },
  "Latin America": { growth: 0.31, holiday: 0.65, networks: [0.55, 0.42, 0.03] },
  "Middle East and Africa": { growth: 0.12, holiday: 0.5, networks: [0.58, 0.38, 0.04] },
} as const;
type Region = keyof typeof REGIONS;

const COUNTRIES: readonly (readonly [string, Region, number, number, number, number])[] = [
  ["United States", "North America", 6620, 94.6, 0.38, 104],
  ["Canada", "North America", 910, 95.1, 0.31, 15.2],
  ["United Kingdom", "Europe", 1510, 94, 0.35, 26.8],
  ["Germany", "Europe", 1100, 93.8, 0.29, 19.9],
  ["France", "Europe", 800, 93.1, 0.33, 15],
  ["Netherlands", "Europe", 450, 94.2, 0.3, 0],
  ["Spain", "Europe", 420, 92.8, 0.34, 0],
  ["Italy", "Europe", 400, 92.5, 0.36, 0],
  ["Switzerland", "Europe", 300, 95, 0.24, 0],
  ["Sweden", "Europe", 250, 94.6, 0.27, 0],
  ["Poland", "Europe", 200, 92, 0.33, 0],
  ["Belgium", "Europe", 170, 93.9, 0.29, 0],
  ["Ireland", "Europe", 170, 94.1, 0.31, 0],
  ["Austria", "Europe", 130, 94, 0.27, 0],
  ["Denmark", "Europe", 120, 94.8, 0.25, 0],
  ["Norway", "Europe", 120, 94.9, 0.24, 0],
  ["Portugal", "Europe", 100, 92.6, 0.35, 0],
  ["Finland", "Europe", 30, 94.4, 0.26, 0],
  ["Japan", "Asia Pacific", 970, 92.9, 0.36, 14.6],
  ["Australia", "Asia Pacific", 820, 94.2, 0.4, 13],
  ["South Korea", "Asia Pacific", 320, 93.6, 0.3, 4.8],
  ["India", "Asia Pacific", 280, 87.6, 0.52, 0],
  ["Taiwan", "Asia Pacific", 200, 93.1, 0.33, 0],
  ["New Zealand", "Asia Pacific", 150, 94.4, 0.37, 0],
  ["Indonesia", "Asia Pacific", 140, 89.6, 0.55, 0],
  ["Thailand", "Asia Pacific", 110, 90.2, 0.47, 0],
  ["Malaysia", "Asia Pacific", 100, 91.4, 0.44, 0],
  ["Philippines", "Asia Pacific", 90, 89, 0.58, 0],
  ["Vietnam", "Asia Pacific", 70, 89.1, 0.5, 0],
  ["Brazil", "Latin America", 990, 88.9, 0.71, 20.7],
  ["Mexico", "Latin America", 690, 89.6, 0.66, 14.7],
  ["Colombia", "Latin America", 200, 87.8, 0.74, 4.9],
  ["Chile", "Latin America", 170, 90.6, 0.62, 0],
  ["Argentina", "Latin America", 120, 86.7, 0.83, 0],
  ["Peru", "Latin America", 80, 88, 0.76, 0],
  ["Costa Rica", "Latin America", 30, 89.5, 0.7, 0],
  ["Uruguay", "Latin America", 20, 89.9, 0.68, 0],
  ["United Arab Emirates", "Middle East and Africa", 120, 93.4, 0.42, 0],
  ["Saudi Arabia", "Middle East and Africa", 80, 92.6, 0.45, 0],
  ["Israel", "Middle East and Africa", 50, 92.9, 0.44, 0],
  ["South Africa", "Middle East and Africa", 50, 89.4, 0.58, 0],
  ["Egypt", "Middle East and Africa", 15, 86.1, 0.66, 0],
  ["Nigeria", "Middle East and Africa", 15, 84.2, 0.74, 0],
];
const REGION_PAYMENTS: Record<Region, number> = {
  "North America": 119.2,
  Europe: 119.3,
  "Asia Pacific": 60.2,
  "Latin America": 50.4,
  "Middle East and Africa": 6.3,
};

const NETWORKS = ["Visa", "Mastercard", "Amex"] as const;
const CHANNELS = [
  { name: "Online", share: 0.58, auth: -1.2 },
  { name: "In store", share: 0.42, auth: 1.66 },
] as const;
const REASONS = [
  ["Insufficient funds", 0.412, 1, 1],
  ["Do not honor", 0.186, 1, 1],
  ["Suspected fraud", 0.129, 1.25, 0.66],
  ["Expired card", 0.094, 1, 1],
  ["Incorrect CVV", 0.071, 1.5, 0.3],
  ["Other", 0.108, 1, 1],
] as const;

const DAY = 86_400_000;
const START = Date.UTC(2026, 9, 1);
const CURRENT = Date.UTC(2026, 9, 31);
const TODAY = Date.UTC(2026, 10, 30);
const TODAY_SHARE = 0.16;
const LIFT = new Map([
  ["2026-11-24", 1.08],
  ["2026-11-25", 1.12],
  ["2026-11-26", 1.1],
  ["2026-11-27", 2.42],
  ["2026-11-28", 1.62],
  ["2026-11-29", 1.52],
  ["2026-11-30", 1.9],
]);
const iso = (t: number): string => new Date(t).toISOString().slice(0, 10);
const weekday = (t: number): number => ([0, 6].includes(new Date(t).getUTCDay()) ? 0.93 : 1.02);

const DAYS: number[] = [];
for (let t = START; t <= TODAY; t += DAY) DAYS.push(t);

type Country = {
  name: string;
  region: Region;
  volume: number;
  payments: number;
  auth: number;
  chargebacks: number;
  growth: number;
};

const countries: Country[] = COUNTRIES.map(
  ([name, region, volume, auth, chargebacks, payments]) => ({
    name,
    region,
    volume: volume * 1e6,
    payments: payments * 1e6,
    auth,
    chargebacks,
    growth: REGIONS[region].growth * (region === "Latin America" ? jitter(0.04) : jitter(0.15)),
  }),
);
for (const region of Object.keys(REGIONS) as Region[]) {
  const members = countries.filter((c) => c.region === region);
  const fixed = members.reduce((s, c) => s + c.payments, 0);
  const open = members.filter((c) => c.payments === 0);
  const weights = open.map((c) => c.volume * jitter(0.1));
  const weightTotal = weights.reduce((s, w) => s + w, 0);
  open.forEach((c, i) => {
    c.payments = ((REGION_PAYMENTS[region] * 1e6 - fixed) * item(weights, i)) / weightTotal;
  });
}

function shape(t: number, region: Region): number {
  const lift = LIFT.get(iso(t)) ?? 1;
  return weekday(t) * (1 + (lift - 1) * REGIONS[region].holiday) * jitter(0.035);
}

const header = "at,region,country,network,channel,payments,approved,volume,chargebacks";
const payments = [header];
const declines = new Map<string, number>();
const volumes = new Map<string, number>();

for (const c of countries) {
  const factors = DAYS.map((t) => shape(t, c.region));
  const currentSum = DAYS.reduce(
    (s, t, i) => (t >= CURRENT && t < TODAY ? s + item(factors, i) : s),
    0,
  );
  const previousSum = DAYS.reduce((s, t) => (t < CURRENT ? s + weekday(t) : s), 0);
  const paymentGrowth = (1 + c.growth) / 1.026;
  DAYS.forEach((t, i) => {
    const current = t >= CURRENT;
    const share = current
      ? (item(factors, i) / currentSum) * (t === TODAY ? TODAY_SHARE : 1)
      : (weekday(t) * jitter(0.035)) / previousSum;
    const dayVolume = (current ? c.volume : c.volume / (1 + c.growth)) * share;
    const dayPayments = (current ? c.payments : c.payments / paymentGrowth) * share;
    const auth = current ? c.auth : c.auth - 0.5 * jitter(0.25);
    const chargebacks = current ? c.chargebacks : c.chargebacks + 0.035;
    const stamp = t === TODAY ? `${iso(t)}T11:00:00Z` : `${iso(t)}T16:00:00Z`;
    NETWORKS.forEach((network, n) => {
      const networkShare = item(REGIONS[c.region].networks, n);
      for (const channel of CHANNELS) {
        const cell = networkShare * channel.share;
        const attempts = Math.round(dayPayments * cell * jitter(0.02));
        const rate = Math.min(99.5, (auth + channel.auth) * jitter(0.002)) / 100;
        const approved = Math.round(attempts * rate);
        const volume = Math.round(dayVolume * cell * jitter(0.02));
        const lost = Math.round(approved * (chargebacks / 100) * jitter(0.06));
        payments.push(
          [stamp, c.region, c.name, network, channel.name, attempts, approved, volume, lost].join(
            ",",
          ),
        );
        const key = [stamp, network, channel.name].join(",");
        declines.set(key, (declines.get(key) ?? 0) + attempts - approved);
        const day = [iso(t), network, channel.name].join(",");
        volumes.set(day, (volumes.get(day) ?? 0) + volume);
      }
    });
  });
}

const reasonRows = ["at,network,channel,reason,declines"];
for (const [key, total] of declines) {
  const online = key.endsWith(",Online");
  const weights = REASONS.map(
    ([, share, web, store]) => share * (online ? web : store) * jitter(0.03),
  );
  const parts = split(total, weights);
  REASONS.forEach(([reason], r) => {
    reasonRows.push(`${key},${reason},${item(parts, r)}`);
  });
}

const priorRows = ["date,network,channel,volume"];
for (const t of DAYS) {
  if (t < CURRENT + DAY) continue;
  for (const network of NETWORKS) {
    for (const channel of CHANNELS) {
      const earlier = volumes.get([iso(t - 30 * DAY), network, channel.name].join(",")) ?? 0;
      priorRows.push(`${iso(t)},${network},${channel.name},${earlier}`);
    }
  }
}

const dir = new URL("data/", import.meta.url);
mkdirSync(dir, { recursive: true });
const write = (name: string, lines: string[]): void => {
  writeFileSync(new URL(name, dir), `${lines.join("\n")}\n`);
  console.log(`wrote ${lines.length - 1} rows to data/${name}`);
};
write("payments.csv", payments);
write("declines.csv", reasonRows);
write("prior_volume.csv", priorRows);
