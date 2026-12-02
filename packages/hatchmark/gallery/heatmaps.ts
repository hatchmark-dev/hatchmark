import type {
  HeatmapCategory,
  HeatmapCell,
  HeatmapData,
  MetricInfo,
} from "@hatchmark/render/compiler/dashboard-data.js";
import { heatmapScale } from "../src/compiler/heatmap.js";
import { dashboard, METRICS, OCT } from "./fixtures.js";
import type { GalleryVariant } from "./variants.js";

const HEATMAP_METRICS: Record<string, MetricInfo> = {
  member_since: {
    name: "member_since",
    label: "Member since",
    format: { type: "number" },
    better: "neutral",
  },
  orders: { name: "orders", label: "Orders", format: { type: "number" }, better: "up" },
  revenue_change: {
    name: "revenue_change",
    label: "Revenue change",
    format: { type: "percent", decimals: 1 },
    better: "up",
  },
  tickets: {
    name: "tickets",
    label: "Support tickets",
    format: { type: "number" },
    better: "down",
  },
};

const axis = (keys: (string | number)[]) => keys.map((key) => ({ key, label: String(key) }));

function metricBlock(
  id: string,
  title: string | undefined,
  value: string,
  x: [string, (string | number)[]],
  y: [string, (string | number)[]],
  cells: (number | null)[][],
  extra: Partial<HeatmapData> = {},
): HeatmapData {
  const values = cells.flat().filter((v): v is number => v !== null);
  return {
    type: "heatmap",
    id,
    ...(title === undefined ? {} : { title }),
    span: 12,
    kind: "metric",
    x: x[0],
    y: y[0],
    value,
    columns: axis(x[1]),
    rows: axis(y[1]),
    cells: cells.map((row) =>
      row.map((v): HeatmapCell | null => (v === null ? null : { value: v })),
    ),
    more: 0,
    scale: heatmapScale(values),
    window: OCT,
    ...extra,
  };
}

const variant = (name: string, title: string, ...blocks: HeatmapData[]): GalleryVariant => ({
  component: "heatmap",
  variant: name,
  title,
  data: { ...dashboard(name, title, blocks), metrics: { ...METRICS, ...HEATMAP_METRICS } },
});

const CLUBS = ["NATO", "EEA", "Schengen", "EU", "Euro area", "EFTA"];
const QUILT: [string, (number | null)[]][] = [
  ["Belgium", [1949, 1994, 1995, 1958, 1999, null]],
  ["France", [1949, 1994, 1995, 1958, 1999, null]],
  ["Germany", [1955, 1994, 1995, 1958, 1999, null]],
  ["Spain", [1982, 1994, 1995, 1986, 1999, null]],
  ["Finland", [2023, 1995, 2001, 1995, 1999, null]],
  ["Estonia", [2004, 2004, 2007, 2004, 2011, null]],
  ["Croatia", [2009, 2013, 2023, 2013, 2023, null]],
  ["Denmark", [1949, 1994, 2001, 1973, null, null]],
  ["Norway", [1949, 1994, 2001, null, null, 1960]],
  ["Austria", [null, 1995, 1997, 1995, 1999, null]],
  ["Sweden", [2024, 1995, 2001, 1995, null, null]],
  ["Switzerland", [null, null, 2008, null, null, 1960]],
  ["United Kingdom", [1949, null, null, null, null, null]],
];

const HOURS = Array.from({ length: 24 }, (_, h) => h);
const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const r = (() => {
  let state = 548;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
})();
const WEEK = DAYS.map((_, d) =>
  HOURS.map((h) => {
    if (d === 6 && h === 4) return null;
    const shape = h < 6 ? 0.08 : h < 9 ? 0.4 : h < 17 ? 0.9 : h < 22 ? 1.25 : 0.5;
    return Math.round((d >= 5 ? 0.8 : 1) * shape * (70 + r() * 30));
  }),
);

const REGIONS = [
  "Pacific",
  "Mountain",
  "West South Central",
  "East North Central",
  "South Atlantic",
  "Middle Atlantic",
  "New England",
];
const QUARTERS = ["2025-10-01", "2026-01-01", "2026-04-01", "2026-07-01"];
const CHANGE = REGIONS.map((_, i) =>
  QUARTERS.map((_, q) =>
    Number(((r() - 0.45) * 0.3 + (i === 3 ? -0.08 : 0) + q * 0.01).toFixed(3)),
  ),
);

const STATUSES = [
  "Live",
  "Rolling out",
  "Paused",
  "Rolled back",
  "Planned",
  "Testing",
  "Blocked",
  "Retired",
  "Archived",
];
const SERVICES = ["Checkout", "Search", "Payments", "Notifications", "Accounts"];
const ZONES = ["us-east", "us-west", "canada", "europe-west", "japan", "australia"];
const CATEGORY_CELLS: (number | null)[][] = [
  [0, 0, 0, 1, 1, 2],
  [0, 0, 0, 0, 1, null],
  [0, 0, 3, 1, 4, 5],
  [0, 6, 0, 7, 8, null],
  [0, 0, 0, 1, null, null],
];

function categoryBlock(): HeatmapData {
  const counts = STATUSES.map((_, i) => CATEGORY_CELLS.flat().filter((c) => c === i).length);
  const categories: HeatmapCategory[] = STATUSES.map((key, i) => ({
    key,
    label: key,
    slot: i < 7 ? i + 1 : 0,
    cells: counts[i] as number,
  }));
  return {
    type: "heatmap",
    id: "rollout",
    title: "Most services are live in North America first",
    span: 12,
    kind: "category",
    x: "region",
    y: "service",
    value: "status",
    columns: axis(ZONES),
    rows: axis(SERVICES),
    cells: CATEGORY_CELLS.map((row, ri) =>
      row.map((c, ci): HeatmapCell | null =>
        c === null
          ? null
          : { category: c, rows: 1, ...(ri === 3 && ci === 1 ? { rows: 3, others: 1 } : {}) },
      ),
    ),
    more: 0,
    categories,
  };
}

const { window: _, ...QUILT_BLOCK } = metricBlock(
  "quilt",
  "No two clubs have the same members",
  "member_since",
  ["club_name", CLUBS],
  ["member", QUILT.map(([name]) => name)],
  QUILT.map(([, row]) => row),
  { reversed: true, years: true },
);

const LONG = [
  "Accounts receivable and collections operations",
  "Customer onboarding",
  "Billing disputes and chargebacks",
  "Shipping",
  "Returns and exchanges",
  "Warranty claims for refurbished hardware",
  "Account security",
];

export const HEATMAPS: GalleryVariant[] = [
  variant(
    "heatmap-quilt",
    "Heatmap: membership years, earlier darker, cells without rows hatched",
    QUILT_BLOCK,
  ),
  variant(
    "heatmap-week",
    "Heatmap: orders by weekday and hour",
    metricBlock("week", "Evenings are busiest", "orders", ["hour", HOURS], ["weekday", DAYS], WEEK),
  ),
  variant(
    "heatmap-diverging",
    "Heatmap: change around zero on a diverging scale",
    metricBlock(
      "change",
      undefined,
      "revenue_change",
      ["quarter", QUARTERS],
      ["region", REGIONS],
      CHANGE,
    ),
  ),
  variant(
    "heatmap-category",
    "Heatmap: coloured by a status column, Other past seven",
    categoryBlock(),
  ),
  variant(
    "heatmap-long-names",
    "Heatmap: long row names and rows past the limit",
    metricBlock(
      "queues",
      "Tickets by queue and weekday",
      "tickets",
      ["weekday", DAYS],
      ["queue", LONG],
      LONG.map(() => DAYS.map(() => Math.round(r() * 400))),
      { more: 12 },
    ),
  ),
  variant(
    "heatmap-empty",
    "Heatmap: no rows in the period",
    metricBlock("empty", undefined, "orders", ["hour", []], ["weekday", []], [], {
      empty: "no_data",
    }),
  ),
];
