import type {
  MetricInfo,
  ScatterColor,
  ScatterData,
  ScatterPoint,
} from "@hatchmark/render/compiler/dashboard-data.js";
import { dashboard, METRICS, OCT } from "./fixtures.js";
import type { GalleryVariant } from "./variants.js";

const PAYMENT_METRICS: Record<string, MetricInfo> = {
  payment_volume: {
    name: "payment_volume",
    label: "Payment volume",
    format: { type: "currency", currency: "USD", compact: true },
    better: "up",
  },
  auth_rate: {
    name: "auth_rate",
    label: "Authorization rate",
    format: { type: "percent", decimals: 1 },
    better: "up",
  },
  payments: {
    name: "payments",
    label: "Payments",
    format: { type: "number", compact: true },
    better: "up",
  },
};

const ISSUERS = [
  ["United States", "North America", 420_400_000, 0.947, 5_120_000],
  ["Canada", "North America", 54_800_000, 0.936, 702_000],
  ["Mexico", "Latin America", 33_100_000, 0.871, 611_000],
  ["Brazil", "Latin America", 46_900_000, 0.842, 958_000],
  ["Colombia", "Latin America", 9_400_000, 0.858, 187_000],
  ["Chile", "Latin America", 7_800_000, 0.889, 121_000],
  ["Argentina", "Latin America", 6_200_000, 0.803, 143_000],
  ["United Kingdom", "Europe", 96_200_000, 0.931, 1_310_000],
  ["Germany", "Europe", 88_000_000, 0.918, 1_040_000],
  ["France", "Europe", 61_300_000, 0.924, 812_000],
  ["Spain", "Europe", 29_100_000, 0.912, 446_000],
  ["Italy", "Europe", 27_400_000, 0.897, 401_000],
  ["Netherlands", "Europe", 23_900_000, 0.938, 318_000],
  ["Sweden", "Europe", 14_200_000, 0.941, 176_000],
  ["Poland", "Europe", 11_800_000, 0.906, 214_000],
  ["Japan", "Asia Pacific", 74_100_000, 0.902, 862_000],
  ["Australia", "Asia Pacific", 41_300_000, 0.929, 538_000],
  ["India", "Asia Pacific", 30_900_000, 0.814, 1_180_000],
  ["South Korea", "Asia Pacific", 22_400_000, 0.915, 297_000],
  ["Singapore", "Asia Pacific", 18_700_000, 0.944, 164_000],
  ["Indonesia", "Asia Pacific", 8_900_000, 0.826, 247_000],
  ["United Arab Emirates", "Middle East and Africa", 15_600_000, 0.889, 152_000],
  ["Saudi Arabia", "Middle East and Africa", 12_300_000, 0.872, 139_000],
  ["South Africa", "Middle East and Africa", 7_100_000, 0.861, 118_000],
  ["Nigeria", "Middle East and Africa", 3_900_000, 0.768, 96_000],
] as const;

const CATEGORIES = [
  "Software",
  "Travel",
  "Retail",
  "Food delivery",
  "Gaming",
  "Health",
  "Education",
  "Ticketing",
  "Utilities",
  "Charities",
] as const;

export function colored(points: (ScatterPoint & { color: string })[]): {
  colors: ScatterColor[];
  points: ScatterPoint[];
} {
  const counts = new Map<string, number>();
  for (const p of points) counts.set(p.color, (counts.get(p.color) ?? 0) + 1);
  const ranked = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const own = ranked.length > 8 ? ranked.slice(0, 7) : ranked;
  const rest = ranked.slice(own.length);
  const slots = new Map(own.map(([key], i) => [key, i]));
  return {
    colors: [
      ...own.map(([key, n], i) => ({ key, label: key, slot: i + 1, points: n })),
      ...(rest.length === 0
        ? []
        : [
            {
              label: `Other (${rest.length} more)`,
              slot: 0,
              points: rest.reduce((n, [, c]) => n + c, 0),
            },
          ]),
    ],
    points: points.map((p) => ({ ...p, group: slots.get(p.color) ?? own.length })),
  };
}

const issuers = (id: string, span: number, title?: string): ScatterData => ({
  type: "scatter",
  id,
  ...(title === undefined ? {} : { title }),
  span,
  x: "payment_volume",
  y: "auth_rate",
  size: "payments",
  column: "issuer_country",
  color: "region",
  ...colored(
    ISSUERS.map(([country, region, volume, rate, payments]) => ({
      key: country,
      label: country,
      x: volume,
      y: rate,
      size: payments,
      color: region,
    })).sort((a, b) => b.size - a.size),
  ),
  window: OCT,
});

const merchantNoise = (i: number, salt: number) => {
  let h = 2166136261 ^ salt;
  for (const c of `m${i}`) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return ((h >>> 0) % 10_000) / 5_000 - 1;
};
const merchants: (ScatterPoint & { color: string })[] = Array.from({ length: 64 }, (_, i) => {
  const category = CATEGORIES[(i * 7) % CATEGORIES.length] as string;
  const volume = Math.round((0.4 + Math.abs(merchantNoise(i, 1)) * 9) * 1_000_000);
  const rate =
    Math.round((0.9 + merchantNoise(i, 2) * 0.05 + Math.min(0.03, volume / 300_000_000)) * 1000) /
    1000;
  return {
    key: `m${i}`,
    label: `Merchant ${String(i + 1).padStart(2, "0")}`,
    x: volume,
    y: rate,
    color: category,
  };
}).sort((a, b) => b.y - a.y || a.label.localeCompare(b.label));

const scatter = (variant: string, title: string, block: ScatterData): GalleryVariant => {
  const data = dashboard(variant, title, [block]);
  return {
    component: "scatter",
    variant,
    title,
    data: { ...data, metrics: { ...METRICS, ...PAYMENT_METRICS } },
  };
};

export const SCATTER_COLORS: GalleryVariant[] = [
  scatter(
    "scatter-color-regions",
    "Coloured by region: card issuers by country, payment volume against authorization rate",
    issuers("scatter_regions", 12, "Big issuers approve more of their payments"),
  ),
  scatter(
    "scatter-color-narrow",
    "Coloured by region on a narrow card (span 6): the key wraps",
    issuers("scatter_regions_narrow", 6),
  ),
  scatter(
    "scatter-color-long-labels",
    "Long colour values with the same start on a narrow card (span 4): the key keeps where they differ",
    {
      ...issuers("scatter_settlement", 4, "Where cross-border payments settle"),
      color: "settlement",
      ...colored(
        ISSUERS.map(([country, region, volume, rate, payments]) => ({
          key: country,
          label: country,
          x: volume,
          y: rate,
          size: payments,
          color: `Cross-border card-not-present payments from US merchants, settled in ${region}`,
        })).sort((a, b) => b.size - a.size),
      ),
    },
  ),
  scatter("scatter-color-other", "More than 8 colours: the smallest groups share a grey Other", {
    type: "scatter",
    id: "scatter_categories",
    span: 12,
    x: "payment_volume",
    y: "auth_rate",
    column: "merchant",
    color: "merchant_category",
    ...colored(merchants),
    window: OCT,
  }),
];
