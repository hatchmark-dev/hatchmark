import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";

const KPIS = [
  { type: "kpi", id: "revenue", metric: "revenue", sparkline: true },
  { type: "kpi", id: "orders", metric: "orders" },
  { type: "kpi", id: "aov", metric: "avg_order_value" },
  { type: "kpi", id: "refund_rate", metric: "refund_rate" },
];
const CHANNEL_BARS = {
  type: "bar",
  id: "revenue_by_channel",
  title: "Revenue by channel",
  metrics: ["revenue"],
  by: "channel",
  span: 6,
};
const REGION_DONUT = {
  type: "donut",
  id: "revenue_by_region",
  title: "Revenue by region",
  metric: "revenue",
  by: "region",
  span: 6,
};
const CATEGORIES = {
  type: "bar_list",
  id: "categories",
  title: "Revenue by category",
  metric: "revenue",
  by: "category",
  span: 4,
};
const COUNTRIES = {
  type: "table",
  id: "countries",
  title: "Top countries",
  by: ["country"],
  metrics: ["revenue", "orders", "customers"],
  limit: 8,
  span: 8,
};
const MAP = {
  type: "map",
  id: "world",
  title: "Revenue by country",
  geo: "world-countries",
  region: "country",
  value: "revenue",
  shape: "symbols",
  span: 8,
};
const TREND = {
  type: "line",
  id: "revenue_by_month",
  title: "Revenue by month",
  metrics: ["revenue"],
  grain: "month",
  span: 4,
};

const DASHBOARDS: Record<string, unknown> = {
  picks: {
    title: "Pick a category",
    description:
      "Click a bar, a slice, a list row, a table row or a country to filter the other blocks to it. The chip in the header names the pick and clears it.",
    blocks: [...KPIS, CHANNEL_BARS, REGION_DONUT, MAP, CATEGORIES, COUNTRIES, TREND],
  },
  "with-filters": {
    title: "Picks with header filters",
    description:
      "A region select and period presets next to picks: a pick keeps its place when a header choice changes, and is removed when that choice leaves it with no rows.",
    period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
    filters: [
      {
        type: "period",
        id: "period",
        options: [{ last: 30, unit: "day" }, { to_date: "quarter" }, { last: 12, unit: "month" }],
        default: { last: 12, unit: "month" },
        custom: false,
      },
      { type: "select", id: "region", label: "Region", column: "region" },
    ],
    blocks: [...KPIS, CHANNEL_BARS, { ...CATEGORIES, span: 6 }, { ...COUNTRIES, span: 12 }],
  },
};

/** A copy of the global-sales example with the crossfilter dashboards added; remove it when done. */
export function crossfilterProject(example: string): string {
  const root = mkdtempSync(join(tmpdir(), "hatchmark-preview-crossfilter-"));
  cpSync(example, root, { recursive: true });
  rmSync(join(root, "dist"), { recursive: true, force: true });
  rmSync(join(root, "dashboards"), { recursive: true, force: true });
  mkdirSync(join(root, "dashboards"));
  for (const [name, spec] of Object.entries(DASHBOARDS)) {
    writeFileSync(join(root, "dashboards", `${name}.yaml`), stringify(spec));
  }
  return root;
}
