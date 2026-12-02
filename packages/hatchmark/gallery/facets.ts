import type {
  BarData,
  Facet,
  FacetPanel,
  LineData,
  Series,
  Value,
} from "@hatchmark/render/compiler/dashboard-data.js";
import {
  CHANNELS,
  COUNTRIES,
  dashboard,
  LAST_12,
  MONTHLY_REVENUE,
  MONTHS,
  REGIONS,
  round,
} from "./fixtures.js";
import type { GalleryVariant } from "./variants.js";

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const rand = random(20261130);
const LABELS: Record<string, string> = {
  revenue: "Revenue",
  refund_rate: "Refund rate",
  customers: "Customers",
};
const MONTHS_12 = MONTHS.slice(12);
const REVENUE_12 = MONTHLY_REVENUE.slice(12);
const axis = {
  kind: "time" as const,
  grain: "month" as const,
  buckets: MONTHS_12,
  window: LAST_12,
};
const sum = (values: Value[][]) =>
  (values[0] ?? []).map((_, i) => values.reduce((t, v) => t + (v[i] ?? 0), 0));

const one = (variant: string, title: string, block: LineData | BarData): GalleryVariant => ({
  component: "facet",
  variant,
  title,
  data: dashboard(variant, title, [block]),
});

function seriesOf(metric: string, label: string, values: Value[], splitValue?: string): Series {
  return {
    key: splitValue === undefined ? metric : `${metric}:${splitValue}`,
    metric,
    label,
    ...(splitValue === undefined ? {} : { splitValue }),
    values,
  };
}

const growth: Record<string, number> = { "Asia-Pacific": 0.034, "Latin America": 0.026 };

const countryRevenue = COUNTRIES.map((c) =>
  REVENUE_12.map((v, i) =>
    round(
      (v * c.share * (1 + (growth[c.region] ?? 0.004) * i) * (0.9 + rand() * 0.2)) /
        (1 + 0.01 * 11),
      100,
    ),
  ),
);

function folded(
  id: string,
  title: string,
  metric: string,
  values: Value[][],
  options: { span?: number; other?: Value[]; omit?: boolean; partial?: boolean } = {},
): LineData {
  const shown = COUNTRIES.slice(0, 8);
  const rest = COUNTRIES.length - shown.length;
  const marked = (values: Value[]): Series => ({
    ...seriesOf(metric, LABELS[metric] ?? metric, values),
    ...(options.partial
      ? { partial: [{ index: 11, elapsed: 0.84, days: 26, through: "2026-10-26T23:59:59" }] }
      : {}),
  });
  const panels: FacetPanel[] = shown.map((c, k) => ({
    key: c.name,
    label: c.name,
    series: [marked(values[k] ?? [])],
  }));
  if (!options.omit) {
    panels.push({
      label: `Other (${rest} more)`,
      other: rest,
      series: [marked(options.other ?? sum(values.slice(8)))],
    });
  }
  const facet: Facet = { column: "country", panels, ...(options.omit ? { omitted: rest } : {}) };
  return {
    type: "line",
    id,
    title,
    span: options.span ?? 12,
    axis,
    series: [marked(sum(values))],
    facet,
  };
}

const orders = COUNTRIES.map((c, k) => (countryRevenue[k] ?? []).map((v) => (v ?? 0) / c.aov));
const refundBase = COUNTRIES.map(() => 0.025 + rand() * 0.035);
const refunds = orders.map((row, k) =>
  row.map(
    (o, i) =>
      o *
      Math.max(
        0.005,
        (refundBase[k] ?? 0.03) + (i > 8 && k === 3 ? 0.03 : 0) + (rand() - 0.5) * 0.012,
      ),
  ),
);
const rate = (r: number[], o: number[]) =>
  o.map((v, i) => (v > 0 ? Math.round(((r[i] ?? 0) / v) * 10000) / 10000 : null));
const rates = refunds.map((r, k) => rate(r, orders[k] ?? []));
const otherRate = rate(sum(refunds.slice(8)) as number[], sum(orders.slice(8)) as number[]);

const customers = COUNTRIES.map((c, k) =>
  (countryRevenue[k] ?? []).map((v) => round(((v ?? 0) / c.aov) * 0.62)),
);

const regionPanels = (make: (region: (typeof REGIONS)[number], k: number) => Series[]) =>
  REGIONS.map((region, k) => ({ key: region.name, label: region.name, series: make(region, k) }));

const MIX: Record<string, number[]> = {
  "North America": [0.62, 0.24, 0.14],
  Europe: [0.51, 0.33, 0.16],
  "Asia-Pacific": [0.44, 0.41, 0.15],
  "Latin America": [0.36, 0.48, 0.16],
};

function regionRevenue(region: (typeof REGIONS)[number]): number[] {
  return REVENUE_12.map((v, i) =>
    round(v * region.share * (1 + (growth[region.name] ?? 0.004) * i), 100),
  );
}

function channelSeries(region: (typeof REGIONS)[number], percent: boolean): Series[] {
  const total = regionRevenue(region);
  const parts = CHANNELS.map((c, j) =>
    total.map((t, i) =>
      round(
        t *
          ((MIX[region.name]?.[j] ?? 0) + (j === 1 ? i * 0.004 : j === 0 ? -i * 0.004 : 0)) *
          (0.96 + rand() * 0.08),
        100,
      ),
    ),
  );
  const sums = sum(parts);
  return CHANNELS.map((c, j) => ({
    ...seriesOf("revenue", c.name, parts[j] ?? [], c.name),
    ...(percent ? { share: (parts[j] ?? []).map((v, i) => v / (sums[i] ?? 1)) } : {}),
  }));
}

const mixPanels = regionPanels((region) => channelSeries(region, true));

function mixSeries(): Series[] {
  const parts = CHANNELS.map((_, j) => sum(mixPanels.map((p) => p.series[j]?.values ?? [])));
  const sums = sum(parts);
  return CHANNELS.map((c, j) => ({
    ...seriesOf("revenue", c.name, parts[j] ?? [], c.name),
    share: (parts[j] ?? []).map((v, i) => v / (sums[i] ?? 1)),
  }));
}
const mixArea: LineData = {
  type: "area",
  id: "channel_mix",
  title: "Marketplaces gain share everywhere, fastest in Latin America",
  span: 12,
  stack: true,
  percent: true,
  axis,
  series: mixSeries(),
  facet: {
    column: "region",
    panels: mixPanels.map((p) => ({ ...p, totals: sum(p.series.map((s) => s.values)) })),
  },
};

const regionBars: BarData = {
  type: "bar",
  id: "orders_by_region",
  title: "Every region peaks in the holiday months",
  span: 12,
  orientation: "vertical",
  stack: false,
  axis,
  series: [
    seriesOf(
      "orders",
      "Orders",
      sum(REGIONS.map((r) => regionRevenue(r).map((v) => round(v / 84)))),
    ),
  ],
  facet: {
    column: "region",
    panels: regionPanels((region) => [
      seriesOf(
        "orders",
        "Orders",
        regionRevenue(region).map((v) => round(v / 84)),
      ),
    ]),
  },
};

const octIndex = 11;
const channelBars: BarData = {
  type: "bar",
  id: "channel_by_region",
  title: "The online store leads in every region but Latin America",
  span: 12,
  orientation: "horizontal",
  stack: false,
  axis: { kind: "category", column: "channel", categories: CHANNELS.map((c) => c.name) },
  series: [
    seriesOf(
      "revenue",
      "Revenue",
      CHANNELS.map(
        (_, j) => sum(mixPanels.map((p) => [p.series[j]?.values[octIndex] ?? 0]))[0] ?? 0,
      ),
    ),
  ],
  facet: {
    column: "region",
    panels: mixPanels.map((p) => ({
      key: p.key,
      label: p.label,
      series: [
        seriesOf(
          "revenue",
          "Revenue",
          p.series.map((s) => s.values[octIndex] ?? null),
        ),
      ],
    })),
  },
};

const launch = regionRevenue(REGIONS[3] as (typeof REGIONS)[number]).map((v, i) =>
  i < 5 ? null : round((v * 0.08 * (i - 4)) / 7, 100),
);
const fewPanels: LineData = {
  type: "line",
  id: "new_markets",
  title: "Revenue in the newest markets",
  span: 6,
  axis,
  series: [
    seriesOf(
      "revenue",
      "Revenue",
      sum([countryRevenue[11] ?? [], countryRevenue[13] ?? [], launch]),
    ),
  ],
  facet: {
    column: "country",
    panels: [
      {
        key: "South Korea",
        label: "South Korea",
        series: [seriesOf("revenue", "Revenue", countryRevenue[11] ?? [])],
      },
      {
        key: "Singapore",
        label: "Singapore",
        series: [seriesOf("revenue", "Revenue", countryRevenue[13] ?? [])],
      },
      { key: "Peru", label: "Peru", series: [seriesOf("revenue", "Revenue", launch)] },
    ],
  },
};

export const FACETS: GalleryVariant[] = [
  one(
    "facet-line",
    "Line by country: 8 largest and Other, one shared scale",
    folded(
      "revenue_by_country",
      "The United States brings in as much as the next eight markets",
      "revenue",
      countryRevenue,
    ),
  ),
  one(
    "facet-line-partial",
    "Last month in progress: hatched in every panel",
    folded(
      "revenue_partial",
      "October is still in progress in every market",
      "revenue",
      countryRevenue,
      {
        partial: true,
      },
    ),
  ),
  one(
    "facet-rate",
    "A rate by country: Other is the rate over the remaining countries' orders",
    folded(
      "refund_rate_by_country",
      "Refunds jumped in Germany this summer",
      "refund_rate",
      rates,
      {
        other: otherRate,
      },
    ),
  ),
  one(
    "facet-distinct",
    "A distinct count: no Other panel, the card says how many are left out",
    folded("customers_by_country", "Customers by country", "customers", customers, { omit: true }),
  ),
  one("facet-area-percent", "Area stacked to 100%, one key above the grid", mixArea),
  one("facet-bar-time", "Vertical bars by month, one panel per region", regionBars),
  one("facet-bar-category", "Horizontal bars by channel, one panel per region", channelBars),
  one("facet-narrow", "Three panels in a half-width card, one market launched in April", fewPanels),
];
