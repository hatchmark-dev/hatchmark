import type { DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runDashboard } from "../../src/compiler/index.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { metric, Oracle, removeProjects, writeProject } from "./fixture.js";

const DAY = 86_400_000;

function rows(end: string, monthEnds = false): string {
  const records = ["date,amount"];
  for (let t = Date.parse("2023-01-01"), i = 0; t <= Date.parse(end); t += DAY, i++) {
    if (!monthEnds || new Date(t + DAY).getUTCDate() === 1) {
      records.push(`${new Date(t).toISOString().slice(0, 10)},${17 + (i % 59)}`);
    }
  }
  return records.join("\n");
}

const DATA = {
  dense: rows("2026-10-31"),
  monthly: rows("2026-09-30", true),
  stamp: [
    "date,amount",
    "2026-08-01 10:00:00,3",
    "2026-08-31 11:00:00,13",
    "2026-08-31 12:00:00,31",
    "2026-08-31 13:00:00,37",
    "2026-09-01 12:00:00,11",
    "2026-09-30 12:00:00,19",
  ].join("\n"),
};

const sum = (table: string, aggregate = "sum") =>
  metric({ type: "aggregate", table, time: "date", column: "amount", aggregate });
const METRICS = {
  total: sum("dense"),
  mean: sum("dense", "avg"),
  month_total: sum("monthly"),
  ratio: metric({ type: "ratio", numerator: "month_total", denominator: "total" }),
  stamp_total: sum("stamp"),
};
type Name = keyof typeof METRICS;

interface Case {
  id: string;
  asOf: string;
  range: unknown;
  custom?: { start: string; end: string };
  start: string;
  through: string;
  unit: "month" | "quarter";
  by: number;
  metrics: Name[];
}

const ALL: Name[] = ["total", "mean", "month_total", "ratio"];
const CASES: Case[] = [
  {
    id: "mtd_leap",
    asOf: "2024-02-29",
    range: "month_to_date",
    start: "2024-02-01",
    through: "2024-02-29",
    unit: "month",
    by: -1,
    metrics: ALL,
  },
  {
    id: "mtd_nonleap",
    asOf: "2025-02-28",
    range: "month_to_date",
    start: "2025-02-01",
    through: "2025-02-28",
    unit: "month",
    by: -1,
    metrics: ALL,
  },
  {
    id: "quarter",
    asOf: "2024-04-30",
    range: "quarter_to_date",
    start: "2024-04-01",
    through: "2024-04-30",
    unit: "quarter",
    by: -1,
    metrics: ALL,
  },
  {
    id: "ytd_mid",
    asOf: "2024-04-15",
    range: "year_to_date",
    start: "2024-01-01",
    through: "2024-04-15",
    unit: "month",
    by: -1,
    metrics: ["total", "mean"],
  },
  {
    id: "ytd_lag",
    asOf: "2026-10-31",
    range: "year_to_date",
    start: "2026-01-01",
    through: "2026-09-30",
    unit: "month",
    by: -1,
    metrics: ["month_total", "ratio"],
  },
  {
    id: "last_months_leap",
    asOf: "2024-03-31",
    range: { last: 3, unit: "month" },
    start: "2024-01-01",
    through: "2024-03-31",
    unit: "month",
    by: -1,
    metrics: ALL,
  },
  {
    id: "last_12_months",
    asOf: "2025-02-28",
    range: "last_12_months",
    start: "2024-03-01",
    through: "2025-02-28",
    unit: "month",
    by: -1,
    metrics: ALL,
  },
  {
    id: "explicit_mid",
    asOf: "2024-03-15",
    range: { start: "2024-02-15", end: "2024-03-16" },
    start: "2024-02-15",
    through: "2024-03-15",
    unit: "month",
    by: -1,
    metrics: ALL,
  },
  {
    id: "explicit_leap",
    asOf: "2024-02-29",
    range: { start: "2024-02-15", end: "2024-03-01" },
    start: "2024-02-15",
    through: "2024-02-29",
    unit: "month",
    by: -1,
    metrics: ALL,
  },
  {
    id: "rolling_days",
    asOf: "2024-02-29",
    range: { last: 30, unit: "day" },
    start: "2024-01-31",
    through: "2024-02-29",
    unit: "month",
    by: -1,
    metrics: ALL,
  },
  {
    id: "custom",
    asOf: "2024-04-30",
    range: "last_30_days",
    custom: { start: "2024-04-10", end: "2024-05-01" },
    start: "2024-04-10",
    through: "2024-04-30",
    unit: "quarter",
    by: -1,
    metrics: ALL,
  },
  {
    id: "forward",
    asOf: "2024-04-30",
    range: { start: "2024-02-15", end: "2024-03-01" },
    start: "2024-02-15",
    through: "2024-02-29",
    unit: "month",
    by: 1,
    metrics: ALL,
  },
  {
    id: "last_complete",
    asOf: "2024-05-15",
    range: "last_complete_month",
    start: "2024-04-01",
    through: "2024-04-30",
    unit: "month",
    by: -1,
    metrics: ALL,
  },
  {
    id: "partial_timestamp",
    asOf: "2026-10-31",
    range: "year_to_date",
    start: "2026-01-01",
    through: "2026-09-30",
    unit: "month",
    by: -1,
    metrics: ["stamp_total"],
  },
];

let fixture: Awaited<ReturnType<typeof writeProject>>;
let oracle: Oracle;

beforeAll(async () => {
  const sources = Object.fromEntries(
    Object.keys(DATA).map((table) => [
      table,
      { type: "csv", path: `data/${table}.csv`, freshness: { column: "date" } },
    ]),
  );
  fixture = await writeProject({
    "hatchmark.yaml": {
      version: 1,
      name: "Calendar shifts",
      dataDir: "data",
      metricsDir: "metrics",
      dashboardsDir: "dashboards",
      outDir: "dist",
      locale: "en-US",
      currency: "USD",
      timezone: "UTC",
      anchors: { week: "sunday", year: "01-01" },
      telemetry: false,
      sources,
    },
    ...Object.fromEntries(Object.entries(DATA).map(([t, text]) => [`data/${t}.csv`, text])),
    ...Object.fromEntries(Object.entries(METRICS).map(([n, spec]) => [`metrics/${n}.yaml`, spec])),
    ...Object.fromEntries(
      CASES.map((c) => [
        `dashboards/${c.id}.yaml`,
        {
          title: c.id,
          period: { asOf: c.asOf, range: c.range, compare: "none" },
          ...(c.custom
            ? {
                filters: [
                  {
                    type: "period",
                    id: "period",
                    options: ["last_30_days", "year_to_date"],
                    default: "last_30_days",
                  },
                ],
              }
            : {}),
          blocks: c.metrics.map((name) => ({
            type: "kpi",
            id: name,
            metric: name,
            compare: { shift: { unit: c.unit, by: c.by } },
          })),
        },
      ]),
    ),
  });
  expect(fixture.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  oracle = await Oracle.open();
  for (const table of Object.keys(DATA)) {
    await oracle.run(
      `CREATE TABLE ${table} AS SELECT * FROM read_csv('${fixture.root}/data/${table}.csv', header = true, columns = {'date': '${table === "stamp" ? "TIMESTAMP" : "DATE"}', 'amount': 'DOUBLE'})`,
    );
  }
});

afterAll(async () => {
  oracle?.close();
  await removeProjects();
});

type Kpi = Extract<DashboardData["blocks"][number], { type: "kpi" }>;

function oracleSql(c: Case, name: Name): string {
  const months = c.unit === "quarter" ? 3 * c.by : c.by;
  const through = `DATE '${c.through}'`;
  const moved = `(${through} + INTERVAL (${months}) MONTH)`;
  const start = `(DATE '${c.start}' + INTERVAL (${months}) MONTH)::DATE`;
  const last = `(CASE WHEN ${through} = last_day(${through}) THEN last_day(${moved}) ELSE ${moved}::DATE END)`;
  const read = (from: string, to: string) => {
    const agg = (table: string, op: string) =>
      `(SELECT ${op}(amount) FROM ${table} WHERE date BETWEEN ${from} AND ${to})`;
    if (name === "ratio") return `${agg("monthly", "sum")} / ${agg("dense", "sum")}`;
    if (name === "stamp_total") return agg("stamp", "sum");
    return agg(name === "month_total" ? "monthly" : "dense", name === "mean" ? "avg" : "sum");
  };
  const stamp = name === "stamp_total";
  const valueEnd = stamp ? `TIMESTAMP '${c.through} 12:00:00'` : through;
  const previousEnd = stamp ? `${last} + INTERVAL 12 HOUR` : last;
  const shownEnd = stamp ? previousEnd : `${last} + 1`;
  const format = stamp ? "%Y-%m-%dT%H:%M:%S.000001" : "%Y-%m-%d";
  return `SELECT ${read(`DATE '${c.start}'`, valueEnd)} AS value, ${read(start, previousEnd)} AS previous, strftime(${shownEnd}, '${format}') AS previous_end`;
}

for (const c of CASES) {
  it(`a ${c.unit} shift of ${c.by} on ${c.id} ends on the same calendar day`, async () => {
    const config = fixture.project.config.spec;
    if (config === undefined) throw new Error("no config");
    const executor = await createDuckDbExecutor({ root: fixture.root, config, threads: 1 });
    try {
      const result = await runDashboard(
        { ...fixture.project, crossfilter: true },
        c.id,
        executor,
        new Date("2027-01-01T00:00:00Z"),
        c.custom ? { period: c.custom } : {},
      );
      expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      const kpis = (result.data?.blocks ?? []).filter((b): b is Kpi => b.type === "kpi");
      for (const name of c.metrics) {
        const b = kpis.find((k) => k.id === name);
        const [want] = await oracle.rows(oracleSql(c, name));
        const end = name === "stamp_total" ? b?.previous?.endAt : b?.previous?.end;
        expect
          .soft([b?.value, b?.previousValue, end], `${c.id} ${name}`)
          .toEqual([want?.value, want?.previous, want?.previous_end]);
      }
    } finally {
      await executor.close();
    }
  });
}
