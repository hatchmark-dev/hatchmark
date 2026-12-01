import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";

const KPIS = [
  { type: "kpi", id: "revenue", metric: "revenue", sparkline: true },
  { type: "kpi", id: "orders", metric: "orders" },
  { type: "kpi", id: "aov", metric: "avg_order_value" },
  { type: "kpi", id: "refund_rate", metric: "refund_rate" },
];
const REGION_LINE = {
  type: "line",
  id: "revenue_by_region",
  title: "Revenue by region",
  metrics: ["revenue"],
  grain: "month",
  split: "region",
  span: 8,
};
const CHANNEL_BARS = {
  type: "bar",
  id: "revenue_by_channel",
  title: "Revenue by channel",
  metrics: ["revenue"],
  by: "channel",
  orientation: "horizontal",
  span: 4,
};
const COUNTRIES = {
  type: "table",
  id: "countries",
  title: "Top countries",
  by: ["country"],
  metrics: ["revenue", "orders", "customers"],
  percentOfTotal: ["revenue"],
  limit: 8,
};
const MAP = {
  type: "map",
  id: "world",
  title: "Average order value by country",
  geo: "world-countries",
  region: "country",
  value: "avg_order_value",
  span: 8,
};
const REGION = { type: "select", id: "region", label: "Region", column: "region" };

const DASHBOARDS: Record<string, unknown> = {
  region: {
    title: "Region filter",
    description: "No default: the page opens on All. Pick a region to filter every block.",
    filters: [REGION],
    blocks: [...KPIS, REGION_LINE, CHANNEL_BARS, COUNTRIES],
  },
  "default-value": {
    title: "Opens on EMEA",
    description: "The default filters the page and the button says so. Pick All for every row.",
    filters: [{ ...REGION, default: "EMEA" }],
    blocks: [...KPIS, { ...COUNTRIES, span: 8 }, CHANNEL_BARS],
  },
  countries: {
    title: "Country filter with a map",
    description:
      "A long list opens with a search field. The default US opens on United States, the map's name for it.",
    filters: [
      { type: "select", id: "country", label: "Country", column: "country", default: "US" },
    ],
    blocks: [...KPIS, MAP, CHANNEL_BARS],
  },
  channels: {
    title: "Several channels",
    description: "multiple: true: tick any set of channels. All also keeps rows with no channel.",
    filters: [
      {
        type: "select",
        id: "channel",
        label: "Channel",
        column: "channel",
        multiple: true,
        default: ["Paid search", "Social"],
      },
    ],
    blocks: [...KPIS, REGION_LINE, CHANNEL_BARS],
  },
  "many-countries-exact": {
    title: "Many countries, one country per account",
    description:
      "The same select over every country. Each account buys in one country only, so Accounts, a distinct count, adds up exactly for any set of countries, with no hint.",
    period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
    filters: [
      {
        type: "period",
        id: "period",
        options: [{ last: 30, unit: "day" }, { to_date: "quarter" }, { last: 12, unit: "month" }],
        default: { last: 12, unit: "month" },
      },
      {
        type: "select",
        id: "country",
        label: "Country",
        column: "country",
        multiple: true,
        default: ["US", "CA", "MX"],
      },
    ],
    blocks: [
      ...KPIS.slice(0, 3),
      { type: "kpi", id: "accounts", metric: "accounts" },
      MAP,
      CHANNEL_BARS,
      {
        type: "line",
        id: "accounts_by_month",
        title: "Accounts by month",
        metrics: ["accounts"],
        grain: "month",
        span: 6,
      },
      { ...COUNTRIES, metrics: ["revenue", "orders", "accounts"], span: 6 },
    ],
  },
  "many-countries": {
    title: "Many countries at once",
    description:
      "A multiple select over every country, with presets and a calendar: any set of countries adds up in the browser. Customers is a distinct count, so a set of several countries shows why it can't be added up.",
    period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
    filters: [
      {
        type: "period",
        id: "period",
        options: [{ last: 30, unit: "day" }, { to_date: "quarter" }, { last: 12, unit: "month" }],
        default: { last: 12, unit: "month" },
      },
      {
        type: "select",
        id: "country",
        label: "Country",
        column: "country",
        multiple: true,
        default: ["US", "CA", "MX"],
      },
    ],
    blocks: [
      ...KPIS.slice(0, 3),
      { type: "kpi", id: "customers", metric: "customers" },
      MAP,
      CHANNEL_BARS,
      {
        type: "line",
        id: "customers_by_month",
        title: "Customers by month",
        metrics: ["customers"],
        grain: "month",
        span: 6,
      },
      { ...COUNTRIES, span: 6 },
    ],
  },
  explorer: {
    title: "Select with every filter",
    description:
      "A region select next to presets, the grain filter and a segment: every choice follows.",
    period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
    filters: [
      {
        type: "period",
        id: "period",
        options: [{ last: 30, unit: "day" }, { to_date: "quarter" }, { last: 12, unit: "month" }],
        default: { last: 12, unit: "month" },
        custom: false,
      },
      { type: "grain", id: "grain", options: ["week", "month"], default: "month" },
      { type: "segment", id: "segments", segments: ["large_orders"] },
      REGION,
    ],
    blocks: [...KPIS, { ...REGION_LINE, grains: ["week", "month"] }, CHANNEL_BARS, COUNTRIES],
  },
};

/** A copy of the global-sales example with the select filter variants added; remove it when done. */
export default function project(example: string): string {
  const root = mkdtempSync(join(tmpdir(), "hatchmark-preview-selects-"));
  cpSync(example, root, { recursive: true });
  rmSync(join(root, "dist"), { recursive: true, force: true });
  mkdirSync(join(root, "segments"));
  writeFileSync(
    join(root, "segments", "large_orders.yaml"),
    stringify({ label: "Orders of $100+", filters: [{ column: "amount", op: "gte", value: 100 }] }),
  );
  const orders = join(root, "data", "orders.csv");
  const [header = "", ...rows] = readFileSync(orders, "utf8").trimEnd().split("\n");
  const columns = header.split(",");
  const customer = columns.indexOf("customer_id");
  const country = columns.indexOf("country");
  const accounts = rows.map((row) => {
    const cells = row.split(",");
    const id = cells[customer] ? `${cells[customer]}-${cells[country]}` : "";
    return `${row},${id}`;
  });
  writeFileSync(orders, `${[`${header},account_id`, ...accounts].join("\n")}\n`);
  writeFileSync(
    join(root, "metrics", "accounts.yaml"),
    stringify({
      label: "Accounts",
      description: "Distinct accounts with a paid order. An account buys in one country.",
      type: "aggregate",
      table: "orders",
      aggregate: "count_distinct",
      column: "account_id",
      filters: [{ column: "status", op: "eq", value: "paid" }],
      time: "ordered_at",
      format: { type: "number" },
      better: "up",
    }),
  );
  for (const [name, spec] of Object.entries(DASHBOARDS)) {
    writeFileSync(join(root, "dashboards", `${name}.yaml`), stringify(spec));
  }
  return root;
}
