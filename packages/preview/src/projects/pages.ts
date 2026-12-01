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
const PERIOD = { asOf: "latest_data", range: "last_12_months", compare: "previous_period" };
const PRESETS = {
  type: "period",
  id: "period",
  options: [{ last: 30, unit: "day" }, { to_date: "quarter" }, { last: 12, unit: "month" }],
  default: { last: 12, unit: "month" },
};
const REGION = { type: "select", id: "region", label: "Region", column: "region" };
const GRAIN = { type: "grain", id: "grain", options: ["week", "month"], default: "month" };
const LINKS = {
  type: "text",
  id: "pages",
  markdown:
    "Open [Sales overview](../overview/), [Markets](../markets/), [Channels](../channels/) or [Trends](../trends/), or go back to [all dashboards](../).",
};

const DASHBOARDS: Record<string, unknown> = {
  overview: {
    title: "Sales overview",
    description:
      "Pick a period and a region, then open another page: the pages that share a filter open on the same choice.",
    period: PERIOD,
    filters: [PRESETS, REGION],
    blocks: [
      LINKS,
      ...KPIS,
      {
        type: "line",
        id: "revenue_by_region",
        title: "Revenue by region",
        metrics: ["revenue"],
        grain: "week",
        split: "region",
        span: 8,
      },
      {
        type: "bar",
        id: "revenue_by_channel",
        title: "Revenue by channel",
        metrics: ["revenue"],
        by: "channel",
        orientation: "horizontal",
        span: 4,
      },
    ],
  },
  markets: {
    title: "Markets",
    description: "The same period and region filters as the overview, with a map and a table.",
    period: PERIOD,
    filters: [PRESETS, REGION],
    blocks: [
      LINKS,
      ...KPIS,
      {
        type: "map",
        id: "world",
        title: "Revenue by country",
        geo: "world-countries",
        region: "country",
        value: "revenue",
        span: 8,
      },
      {
        type: "table",
        id: "countries",
        title: "Top countries",
        by: ["country"],
        metrics: ["revenue", "orders"],
        percentOfTotal: ["revenue"],
        limit: 8,
        span: 4,
      },
    ],
  },
  channels: {
    title: "Channels",
    description:
      "Shares the region filter only: its period is fixed, so a period chosen elsewhere stays behind.",
    period: PERIOD,
    filters: [REGION, GRAIN],
    blocks: [
      LINKS,
      ...KPIS,
      {
        type: "line",
        id: "orders_by_channel",
        title: "Orders by channel",
        metrics: ["orders"],
        grain: "month",
        grains: ["week", "month"],
        split: "channel",
        span: 8,
      },
      {
        type: "bar",
        id: "aov_by_channel",
        title: "Average order value by channel",
        metrics: ["avg_order_value"],
        by: "channel",
        orientation: "horizontal",
        span: 4,
      },
    ],
  },
  trends: {
    title: "Trends",
    description:
      "No filter in common with the other pages, so every link here opens them as they are.",
    period: PERIOD,
    blocks: [
      LINKS,
      ...KPIS,
      {
        type: "line",
        id: "revenue_by_month",
        title: "Revenue by month",
        metrics: ["revenue"],
        grain: "month",
        span: 12,
      },
    ],
  },
};

/** A copy of the global-sales example with only the linked-pages dashboards; remove it when done. */
export default function project(example: string): string {
  const root = mkdtempSync(join(tmpdir(), "hatchmark-preview-pages-"));
  cpSync(example, root, { recursive: true });
  rmSync(join(root, "dist"), { recursive: true, force: true });
  rmSync(join(root, "dashboards"), { recursive: true, force: true });
  mkdirSync(join(root, "dashboards"));
  for (const [name, spec] of Object.entries(DASHBOARDS)) {
    writeFileSync(join(root, "dashboards", `${name}.yaml`), stringify(spec));
  }
  return root;
}
