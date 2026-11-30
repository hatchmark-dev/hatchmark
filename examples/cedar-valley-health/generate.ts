import { mkdirSync, writeFileSync } from "node:fs";

let seed = 20261129;
function random(): number {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function normal(): number {
  return Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
}

function allocate(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  const exact = weights.map((w) => (total * w) / sum);
  const out = exact.map(Math.floor);
  const order = exact
    .map((x, i) => [x - Math.floor(x), i] as const)
    .sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  let left = total - out.reduce((a, b) => a + b, 0);
  for (const [, i] of order) {
    if (left <= 0) break;
    out[i] = (out[i] ?? 0) + 1;
    left--;
  }
  return out;
}

type Unit = {
  hospital: string;
  population: "Adult" | "Pediatric";
  beds: number;
  bedsBefore: number;
  occupancy: number;
  occupancyBefore: number;
  wait: number;
  waitBefore: number;
};

const ADULT: (readonly [string, number, number, number, number])[] = [
  ["Cedar Valley Medical Center", 612, 612, 0.974, 237],
  ["St. Brendan's", 348, 348, 0.946, 212],
  ["Riverside", 296, 296, 0.932, 204],
  ["Northgate", 240, 258, 0.908, 178],
  ["Lakeview", 204, 222, 0.876, 166],
  ["Mill Creek", 168, 168, 0.865, 155],
  ["Harlow County", 132, 132, 0.83, 127],
  ["Pine Ridge", 104, 104, 0.806, 123],
  ["Elk Springs Community", 80, 80, 0.75, 100],
];
const PEDIATRIC: (readonly [string, number, number, number])[] = [
  ["Cedar Valley Medical Center", 64, 0.78, 112],
  ["St. Brendan's", 24, 0.71, 96],
  ["Riverside", 16, 0.69, 90],
  ["Northgate", 12, 0.66, 84],
];

const UNITS: Unit[] = [
  ...ADULT.map(([hospital, beds, bedsBefore, occupancy, wait]) => ({
    hospital,
    population: "Adult" as const,
    beds,
    bedsBefore,
    occupancy,
    occupancyBefore: occupancy - 0.017 - 0.006 * random(),
    wait,
    waitBefore: (wait * 178) / 192,
  })),
  ...PEDIATRIC.map(([hospital, beds, occupancy, wait]) => ({
    hospital,
    population: "Pediatric" as const,
    beds,
    bedsBefore: beds,
    occupancy,
    occupancyBefore: occupancy - 0.03,
    wait,
    waitBefore: wait - 6,
  })),
];

const DAY = 86_400_000;
const START = Date.UTC(2026, 6, 1);
const DAYS = 152;
const PREVIOUS_END = 60;
const CURRENT_START = 92;
const CLOSURE_DAY = 124;
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const WEEKDAY_SHAPE = [1, 0.9, 0.5, 0.4, 0.3, -1, -0.75];
const date = (d: number): string => new Date(START + d * DAY).toISOString().slice(0, 10);
const weekday = (d: number): number => (new Date(START + d * DAY).getUTCDay() + 6) % 7;
const isCurrent = (d: number): boolean => d >= CURRENT_START;
const bedsOn = (unit: Unit, d: number): number => (d >= CLOSURE_DAY ? unit.beds : unit.bedsBefore);
const hourShape = (h: number): number => -Math.cos((2 * Math.PI * (h - 3)) / 24);

const occupancy = UNITS.map((unit) => {
  const amplitude = Math.min(0.07, (0.995 - unit.occupancy) * 0.9 + 0.012);
  const values: number[] = [];
  let drift = 0;
  for (let d = 0; d < DAYS; d++) {
    drift = 0.8 * drift + 0.006 * normal();
    for (let h = 0; h < 24; h++) {
      const day = WEEKDAY_SHAPE[weekday(d)] ?? 0;
      const shape = 0.6 * hourShape(h) + 0.4 * day + 0.25 * hourShape(h) * day;
      const base = isCurrent(d) ? unit.occupancy : unit.occupancyBefore;
      values.push(base + amplitude * shape + drift + 0.004 * normal());
    }
  }
  return values;
});

const clamp = (x: number): number => Math.min(0.998, Math.max(0.3, x));
UNITS.forEach((unit, u) => {
  const values = occupancy[u] ?? [];
  for (const [from, to, target] of [
    [0, PREVIOUS_END, unit.occupancyBefore],
    [PREVIOUS_END, CURRENT_START, unit.occupancyBefore],
    [CURRENT_START, DAYS, unit.occupancy],
  ] as const) {
    for (let pass = 0; pass < 8; pass++) {
      let occupied = 0;
      let staffed = 0;
      for (let d = from; d < to; d++) {
        const beds = bedsOn(unit, d);
        for (let h = 0; h < 24; h++) {
          const i = d * 24 + h;
          values[i] = clamp(values[i] ?? 0);
          occupied += Math.round((values[i] ?? 0) * beds);
          staffed += beds;
        }
      }
      const shift = target - occupied / staffed;
      for (let i = from * 24; i < to * 24; i++) values[i] = (values[i] ?? 0) + shift;
    }
    for (let i = from * 24; i < to * 24; i++) values[i] = clamp(values[i] ?? 0);
  }
});

const daily = [
  "date,hospital,population,staffed_beds,staffed_bed_hours,occupied_bed_hours,ed_admissions,ed_wait_minutes,boarding_over_4h",
];
const byHour = new Map<string, [number, number]>();
const byWeekday = new Map<string, [number, number]>();
const add = (
  map: Map<string, [number, number]>,
  key: string,
  staffed: number,
  occupied: number,
): void => {
  const sums = map.get(key) ?? [0, 0];
  map.set(key, [sums[0] + staffed, sums[1] + occupied]);
};

const admissions = UNITS.map((unit) =>
  Array.from({ length: DAYS }, (_, d) =>
    Math.max(
      1,
      Math.round(bedsOn(unit, d) * 0.11 * (weekday(d) < 5 ? 1.06 : 0.85) * (1 + 0.1 * normal())),
    ),
  ),
);
const waits = UNITS.map((unit, u) =>
  Array.from({ length: DAYS }, (_, d) => {
    const dayOccupancy =
      (occupancy[u] ?? []).slice(d * 24, d * 24 + 24).reduce((a, b) => a + b, 0) / 24;
    return (
      (isCurrent(d) ? unit.wait : unit.waitBefore) *
      (1 + 2.5 * (dayOccupancy - unit.occupancy)) *
      (1 + 0.07 * normal())
    );
  }),
);
UNITS.forEach((unit, u) => {
  for (const [from, to, target] of [
    [0, PREVIOUS_END, unit.waitBefore],
    [PREVIOUS_END, CURRENT_START, unit.waitBefore],
    [CURRENT_START, DAYS, unit.wait],
  ] as const) {
    let minutes = 0;
    let count = 0;
    for (let d = from; d < to; d++) {
      minutes += (waits[u]?.[d] ?? 0) * (admissions[u]?.[d] ?? 0);
      count += admissions[u]?.[d] ?? 0;
    }
    const scale = (target * count) / minutes;
    for (let d = from; d < to; d++) {
      const row = waits[u];
      if (row) row[d] = (row[d] ?? 0) * scale;
    }
  }
});

const adultUnits = UNITS.map((unit, u) => [unit, u] as const).filter(
  ([unit]) => unit.population === "Adult",
);
const boarding = UNITS.map((unit) =>
  Array.from({ length: DAYS }, () =>
    Math.max(
      0,
      Math.round(unit.beds * (unit.population === "Adult" ? 0.017 : 0.006) * (1 + 0.35 * normal())),
    ),
  ),
);
for (const [d, total] of [
  [DAYS - 1, 47],
  [DAYS - 8, 38],
] as const) {
  const shares = allocate(
    total,
    adultUnits.map(([unit]) => unit.beds * (unit.occupancy - 0.7)),
  );
  adultUnits.forEach(([, u], i) => {
    const row = boarding[u];
    if (row) row[d] = shares[i] ?? 0;
  });
}

for (let d = 0; d < DAYS; d++) {
  const month = `${date(d).slice(0, 7)}-01`;
  UNITS.forEach((unit, u) => {
    const beds = bedsOn(unit, d);
    let occupiedHours = 0;
    for (let h = 0; h < 24; h++) {
      const occupied = Math.round((occupancy[u]?.[d * 24 + h] ?? 0) * beds);
      occupiedHours += occupied;
      add(byHour, [month, unit.hospital, unit.population, h].join("|"), beds, occupied);
      add(byWeekday, [month, unit.hospital, unit.population, weekday(d)].join("|"), beds, occupied);
    }
    const count = admissions[u]?.[d] ?? 0;
    daily.push(
      [
        date(d),
        unit.hospital,
        unit.population,
        beds,
        beds * 24,
        occupiedHours,
        count,
        Math.round((waits[u]?.[d] ?? 0) * count),
        boarding[u]?.[d] ?? 0,
      ].join(","),
    );
  });
}

const toLines = (
  header: string,
  map: Map<string, [number, number]>,
  label: (part: string) => string,
): string[] => [
  header,
  ...[...map].map(([key, [staffed, occupied]]) => {
    const [month, hospital, population, part] = key.split("|");
    return [month, hospital, population, label(part ?? ""), staffed, occupied].join(",");
  }),
];

const out = new URL("data/", import.meta.url);
mkdirSync(out, { recursive: true });
const write = (name: string, lines: string[]): void => {
  writeFileSync(new URL(name, out), `${lines.join("\n")}\n`);
  console.log(`wrote ${lines.length - 1} rows to ${name}`);
};
write("census_daily.csv", daily);
write("occupancy_ceiling.csv", [
  "quarter,hospital,ceiling",
  ...["2026-07-01", "2026-10-01"].flatMap((quarter) =>
    ADULT.map(([hospital]) => `${quarter},${hospital},0.85`),
  ),
]);
write(
  "census_by_hour.csv",
  toLines("month,hospital,population,hour,staffed_bed_hours,occupied_bed_hours", byHour, (h) =>
    h.padStart(2, "0"),
  ),
);
write(
  "census_by_weekday.csv",
  toLines(
    "month,hospital,population,weekday,staffed_bed_hours,occupied_bed_hours",
    byWeekday,
    (w) => WEEKDAYS[Number(w)] ?? w,
  ),
);
