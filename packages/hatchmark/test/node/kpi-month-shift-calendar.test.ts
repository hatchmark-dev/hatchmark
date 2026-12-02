import path from "node:path";
import type { DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const days = (from: string, to: string): string[] => {
  const out: string[] = [];
  for (
    let t = Date.parse(`${from}T00:00:00Z`);
    t <= Date.parse(`${to}T00:00:00Z`);
    t += 86_400_000
  ) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
};
const isMonthEnd = (d: string) =>
  days(d, d).length === 1 && new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).getUTCDate() === 1;

const monthly = [
  "date,amount",
  ...days("2023-01-01", "2026-09-30")
    .filter(isMonthEnd)
    .map((d, i) => `${d},${100 + ((i * 37) % 41)}`),
].join("\n");
const daily = [
  "date,amount",
  ...days("2023-01-01", "2026-09-30").map((d, i) => `${d},${(i * 7) % 13}`),
].join("\n");
const anchor = ["date,amount", "2026-10-31,1"].join("\n");

const RANGES: Record<string, { spec: unknown; start: string; end: string }> = {
  months: { spec: { last: 24, unit: "month" }, start: "2024-11-01", end: "2026-11-01" },
  years: { spec: { last: 2, unit: "year" }, start: "2025-01-01", end: "2026-11-01" },
  last_12_months: { spec: "last_12_months", start: "2025-11-01", end: "2026-11-01" },
  year_to_date: { spec: "year_to_date", start: "2026-01-01", end: "2026-11-01" },
  explicit: {
    spec: { start: "2026-01-01", end: "2026-11-01" },
    start: "2026-01-01",
    end: "2026-11-01",
  },
  explicit_mid: {
    spec: { start: "2026-01-15", end: "2026-12-20" },
    start: "2026-01-15",
    end: "2026-12-20",
  },
  explicit_month_end: {
    spec: { start: "2026-02-15", end: "2026-03-01" },
    start: "2026-02-15",
    end: "2026-03-01",
  },
  explicit_sep_30: {
    spec: { start: "2026-09-30", end: "2026-10-01" },
    start: "2026-09-30",
    end: "2026-10-01",
  },
  explicit_feb_28: {
    spec: { start: "2026-02-28", end: "2026-03-01" },
    start: "2026-02-28",
    end: "2026-03-01",
  },
  explicit_feb_week: {
    spec: { start: "2026-02-22", end: "2026-03-01" },
    start: "2026-02-22",
    end: "2026-03-01",
  },
  explicit_from_month_end: {
    spec: { start: "2026-04-30", end: "2026-06-15" },
    start: "2026-04-30",
    end: "2026-06-15",
  },
  explicit_leap: {
    spec: { start: "2024-03-15", end: "2024-04-01" },
    start: "2024-03-15",
    end: "2024-04-01",
  },
};
const SHIFTS = [
  { unit: "month", by: -1, months: -1 },
  { unit: "month", by: -3, months: -3 },
  { unit: "month", by: -12, months: -12 },
  { unit: "quarter", by: -1, months: -3 },
] as const;
const METRICS = {
  monthly_total: { table: "monthly", aggregate: "sum" },
  daily_total: { table: "daily", aggregate: "sum" },
  daily_average: { table: "daily", aggregate: "avg" },
} as const;

const kpis = Object.keys(METRICS).flatMap((name) =>
  SHIFTS.map((s) => ({
    type: "kpi",
    id: `${name}_${s.unit}_${-s.by}`,
    metric: name,
    compare: { shift: { unit: s.unit, by: s.by } },
  })),
);

let root = "";
let project: Awaited<ReturnType<typeof writeProject>>["project"];
let oracle: Oracle;

beforeAll(async () => {
  const source = (table: string) => ({
    type: "csv",
    path: `data/${table}.csv`,
    freshness: { column: "date" },
  });
  const written = await writeProject({
    "hatchmark.yaml": {
      version: 1,
      name: "Shifts",
      dataDir: "data",
      metricsDir: "metrics",
      dashboardsDir: "dashboards",
      outDir: "dist",
      locale: "en-US",
      currency: "USD",
      timezone: "America/New_York",
      anchors: { week: "sunday", year: "01-01" },
      telemetry: false,
      sources: { monthly: source("monthly"), daily: source("daily"), anchor: source("anchor") },
    },
    "data/monthly.csv": monthly,
    "data/daily.csv": daily,
    "data/anchor.csv": anchor,
    "metrics/anchor_total.yaml": metric({
      type: "aggregate",
      table: "anchor",
      aggregate: "sum",
      column: "amount",
      time: "date",
    }),
    ...Object.fromEntries(
      Object.entries(METRICS).map(([name, m]) => [
        `metrics/${name}.yaml`,
        metric({ type: "aggregate", ...m, column: "amount", time: "date" }),
      ]),
    ),
    ...Object.fromEntries(
      Object.entries(RANGES).map(([range, { spec }]) => [
        `dashboards/${range}.yaml`,
        {
          title: range,
          period: { asOf: "latest_data", range: spec, compare: "none" },
          blocks: [...kpis, { type: "kpi", id: "anchor", metric: "anchor_total" }],
        },
      ]),
    ),
  });
  expect(written.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  root = written.root;
  project = written.project;
  oracle = await Oracle.open();
  for (const table of ["monthly", "daily"]) {
    await oracle.run(
      `CREATE TABLE ${table} AS SELECT * FROM read_csv('${path.join(root, "data", `${table}.csv`)}', header = true, columns = {'date': 'DATE', 'amount': 'DOUBLE'})`,
    );
  }
});

afterAll(async () => {
  oracle.close();
  await removeProjects();
});

async function expected(
  table: string,
  aggregate: string,
  range: { start: string; end: string },
  months: number,
) {
  const shift = (d: string) =>
    `CASE WHEN ${d} = last_day(${d}) THEN last_day(${d} + INTERVAL (${months}) MONTH) ELSE ${d} + INTERVAL (${months}) MONTH END`;
  const [row] = await oracle.rows(
    `WITH w AS (
       SELECT DATE '${range.start}' AS s,
              least(DATE '${range.end}', (SELECT max(date) FROM ${table}) + 1, DATE '2026-11-01') - 1 AS last
     ),
     p AS (
       SELECT (${shift("s")})::DATE AS s,
              least((${shift("last")})::DATE + 1, (DATE '${range.end}' + INTERVAL (${months}) MONTH)::DATE) AS e
       FROM w
     )
     SELECT
       (SELECT ${aggregate}(amount) FROM ${table}, w WHERE date >= w.s AND date <= w.last) AS value,
       (SELECT ${aggregate}(amount) FROM ${table}, p WHERE date >= p.s AND date < p.e) AS previous,
       (SELECT strftime(s, '%Y-%m-%d') FROM p) AS previous_start,
       (SELECT strftime(e, '%Y-%m-%d') FROM p) AS previous_end`,
  );
  return row;
}

type Kpi = Extract<DashboardData["blocks"][number], { type: "kpi" }>;

describe("a month or quarter shift compares the same calendar span on every range form", () => {
  for (const [range, bounds] of Object.entries(RANGES)) {
    it(`matches the SQL oracle on ${range}, for a source that ends a month early`, async () => {
      const result = await run(root, project, range, { threads: 1 });
      expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      const blocks = (result.data?.blocks ?? []) as Kpi[];
      for (const [name, m] of Object.entries(METRICS)) {
        for (const s of SHIFTS) {
          const block = blocks.find((b) => b.id === `${name}_${s.unit}_${-s.by}`);
          const want = await expected(m.table, m.aggregate, bounds, s.months);
          const got = {
            value: block?.value,
            previous: block?.previousValue,
            previous_start: block?.previous?.start,
            previous_end: block?.previous?.end,
          };
          expect
            .soft(
              { value: got.value, previous: got.previous },
              `${range} ${name} ${s.unit} ${s.by}`,
            )
            .toEqual({ value: want?.value, previous: want?.previous });
          expect
            .soft(
              [got.previous_start, got.previous_end],
              `${range} ${name} ${s.unit} ${s.by} bounds`,
            )
            .toEqual([want?.previous_start, want?.previous_end]);
        }
      }
    });
  }

  it.each([
    ["explicit_sep_30", { start: "2026-08-31", end: "2026-09-01" }],
    ["explicit_feb_28", { start: "2026-01-31", end: "2026-02-01" }],
    ["explicit_feb_week", { start: "2026-01-22", end: "2026-02-01" }],
  ])("aligns a month-end start with the month before's last day on %s", async (range, previous) => {
    const result = await run(root, project, range, { threads: 1 });
    const block = ((result.data?.blocks ?? []) as Kpi[]).find(
      (b) => b.id === "daily_total_month_1",
    );
    expect(block?.previous).toMatchObject(previous);
  });

  it("keeps a month-end reading in the month before on year-to-date", async () => {
    const result = await run(root, project, "year_to_date", { threads: 1 });
    const block = ((result.data?.blocks ?? []) as Kpi[]).find(
      (b) => b.id === "monthly_total_month_1",
    );
    expect(block?.previous).toMatchObject({ start: "2025-12-01", end: "2026-09-01" });
  });
});
