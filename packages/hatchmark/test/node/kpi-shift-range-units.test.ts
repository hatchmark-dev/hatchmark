import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DashboardData } from "../../src/compiler/dashboard-data.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const monthEnds = (from: string, to: string): string[] => {
  const out: string[] = [];
  for (let t = new Date(`${from}T00:00:00Z`); ; ) {
    const end = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0));
    const day = end.toISOString().slice(0, 10);
    if (day > to) return out;
    out.push(day);
    t = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 1));
  }
};

const rate = (i: number, salt: number) => (0.03 + ((i * 37 + salt) % 41) / 1000).toFixed(3);

const labor = [
  "date,participation",
  ...monthEnds("2005-01-01", "2026-10-31")
    .filter((d) => d !== "2025-10-31")
    .map((d, i) => `${d},${rate(i, 3)}`),
].join("\n");
const openings = [
  "date,rate",
  ...monthEnds("2005-01-01", "2026-09-30").map((d, i) => `${d},${rate(i, 11)}`),
].join("\n");

const RANGES: Record<string, unknown> = {
  months: { last: 238, unit: "month" },
  years: { last: 20, unit: "year" },
  years_odd: { last: 19, unit: "year" },
  quarters: { last: 80, unit: "quarter" },
  last_12_months: "last_12_months",
};
const AS_OF = ["latest_data", "latest_common_data"] as const;
const SHIFTS = [-1, -3, -12] as const;
const METRICS = { participation_latest: "labor", openings_latest: "openings" } as const;

const kpis = Object.keys(METRICS).flatMap((name) =>
  SHIFTS.map((by) => ({
    type: "kpi",
    id: `${name}_${-by}`,
    metric: name,
    compare: { shift: { unit: "month", by } },
  })),
);

let root = "";
let project: Awaited<ReturnType<typeof writeProject>>["project"];
let oracle: Oracle;

beforeAll(async () => {
  const written = await writeProject({
    "hatchmark.yaml": {
      version: 1,
      name: "Jobs",
      dataDir: "data",
      metricsDir: "metrics",
      dashboardsDir: "dashboards",
      outDir: "dist",
      locale: "en-US",
      currency: "USD",
      timezone: "America/New_York",
      anchors: { week: "sunday", year: "01-01" },
      theme: "west-coast",
      telemetry: false,
      sources: {
        labor: { type: "csv", path: "data/labor.csv", freshness: { column: "date" } },
        openings: { type: "csv", path: "data/openings.csv", freshness: { column: "date" } },
      },
    },
    "data/labor.csv": labor,
    "data/openings.csv": openings,
    "metrics/participation_latest.yaml": metric(
      {
        type: "aggregate",
        table: "labor",
        aggregate: "avg",
        column: "participation",
        time: "date",
        over_time: "last",
      },
      { type: "percent", decimals: 1 },
    ),
    "metrics/openings_latest.yaml": metric(
      {
        type: "aggregate",
        table: "openings",
        aggregate: "avg",
        column: "rate",
        time: "date",
        over_time: "last",
      },
      { type: "percent", decimals: 1 },
    ),
    ...Object.fromEntries(
      Object.entries(RANGES).flatMap(([range, spec]) =>
        AS_OF.map((asOf) => [
          `dashboards/${range}_${asOf}.yaml`,
          {
            title: `${range} ${asOf}`,
            period: { asOf, range: spec, compare: "none" },
            blocks: kpis,
          },
        ]),
      ),
    ),
  });
  expect(written.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  root = written.root;
  project = written.project;
  oracle = await Oracle.open();
  for (const table of ["labor", "openings"]) {
    await oracle.run(
      `CREATE TABLE ${table} AS SELECT * FROM read_csv('${path.join(root, "data", `${table}.csv`)}', header = true, columns = {'date': 'DATE', '${table === "labor" ? "participation" : "rate"}': 'DOUBLE'})`,
    );
  }
});

afterAll(async () => {
  oracle.close();
  await removeProjects();
});

async function expected(table: string, column: string, asOf: string, by: number) {
  const [row] = await oracle.rows(
    `WITH h AS (SELECT least(max(date), DATE '${asOf}') AS d FROM ${table})
     SELECT
       (SELECT ${column} FROM ${table}, h WHERE date <= h.d ORDER BY date DESC LIMIT 1) AS value,
       (SELECT strftime(max(date), '%Y-%m-%d') FROM ${table}, h WHERE date <= h.d) AS at,
       (SELECT ${column} FROM ${table}, h
         WHERE date <= last_day(date_trunc('month', h.d) + INTERVAL (${by}) MONTH)
         ORDER BY date DESC LIMIT 1) AS previous,
       (SELECT strftime(max(date), '%Y-%m-%d') FROM ${table}, h
         WHERE date <= last_day(date_trunc('month', h.d) + INTERVAL (${by}) MONTH)) AS previous_at`,
  );
  return row;
}

const pageAsOf = async (asOf: (typeof AS_OF)[number]) => {
  const [row] = await oracle.rows(
    `SELECT strftime(${asOf === "latest_data" ? "greatest" : "least"}((SELECT max(date) FROM labor), (SELECT max(date) FROM openings)), '%Y-%m-%d') AS d`,
  );
  return String(row?.d);
};

type Kpi = Extract<DashboardData["blocks"][number], { type: "kpi" }>;

describe("a KPI shifted by months compares the same month whatever unit the page range is in", () => {
  for (const asOf of AS_OF) {
    it(`matches the SQL oracle for every range unit (${asOf})`, async () => {
      const at = await pageAsOf(asOf);
      const seen = new Map<string, unknown>();
      for (const range of Object.keys(RANGES)) {
        const result = await run(root, project, `${range}_${asOf}`, { threads: 1 });
        expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
        const blocks = (result.data?.blocks ?? []) as Kpi[];
        for (const [name, table] of Object.entries(METRICS)) {
          for (const by of SHIFTS) {
            const block = blocks.find((b) => b.id === `${name}_${-by}`);
            const want = await expected(
              table,
              table === "labor" ? "participation" : "rate",
              at,
              by,
            );
            const got = {
              value: block?.value,
              at: block?.currentAt,
              previous: block?.previousValue,
              previous_at: block?.previousAt,
            };
            expect(got, `${range} ${name} ${by}`).toEqual(want);
            const key = `${name}_${by}`;
            if (seen.has(key))
              expect(got, `${range} ${name} ${by} vs other ranges`).toEqual(seen.get(key));
            seen.set(key, got);
          }
        }
      }
    });
  }

  it("carries the last reading forward over a month the source never published", async () => {
    const result = await run(root, project, "years_latest_data", { threads: 1 });
    const block = ((result.data?.blocks ?? []) as Kpi[]).find(
      (b) => b.id === "participation_latest_12",
    );
    expect([block?.currentAt, block?.previousAt]).toEqual(["2026-10-31", "2025-09-30"]);
  });
});
