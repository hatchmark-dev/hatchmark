import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

afterAll(async () => {
  oracle.close();
  await removeProjects();
});
let oracle: Oracle;
beforeAll(async () => {
  oracle = await Oracle.open();
});

const days = (from: string, to: string) => {
  const out: string[] = [];
  for (let t = Date.parse(from + "T00:00:00Z"); t <= Date.parse(to + "T00:00:00Z"); t += 86_400_000)
    out.push(new Date(t).toISOString().slice(0, 10));
  return out;
};
const csv = (to: string, f: (i: number, d: string) => number) =>
  ["date,amount", ...days("2022-01-01", to).map((d, i) => d + "," + f(i, d))].join("\n");

const SCENARIOS = [
  {
    anchor: "2026-10-31",
    orders: "2026-09-30",
    refunds: "2026-08-31",
    ranges: {
      year_to_date: ["year_to_date", "2026-01-01", "2026-11-01"],
      last_12_months: ["last_12_months", "2025-11-01", "2026-11-01"],
      last_90_days: ["last_90_days", "2026-08-03", "2026-11-01"],
      last_8_weeks: [{ last: 8, unit: "week" }, "2026-09-07", "2026-11-01"],
      last_complete_quarter: ["last_complete_quarter", "2026-07-01", "2026-10-01"],
      explicit_mid: [{ start: "2026-01-15", end: "2026-12-20" }, "2026-01-15", "2026-12-20"],
    },
  },
  {
    anchor: "2028-03-31",
    orders: "2028-02-29",
    refunds: "2028-01-31",
    ranges: {
      year_to_date: ["year_to_date", "2028-01-01", "2028-04-01"],
      last_12_months: ["last_12_months", "2027-04-01", "2028-04-01"],
      last_90_days: ["last_90_days", "2028-01-02", "2028-04-01"],
      last_complete_quarter: ["last_complete_quarter", "2028-01-01", "2028-04-01"],
      explicit_mid: [{ start: "2027-11-15", end: "2028-03-20" }, "2027-11-15", "2028-03-20"],
    },
  },
] as const;
const SHIFTS = [
  ["month", -1, -1],
  ["month", -2, -2],
  ["month", -13, -13],
  ["month", -48, -48],
  ["quarter", -1, -3],
  ["quarter", -5, -15],
] as const;
const METRICS = ["total", "average", "rate"] as const;

it("month and quarter shifts match an interval-arithmetic SQL oracle", async () => {
  const bad: unknown[] = [];
  let checked = 0;
  for (const sc of SCENARIOS) {
    const src = (t: string) => ({
      type: "csv",
      path: "data/" + t + ".csv",
      freshness: { column: "date" },
    });
    const w = await writeProject({
      "hatchmark.yaml": {
        version: 1,
        name: "S",
        dataDir: "data",
        metricsDir: "metrics",
        dashboardsDir: "dashboards",
        outDir: "dist",
        locale: "en-US",
        currency: "USD",
        timezone: "America/New_York",
        anchors: { week: "monday", year: "01-01" },
        telemetry: false,
        sources: { orders: src("orders"), refunds: src("refunds"), anchor: src("anchor") },
      },
      "data/orders.csv": csv(sc.orders, (i) => 50 + ((i * 37) % 97) + (i % 31 === 0 ? 400 : 0)),
      "data/refunds.csv": csv(sc.refunds, (i) => 1 + ((i * 11) % 13)),
      "data/anchor.csv": "date,amount\n" + sc.anchor + ",1",
      "metrics/anchor_total.yaml": metric({
        type: "aggregate",
        table: "anchor",
        aggregate: "sum",
        column: "amount",
        time: "date",
      }),
      "metrics/total.yaml": metric({
        type: "aggregate",
        table: "orders",
        aggregate: "sum",
        column: "amount",
        time: "date",
      }),
      "metrics/average.yaml": metric({
        type: "aggregate",
        table: "orders",
        aggregate: "avg",
        column: "amount",
        time: "date",
      }),
      "metrics/refunds_total.yaml": metric({
        type: "aggregate",
        table: "refunds",
        aggregate: "sum",
        column: "amount",
        time: "date",
      }),
      "metrics/rate.yaml": metric({
        type: "ratio",
        numerator: "refunds_total",
        denominator: "total",
      }),
      ...Object.fromEntries(
        Object.entries(sc.ranges).map(([name, [spec]]) => [
          "dashboards/" + name + ".yaml",
          {
            title: name,
            period: { asOf: "latest_data", range: spec, compare: "none" },
            blocks: [
              { type: "kpi", id: "anchor", metric: "anchor_total" },
              ...METRICS.flatMap((m) =>
                SHIFTS.map(([u, by]) => ({
                  type: "kpi",
                  id: m + "_" + u + "_" + -by,
                  metric: m,
                  compare: { shift: { unit: u, by } },
                })),
              ),
            ],
          },
        ]),
      ),
    });
    expect(w.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    for (const t of ["orders", "refunds"]) {
      await oracle.run(
        "CREATE OR REPLACE TABLE " +
          t +
          " AS SELECT * FROM read_csv('" +
          path.join(w.root, "data", t + ".csv") +
          "', header=true, columns={'date':'DATE','amount':'DOUBLE'})",
      );
    }
    for (const [name, [, S, E]] of Object.entries(sc.ranges)) {
      const res = await run(w.root, w.project, name, { threads: 1 });
      expect(res.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      for (const m of METRICS)
        for (const [u, by, k] of SHIFTS) {
          const b = res.data?.blocks.find((x) => x.id === m + "_" + u + "_" + -by) as any;
          const tables = m === "rate" ? ["refunds", "orders"] : ["orders"];
          const sql = `WITH h AS (SELECT least(DATE '${E}', ${tables.map((t) => "(SELECT max(date) FROM " + t + ") + 1").join(", ")}) AS r),
          w AS (SELECT DATE '${S}' AS s, r, (r - 1)::DATE AS l,
                 (DATE '${S}' + INTERVAL (${k}) MONTH)::DATE AS s2,
                 CASE WHEN day(DATE '${S}') = 1 AND day(DATE '${E}') = 1 THEN (DATE '${E}' + INTERVAL (${k}) MONTH)::DATE
                      ELSE ((DATE '${E}' - 1) + INTERVAL (${k}) MONTH)::DATE + 1 END AS e2 FROM h),
          p AS (SELECT *, least(e2, (CASE WHEN l = last_day(l) THEN last_day(l + INTERVAL (${k}) MONTH) ELSE (l + INTERVAL (${k}) MONTH)::DATE END) + 1) AS c FROM w)
          SELECT ${
            m === "rate"
              ? "(SELECT sum(amount) FROM refunds, p WHERE date >= p.s AND date < p.r) / (SELECT sum(amount) FROM orders, p WHERE date >= p.s AND date < p.r) AS value, (SELECT sum(amount) FROM refunds, p WHERE date >= p.s2 AND date < p.c) / (SELECT sum(amount) FROM orders, p WHERE date >= p.s2 AND date < p.c) AS previous"
              : "(SELECT " +
                (m === "total" ? "sum" : "avg") +
                "(amount) FROM orders, p WHERE date >= p.s AND date < p.r) AS value, (SELECT " +
                (m === "total" ? "sum" : "avg") +
                "(amount) FROM orders, p WHERE date >= p.s2 AND date < p.c) AS previous"
          },
            strftime(s2, '%Y-%m-%d') AS ps, strftime(greatest(s2, c), '%Y-%m-%d') AS pe FROM p`;
          const [want] = await oracle.rows(sql);
          checked++;
          const close = (a: unknown, b: unknown) =>
            a === b ||
            (typeof a === "number" &&
              typeof b === "number" &&
              Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b)));
          if (
            !close(b?.value, want?.value) ||
            !close(b?.previousValue, want?.previous) ||
            b?.previous?.start !== want?.ps ||
            (b?.previous?.endAt ?? b?.previous?.end) !== want?.pe
          ) {
            bad.push({
              anchor: sc.anchor,
              name,
              m,
              u,
              by,
              got: { v: b?.value, p: b?.previousValue, w: b?.previous },
              want,
            });
          }
        }
    }
  }
  expect(checked).toBeGreaterThan(0);
  expect(bad).toEqual([]);
}, 600_000);
