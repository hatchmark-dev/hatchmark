import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";

const FIRST_DAY = "2026-06-01";
const LAST_DAY = "2026-11-28";

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function days(): string[] {
  const out: string[] = [];
  for (let d = new Date(`${FIRST_DAY}T00:00:00Z`); d <= new Date(`${LAST_DAY}T00:00:00Z`); ) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

const CHANNELS: [name: string, sessions: number, intent: number][] = [
  ["Paid search", 5200, 1.1],
  ["Organic search", 6100, 1],
  ["Email", 2700, 1.45],
  ["Social", 3900, 0.7],
  ["Affiliates", 1100, 1.2],
];
const DEVICES: [name: string, share: number, checkout: number][] = [
  ["Mobile", 0.64, 0.82],
  ["Desktop", 0.36, 1.25],
];
const STORE_STEPS = [
  "Sessions",
  "Viewed a product",
  "Added to cart",
  "Started checkout",
  "Ordered",
];
const RATES = [0.54, 0.235, 0.41, 0.56];

function store(): string {
  const rand = random(390);
  const rows = ["date,channel,device,step,count"];
  for (const date of days()) {
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    const peak = date >= "2026-11-24" ? 1.8 : weekday === 0 || weekday === 6 ? 1.15 : 1;
    for (const [channel, base, intent] of CHANNELS) {
      for (const [device, share, checkout] of DEVICES) {
        let count = Math.round(base * share * peak * (0.85 + rand() * 0.3));
        STORE_STEPS.forEach((step, i) => {
          if (i > 0) {
            const rate =
              (RATES[i - 1] as number) * (i >= 2 ? intent : 1) * (i === 3 ? checkout : 1);
            count = Math.round(count * Math.min(0.95, rate * (0.9 + rand() * 0.2)));
          }
          rows.push(`${date},${channel},${device},${step},${count}`);
        });
      }
    }
  }
  return `${rows.join("\n")}\n`;
}

const REGIONS: [name: string, leads: number][] = [
  ["North America", 46],
  ["Europe", 31],
  ["Asia Pacific", 18],
  ["Latin America", 9],
];
const STAGES = ["lead", "qualified", "demo", "proposal", "won"];
const STAGE_RATES = [0.38, 0.52, 0.47, 0.31];

function pipeline(): string {
  const rand = random(17);
  const rows = ["created_on,region,deal_id,stage"];
  let deal = 0;
  for (const date of days()) {
    for (const [region, leads] of REGIONS) {
      const n = Math.round(leads * (0.7 + rand() * 0.6));
      for (let k = 0; k < n; k++) {
        const id = `D${String(deal++).padStart(6, "0")}`;
        for (let s = 0; s < STAGES.length; s++) {
          if (s > 0 && rand() > (STAGE_RATES[s - 1] as number)) break;
          rows.push(`${date},${region},${id},${STAGES[s]}`);
        }
      }
    }
  }
  return `${rows.join("\n")}\n`;
}

const count = (label: string, description: string, table: string, extra: object) => ({
  label,
  description,
  type: "aggregate",
  table,
  ...extra,
  format: { type: "number" },
  better: "up",
});
const step = (label: string, name: string) =>
  count(label, `Sessions that reached "${name}".`, "store_daily", {
    aggregate: "sum",
    column: "count",
    time: "date",
    filters: [{ column: "step", op: "eq", value: name }],
  });
const stage = (label: string, name: string) =>
  count(label, `Deals that reached the ${name} stage.`, "deals", {
    aggregate: "count_distinct",
    column: "deal_id",
    time: "created_on",
    filters: [{ column: "stage", op: "eq", value: name }],
  });

const METRICS: Record<string, unknown> = {
  sessions: step("Sessions", "Sessions"),
  product_viewers: step("Product viewers", "Viewed a product"),
  carts: step("Carts", "Added to cart"),
  checkouts: step("Checkouts", "Started checkout"),
  orders: step("Orders", "Ordered"),
  conversion_rate: {
    label: "Conversion rate",
    description: "Orders divided by sessions.",
    type: "ratio",
    numerator: "orders",
    denominator: "sessions",
    format: { type: "percent", decimals: 2 },
    better: "up",
  },
  leads: stage("Leads", "lead"),
  qualified: stage("Qualified leads", "qualified"),
  demos: stage("Deals with a demo", "demo"),
  proposals: stage("Deals sent a proposal with pricing and a signed order form", "proposal"),
  won: stage("Won deals", "won"),
};

const PERIOD = {
  type: "period",
  id: "period",
  options: ["last_30_days", "last_90_days", { last: 6, unit: "month" }],
  default: "last_90_days",
};

const DASHBOARDS: Record<string, unknown> = {
  store: {
    title: "Online store funnel",
    description:
      "Synthetic store sessions. Pick a period, a custom range or any set of channels: every step and share is recomputed.",
    period: { asOf: "latest_data", range: "last_90_days", compare: "previous_period" },
    filters: [
      PERIOD,
      { type: "select", id: "channel", label: "Channel", column: "channel", multiple: true },
    ],
    blocks: [
      { type: "kpi", metric: "sessions" },
      { type: "kpi", metric: "orders" },
      { type: "kpi", metric: "conversion_rate" },
      {
        type: "funnel",
        id: "checkout",
        title: "Three in four product viewers never add to cart",
        steps: ["sessions", "product_viewers", "carts", "checkouts", "orders"],
        span: 6,
      },
      {
        type: "line",
        id: "orders_by_channel",
        title: "Orders by channel",
        metrics: ["orders"],
        split: "channel",
        grain: "week",
        span: 6,
      },
      {
        type: "funnel",
        id: "cart_to_order",
        steps: ["carts", "checkouts", "orders"],
        span: 4,
      },
      {
        type: "funnel",
        id: "view_to_cart",
        title: "Most viewers leave before the cart",
        steps: ["product_viewers", "carts"],
        span: 4,
      },
      {
        type: "bar",
        id: "orders_by_device",
        title: "Orders by device",
        metrics: ["orders"],
        by: "device",
        span: 4,
      },
    ],
  },
  pipeline: {
    title: "Sales pipeline funnel",
    description:
      "Distinct deals that reached each stage, by the day they were created. A region filter recomputes every stage; distinct deals don't add up across days, so a custom range asks for a preset.",
    period: { asOf: "latest_data", range: "last_90_days", compare: "none" },
    filters: [PERIOD, { type: "select", id: "region", label: "Region", column: "region" }],
    blocks: [
      {
        type: "funnel",
        id: "pipeline",
        title: "Fewer than one in three proposals is won",
        steps: ["leads", "qualified", "demos", "proposals", "won"],
        span: 6,
      },
      {
        type: "funnel",
        id: "lead_to_demo",
        steps: ["leads", "qualified", "demos"],
        span: 6,
      },
    ],
  },
};

/** A project with interactive funnel dashboards on synthetic data; remove it when done. */
export function funnelProject(): string {
  const root = mkdtempSync(join(tmpdir(), "hatchmark-preview-funnels-"));
  for (const dir of ["data", "metrics", "dashboards"]) mkdirSync(join(root, dir));
  writeFileSync(
    join(root, "hatchmark.yaml"),
    stringify({
      version: 1,
      name: "Funnels",
      dataDir: "data",
      metricsDir: "metrics",
      dashboardsDir: "dashboards",
      outDir: "dist",
      locale: "en-US",
      currency: "USD",
      timezone: "America/New_York",
      theme: "west-coast",
      telemetry: false,
      sources: {
        store_daily: { type: "csv", path: "data/store_daily.csv", freshness: { column: "date" } },
        deals: { type: "csv", path: "data/deals.csv", freshness: { column: "created_on" } },
      },
    }),
  );
  writeFileSync(join(root, "data", "store_daily.csv"), store());
  writeFileSync(join(root, "data", "deals.csv"), pipeline());
  for (const [name, spec] of Object.entries(METRICS)) {
    writeFileSync(join(root, "metrics", `${name}.yaml`), stringify(spec));
  }
  for (const [name, spec] of Object.entries(DASHBOARDS)) {
    writeFileSync(join(root, "dashboards", `${name}.yaml`), stringify(spec));
  }
  return root;
}
