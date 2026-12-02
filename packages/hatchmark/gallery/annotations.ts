import type {
  Annotation,
  BarData,
  DashboardData,
  LineData,
  MetricInfo,
  Value,
} from "@hatchmark/render/compiler/dashboard-data.js";
import { CHANNELS, dashboard, METRICS, round, series } from "./fixtures.js";
import { MONTH, revenueSwitch } from "./grains.js";
import type { GalleryVariant } from "./variants.js";

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const rand = random(20261201);
const DAY = 86_400_000;
const day = (t: number) => new Date(t).toISOString().slice(0, 10);
const days = (start: string, end: string, step = 1) => {
  const out: string[] = [];
  for (let t = Date.parse(start); t < Date.parse(end); t += step * DAY) out.push(day(t));
  return out;
};

const LOCAL_METRICS: Record<string, MetricInfo> = {
  ...METRICS,
  unemployment_rate: {
    name: "unemployment_rate",
    label: "Unemployment rate",
    format: { type: "percent", decimals: 1 },
    better: "down",
  },
  generation_share: {
    name: "generation_share",
    label: "Share of generation",
    format: { type: "percent", decimals: 1 },
    better: "neutral",
  },
};

const one = (
  variant: string,
  title: string,
  ...blocks: DashboardData["blocks"]
): GalleryVariant => ({
  component: "annotation",
  variant,
  title,
  data: { ...dashboard(variant, title, blocks), asOf: "2026-11-30", metrics: LOCAL_METRICS },
});

const BLACK_FRIDAY: Annotation = {
  label: "Black Friday",
  description: "Doorbuster prices ran from midnight to noon Eastern.",
  from: "2026-11-27",
  to: "2026-11-27",
};
const CYBER_MONDAY: Annotation = {
  label: "Cyber Monday",
  from: "2026-11-30",
  to: "2026-11-30",
};
const THANKSGIVING: Annotation = {
  label: "Thanksgiving",
  description: "Stores closed; online orders only.",
  from: "2026-11-26",
  to: "2026-11-26",
};

const NOVEMBER = days("2026-11-01", "2026-12-01");
const LIFT: Record<string, number> = {
  "2026-11-26": 1.35,
  "2026-11-27": 3.1,
  "2026-11-28": 1.9,
  "2026-11-29": 1.6,
  "2026-11-30": 2.4,
};
const DAILY = NOVEMBER.map((d, i) => {
  const weekday = new Date(Date.parse(d)).getUTCDay();
  const weekend = weekday === 0 || weekday === 6 ? 1.12 : 1;
  return round(58_000 * (1 + i / 90) * weekend * (LIFT[d] ?? 1) * (0.93 + rand() * 0.14));
});
const dayAxis = {
  kind: "time" as const,
  grain: "day" as const,
  buckets: NOVEMBER,
  window: { start: "2026-11-01", end: "2026-12-01" },
};

const DAILY_LINE: LineData = {
  type: "line",
  id: "daily_revenue",
  title: "Black Friday brought in three times a usual day",
  span: 12,
  axis: dayAxis,
  series: [series("revenue", "Revenue", DAILY)],
  annotations: [BLACK_FRIDAY, CYBER_MONDAY],
};

const SHARES = [0.58, 0.27, 0.15];
const CHANNEL_FACET: LineData = {
  type: "line",
  id: "daily_revenue_by_channel",
  title: "Every channel peaked on Black Friday",
  span: 12,
  axis: dayAxis,
  series: [series("revenue", "Revenue", DAILY)],
  facet: {
    column: "channel",
    panels: CHANNELS.map((c, k) => ({
      key: c.name,
      label: c.name,
      series: [
        series(
          "revenue",
          "Revenue",
          DAILY.map((v) => round(v * (SHARES[k] as number) * (0.9 + rand() * 0.2))),
        ),
      ],
    })),
  },
  annotations: [BLACK_FRIDAY],
};

const months = (from: string, to: string) => {
  const out: string[] = [];
  let [y, m] = from.split("-").map(Number) as [number, number];
  while (`${y}-${String(m).padStart(2, "0")}-01` < to) {
    out.push(`${y}-${String(m).padStart(2, "0")}-01`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
};

function interpolate(buckets: readonly string[], knots: [string, number][]): number[] {
  return buckets.map((b) => {
    const t = Date.parse(b);
    const after = knots.findIndex(([d]) => Date.parse(d) >= t);
    if (after <= 0) return (knots[Math.max(0, after)] as [string, number])[1];
    const [d0, v0] = knots[after - 1] as [string, number];
    const [d1, v1] = knots[after] as [string, number];
    return v0 + ((v1 - v0) * (t - Date.parse(d0))) / (Date.parse(d1) - Date.parse(d0));
  });
}

const JOBS_MONTHS = months("2000-01", "2026-11");
const COVID: Record<string, number> = {
  "2020-03-01": 0.044,
  "2020-04-01": 0.148,
  "2020-05-01": 0.132,
  "2020-06-01": 0.11,
  "2020-07-01": 0.102,
  "2020-08-01": 0.084,
  "2020-09-01": 0.078,
  "2020-10-01": 0.068,
  "2020-11-01": 0.067,
  "2020-12-01": 0.067,
};
const UNEMPLOYMENT: Value[] = interpolate(JOBS_MONTHS, [
  ["2000-01-01", 4.0],
  ["2000-12-01", 3.9],
  ["2001-12-01", 5.7],
  ["2003-06-01", 6.3],
  ["2007-03-01", 4.4],
  ["2008-12-01", 7.3],
  ["2009-10-01", 10.0],
  ["2011-01-01", 9.1],
  ["2013-01-01", 8.0],
  ["2015-01-01", 5.7],
  ["2017-01-01", 4.7],
  ["2019-01-01", 4.0],
  ["2020-02-01", 3.5],
  ["2021-01-01", 6.4],
  ["2021-12-01", 3.9],
  ["2023-04-01", 3.4],
  ["2024-08-01", 4.2],
  ["2026-10-01", 4.4],
]).map((v, i) => {
  const month = JOBS_MONTHS[i] as string;
  if (month === "2025-10-01") return null;
  return COVID[month] ?? round((v + (rand() - 0.5) * 0.2) / 100, 0.001);
});

const RECESSIONS: Annotation[] = [
  { label: "Recession", from: "2001-03-01", to: "2001-11-30" },
  {
    label: "Great Recession",
    description: "December 2007 to June 2009, the longest downturn since the 1930s.",
    from: "2007-12-01",
    to: "2009-06-30",
  },
  { label: "Pandemic", from: "2020-02-01", to: "2020-04-30" },
];
const NO_SURVEY: Annotation = {
  label: "No survey",
  description: "The October 2025 household survey was not collected during the funding lapse.",
  from: "2025-10-01",
  to: "2025-10-01",
};

const UNEMPLOYMENT_LINE: LineData = {
  type: "line",
  id: "unemployment_rate",
  title: "Unemployment is back near its pre-pandemic low",
  span: 12,
  axis: {
    kind: "time",
    grain: "month",
    buckets: JOBS_MONTHS,
    window: { start: "2000-01-01", end: "2026-11-01" },
  },
  series: [series("unemployment_rate", "Unemployment rate", UNEMPLOYMENT)],
  annotations: [...RECESSIONS, NO_SURVEY],
};

const YEARS = Array.from({ length: 25 }, (_, i) => `${2001 + i}-01-01`);
const share = (knots: [string, number][]) =>
  interpolate(YEARS, knots).map((v) => round(v / 100, 0.001));
const GRID_LINE: LineData = {
  type: "line",
  id: "generation_share",
  title: "Gas passed coal in 2016; wind and solar passed it in 2024",
  span: 12,
  axis: {
    kind: "time",
    grain: "year",
    buckets: YEARS,
    window: { start: "2001-01-01", end: "2026-01-01" },
  },
  series: [
    series(
      "generation_share",
      "Natural gas",
      share([
        ["2001-01-01", 17.1],
        ["2007-01-01", 21.6],
        ["2012-01-01", 30.3],
        ["2016-01-01", 33.8],
        ["2020-01-01", 40.3],
        ["2024-01-01", 42.9],
        ["2025-01-01", 40.6],
      ]),
      "Natural gas",
    ),
    series(
      "generation_share",
      "Coal",
      share([
        ["2001-01-01", 51.0],
        ["2007-01-01", 48.5],
        ["2012-01-01", 37.4],
        ["2016-01-01", 30.4],
        ["2020-01-01", 19.3],
        ["2022-01-01", 19.5],
        ["2024-01-01", 15.2],
        ["2025-01-01", 15.6],
      ]),
      "Coal",
    ),
    series(
      "generation_share",
      "Wind and solar",
      share([
        ["2001-01-01", 0.2],
        ["2007-01-01", 0.8],
        ["2012-01-01", 3.6],
        ["2016-01-01", 6.5],
        ["2020-01-01", 10.7],
        ["2022-01-01", 14.1],
        ["2024-01-01", 17.1],
        ["2025-01-01", 18.4],
      ]),
      "Wind and solar",
    ),
  ],
  annotations: [
    { label: "Gas passes coal", from: "2016-07-01", to: "2016-07-01" },
    {
      label: "Wind and solar pass coal",
      description: "Wind and solar together generated more than coal for the first full year.",
      from: "2024-07-01",
      to: "2024-07-01",
    },
  ],
};

const WEEKS = days("2026-08-31", "2026-11-30", 7);
const WEEKLY_ORDERS = WEEKS.map((w, i) =>
  round(
    14_200 *
      (1 + i / 40) *
      (w >= "2026-11-16" ? 1.45 : 1) *
      (w === "2026-11-23" ? 1.4 : 1) *
      (0.95 + rand() * 0.1),
  ),
);
const WEEKLY_BARS: BarData = {
  type: "bar",
  id: "weekly_orders",
  title: "Orders doubled in the holiday sale",
  span: 12,
  orientation: "vertical",
  stack: false,
  axis: {
    kind: "time",
    grain: "week",
    buckets: WEEKS,
    window: { start: "2026-08-31", end: "2026-11-30" },
  },
  series: [series("orders", "Orders", WEEKLY_ORDERS)],
  annotations: [
    {
      label: "Free shipping",
      description: "Free shipping on every order over $35.",
      from: "2026-09-15",
      to: "2026-09-15",
    },
    { label: "Holiday sale", from: "2026-11-16", to: "2026-11-29" },
  ],
};

const GRAIN_SWITCH: LineData = {
  ...revenueSwitch(MONTH),
  id: "revenue_switch_notes",
  annotations: [
    { label: "Holiday season", from: "2025-11-27", to: "2025-12-31" },
    {
      label: "Spring launch",
      description: "The linen collection went on sale in every market.",
      from: "2026-04-14",
      to: "2026-04-14",
    },
  ],
};

export const ANNOTATIONS: GalleryVariant[] = [
  one("annotation-day", "Two days marked on a daily line", DAILY_LINE),
  one("annotation-spans", "Spans shaded and a missing month marked", UNEMPLOYMENT_LINE),
  one("annotation-crossings", "Crossings marked on a split line with direct labels", GRID_LINE),
  one("annotation-bars", "A day and a span on weekly bars", WEEKLY_BARS),
  one("annotation-grains", "Grain switch: the marks follow week, month and quarter", GRAIN_SWITCH),
  one(
    "annotation-facet",
    "Small multiples: marks in every panel, labels in the first row",
    CHANNEL_FACET,
  ),
  one(
    "annotation-narrow",
    "Three days close together in a third-width card: numbered, with the labels listed below",
    {
      ...DAILY_LINE,
      id: "daily_narrow",
      span: 4,
      annotations: [THANKSGIVING, BLACK_FRIDAY, CYBER_MONDAY],
    },
    {
      ...UNEMPLOYMENT_LINE,
      id: "unemployment_narrow",
      span: 4,
      title: "Unemployment since 2000",
    },
    { ...WEEKLY_BARS, id: "orders_narrow", span: 4 },
  ),
];
