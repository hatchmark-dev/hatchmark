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

type Brand = "Harbor Reserve" | "Harbor Hotels" | "Harbor Stay";
type Region = "Americas" | "Europe" | "Asia Pacific";

const BRANDS: Record<Brand, { adr: number; occupancy: number }> = {
  "Harbor Reserve": { adr: 328, occupancy: 0.79 },
  "Harbor Hotels": { adr: 197, occupancy: 0.734 },
  "Harbor Stay": { adr: 138.5, occupancy: 0.698 },
};

const COUNTRIES: Record<string, { region: Region; adr: number; occupancy: number }> = {
  "United States": { region: "Americas", adr: 1.1, occupancy: 0.02 },
  "United Kingdom": { region: "Europe", adr: 1.13, occupancy: 0.045 },
  Japan: { region: "Asia Pacific", adr: 1.08, occupancy: 0.075 },
  France: { region: "Europe", adr: 1.06, occupancy: 0 },
  Portugal: { region: "Europe", adr: 1.0, occupancy: 0.055 },
  Canada: { region: "Americas", adr: 0.92, occupancy: -0.02 },
  Mexico: { region: "Americas", adr: 0.8, occupancy: -0.03 },
  Spain: { region: "Europe", adr: 0.9, occupancy: 0.01 },
  Italy: { region: "Europe", adr: 1.0, occupancy: -0.01 },
  Germany: { region: "Europe", adr: 0.82, occupancy: -0.05 },
  Netherlands: { region: "Europe", adr: 0.95, occupancy: -0.02 },
  Switzerland: { region: "Europe", adr: 1.15, occupancy: -0.06 },
  Greece: { region: "Europe", adr: 0.85, occupancy: -0.08 },
  Thailand: { region: "Asia Pacific", adr: 0.55, occupancy: -0.04 },
  Indonesia: { region: "Asia Pacific", adr: 0.6, occupancy: -0.06 },
  Australia: { region: "Asia Pacific", adr: 0.92, occupancy: -0.02 },
  "South Korea": { region: "Asia Pacific", adr: 0.72, occupancy: -0.05 },
  Vietnam: { region: "Asia Pacific", adr: 0.5, occupancy: -0.07 },
};

const HOTELS: [Brand, string, string, number][] = [
  ["Harbor Reserve", "New York", "United States", 612],
  ["Harbor Hotels", "San Francisco", "United States", 540],
  ["Harbor Hotels", "Miami Beach", "United States", 488],
  ["Harbor Hotels", "Chicago", "United States", 420],
  ["Harbor Stay", "Chicago", "United States", 300],
  ["Harbor Hotels", "Boston", "United States", 360],
  ["Harbor Hotels", "Los Angeles", "United States", 380],
  ["Harbor Stay", "Los Angeles", "United States", 260],
  ["Harbor Hotels", "Seattle", "United States", 280],
  ["Harbor Stay", "Austin", "United States", 240],
  ["Harbor Hotels", "Washington", "United States", 300],
  ["Harbor Stay", "Denver", "United States", 200],
  ["Harbor Stay", "Nashville", "United States", 140],
  ["Harbor Reserve", "Napa", "United States", 120],
  ["Harbor Reserve", "London", "United Kingdom", 220],
  ["Harbor Hotels", "London", "United Kingdom", 420],
  ["Harbor Stay", "London", "United Kingdom", 300],
  ["Harbor Hotels", "Edinburgh", "United Kingdom", 220],
  ["Harbor Stay", "Manchester", "United Kingdom", 220],
  ["Harbor Reserve", "Kyoto", "Japan", 220],
  ["Harbor Hotels", "Tokyo Ginza", "Japan", 380],
  ["Harbor Stay", "Tokyo", "Japan", 260],
  ["Harbor Hotels", "Osaka", "Japan", 180],
  ["Harbor Reserve", "Paris", "France", 200],
  ["Harbor Hotels", "Paris", "France", 320],
  ["Harbor Stay", "Lyon", "France", 240],
  ["Harbor Hotels", "Nice", "France", 300],
  ["Harbor Reserve", "Lisbon", "Portugal", 260],
  ["Harbor Hotels", "Porto", "Portugal", 210],
  ["Harbor Hotels", "Lisbon", "Portugal", 200],
  ["Harbor Stay", "Faro", "Portugal", 190],
  ["Harbor Hotels", "Toronto", "Canada", 320],
  ["Harbor Stay", "Toronto", "Canada", 260],
  ["Harbor Stay", "Vancouver", "Canada", 240],
  ["Harbor Reserve", "Tulum", "Mexico", 140],
  ["Harbor Hotels", "Mexico City", "Mexico", 320],
  ["Harbor Hotels", "Cancun", "Mexico", 420],
  ["Harbor Hotels", "Barcelona", "Spain", 300],
  ["Harbor Stay", "Madrid", "Spain", 280],
  ["Harbor Hotels", "Madrid", "Spain", 260],
  ["Harbor Reserve", "Rome", "Italy", 180],
  ["Harbor Hotels", "Milan", "Italy", 260],
  ["Harbor Hotels", "Florence", "Italy", 200],
  ["Harbor Hotels", "Berlin", "Germany", 340],
  ["Harbor Stay", "Munich", "Germany", 280],
  ["Harbor Hotels", "Amsterdam", "Netherlands", 280],
  ["Harbor Stay", "Amsterdam", "Netherlands", 240],
  ["Harbor Hotels", "Zurich", "Switzerland", 160],
  ["Harbor Hotels", "Athens", "Greece", 260],
  ["Harbor Reserve", "Santorini", "Greece", 90],
  ["Harbor Hotels", "Bangkok", "Thailand", 380],
  ["Harbor Stay", "Phuket", "Thailand", 300],
  ["Harbor Reserve", "Bali", "Indonesia", 160],
  ["Harbor Stay", "Jakarta", "Indonesia", 320],
  ["Harbor Hotels", "Sydney", "Australia", 340],
  ["Harbor Hotels", "Melbourne", "Australia", 280],
  ["Harbor Hotels", "Seoul", "South Korea", 360],
  ["Harbor Hotels", "Busan", "South Korea", 260],
  ["Harbor Hotels", "Ho Chi Minh City", "Vietnam", 300],
  ["Harbor Stay", "Hanoi", "Vietnam", 260],
];

const SEASON_OCCUPANCY = [0.84, 0.9, 0.97, 1.0, 1.03, 1.07, 1.09, 1.07, 1.03, 1.04, 0.98, 0.93];
const SEASON_RATE = [0.92, 0.94, 0.99, 1.0, 1.02, 1.06, 1.08, 1.06, 1.03, 1.03, 0.98, 1.02];
const SOUTHERN = new Set(["Australia"]);

const DAY = 86_400_000;
const day = (y: number, m: number, d: number): number => Date.UTC(y, m - 1, d);
const iso = (t: number): string => new Date(t).toISOString().slice(0, 10);
const FIRST_WEEK = day(2024, 12, 2);
const LAST_WEEK = day(2026, 11, 23);
const AS_OF = day(2026, 11, 29);
const YEAR = 364 * DAY;

const hotels = HOTELS.map(([brand, city, country, rooms]) => {
  const place = COUNTRIES[country];
  if (!place) throw new Error(`unknown country ${country}`);
  return {
    name: `${brand} ${city}`,
    brand,
    city,
    country,
    region: place.region,
    rooms,
    adr: BRANDS[brand].adr * place.adr * Math.exp(0.08 * normal()),
    occupancy: Math.min(0.9, BRANDS[brand].occupancy + place.occupancy + 0.02 * normal()),
  };
});

const header = "hotel,brand,city,country,region";
const weekly = [`week,${header},rooms_available,rooms_sold,room_revenue`];
for (let t = FIRST_WEEK; t <= LAST_WEEK; t += 7 * DAY) {
  const mid = new Date(t + 3 * DAY);
  const years = (t - LAST_WEEK) / YEAR;
  for (const h of hotels) {
    const month = (mid.getUTCMonth() + (SOUTHERN.has(h.country) ? 6 : 0)) % 12;
    const occupancy = Math.min(
      0.97,
      (h.occupancy + 0.019 * years) * (SEASON_OCCUPANCY[month] ?? 1) + 0.025 * normal(),
    );
    const available = h.rooms * 7;
    const sold = Math.round(available * occupancy);
    const rate = h.adr * 1.032 ** years * (SEASON_RATE[month] ?? 1) * (1 + 0.03 * normal());
    weekly.push(
      `${iso(t)},${h.name},${h.brand},${h.city},${h.country},${h.region},${available},${sold},${Math.round(sold * rate)}`,
    );
  }
}

const inventory = [`as_of,${header},rooms`];
for (const h of hotels)
  inventory.push(
    `${iso(AS_OF)},${h.name},${h.brand},${h.city},${h.country},${h.region},${h.rooms}`,
  );

const FINAL_LAST_YEAR = [
  0.74, 0.76, 0.79, 0.83, 0.8, 0.62, 0.64, 0.645, 0.66, 0.65, 0.69, 0.7, 0.68,
];
const pace = [
  `as_of,week_start,arrival_week,${header},rooms_available,rooms_on_books,rooms_on_books_last_year,rooms_final_last_year`,
];
FINAL_LAST_YEAR.forEach((final, i) => {
  const week = day(2026, 11, 30) + i * 7 * DAY;
  const booked = 0.92 - 0.04 * i;
  const ahead = i < 5 ? 0.035 : 0.012;
  for (const h of hotels) {
    const available = h.rooms * 7;
    const scale = h.occupancy / 0.72;
    const finalLastYear = Math.min(0.97, final * scale * (1 + 0.04 * normal()));
    const lastYear = finalLastYear * booked * (1 + 0.03 * normal());
    const now = Math.min(0.97, lastYear + ahead * scale * (1 + 0.3 * normal()));
    pace.push(
      [
        iso(AS_OF),
        iso(week),
        `Week ${i + 1} · ${new Date(week).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}`,
        h.name,
        h.brand,
        h.city,
        h.country,
        h.region,
        available,
        Math.round(available * now),
        Math.round(available * lastYear),
        Math.round(available * finalLastYear),
      ].join(","),
    );
  }
});

const dir = new URL("data/", import.meta.url);
mkdirSync(dir, { recursive: true });
const write = (name: string, rows: string[]): void =>
  writeFileSync(new URL(name, dir), `${rows.join("\n")}\n`);
write("hotel_weeks.csv", weekly);
write("hotels.csv", inventory);
write("booking_pace.csv", pace);
console.log(
  `wrote ${hotels.length} hotels, ${weekly.length - 1} hotel weeks, ${pace.length - 1} pace rows`,
);
