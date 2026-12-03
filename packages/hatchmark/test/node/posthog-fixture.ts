import type { LineData, TableData } from "@hatchmark/render/compiler/dashboard-data.js";
import { expect } from "vitest";
import { SEED_EVENT, SEED_FROM, SEED_TO, type SeedEvent, seedEvents } from "./posthog-seed-data.js";

export { SEED_EVENT, seedEvents };

/** The HogQL query that reads the seeded signups back, one row per event. */
export const SEED_QUERY = `SELECT uuid AS id, distinct_id AS user, timestamp AS at, properties.plan AS plan, toDecimal(toString(properties.revenue), 2) AS revenue
FROM events
WHERE event = '${SEED_EVENT}'
  AND timestamp >= toDateTime64('${SEED_FROM}', 6, 'UTC')
  AND timestamp < toDateTime64('${SEED_TO}', 6, 'UTC')`;

const metric = (body: Record<string, unknown>) => ({
  label: "Metric",
  format: { type: "number" },
  better: "up",
  ...body,
});

export const SEED_METRICS = {
  signups: metric({ type: "aggregate", table: "daily", aggregate: "count", time: "at" }),
  users: metric({
    type: "aggregate",
    table: "daily",
    aggregate: "count_distinct",
    column: "user",
    time: "at",
  }),
  revenue: metric({
    type: "aggregate",
    table: "daily",
    aggregate: "sum",
    column: "revenue",
    time: "at",
  }),
};

export const SEED_DASHBOARDS = {
  signups: {
    title: "Signups",
    period: { asOf: "2025-03-20", range: "all_time", compare: "none" },
    blocks: [
      { type: "table", id: "by_plan", by: ["plan"], metrics: ["signups", "users", "revenue"] },
      { type: "line", id: "daily", metrics: ["signups"], grain: "day" },
    ],
  },
};

const newYorkDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const cents = (value: unknown) => Math.round(Number(value) * 100);

/** Checks a built signups dashboard against counts taken from the seed itself, in New York days. */
export function expectSeedDashboard(blocks: readonly { id: string }[] | undefined) {
  const events = seedEvents();
  const table = blocks?.find((b) => b.id === "by_plan") as TableData;
  const plans = new Map<string | null, SeedEvent[]>();
  for (const e of events) plans.set(e.plan ?? null, [...(plans.get(e.plan ?? null) ?? []), e]);
  const groups = table.rows.filter((r) => r.kind === undefined);
  expect(groups).toHaveLength(plans.size);
  for (const [plan, rows] of plans) {
    const row = groups.find((r) => r.keys[0] === plan);
    expect(row?.values.signups, String(plan)).toBe(rows.length);
    expect(row?.values.users, String(plan)).toBe(new Set(rows.map((e) => e.distinct_id)).size);
    expect(cents(row?.values.revenue ?? 0), String(plan)).toBe(
      rows.reduce((s, e) => s + cents(e.revenue ?? 0), 0),
    );
  }
  expect(table.total?.values.signups).toBe(events.length);
  expect(table.total?.values.users).toBe(new Set(events.map((e) => e.distinct_id)).size);
  const line = blocks?.find((b) => b.id === "daily") as LineData;
  const got: Record<string, number> = {};
  line.axis.buckets.forEach((bucket, i) => {
    const value = line.series[0]?.values[i];
    if (typeof value === "number" && value !== 0) got[String(bucket)] = value;
  });
  const expected: Record<string, number> = {};
  for (const e of events) {
    const day = newYorkDay.format(new Date(Date.parse(e.timestamp)));
    expected[day] = (expected[day] ?? 0) + 1;
  }
  expect(got).toEqual(expected);
}
