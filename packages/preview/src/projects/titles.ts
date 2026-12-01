import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";

const METRICS: Record<string, unknown> = {
  us_revenue: {
    label: "US revenue",
    description: "Paid order amounts in USD from the United States, before refunds.",
    type: "aggregate",
    table: "orders",
    aggregate: "sum",
    column: "amount",
    filters: [
      { column: "status", op: "eq", value: "paid" },
      { column: "country", op: "eq", value: "United States" },
    ],
    time: "ordered_at",
    format: { type: "currency", compact: true },
    better: "up",
  },
  us_share: {
    label: "US share of revenue",
    description: "US revenue as a share of all revenue.",
    type: "ratio",
    numerator: "us_revenue",
    denominator: "revenue",
    format: { type: "percent", decimals: 1 },
    better: "neutral",
  },
};

const SEGMENTS: Record<string, unknown> = {
  large_orders: {
    label: "Orders of $100+",
    filters: [{ column: "amount", op: "gte", value: 100 }],
  },
};

const FILTERS = [
  {
    type: "period",
    id: "period",
    options: [{ last: 30, unit: "day" }, { to_date: "quarter" }, { last: 12, unit: "month" }],
    default: { last: 12, unit: "month" },
  },
  { type: "select", id: "region", label: "Region", column: "region" },
  { type: "segment", id: "segments", segments: ["large_orders"] },
];

const DASHBOARDS: Record<string, unknown> = {
  live: {
    title: "Numbers in card titles",
    description:
      "Every card title states its finding with live numbers. Pick another period, region or segment and the titles change with the charts; a custom range shows a dash for customers, which cannot be added up from days.",
    period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
    filters: FILTERS,
    blocks: [
      { type: "kpi", id: "revenue", metric: "revenue" },
      { type: "kpi", id: "orders", metric: "orders" },
      { type: "kpi", id: "customers", metric: "customers" },
      { type: "kpi", id: "us_share", metric: "us_share" },
      {
        type: "bar",
        id: "countries",
        title: "The United States brings in {{us_share}} of revenue",
        metrics: ["revenue"],
        by: "country",
        orientation: "horizontal",
        limit: 8,
        span: 6,
      },
      {
        type: "line",
        id: "revenue_by_month",
        title: "Revenue reached {{revenue}}, {{revenue.change_pct}} on the period before",
        metrics: ["revenue"],
        grain: "month",
        span: 6,
      },
      {
        type: "table",
        id: "channels",
        title: "{{customers}} customers placed {{orders}} orders",
        by: ["channel"],
        metrics: ["revenue", "orders", "customers"],
        span: 6,
      },
      {
        type: "map",
        id: "aov",
        title: "Orders averaged {{avg_order_value}}, against {{avg_order_value.previous}} before",
        geo: "world-countries",
        region: "country",
        value: "avg_order_value",
        span: 6,
      },
    ],
  },
};

/** A copy of the global-sales example with a dashboard of live card titles; remove it when done. */
export default function project(example: string): string {
  const root = mkdtempSync(join(tmpdir(), "hatchmark-preview-titles-"));
  cpSync(example, root, { recursive: true });
  rmSync(join(root, "dist"), { recursive: true, force: true });
  mkdirSync(join(root, "segments"));
  for (const [name, spec] of Object.entries(SEGMENTS)) {
    writeFileSync(join(root, "segments", `${name}.yaml`), stringify(spec));
  }
  for (const [name, spec] of Object.entries(METRICS)) {
    writeFileSync(join(root, "metrics", `${name}.yaml`), stringify(spec));
  }
  rmSync(join(root, "dashboards"), { recursive: true, force: true });
  mkdirSync(join(root, "dashboards"));
  for (const [name, spec] of Object.entries(DASHBOARDS)) {
    writeFileSync(join(root, "dashboards", `${name}.yaml`), stringify(spec));
  }
  return root;
}
