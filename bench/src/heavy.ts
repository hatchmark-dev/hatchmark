import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { PERIOD_END, PERIOD_START } from "./dataset.ts";
import type { Expectation } from "./probe.ts";

export type Metric =
  | "revenue"
  | "orders"
  | "placed_orders"
  | "refunded_orders"
  | "aov"
  | "refund_rate"
  | "customers";
export type Dimension = "region" | "channel" | "country";

export type HeavyVisual =
  | { name: string; kind: "number"; title: string; metric: Metric }
  | { name: string; kind: "line" | "area"; title: string; metric: Metric; split: Dimension }
  | { name: string; kind: "bars"; title: string; metric: Metric; by: Dimension; limit?: number }
  | { name: string; kind: "table"; title: string; by: Dimension; columns: Metric[]; limit: number };

export const HEAVY_VIEWPORT_HEIGHT = 12_000;

export const HEAVY: HeavyVisual[] = [
  { name: "kpi_revenue", kind: "number", title: "Revenue", metric: "revenue" },
  { name: "kpi_orders", kind: "number", title: "Orders", metric: "orders" },
  { name: "kpi_aov", kind: "number", title: "Average order value", metric: "aov" },
  { name: "kpi_refund_rate", kind: "number", title: "Refund rate", metric: "refund_rate" },
  { name: "kpi_placed", kind: "number", title: "Placed orders", metric: "placed_orders" },
  { name: "kpi_refunded", kind: "number", title: "Refunded orders", metric: "refunded_orders" },
  {
    name: "line_revenue_by_region",
    kind: "line",
    title: "Revenue by month, by region",
    metric: "revenue",
    split: "region",
  },
  {
    name: "line_orders_by_region",
    kind: "line",
    title: "Orders by month, by region",
    metric: "orders",
    split: "region",
  },
  {
    name: "line_placed_by_region",
    kind: "line",
    title: "Placed orders by month, by region",
    metric: "placed_orders",
    split: "region",
  },
  {
    name: "line_customers_by_region",
    kind: "line",
    title: "Paying customers by month, by region",
    metric: "customers",
    split: "region",
  },
  {
    name: "area_revenue_by_region",
    kind: "area",
    title: "Revenue by month, stacked by region",
    metric: "revenue",
    split: "region",
  },
  {
    name: "area_orders_by_region",
    kind: "area",
    title: "Orders by month, stacked by region",
    metric: "orders",
    split: "region",
  },
  {
    name: "area_placed_by_region",
    kind: "area",
    title: "Placed orders by month, stacked by region",
    metric: "placed_orders",
    split: "region",
  },
  {
    name: "area_refunded_by_region",
    kind: "area",
    title: "Refunded orders by month, stacked by region",
    metric: "refunded_orders",
    split: "region",
  },
  {
    name: "bar_revenue_by_channel",
    kind: "bars",
    title: "Revenue by channel",
    metric: "revenue",
    by: "channel",
  },
  {
    name: "bar_orders_by_channel",
    kind: "bars",
    title: "Orders by channel",
    metric: "orders",
    by: "channel",
  },
  {
    name: "bar_placed_by_channel",
    kind: "bars",
    title: "Placed orders by channel",
    metric: "placed_orders",
    by: "channel",
  },
  {
    name: "bar_refunded_by_channel",
    kind: "bars",
    title: "Refunded orders by channel",
    metric: "refunded_orders",
    by: "channel",
  },
  {
    name: "bar_revenue_by_region",
    kind: "bars",
    title: "Revenue by region",
    metric: "revenue",
    by: "region",
  },
  {
    name: "bar_orders_by_region",
    kind: "bars",
    title: "Orders by region",
    metric: "orders",
    by: "region",
  },
  {
    name: "bar_revenue_by_country",
    kind: "bars",
    title: "Top 8 countries by revenue",
    metric: "revenue",
    by: "country",
    limit: 8,
  },
  {
    name: "bar_orders_by_country",
    kind: "bars",
    title: "Top 8 countries by orders",
    metric: "orders",
    by: "country",
    limit: 8,
  },
  {
    name: "table_by_country",
    kind: "table",
    title: "Top countries by revenue",
    by: "country",
    columns: ["revenue", "orders", "aov", "customers"],
    limit: 15,
  },
  {
    name: "table_by_channel",
    kind: "table",
    title: "Channels by revenue",
    by: "channel",
    columns: ["revenue", "orders", "aov", "refund_rate"],
    limit: 6,
  },
];

interface Tally {
  cents: number;
  paid: number;
  placed: number;
  refunded: number;
  customers: Set<string>;
}

const MONTHS = 12;
const firstYear = Number(PERIOD_START.slice(0, 4));
const firstMonth = Number(PERIOD_START.slice(5, 7));
const monthIndex = (orderedAt: string) =>
  (Number(orderedAt.slice(0, 4)) - firstYear) * 12 + Number(orderedAt.slice(5, 7)) - firstMonth;

export function metricValue(tally: Tally | undefined, metric: Metric): number {
  if (!tally) return 0;
  switch (metric) {
    case "revenue":
      return tally.cents / 100;
    case "orders":
      return tally.paid;
    case "placed_orders":
      return tally.placed;
    case "refunded_orders":
      return tally.refunded;
    case "aov":
      return tally.cents / 100 / tally.paid;
    case "refund_rate":
      return tally.refunded / tally.placed;
    case "customers":
      return tally.customers.size;
  }
}

export interface HeavyOracle {
  all: Record<string, Expectation>;
  emea: Record<string, Expectation>;
}

export async function computeHeavyOracle(csvPath: string): Promise<HeavyOracle> {
  const states = { all: new Map<string, Tally>(), emea: new Map<string, Tally>() };
  const add = (tallies: Map<string, Tally>, key: string, row: Row) => {
    let tally = tallies.get(key);
    if (!tally) {
      tally = { cents: 0, paid: 0, placed: 0, refunded: 0, customers: new Set() };
      tallies.set(key, tally);
    }
    tally.placed++;
    if (row.status === "refunded") tally.refunded++;
    if (row.status !== "paid") return;
    tally.paid++;
    tally.cents += row.cents;
    tally.customers.add(row.customer);
  };
  let header = true;
  for await (const line of createInterface({ input: createReadStream(csvPath) })) {
    if (header || line === "") {
      header = false;
      continue;
    }
    const [
      ,
      orderedAt = "",
      customer = "",
      country = "",
      region = "",
      channel = "",
      ,
      status = "",
      amount = "0",
    ] = line.split(",");
    if (orderedAt < PERIOD_START || orderedAt >= PERIOD_END) continue;
    const row: Row = { customer, status, cents: Math.round(Number(amount) * 100) };
    const month = monthIndex(orderedAt);
    for (const tallies of region === "EMEA" ? [states.all, states.emea] : [states.all]) {
      add(tallies, "", row);
      for (const [dimension, value] of [
        ["region", region],
        ["channel", channel],
        ["country", country],
      ]) {
        add(tallies, `${dimension}=${value}`, row);
        add(tallies, `${dimension}=${value}|${month}`, row);
      }
    }
  }
  const expect = (tallies: Map<string, Tally>) =>
    Object.fromEntries(HEAVY.map((visual) => [visual.name, expectation(tallies, visual)]));
  return { all: expect(states.all), emea: expect(states.emea) };
}

interface Row {
  customer: string;
  status: string;
  cents: number;
}

function members(tallies: Map<string, Tally>, dimension: Dimension): string[] {
  const prefix = `${dimension}=`;
  return [...tallies.keys()]
    .filter((key) => key.startsWith(prefix) && !key.includes("|"))
    .map((key) => key.slice(prefix.length))
    .sort((a, b) => a.localeCompare(b));
}

function expectation(tallies: Map<string, Tally>, visual: HeavyVisual): Expectation {
  switch (visual.kind) {
    case "number":
      return { number: metricValue(tallies.get(""), visual.metric) };
    case "line":
    case "area":
      return {
        [visual.kind === "area" ? "stacked" : "series"]: members(tallies, visual.split).map(
          (value) =>
            Array.from({ length: MONTHS }, (_, m) =>
              metricValue(tallies.get(`${visual.split}=${value}|${m}`), visual.metric),
            ),
        ),
      };
    case "bars":
      return {
        bars: members(tallies, visual.by)
          .map((value) => metricValue(tallies.get(`${visual.by}=${value}`), visual.metric))
          .sort((a, b) => b - a)
          .slice(0, visual.limit),
      };
    case "table": {
      const [top = ""] = members(tallies, visual.by).sort(
        (a, b) =>
          metricValue(tallies.get(`${visual.by}=${b}`), "revenue") -
          metricValue(tallies.get(`${visual.by}=${a}`), "revenue"),
      );
      const tally = tallies.get(`${visual.by}=${top}`);
      return {
        firstRow: {
          label: top,
          numbers: visual.columns.slice(0, 2).map((metric) => metricValue(tally, metric)),
        },
      };
    }
  }
}
