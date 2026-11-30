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

function poisson(lambda: number): number {
  const limit = Math.exp(-lambda);
  let k = 0;
  for (let p = random(); p > limit; p *= random()) k++;
  return k;
}

function allocate(total: number, weights: readonly number[], caps?: readonly number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  const exact = weights.map((w) => (sum > 0 ? (total * w) / sum : 0));
  const out = exact.map((x, i) => Math.min(Math.floor(x), caps?.[i] ?? Number.POSITIVE_INFINITY));
  let left = total - out.reduce((a, b) => a + b, 0);
  const order = exact
    .map((x, i) => [x - Math.floor(x), i] as const)
    .sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  while (left > 0) {
    let placed = false;
    for (const [, i] of order) {
      if (left === 0) break;
      if ((out[i] ?? 0) < (caps?.[i] ?? Number.POSITIVE_INFINITY)) {
        out[i] = (out[i] ?? 0) + 1;
        left--;
        placed = true;
      }
    }
    if (!placed) break;
  }
  return out;
}

type Hub = {
  name: string;
  state: string;
  region: string;
  shipped: number;
  rate: number;
  late: number;
  vsTypical: number;
};

const HUBS: Hub[] = (
  [
    ["Seattle", "WA", "West", 620, 0.952, 3, 0.02],
    ["Portland", "OR", "West", 410, 0.958, 2, 0.01],
    ["Sacramento", "CA", "West", 380, 0.961, 1, 0],
    ["Oakland", "CA", "West", 690, 0.955, 4, 0.02],
    ["Los Angeles", "CA", "West", 2180, 0.962, 5, 0.03],
    ["San Diego", "CA", "West", 360, 0.966, 1, -0.01],
    ["Phoenix", "AZ", "West", 760, 0.957, 3, 0.02],
    ["Las Vegas", "NV", "West", 340, 0.963, 2, 0.01],
    ["Denver", "CO", "Mountain", 1840, 0.784, 64, -0.3],
    ["Salt Lake City", "UT", "Mountain", 1120, 0.869, 31, -0.14],
    ["Boise", "ID", "Mountain", 420, 0.942, 6, 0.01],
    ["Cheyenne", "WY", "Mountain", 410, 0.904, 19, -0.08],
    ["Albuquerque", "NM", "Mountain", 300, 0.951, 2, 0],
    ["Spokane", "WA", "Mountain", 260, 0.958, 3, -0.02],
    ["Chicago", "IL", "Central", 2610, 0.841, 48, -0.18],
    ["Omaha", "NE", "Central", 890, 0.892, 22, -0.1],
    ["Kansas City", "MO", "Central", 860, 0.913, 14, -0.06],
    ["Minneapolis", "MN", "Central", 940, 0.943, 8, -0.03],
    ["St. Louis", "MO", "Central", 720, 0.946, 5, -0.02],
    ["Indianapolis", "IN", "Central", 810, 0.953, 4, 0.01],
    ["Detroit", "MI", "Central", 540, 0.95, 3, 0],
    ["Columbus", "OH", "Central", 590, 0.955, 2, 0.02],
    ["Oklahoma City", "OK", "Central", 330, 0.958, 2, 0.01],
    ["Dallas", "TX", "South", 2050, 0.961, 4, 0.01],
    ["Houston", "TX", "South", 880, 0.959, 3, 0.02],
    ["San Antonio", "TX", "South", 390, 0.963, 1, 0],
    ["El Paso", "TX", "South", 240, 0.96, 1, -0.01],
    ["Memphis", "TN", "South", 2240, 0.958, 5, 0.02],
    ["Nashville", "TN", "South", 620, 0.957, 2, 0.01],
    ["Atlanta", "GA", "South", 1980, 0.96, 4, 0],
    ["Charlotte", "NC", "South", 610, 0.962, 2, 0.02],
    ["Jacksonville", "FL", "South", 330, 0.966, 1, 0.01],
    ["Orlando", "FL", "South", 420, 0.964, 2, 0.02],
    ["Miami", "FL", "South", 360, 0.961, 1, -0.01],
    ["Newark", "NJ", "East", 870, 0.951, 4, 0.01],
    ["Philadelphia", "PA", "East", 640, 0.954, 3, 0],
    ["Boston", "MA", "East", 470, 0.957, 2, 0.02],
    ["Baltimore", "MD", "East", 380, 0.955, 2, 0.01],
  ] as const
).map(([name, state, region, shipped, rate, late, vsTypical]) => ({
  name,
  state,
  region,
  shipped,
  rate: rate < 0.945 ? rate : Math.max(0.944, rate - 0.01),
  late,
  vsTypical,
}));

const NOW_MINUTE = 32;
const NOW_HOUR = 14;
const DAYS = [
  "2026-11-22",
  "2026-11-23",
  "2026-11-24",
  "2026-11-25",
  "2026-11-26",
  "2026-11-27",
  "2026-11-28",
  "2026-11-29",
  "2026-11-30",
];
const TODAY = "2026-11-30";
const LAST_WEEK = "2026-11-23";
const DOW: Record<string, number> = {
  "2026-11-22": 0.35,
  "2026-11-23": 1,
  "2026-11-24": 1.02,
  "2026-11-25": 1,
  "2026-11-26": 0.3,
  "2026-11-27": 0.7,
  "2026-11-28": 0.45,
  "2026-11-29": 0.35,
  "2026-11-30": 1,
};

const rawProfile = Array.from(
  { length: 24 },
  (_, h) => 0.15 + Math.exp(-((h - 12) ** 2) / (2 * 4.5 ** 2)),
);
const profileSum = rawProfile.reduce((a, b) => a + b, 0);
const profile = rawProfile.map((p) => p / profileSum);
const partial = NOW_MINUTE / 60;
const hourShare = (h: number, day: string): number =>
  day === TODAY && h === NOW_HOUR ? partial : 1;
const throughNow =
  profile.slice(0, NOW_HOUR).reduce((a, b) => a + b, 0) + (profile[NOW_HOUR] ?? 0) * partial;

const pad = (n: number): string => String(n).padStart(2, "0");
const stamp = (day: string, h: number, m = 0): string => `${day} ${pad(h)}:${pad(m)}:00`;
const nextStamp = (day: string, h: number): string => {
  if (h < 23) return stamp(day, h + 1);
  const next = new Date(`${day}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return stamp(next.toISOString().slice(0, 10), 0);
};

type Row = {
  hour: string;
  updated: string;
  hub: Hub;
  shipped: number;
  onTime: number;
  exceptions: number;
  lateOpen: number;
  inTransit: number;
  typical: number;
};

const dailyBase = new Map(
  HUBS.map((hub) => [hub.name, hub.shipped / (1 + hub.vsTypical) / throughNow]),
);
const base = (hub: Hub): number => dailyBase.get(hub.name) ?? 0;
const normalRate = (hub: Hub): number =>
  hub.rate < 0.94 ? 0.938 + 0.01 * random() : hub.rate - 0.004;
const typicalAt = (hub: Hub, day: string, h: number): number =>
  base(hub) * (DOW[day] ?? 1) * (profile[h] ?? 0) * hourShare(h, day);

const rows: Row[] = [];

for (const day of DAYS) {
  const hours = day === TODAY ? NOW_HOUR + 1 : 24;
  const dayRows: Row[] = [];
  for (const hub of HUBS) {
    const rate = normalRate(hub);
    for (let h = 0; h < hours; h++) {
      const typical = typicalAt(hub, day, h);
      const shipped = Math.max(0, Math.round(typical * (1 + 0.06 * normal())));
      const late = Math.min(
        shipped,
        Math.max(0, Math.round(shipped * (1 - rate) * (1 + 0.3 * normal()))),
      );
      dayRows.push({
        hour: stamp(day, h),
        updated: day === TODAY && h === NOW_HOUR ? stamp(day, h, NOW_MINUTE) : nextStamp(day, h),
        hub,
        shipped,
        onTime: shipped - late,
        exceptions: poisson(shipped * 0.0075),
        lateOpen: poisson(shipped * 0.004 + 0.2),
        inTransit: Math.round(
          base(hub) *
            (DOW[day] ?? 1) *
            0.55 *
            (0.85 + 0.3 * ((profile[h] ?? 0) / Math.max(...profile))),
        ),
        typical: Math.round(typical * 10) / 10,
      });
    }
  }

  if (day === TODAY) {
    for (const hub of HUBS) {
      const own = dayRows.filter((row) => row.hub === hub);
      const typicals = own.map((_, h) => typicalAt(hub, day, h));
      const early = typicals.slice(0, 6).reduce((a, b) => a + b, 0);
      const late = typicals.slice(6).reduce((a, b) => a + b, 0);
      const k = (hub.shipped - early) / late;
      const shipped = allocate(
        hub.shipped,
        typicals.map((t, h) => t * (h < 6 ? 1 : k) * (1 + 0.04 * normal())),
      );
      const weather = hub.rate < 0.94 ? 3 : 1;
      const lateTotal = hub.shipped - Math.round(hub.shipped * hub.rate);
      const lateByHour = allocate(
        lateTotal,
        shipped.map((s, h) => s * (h < 6 ? 1 : weather)),
        shipped,
      );
      own.forEach((row, h) => {
        row.shipped = shipped[h] ?? 0;
        row.onTime = row.shipped - (lateByHour[h] ?? 0);
        row.lateOpen = Math.round(hub.late * ((h + 1) / (NOW_HOUR + 1)) ** 2);
      });
    }
  }

  if (day === TODAY || day === LAST_WEEK) {
    const window = dayRows.filter((row) => Number(row.hour.slice(11, 13)) <= NOW_HOUR);
    const exceptionTotal = day === TODAY ? 312 : 221;
    const exceptions = allocate(
      exceptionTotal,
      window.map((row) => (row.shipped - row.onTime) * 0.6 + row.shipped * 0.004),
    );
    window.forEach((row, i) => {
      row.exceptions = exceptions[i] ?? 0;
    });
    if (day === LAST_WEEK) {
      const shippedTotal = window.reduce((a, row) => a + row.shipped, 0);
      const lateTotal = shippedTotal - Math.round(shippedTotal * 0.942);
      const lates = allocate(
        lateTotal,
        window.map((row) => row.shipped * (1 - normalRate(row.hub))),
        window.map((row) => row.shipped),
      );
      window.forEach((row, i) => {
        row.onTime = row.shipped - (lates[i] ?? 0);
      });
    }
    const atNow = window.filter((row) => Number(row.hour.slice(11, 13)) === NOW_HOUR);
    const transit = allocate(
      day === TODAY ? 18420 : 17360,
      atNow.map((row) => base(row.hub) * (day === TODAY && row.hub.vsTypical < -0.05 ? 1.5 : 1)),
    );
    atNow.forEach((row, i) => {
      const value = transit[i] ?? 0;
      for (const other of window.filter((r) => r.hub === row.hub)) {
        const h = Number(other.hour.slice(11, 13));
        other.inTransit = Math.round(value * (0.85 + (0.15 * h) / NOW_HOUR));
      }
    });
  }
  rows.push(...dayRows);
}

rows.sort((a, b) => (a.hour < b.hour ? -1 : a.hour > b.hour ? 1 : 0));
const lines = [
  "hour,updated_at,hub,state,region,shipped,on_time,exceptions,late_open,in_transit,typical_shipped",
];
for (const row of rows) {
  lines.push(
    [
      row.hour,
      row.updated,
      row.hub.name,
      row.hub.state,
      row.hub.region,
      row.shipped,
      row.onTime,
      row.exceptions,
      row.lateOpen,
      row.inTransit,
      row.typical.toFixed(1),
    ].join(","),
  );
}
mkdirSync(new URL("data/", import.meta.url), { recursive: true });
writeFileSync(new URL("data/hub_hours.csv", import.meta.url), `${lines.join("\n")}\n`);
console.log(`wrote ${lines.length - 1} hub hours`);
