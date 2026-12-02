import type {
  BlockData,
  KpiData,
  MetricInfo,
  TextValue,
} from "@hatchmark/render/compiler/dashboard-data.js";
import {
  COUNTRY_BAR,
  COUNTRY_TABLE,
  dashboard,
  REGION_LINE,
  REVENUE_LINE,
  SALES_KPIS,
} from "./fixtures.js";
import type { GalleryVariant } from "./variants.js";

const US_SHARE: MetricInfo = {
  name: "us_share",
  label: "US share of revenue",
  format: { type: "percent", decimals: 1 },
  better: "neutral",
};

function comparison(id: string): TextValue {
  const k = SALES_KPIS.find((b) => b.id === id);
  if (k === undefined) throw new Error(`no KPI ${id}`);
  return {
    value: k.value,
    previousValue: k.previousValue ?? null,
    change: k.change ?? null,
    changePct: k.changePct ?? null,
    changeKind: k.changeKind ?? "relative",
  };
}

const one = (variant: string, title: string, ...blocks: BlockData[]): GalleryVariant => {
  const prefix = variant.slice("card-title-".length).replaceAll("-", "_");
  const data = dashboard(
    variant,
    title,
    blocks.map((b) => ({ ...b, id: `${prefix}_${b.id}` })),
  );
  return {
    component: "card-title",
    variant,
    title,
    data: { ...data, metrics: { ...data.metrics, us_share: US_SHARE } },
  };
};

export const CARD_TITLES: GalleryVariant[] = [
  one(
    "card-title-value",
    "A finding with its live number",
    {
      ...COUNTRY_BAR,
      title: "The United States brings in {{us_share}} of revenue",
      titleValues: { us_share: { value: 0.3912 } },
      span: 6,
    },
    {
      ...REVENUE_LINE,
      title: "Revenue reached {{revenue}} in October, {{revenue.change_pct}} on September",
      titleValues: { revenue: comparison("revenue") },
      span: 6,
    },
  ),
  one("card-title-comparison", "Every field: value, previous value, change and relative change", {
    ...COUNTRY_TABLE,
    title:
      "Orders reached {{orders}}, {{orders.change}} ({{orders.change_pct}}) against {{orders.previous}} in September",
    titleValues: { orders: comparison("orders") },
  }),
  one("card-title-percent", "A percent metric changes in points", {
    ...REGION_LINE,
    title: "Refunds took {{refund_rate}} of orders, {{refund_rate.change_pct}} on September",
    titleValues: { refund_rate: comparison("refund_rate") },
    span: 12,
  }),
  one(
    "card-title-no-value",
    "No value prints a dash: no data, and no previous period to compare",
    {
      ...COUNTRY_BAR,
      title: "The United States brings in {{us_share}} of revenue",
      titleValues: { us_share: { value: null } },
      span: 6,
    },
    {
      ...REVENUE_LINE,
      title: "Revenue reached {{revenue}}, {{revenue.change_pct}} on the period before",
      titleValues: {
        revenue: {
          value: 1_843_210,
          previousValue: null,
          change: null,
          changePct: null,
          changeKind: "relative",
        },
      },
      span: 6,
    },
  ),
  one(
    "card-title-custom-range",
    "Custom range: a distinct count that needs a preset prints a dash",
    {
      ...COUNTRY_TABLE,
      title: "{{customers}} customers placed {{orders}} orders",
      titleValues: {
        customers: { value: null, presetOnly: true },
        orders: { value: 21_874 },
      },
    },
  ),
  one("card-title-escaped", "Braces written with a backslash print as written", {
    ...REVENUE_LINE,
    title: "Revenue reached {{revenue}}; write \\{{revenue}} to show the reference",
    titleValues: { revenue: comparison("revenue") },
    span: 12,
  }),
  (() => {
    const narrow = one(
      "card-title-kpi-narrow",
      "A KPI title with a long unbroken word and a description wraps inside its tile",
      {
        ...(SALES_KPIS[0] as KpiData),
        title: "WorldwideSalesConcentration{{revenue}}WorldwideSalesConcentration",
        titleValues: { revenue: comparison("revenue") },
        span: 3,
      },
      ...SALES_KPIS.slice(1).map((k) => ({ ...k, span: 3 })),
    );
    const revenue = narrow.data.metrics.revenue as MetricInfo;
    const metrics = {
      ...narrow.data.metrics,
      revenue: { ...revenue, description: "Paid order amounts in USD, before refunds." },
    };
    return { ...narrow, data: { ...narrow.data, metrics } };
  })(),
];
