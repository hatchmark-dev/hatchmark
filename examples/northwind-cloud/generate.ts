import { mkdirSync, writeFileSync } from "node:fs";

type Random = () => number;

function stream(start: number): Random {
  let seed = start;
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normal(random: Random): number {
  return Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
}

function pick<T>(random: Random, weighted: readonly (readonly [T, number])[]): T {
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

type Plan = "Starter" | "Growth" | "Enterprise";
type Region = "Americas" | "EMEA" | "APAC";
type Kind = "new" | "expansion" | "contraction" | "churn";

interface Account {
  name: string;
  plan: Plan;
  region: Region;
  signup: number;
  arr: number;
  seats: number | undefined;
  scripted: boolean;
  random: Random;
  renewal: number;
  check: number;
}

const PLANS: Record<Plan, { acv: number; churn: number; seatPrice: number }> = {
  Starter: { acv: 5400, churn: 0.22, seatPrice: 480 },
  Growth: { acv: 27560, churn: 0.11, seatPrice: 620 },
  Enterprise: { acv: 110800, churn: 0.05, seatPrice: 560 },
};
const REGIONS: (readonly [Region, number])[] = [
  ["Americas", 56],
  ["EMEA", 30],
  ["APAC", 14],
];

const PREFIXES = [
  "Alder",
  "Amberline",
  "Arbor",
  "Ashford",
  "Aspen",
  "Atlas",
  "Beacon",
  "Birchway",
  "Bluefin",
  "Boulder",
  "Bramble",
  "Briar",
  "Canyon",
  "Cardinal",
  "Cedar",
  "Clearwater",
  "Cobalt",
  "Copper",
  "Cove",
  "Crescent",
  "Driftwood",
  "Eastbrook",
  "Ember",
  "Evergreen",
  "Fairview",
  "Falcon",
  "Fieldstone",
  "Foxglove",
  "Garnet",
  "Glacier",
  "Granite",
  "Greenfield",
  "Harbor",
  "Hawthorn",
  "Heron",
  "Highland",
  "Hollow",
  "Ironwood",
  "Juniper",
  "Lakeside",
  "Lantern",
  "Larkspur",
  "Linden",
  "Maple",
  "Meadow",
  "Mesa",
  "Northgate",
  "Oakridge",
  "Osprey",
  "Pacific",
  "Pebble",
  "Pioneer",
  "Prairie",
  "Quarry",
  "Redwood",
  "Ridge",
  "Riverbend",
  "Saffron",
  "Sage",
  "Sandpiper",
  "Sierra",
  "Silverline",
  "Sparrow",
  "Spruce",
  "Stonebridge",
  "Sunbeam",
  "Tamarack",
  "Thistle",
  "Timber",
  "Upland",
  "Vantage",
  "Westbrook",
  "Willow",
  "Wren",
  "Yarrow",
];
const SUFFIXES = [
  "Analytics",
  "Bakery",
  "Biotech",
  "Brewing",
  "Builders",
  "Capital",
  "Clinics",
  "Collective",
  "Consulting",
  "Credit Union",
  "Dental",
  "Design",
  "Foods",
  "Freight",
  "Games",
  "Goods",
  "Insurance",
  "Legal",
  "Logistics",
  "Media",
  "Motors",
  "Outdoors",
  "Partners",
  "Pharma",
  "Realty",
  "Robotics",
  "Software",
  "Studios",
  "Supply",
  "Travel",
];

const DAY = 86_400_000;
const day = (y: number, m: number, d: number): number => Date.UTC(y, m - 1, d);
const iso = (t: number): string => new Date(t).toISOString().slice(0, 10);
const START = day(2024, 7, 1);
const END = day(2026, 11, 28);
const FIRST_MOVE = day(2024, 12, 1);
const FIRST_DAILY = day(2024, 11, 30);
const SNAPSHOTS = [day(2025, 11, 28), END];

const arrivals = stream(38);
const names: string[] = [];
for (const p of PREFIXES) for (const s of SUFFIXES) names.push(`${p} ${s}`);
for (let i = names.length - 1; i > 0; i--) {
  const j = Math.floor(arrivals() * (i + 1));
  const a = names[i];
  const b = names[j];
  if (a === undefined || b === undefined) throw new Error("shuffle out of range");
  names[i] = b;
  names[j] = a;
}
let nextName = 0;
function newName(): string {
  const name = names[nextName++];
  if (name === undefined) throw new Error("ran out of account names");
  return name;
}

const accounts: Account[] = [];
const moves: { at: number; account: Account; kind: Kind; amount: number }[] = [];
const history = new Map<Account, Map<number, number>>();

function open(plan: Plan, at: number): Account {
  const random = stream(7919 * (accounts.length + 1));
  const region = pick(random, REGIONS);
  const account: Account = {
    name: newName(),
    plan,
    region,
    signup: at,
    arr: 0,
    seats: undefined,
    scripted: false,
    random,
    renewal: at + 365 * DAY,
    check: at + 30 * DAY,
  };
  while (account.renewal < START) account.renewal += 365 * DAY;
  while (account.check < START) account.check += 30 * DAY;
  accounts.push(account);
  return account;
}

function move(account: Account, at: number, kind: Kind, amount: number): void {
  if (amount === 0) return;
  account.arr += amount;
  moves.push({ at, account, kind, amount });
}

function acv(random: Random, plan: Plan): number {
  const value = PLANS[plan].acv * Math.exp(0.55 * normal(random) - 0.15);
  return Math.round(Math.min(value, PLANS[plan].acv * 4.5) / 100) * 100;
}

const SCRIPTED: {
  name: string;
  plan: Plan;
  region: Region;
  start: number;
  change: number;
  on: number;
  seats: number;
}[] = [
  {
    name: "Halcyon Health",
    plan: "Enterprise",
    region: "Americas",
    start: 1_030_000,
    change: 390_000,
    on: day(2026, 6, 16),
    seats: 2400,
  },
  {
    name: "Brightwater Group",
    plan: "Enterprise",
    region: "Americas",
    start: 1_060_000,
    change: 120_000,
    on: day(2026, 3, 9),
    seats: 1850,
  },
  {
    name: "Kestrel Bank",
    plan: "Enterprise",
    region: "EMEA",
    start: 880_000,
    change: 80_000,
    on: day(2026, 9, 1),
    seats: 1320,
  },
  {
    name: "Orchard Labs",
    plan: "Enterprise",
    region: "Americas",
    start: 930_000,
    change: -50_000,
    on: day(2026, 4, 20),
    seats: 1210,
  },
  {
    name: "Tidewell Energy",
    plan: "Enterprise",
    region: "EMEA",
    start: 630_000,
    change: 210_000,
    on: day(2026, 2, 2),
    seats: 1100,
  },
  {
    name: "Summit Learning",
    plan: "Growth",
    region: "Americas",
    start: 540_000,
    change: 170_000,
    on: day(2026, 8, 11),
    seats: 940,
  },
  {
    name: "Pinecrest Retail",
    plan: "Growth",
    region: "APAC",
    start: 620_000,
    change: 40_000,
    on: day(2026, 10, 5),
    seats: 880,
  },
];
const scripted = new Map<number, { account: Account; change: number }[]>();
for (const s of SCRIPTED) {
  const account: Account = {
    name: s.name,
    plan: s.plan,
    region: s.region,
    signup: START - 900 * DAY,
    arr: s.start,
    seats: s.seats,
    scripted: true,
    random: arrivals,
    renewal: END + DAY,
    check: END + DAY,
  };
  accounts.push(account);
  const list = scripted.get(s.on) ?? [];
  list.push({ account, change: s.change });
  scripted.set(s.on, list);
}

const CHURN = 0.9;
const CONTRACTION = 0.2;
const EXPAND_YOUNG = 0.085;
const EXPAND_OLD = 0.07;
const LEGACY: Record<Plan, number> = { Starter: 470, Growth: 190, Enterprise: 72 };
for (const plan of ["Starter", "Growth", "Enterprise"] as const) {
  for (let i = 0; i < LEGACY[plan]; i++) {
    const account = open(plan, START - (1 + Math.floor(arrivals() * 1400)) * DAY);
    account.arr =
      Math.round((acv(account.random, plan) * (1 + 0.3 * account.random())) / 100) * 100;
  }
}

const daily: string[] = ["day,plan,region,arr"];
for (let t = START; t <= END; t += DAY) {
  const progress = (t - START) / (END - START);
  const late = t >= day(2026, 6, 1);
  const rates: Record<Plan, number> = {
    Starter: 1.4 * (0.45 + 0.1 * progress) * (late ? 0.4 : 1),
    Growth: 1.4 * (0.15 + 0.06 * progress) * (late ? 1.25 : 1),
    Enterprise: 1.4 * (0.065 + 0.035 * progress),
  };
  const weekend = [0, 6].includes(new Date(t).getUTCDay());
  for (const plan of weekend ? [] : (["Starter", "Growth", "Enterprise"] as const)) {
    let n = 0;
    for (let p = arrivals(), limit = Math.exp(-rates[plan]); p > limit; p *= arrivals()) n++;
    for (let i = 0; i < n; i++) {
      const account = open(plan, t);
      move(account, t, "new", acv(account.random, plan));
    }
  }
  for (const { account, change } of scripted.get(t) ?? []) {
    move(account, t, change > 0 ? "expansion" : "contraction", change);
  }
  for (const account of weekend ? [] : accounts) {
    if (account.arr <= 0 || account.scripted) continue;
    const age = Math.round((t - account.signup) / DAY);
    const random = account.random;
    if (t >= account.renewal) {
      account.renewal += 365 * DAY;
      const r = random();
      if (r < PLANS[account.plan].churn * CHURN) {
        move(account, t, "churn", -account.arr);
      } else if (r < PLANS[account.plan].churn * CHURN + CONTRACTION) {
        move(
          account,
          t,
          "contraction",
          -Math.round((account.arr * (0.1 + 0.2 * random())) / 100) * 100,
        );
      }
    } else if (t >= account.check) {
      account.check += 30 * DAY;
      if (random() >= (age < 730 ? EXPAND_YOUNG : EXPAND_OLD)) continue;
      move(
        account,
        t,
        "expansion",
        Math.round((account.arr * (0.08 + 0.3 * random())) / 100) * 100,
      );
    }
  }
  if (t >= FIRST_DAILY) {
    for (const plan of ["Enterprise", "Growth", "Starter"] as const) {
      for (const [region] of REGIONS) {
        const arr = accounts.reduce(
          (sum, a) => (a.plan === plan && a.region === region ? sum + a.arr : sum),
          0,
        );
        daily.push(`${iso(t)},${plan},${region},${arr}`);
      }
    }
  }
  const quarterEnd =
    new Date(t + DAY).getUTCDate() === 1 && [0, 3, 6, 9].includes(new Date(t + DAY).getUTCMonth());
  if (quarterEnd || t === END || SNAPSHOTS.includes(t) || t === day(2024, 11, 28)) {
    for (const account of accounts) {
      const h = history.get(account) ?? new Map<number, number>();
      h.set(t, account.arr);
      history.set(account, h);
    }
  }
}

const movements = ["day,account,plan,region,kind,amount"];
for (const m of moves) {
  if (m.at < FIRST_MOVE) continue;
  movements.push(
    `${iso(m.at)},${m.account.name},${m.account.plan},${m.account.region},${m.kind},${m.amount}`,
  );
}

const snapshot = ["snapshot_date,account,plan,region,arr,arr_year_ago,seats"];
for (const at of SNAPSHOTS) {
  const yearAgo = at === END ? day(2025, 11, 28) : day(2024, 11, 28);
  for (const account of accounts) {
    const h = history.get(account);
    const arr = h?.get(at) ?? 0;
    const before = h?.get(yearAgo) ?? 0;
    if (arr <= 0 && before <= 0) continue;
    const seats =
      arr <= 0
        ? 0
        : (account.seats ?? Math.max(3, Math.round(arr / PLANS[account.plan].seatPrice)));
    snapshot.push(
      `${iso(at)},${account.name},${account.plan},${account.region},${arr},${before},${seats}`,
    );
  }
}

const quarters = ["quarter,account,plan,region,arr"];
const QUARTER_ENDS: [number, string][] = [];
for (let y = 2024; y <= 2026; y++) {
  for (const m of [1, 4, 7, 10]) {
    const startOfQuarter = day(y, m, 1);
    const end = Math.min(day(y, m + 3, 1) - DAY, END);
    if (startOfQuarter >= day(2024, 7, 1) && startOfQuarter <= END)
      QUARTER_ENDS.push([end, iso(startOfQuarter)]);
  }
}
for (const account of accounts) {
  const h = history.get(account);
  for (const [end, label] of QUARTER_ENDS) {
    const arr = h?.get(end) ?? 0;
    if (arr > 0) quarters.push(`${label},${account.name},${account.plan},${account.region},${arr}`);
  }
}

const targets = ["year,plan,region,target"];
const share: Record<Plan, number> = { Enterprise: 0.59, Growth: 0.31, Starter: 0.1 };
for (const year of ["2025-01-01", "2026-01-01"]) {
  for (const plan of ["Enterprise", "Growth", "Starter"] as const) {
    for (const [region, w] of REGIONS)
      targets.push(`${year},${plan},${region},${Math.round(50_000_000 * share[plan] * w) / 100}`);
  }
}

const dir = new URL("data/", import.meta.url);
mkdirSync(dir, { recursive: true });
const write = (name: string, rows: string[]): void =>
  writeFileSync(new URL(name, dir), `${rows.join("\n")}\n`);
write("arr_daily.csv", daily);
write("arr_movements.csv", movements);
write("account_snapshots.csv", snapshot);
write("account_quarters.csv", quarters);
write("arr_targets.csv", targets);
console.log(
  `wrote ${accounts.length} accounts, ${movements.length - 1} movements, ${daily.length - 1} daily rows`,
);
