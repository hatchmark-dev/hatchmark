import type {
  CohortCell,
  CohortData,
  CohortRow,
  DashboardData,
  MetricInfo,
} from "../src/compiler/dashboard-data.js";
import type { GalleryVariant } from "./variants.js";

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const day = (d: Date) => d.toISOString().slice(0, 10);

function starts(grain: "week" | "month" | "quarter", first: string, count: number): string[] {
  const at = new Date(`${first}T00:00:00Z`);
  return Array.from({ length: count }, (_, i) => {
    const d = new Date(at);
    if (grain === "week") d.setUTCDate(d.getUTCDate() + 7 * i);
    else d.setUTCMonth(d.getUTCMonth() + (grain === "quarter" ? 3 * i : i));
    return day(d);
  });
}

const METRICS: Record<string, MetricInfo> = {
  active_accounts: {
    name: "active_accounts",
    label: "Active accounts",
    description: "Accounts with a paid invoice in the period.",
    format: { type: "number" },
    better: "up",
  },
  mrr: {
    name: "mrr",
    label: "Recurring revenue",
    format: { type: "currency", currency: "USD" },
    better: "up",
  },
  weekly_users: {
    name: "weekly_users",
    label: "Active users",
    format: { type: "number" },
    better: "up",
  },
};

interface Curve {
  seed: number;
  size: [number, number];
  floor: number;
  decay: number;
  drift?: number;
  noise?: number;
  money?: boolean;
}

/**
 * Cohort rows the way the assembler shapes them: each cohort followed to the last bucket, whose
 * cells are partial when elapsed is below 1, with every share against the first bucket.
 */
function after(start: string, grain: "week" | "month" | "quarter"): string {
  const d = new Date(`${start}T00:00:00Z`);
  if (grain === "week") d.setUTCDate(d.getUTCDate() + 7);
  else d.setUTCMonth(d.getUTCMonth() + (grain === "month" ? 1 : 3));
  return d.toISOString().slice(0, 10);
}

function rows(
  buckets: string[],
  curve: Curve,
  elapsed: number,
  through: string,
  grain: "week" | "month" | "quarter",
): CohortRow[] {
  const rand = random(curve.seed);
  const last = buckets.at(-1) ?? "";
  const period = { start: last, end: after(last, grain) };
  return buckets.map((start, i) => {
    const size = curve.size[0] + rand() * (curve.size[1] - curve.size[0]);
    const first = curve.money ? Math.round(size * 100) / 100 : Math.round(size);
    const left = buckets.length - i;
    const cells: CohortCell[] = Array.from({ length: left }, (_, k) => {
      const cut = k === left - 1 && elapsed < 1;
      const keep =
        k === 0
          ? 1
          : (curve.floor + (1 - curve.floor) * Math.exp(-curve.decay * k)) *
            (1 + (curve.drift ?? 0) * k) *
            (1 + (rand() - 0.5) * (curve.noise ?? 0.06));
      const scale = cut ? 0.55 + 0.45 * elapsed : 1;
      const raw = size * keep * scale;
      const value = curve.money ? Math.round(raw * 100) / 100 : Math.round(raw);
      return {
        value,
        share: first === 0 ? null : value / first,
        ...(cut ? { partial: { elapsed, through, period } } : {}),
      };
    });
    if (cells[0]) cells[0] = { ...cells[0], value: first, share: 1 };
    return { start, cells };
  });
}

function averages(cohorts: CohortRow[]): CohortCell[] {
  const out: CohortCell[] = [];
  const longest = Math.max(0, ...cohorts.map((c) => c.cells.length));
  for (let k = 0; k < longest; k++) {
    const complete = cohorts.filter((c) => c.cells[k] && !c.cells[k]?.partial);
    if (complete.length === 0) break;
    const value = complete.reduce((s, c) => s + (c.cells[k]?.value ?? 0), 0);
    const whole = complete.reduce((s, c) => s + (c.cells[0]?.value ?? 0), 0);
    out.push({ value, share: whole === 0 ? null : value / whole });
  }
  return out;
}

function grid(
  id: string,
  title: string | undefined,
  metric: string,
  grain: "week" | "month" | "quarter",
  buckets: string[],
  curve: Curve,
  options: { span?: number; elapsed?: number; through?: string; end: string; omitted?: number },
): CohortData {
  const cohorts = rows(
    buckets,
    curve,
    options.elapsed ?? 1,
    options.through ?? `${options.end}T00:00:00`,
    grain,
  );
  return {
    type: "cohort",
    id,
    ...(title === undefined ? {} : { title }),
    span: options.span ?? 12,
    metric,
    entity: "account_id",
    grain,
    measure: metric === "mrr" ? "value" : "active",
    cohorts,
    average: averages(cohorts),
    ...(options.omitted === undefined ? {} : { omitted: options.omitted }),
    window: { start: buckets[0] ?? options.end, end: options.end },
  };
}

function page(name: string, title: string, blocks: CohortData[]): DashboardData {
  return {
    version: 2,
    name,
    title,
    project: "Lumen Analytics",
    asOf: "2026-11-18",
    horizons: [],
    period: {
      range: "last_12_months",
      compare: "none",
      current: { start: "2025-12-01", end: "2026-11-19" },
    },
    locale: "en-US",
    currency: "USD",
    currencies: ["USD"],
    timezone: "America/New_York",
    anchors: { week: "monday", quarter: "01-01", year: "01-01" },
    metrics: METRICS,
    blocks,
  };
}

const variant = (name: string, title: string, ...blocks: CohortData[]): GalleryVariant => ({
  component: "cohort",
  variant: name,
  title,
  data: page(name, title, blocks),
});

const MONTHLY = starts("month", "2025-12-01", 12);
const LOGOS: Curve = { seed: 1911, size: [180, 420], floor: 0.42, decay: 0.38 };

export const COHORTS: GalleryVariant[] = [
  variant(
    "cohort-monthly",
    "Cohort: monthly account retention, November still running",
    grid(
      "logos",
      "Four in ten accounts are still active a year in",
      "active_accounts",
      "month",
      MONTHLY,
      LOGOS,
      {
        end: "2026-11-19",
        elapsed: 18 / 30,
        through: "2026-11-19T00:00:00",
      },
    ),
  ),
  variant(
    "cohort-revenue",
    "Cohort: revenue retention above 100% from expansion",
    grid(
      "nrr",
      "Expansion carries older cohorts past their first month",
      "mrr",
      "month",
      MONTHLY.slice(0, 11),
      { seed: 2207, size: [38_000, 92_000], floor: 0.82, decay: 0.5, drift: 0.035, money: true },
      { end: "2026-11-01" },
    ),
  ),
  variant(
    "cohort-quarterly",
    "Cohort: quarterly cohorts, default title",
    grid(
      "quarters",
      undefined,
      "active_accounts",
      "quarter",
      starts("quarter", "2024-10-01", 9),
      { seed: 77, size: [900, 1400], floor: 0.35, decay: 0.55 },
      { end: "2026-11-19", elapsed: 49 / 92, through: "2026-11-19T00:00:00" },
    ),
  ),
  variant(
    "cohort-weekly",
    "Cohort: weekly user cohorts, latest 36 of 52",
    grid(
      "weekly",
      "Most new users drop off in the first two weeks",
      "weekly_users",
      "week",
      starts("week", "2026-03-23", 36),
      { seed: 405, size: [1200, 2600], floor: 0.18, decay: 0.7, noise: 0.1 },
      { end: "2026-11-30", elapsed: 1, omitted: 16 },
    ),
  ),
  variant(
    "cohort-narrow",
    "Cohort: half-width card",
    grid(
      "half",
      "Accounts kept since summer",
      "active_accounts",
      "month",
      MONTHLY.slice(6),
      LOGOS,
      { end: "2026-11-19", span: 6, elapsed: 18 / 30, through: "2026-11-19T00:00:00" },
    ),
  ),
  variant("cohort-empty", "Cohort: no data in the period", {
    type: "cohort",
    id: "none",
    title: "Retention by signup month",
    span: 12,
    metric: "active_accounts",
    entity: "account_id",
    grain: "month",
    measure: "active",
    cohorts: [],
    average: [],
    empty: "no_data",
  }),
];
