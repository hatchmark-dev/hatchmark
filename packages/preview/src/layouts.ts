import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";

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

function days(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`); ) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

function csv(rows: readonly (readonly (string | number)[])[]): string {
  return `${rows.map((r) => r.join(",")).join("\n")}\n`;
}

const COUNTRIES: [
  code: string,
  region: string,
  volume: number,
  auth: number,
  chargebacks: number,
][] = [
  ["US", "North America", 37, 0.946, 0.0039],
  ["CA", "North America", 4.1, 0.941, 0.0036],
  ["MX", "Latin America", 2.2, 0.858, 0.0068],
  ["BR", "Latin America", 3.4, 0.851, 0.0071],
  ["AR", "Latin America", 0.6, 0.832, 0.0074],
  ["CO", "Latin America", 0.5, 0.846, 0.0066],
  ["CL", "Latin America", 0.4, 0.871, 0.0059],
  ["GB", "Europe", 6.2, 0.938, 0.0041],
  ["DE", "Europe", 5.4, 0.934, 0.0037],
  ["FR", "Europe", 4.3, 0.929, 0.0045],
  ["ES", "Europe", 2.4, 0.921, 0.0049],
  ["IT", "Europe", 2.2, 0.917, 0.0047],
  ["NL", "Europe", 1.8, 0.944, 0.0034],
  ["SE", "Europe", 1.1, 0.947, 0.0031],
  ["PL", "Europe", 1.4, 0.926, 0.0043],
  ["IE", "Europe", 0.7, 0.939, 0.0038],
  ["JP", "Asia Pacific", 4.6, 0.912, 0.0035],
  ["AU", "Asia Pacific", 3.8, 0.936, 0.0044],
  ["IN", "Asia Pacific", 2.7, 0.874, 0.0052],
  ["NZ", "Asia Pacific", 0.8, 0.931, 0.0039],
  ["KR", "Asia Pacific", 1.6, 0.919, 0.0036],
  ["ID", "Asia Pacific", 0.7, 0.861, 0.0058],
  ["AE", "Middle East and Africa", 0.9, 0.902, 0.0051],
  ["SA", "Middle East and Africa", 0.7, 0.889, 0.0055],
  ["ZA", "Middle East and Africa", 0.6, 0.871, 0.0063],
  ["NG", "Middle East and Africa", 0.3, 0.812, 0.0082],
  ["KE", "Middle East and Africa", 0.15, 0.826, 0.0077],
  ["EG", "Middle East and Africa", 0.25, 0.834, 0.0072],
];

function payments(): string {
  const next = random(7);
  const rows: (string | number)[][] = [
    [
      "day",
      "country",
      "region",
      "network",
      "volume",
      "payments",
      "attempts",
      "authorized",
      "chargebacks",
    ],
  ];
  for (const day of days("2026-06-01", LAST_DAY)) {
    const date = new Date(`${day}T00:00:00Z`);
    const weekend = date.getUTCDay() === 0 || date.getUTCDay() === 6 ? 0.86 : 1;
    const trend = 1 + (date.getTime() - Date.parse("2026-06-01")) / (86400000 * 1400);
    const peak = day === "2026-11-27" ? 1.62 : day === "2026-11-28" ? 1.35 : 1;
    for (const [country, region, volume, auth, chargebacks] of COUNTRIES) {
      for (const [network, share] of [
        ["Visa", 0.61],
        ["Mastercard", 0.39],
      ] as const) {
        const amount = volume * 1e6 * share * weekend * trend * peak * (0.9 + 0.2 * next());
        const count = Math.round(amount / (64 + 10 * next()));
        const rate = Math.min(0.99, auth + (next() - 0.5) * 0.02);
        const attempts = Math.round(count / rate);
        rows.push([
          day,
          country,
          region,
          network,
          Math.round(amount),
          count,
          attempts,
          count,
          Math.round(count * chargebacks * (0.8 + 0.4 * next())),
        ]);
      }
    }
  }
  return csv(rows);
}

const PLANS: [plan: string, start: number, growth: number][] = [
  ["Enterprise", 17.5e6, 0.014],
  ["Growth", 10e6, 0.013],
  ["Starter", 5e6, 0.001],
];
const SAAS_REGIONS: [region: string, share: number][] = [
  ["North America", 0.56],
  ["Europe", 0.3],
  ["Asia Pacific", 0.14],
];

function saas(): { snapshots: string; movements: string } {
  const next = random(11);
  const snapshots: (string | number)[][] = [["date", "plan", "region", "arr", "accounts"]];
  const movements: (string | number)[][] = [["date", "plan", "region", "kind", "amount", "net"]];
  const months = Array.from({ length: 24 }, (_, i) =>
    new Date(Date.UTC(2024, 11 + i, 1)).toISOString().slice(0, 7),
  );
  for (const [plan, start, growth] of PLANS) {
    for (const [region, share] of SAAS_REGIONS) {
      let arr = start * share;
      let accounts = Math.round(
        arr / (plan === "Enterprise" ? 92000 : plan === "Growth" ? 21000 : 4200),
      );
      for (const [i, month] of months.entries()) {
        const last = i === months.length - 1;
        const end = last
          ? LAST_DAY
          : new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0))
              .toISOString()
              .slice(0, 10);
        if (i > 0) {
          const pace = last ? 0.9 : 1;
          const added = arr * (growth + 0.007) * (0.75 + 0.5 * next()) * pace;
          const expansion = arr * (growth * 0.5 + 0.004) * (0.7 + 0.6 * next()) * pace;
          const contraction = arr * 0.0035 * (0.6 + 0.8 * next()) * pace;
          const churn = arr * (plan === "Starter" ? 0.013 : 0.0065) * (0.6 + 0.8 * next()) * pace;
          for (const [kind, amount, sign] of [
            ["new", added, 1],
            ["expansion", expansion, 1],
            ["contraction", contraction, -1],
            ["churn", churn, -1],
          ] as const) {
            movements.push([
              end,
              plan,
              region,
              kind,
              Math.round(amount),
              Math.round(sign * amount),
            ]);
          }
          arr += added + expansion - contraction - churn;
          accounts += Math.round(
            (added - churn) / (plan === "Enterprise" ? 92000 : plan === "Growth" ? 21000 : 4200),
          );
        }
        snapshots.push([end, plan, region, Math.round(arr), accounts]);
      }
    }
  }
  return { snapshots: csv(snapshots), movements: csv(movements) };
}

const METRICS: Record<string, unknown> = {
  payment_volume: {
    label: "Total payment volume",
    type: "aggregate",
    table: "payments",
    aggregate: "sum",
    column: "volume",
    time: "day",
    format: { type: "currency", compact: true },
    better: "up",
  },
  payments: {
    label: "Payments",
    type: "aggregate",
    table: "payments",
    aggregate: "sum",
    column: "payments",
    time: "day",
    format: { type: "number", compact: true },
    better: "up",
  },
  auth_attempts: {
    label: "Authorization attempts",
    type: "aggregate",
    table: "payments",
    aggregate: "sum",
    column: "attempts",
    time: "day",
    format: { type: "number", compact: true },
    better: "up",
  },
  authorized: {
    label: "Authorized payments",
    type: "aggregate",
    table: "payments",
    aggregate: "sum",
    column: "authorized",
    time: "day",
    format: { type: "number", compact: true },
    better: "up",
  },
  auth_rate: {
    label: "Authorization rate",
    type: "ratio",
    numerator: "authorized",
    denominator: "auth_attempts",
    format: { type: "percent", decimals: 1 },
    better: "up",
  },
  chargebacks: {
    label: "Chargebacks",
    type: "aggregate",
    table: "payments",
    aggregate: "sum",
    column: "chargebacks",
    time: "day",
    format: { type: "number" },
    better: "down",
  },
  chargeback_rate: {
    label: "Chargeback rate",
    type: "ratio",
    numerator: "chargebacks",
    denominator: "payments",
    format: { type: "percent", decimals: 2 },
    better: "down",
    targets: [
      {
        id: "network_limit",
        label: "Network limit",
        grain: "month",
        values: Object.fromEntries(
          [
            "2026-06-01",
            "2026-07-01",
            "2026-08-01",
            "2026-09-01",
            "2026-10-01",
            "2026-11-01",
            "2026-12-01",
          ].map((m) => [m, 0.0065]),
        ),
      },
    ],
  },
  arr: {
    label: "Annual recurring revenue",
    type: "aggregate",
    table: "arr_snapshots",
    aggregate: "sum",
    column: "arr",
    time: "date",
    over_time: "last",
    format: { type: "currency", compact: true },
    better: "up",
    targets: [
      {
        id: "year_end",
        label: "Year-end target",
        grain: "year",
        values: { "2025-01-01": 37000000, "2026-01-01": 50000000 },
      },
    ],
  },
  accounts: {
    label: "Accounts",
    type: "aggregate",
    table: "arr_snapshots",
    aggregate: "sum",
    column: "accounts",
    time: "date",
    over_time: "last",
    format: { type: "number" },
    better: "up",
  },
  net_new_arr: {
    label: "Net new ARR",
    type: "aggregate",
    table: "arr_movements",
    aggregate: "sum",
    column: "net",
    time: "date",
    format: { type: "currency", compact: true },
    better: "up",
  },
  ...Object.fromEntries(
    (
      [
        ["new_arr", "New ARR", "new", "up"],
        ["expansion_arr", "Expansion ARR", "expansion", "up"],
        ["churned_arr", "Churned ARR", "churn", "down"],
      ] as const
    ).map(([name, label, kind, better]) => [
      name,
      {
        label,
        type: "aggregate",
        table: "arr_movements",
        aggregate: "sum",
        column: "amount",
        filters: [{ column: "kind", op: "eq", value: kind }],
        time: "date",
        format: { type: "currency", compact: true },
        better,
      },
    ]),
  ),
};

const RAIL = {
  type: "group",
  span: 3,
  direction: "column",
  blocks: [
    { type: "kpi", id: "volume", metric: "payment_volume", sparkline: true },
    { type: "kpi", id: "auth", metric: "auth_rate", sparkline: true },
    { type: "kpi", id: "chargebacks", metric: "chargeback_rate", target: "network_limit" },
    { type: "kpi", id: "payments", metric: "payments" },
  ],
};
const VOLUME_MAP = {
  type: "map",
  id: "volume_map",
  title: "Payment volume by card-issuing country",
  geo: "world-countries",
  region: "country",
  value: "payment_volume",
  span: 9,
};
const DAILY = {
  type: "line",
  id: "daily_volume",
  title: "Daily payment volume",
  metrics: ["payment_volume"],
  grain: "day",
  span: 8,
};
const AUTH_BY_REGION = {
  type: "bar",
  id: "auth_by_region",
  title: "Authorization rate by region",
  metrics: ["auth_rate"],
  by: "region",
  orientation: "horizontal",
  span: 4,
};

const DASHBOARDS: Record<string, unknown> = {
  payments: {
    title: "Global payments",
    description: "A map with a rail of four KPIs: the rail is a column group as tall as the map.",
    period: { asOf: "latest_data", range: "month_to_date", compare: "previous_period" },
    blocks: [
      VOLUME_MAP,
      RAIL,
      DAILY,
      AUTH_BY_REGION,
      {
        type: "table",
        id: "regions",
        title: "Volume and rates by region",
        by: ["region", "country"],
        metrics: ["payment_volume", "payments", "auth_rate", "chargeback_rate"],
        percentOfTotal: ["payment_volume"],
        bars: ["payment_volume"],
        subtotals: true,
        limit: 3,
      },
    ],
  },
  saas: {
    title: "Revenue and retention",
    description:
      "A headline card: one tall KPI with its target, and a row of four KPIs under it, beside a chart.",
    period: { asOf: "latest_data", range: "year_to_date", compare: "previous_period" },
    blocks: [
      {
        type: "group",
        span: 7,
        direction: "column",
        blocks: [
          { type: "kpi", id: "arr", metric: "arr", height: "tall", target: "year_end" },
          {
            type: "group",
            direction: "row",
            blocks: [
              { type: "kpi", id: "net_new", metric: "net_new_arr" },
              { type: "kpi", id: "new", metric: "new_arr" },
              { type: "kpi", id: "churned", metric: "churned_arr" },
              { type: "kpi", id: "accounts", metric: "accounts" },
            ],
          },
        ],
      },
      {
        type: "bar",
        id: "movement",
        title: "New and expansion ARR by month",
        metrics: ["new_arr", "expansion_arr"],
        grain: "month",
        stack: true,
        span: 5,
      },
      {
        type: "area",
        id: "arr_by_plan",
        title: "ARR by plan",
        metrics: ["arr"],
        grain: "month",
        split: "plan",
        stack: true,
        span: 12,
      },
    ],
  },
  variants: {
    title: "Group variants",
    description:
      "Every form of a group: a row in one card, a row of separate cards, a column with a chart beside a chart, a column of separate cards and a rail.",
    period: { asOf: "latest_data", range: "month_to_date", compare: "previous_period" },
    blocks: [
      {
        type: "group",
        title: "Volume and approvals",
        span: 12,
        direction: "row",
        blocks: [
          { ...DAILY, id: "row_daily", span: 8 },
          { ...AUTH_BY_REGION, id: "row_auth", span: 4 },
        ],
      },
      {
        type: "group",
        span: 12,
        card: false,
        direction: "row",
        blocks: [
          { type: "kpi", id: "loose_volume", metric: "payment_volume", sparkline: true },
          { type: "kpi", id: "loose_payments", metric: "payments", sparkline: true },
          { ...AUTH_BY_REGION, id: "loose_auth", span: 6 },
        ],
      },
      {
        type: "group",
        span: 4,
        direction: "column",
        blocks: [
          { type: "kpi", id: "col_volume", metric: "payment_volume" },
          { type: "kpi", id: "col_auth", metric: "auth_rate" },
          { ...AUTH_BY_REGION, id: "col_auth_bars", span: 4 },
        ],
      },
      { ...DAILY, id: "beside_column", span: 8, height: "tall" },
      {
        type: "group",
        span: 6,
        card: false,
        direction: "column",
        blocks: [
          { type: "kpi", id: "stack_volume", metric: "payment_volume", sparkline: true },
          { ...DAILY, id: "stack_daily", span: 6, height: "compact" },
        ],
      },
      {
        type: "group",
        span: 12,
        blocks: ["payment_volume", "payments", "auth_rate", "chargeback_rate", "authorized"].map(
          (metric) => ({
            type: "kpi",
            id: `five_${metric}`,
            metric,
          }),
        ),
      },
      {
        type: "group",
        span: 3,
        blocks: [
          { ...DAILY, id: "tight_a", span: 1 },
          { ...DAILY, id: "tight_b", span: 12 },
        ],
      },
      {
        type: "group",
        span: 3,
        blocks: [
          { ...DAILY, id: "beside_line", grain: "month", span: 1 },
          { type: "kpi", id: "beside_kpi", metric: "payment_volume" },
        ],
      },
      {
        type: "group",
        span: 3,
        blocks: [
          {
            type: "group",
            span: 1,
            direction: "column",
            blocks: [
              { ...DAILY, id: "nested_line", grain: "month" },
              { type: "kpi", id: "nested_kpi", metric: "payments" },
            ],
          },
          { type: "kpi", id: "nested_side", metric: "auth_rate", span: 12 },
        ],
      },
      {
        type: "group",
        span: 3,
        direction: "column",
        blocks: [
          { type: "kpi", id: "filler_volume", metric: "payment_volume" },
          { type: "kpi", id: "filler_payments", metric: "payments" },
        ],
      },
      {
        type: "group",
        blocks: [
          { type: "kpi", id: "weighted_narrow", metric: "payments", span: 1 },
          { type: "kpi", id: "weighted_wide", metric: "payment_volume", span: 12 },
        ],
      },
      {
        type: "group",
        title: "Side by side at 1440 px",
        span: 8,
        blocks: [
          { type: "kpi", id: "wide_volume", metric: "payment_volume" },
          { type: "kpi", id: "wide_payments", metric: "payments" },
          { type: "kpi", id: "wide_auth", metric: "auth_rate" },
          { ...DAILY, id: "wide_daily", span: 9 },
        ],
      },
      {
        type: "group",
        span: 4,
        direction: "column",
        blocks: [
          { type: "kpi", id: "wide_cb", metric: "chargeback_rate" },
          { type: "kpi", id: "wide_authorized", metric: "authorized" },
        ],
      },
      {
        type: "group",
        span: 6,
        direction: "column",
        blocks: [
          { type: "kpi", id: "rail_cb", metric: "chargeback_rate", target: "network_limit" },
          { type: "kpi", id: "rail_payments", metric: "payments" },
          { type: "kpi", id: "rail_auth", metric: "auth_rate" },
        ],
      },
    ],
  },
};

export function layoutProject(): string {
  const root = mkdtempSync(join(tmpdir(), "hatchmark-preview-layouts-"));
  for (const dir of ["data", "metrics", "dashboards"]) mkdirSync(join(root, dir));
  writeFileSync(
    join(root, "hatchmark.yaml"),
    stringify({
      version: 1,
      name: "Layout groups",
      dataDir: "data",
      metricsDir: "metrics",
      dashboardsDir: "dashboards",
      outDir: "dist",
      locale: "en-US",
      currency: "USD",
      timezone: "UTC",
      anchors: { week: "sunday" },
      theme: "west-coast",
      telemetry: false,
      sources: {
        payments: { type: "csv", path: "data/payments.csv", freshness: { column: "day" } },
        arr_snapshots: { type: "csv", path: "data/arr_snapshots.csv", snapshot: "date" },
        arr_movements: { type: "csv", path: "data/arr_movements.csv" },
      },
    }),
  );
  writeFileSync(join(root, "data", "payments.csv"), payments());
  const { snapshots, movements } = saas();
  writeFileSync(join(root, "data", "arr_snapshots.csv"), snapshots);
  writeFileSync(join(root, "data", "arr_movements.csv"), movements);
  for (const [name, spec] of Object.entries(METRICS)) {
    writeFileSync(join(root, "metrics", `${name}.yaml`), stringify(spec));
  }
  for (const [name, spec] of Object.entries(DASHBOARDS)) {
    writeFileSync(
      join(root, "dashboards", `${name}.yaml`),
      stringify(spec, { aliasDuplicateObjects: false }),
    );
  }
  return root;
}
