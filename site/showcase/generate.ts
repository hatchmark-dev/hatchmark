import { mkdirSync, writeFileSync } from "node:fs";

let seed = 20261031;
function random(): number {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function pick<T>(weighted: readonly (readonly [T, number])[]): T {
  const total = weighted.reduce((sum, [, w]) => sum + w, 0);
  let r = random() * total;
  for (const [value, w] of weighted) {
    r -= w;
    if (r < 0) return value;
  }
  const last = weighted.at(-1);
  if (!last) throw new Error("pick needs at least one value");
  return last[0];
}

function normal(): number {
  return Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
}

const COUNTRIES: (readonly [{ country: string; region: string }, number])[] = (
  [
    ["United States", "North America", 52],
    ["Canada", "North America", 8],
    ["Mexico", "North America", 4],
    ["United Kingdom", "Europe", 9],
    ["Germany", "Europe", 6],
    ["France", "Europe", 4],
    ["Netherlands", "Europe", 2],
    ["Spain", "Europe", 2],
    ["Sweden", "Europe", 1.5],
    ["Australia", "Asia-Pacific", 4],
    ["Japan", "Asia-Pacific", 2.5],
    ["South Korea", "Asia-Pacific", 1.5],
    ["India", "Asia-Pacific", 1.5],
    ["Brazil", "Latin America", 2],
    ["Argentina", "Latin America", 0.8],
    ["Chile", "Latin America", 0.7],
  ] as const
).map(([country, region, weight]) => [{ country, region }, weight] as const);

const STATES: (readonly [string, number])[] = [
  ["CA", 14],
  ["TX", 9],
  ["NY", 8],
  ["FL", 7],
  ["IL", 4],
  ["PA", 4],
  ["OH", 3],
  ["GA", 3.5],
  ["NC", 3],
  ["MI", 2.5],
  ["NJ", 3],
  ["VA", 2.5],
  ["WA", 3],
  ["AZ", 2.5],
  ["MA", 2.5],
  ["TN", 2],
  ["IN", 1.6],
  ["MO", 1.6],
  ["MD", 1.8],
  ["WI", 1.4],
  ["CO", 3],
  ["MN", 1.6],
  ["SC", 1.4],
  ["AL", 1],
  ["LA", 1],
  ["KY", 1],
  ["OR", 1.8],
  ["OK", 0.9],
  ["CT", 1],
  ["UT", 2.2],
  ["IA", 0.7],
  ["NV", 1.4],
  ["AR", 0.6],
  ["MS", 0.5],
  ["KS", 0.7],
  ["NM", 0.5],
  ["NE", 0.5],
  ["ID", 0.9],
  ["WV", 0.3],
  ["HI", 0.5],
  ["NH", 0.5],
  ["ME", 0.4],
  ["MT", 0.5],
  ["RI", 0.3],
  ["DE", 0.3],
  ["SD", 0.2],
  ["ND", 0.2],
  ["AK", 0.2],
  ["DC", 0.4],
  ["VT", 0.3],
  ["WY", 0.3],
];

const INDUSTRIES: (readonly [{ name: string; size: number }, number])[] = [
  [{ name: "Apparel & accessories", size: 1.1 }, 26],
  [{ name: "Home & garden", size: 1.2 }, 17],
  [{ name: "Health & beauty", size: 0.8 }, 16],
  [{ name: "Electronics", size: 1.5 }, 12],
  [{ name: "Food & beverage", size: 0.9 }, 10],
  [{ name: "Sports & outdoors", size: 1.1 }, 8],
  [{ name: "Toys & hobbies", size: 0.9 }, 6],
  [{ name: "Books & media", size: 0.7 }, 5],
];

const PLANS: (readonly [{ name: string; weekly: number; churn: number }, number])[] = [
  [{ name: "Starter", weekly: 70, churn: 0.006 }, 62],
  [{ name: "Growth", weekly: 340, churn: 0.003 }, 30],
  [{ name: "Enterprise", weekly: 2600, churn: 0.0008 }, 8],
];

const SEASON = [0.9, 0.86, 0.92, 0.95, 0.98, 0.97, 0.95, 0.97, 1, 1.04, 1.22, 1.36];
const DAY = 86_400_000;
const WEEK = 7 * DAY;
const FIRST = Date.UTC(2024, 9, 6);
const LAST = Date.UTC(2026, 9, 31);
const REPRICING = Date.UTC(2026, 2, 2);
const iso = (t: number): string => new Date(t).toISOString().slice(0, 10);

interface Merchant {
  id: string;
  plan: (typeof PLANS)[number][0];
  industry: (typeof INDUSTRIES)[number][0];
  country: string;
  region: string;
  state: string;
  size: number;
  from: number;
  churned: boolean;
}

const merchants: Merchant[] = [];
function join(at: number): void {
  const plan = pick(PLANS);
  const { country, region } = pick(COUNTRIES);
  merchants.push({
    id: `M${String(merchants.length + 1).padStart(5, "0")}`,
    plan,
    industry: pick(INDUSTRIES),
    country,
    region,
    state: country === "United States" ? pick(STATES) : "",
    size: Math.exp(0.6 * normal() - 0.18),
    from: at,
    churned: false,
  });
}
for (let i = 0; i < 1300; i++) join(FIRST - Math.floor(random() * 700) * DAY);

const lines = [
  "invoice_id,invoiced_on,merchant_id,plan,industry,country,region,state,shipments,amount",
];
let id = 500_000;
for (let week = FIRST; week <= LAST; week += WEEK) {
  const progress = (week - FIRST) / (LAST - FIRST);
  for (let n = Math.round(18 + 10 * progress + 4 * normal()); n > 0; n--) join(week);
  for (const m of merchants) {
    if (m.churned || m.from > week) continue;
    if (random() < m.plan.churn) {
      m.churned = true;
      continue;
    }
    const month = new Date(week).getUTCMonth();
    const repriced = m.plan.name === "Enterprise" && week >= REPRICING ? 1.11 : 1;
    const ramp = Math.min(1, 0.45 + (week - m.from) / (26 * WEEK));
    const amount =
      m.plan.weekly *
      m.size *
      m.industry.size *
      (SEASON[month] ?? 1) *
      repriced *
      ramp *
      (1 + 0.12 * progress) *
      Math.exp(0.12 * normal());
    const day = week + Math.floor(random() * 7) * DAY;
    if (day > LAST) continue;
    lines.push(
      [
        id++,
        iso(day),
        m.id,
        m.plan.name,
        `"${m.industry.name}"`,
        m.country,
        m.region,
        m.state,
        Math.max(1, Math.round(amount / 8.4)),
        amount.toFixed(2),
      ].join(","),
    );
  }
}
mkdirSync(new URL("data/", import.meta.url), { recursive: true });
writeFileSync(new URL("data/invoices.csv", import.meta.url), `${lines.join("\n")}\n`);
console.log(`wrote ${lines.length - 1} invoices for ${merchants.length} merchants`);
