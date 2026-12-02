import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { DashboardData, WaterfallData } from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runDashboard } from "../../src/compiler/index.js";
import { runPeriodData } from "../../src/compiler/period-build.js";
import { customRangeDashboard } from "../../src/compiler/period-data.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, writeProject } from "./fixture.js";

const RANGES = {
  late: { start: "2026-06-01", end: "2026-06-10" },
  first_day: { start: "2026-06-03", end: "2026-06-10" },
  before: { start: "2026-06-01", end: "2026-06-03" },
  single: { start: "2026-06-03", end: "2026-06-04" },
  regular: { start: "2026-06-07", end: "2026-06-10" },
};
type Range = { start: string; end: string };

const DRIFT: Record<string, [number, number, number]> = {
  drift: [1e9, 0.25, 1e9 + 0.26],
  drift_half: [1e9, 1, 1e9 + 1.5],
  drift_wide: [1e12, 900, 1e12 + 1000],
};
const bridge = { type: "waterfall", id: "bridge", metric: "balance", steps: ["gain", "loss"] };
const wide = { ...bridge, metric: "wide_balance", steps: ["wide_gain", "wide_loss"] };
const float = { ...bridge, metric: "float_balance", steps: ["float_gain", "float_loss"] };
const floatSql = { ...float, steps: ["float_sql_gain", "float_loss"] };
const cancel = { ...bridge, metric: "cancel_balance", steps: ["cancel_gain", "cancel_loss"] };
const bucket = { ...bridge, metric: "bucket_balance", steps: ["bucket_gain", "bucket_loss"] };
const picker = {
  type: "period",
  id: "period",
  options: ["month_to_date", "all_time"],
  default: "month_to_date",
};
const dash = (group: string, range: unknown, block = bridge, custom = false) => ({
  title: "Ledger",
  period: { asOf: "2026-06-12", range, compare: "none" },
  blocks: [block],
  filters: [
    { type: "select", id: "group", column: "region", default: group },
    ...(custom ? [picker] : []),
  ],
});
const agg = (column: string, over: Record<string, unknown> = {}) =>
  metric({ type: "aggregate", table: "ledger", time: "d", aggregate: "sum", column, ...over });

const east = [{ column: "region", op: "eq", value: "East" }];

const NOW = new Date("2026-06-12T18:00:00Z");
let project: Awaited<ReturnType<typeof writeProject>>;
let oracle: Oracle;
let db: Awaited<ReturnType<typeof createDuckDbExecutor>>;

beforeAll(async () => {
  project = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Ledger",
      timezone: "UTC",
      sources: {
        ledger: { type: "parquet", path: "data/ledger.parquet" },
        wide: { type: "parquet", path: "data/wide.parquet" },
        float: { type: "parquet", path: "data/float.parquet" },
        cancel: { type: "parquet", path: "data/cancel.parquet" },
        bucket: { type: "parquet", path: "data/bucket.parquet" },
        gap: { type: "parquet", path: "data/gap.parquet" },
        ...Object.fromEntries(
          Object.keys(DRIFT).map((t) => [t, { type: "parquet", path: `data/${t}.parquet` }]),
        ),
      },
    },
    "metrics/balance.yaml": agg("balance", { over_time: "last" }),
    "metrics/gain.yaml": agg("gain"),
    "metrics/loss.yaml": agg("loss"),
    "metrics/wide_balance.yaml": agg("balance", { table: "wide", over_time: "last" }),
    "metrics/wide_gain.yaml": agg("gain", { table: "wide" }),
    "metrics/wide_loss.yaml": agg("loss", { table: "wide" }),
    "metrics/float_balance.yaml": agg("balance", { table: "float", over_time: "last" }),
    "metrics/float_gain.yaml": agg("gain", { table: "float" }),
    "metrics/float_loss.yaml": agg("loss", { table: "float" }),
    "dashboards/float.yaml": dash("Float", RANGES.late, float),
    "dashboards/float_picker.yaml": dash("Float", "month_to_date", float, true),
    "metrics/float_sql_gain.yaml": metric({
      type: "sql",
      table: "float",
      time: "d",
      sql: "sum(gain)",
      additive: true,
    }),
    "dashboards/float_sql.yaml": dash("Float", RANGES.late, floatSql),
    "dashboards/float_sql_picker.yaml": dash("Float", "month_to_date", floatSql, true),
    "metrics/cancel_balance.yaml": agg("balance", { table: "cancel", over_time: "last" }),
    "metrics/cancel_gain.yaml": agg("gain", { table: "cancel" }),
    "metrics/cancel_loss.yaml": agg("loss", { table: "cancel" }),
    "dashboards/cancel.yaml": dash("Cancel", RANGES.late, cancel),
    "dashboards/cancel_picker.yaml": dash("Cancel", "month_to_date", cancel, true),
    "metrics/bucket_balance.yaml": agg("balance", { table: "bucket", over_time: "last" }),
    "metrics/bucket_gain.yaml": agg("gain", { table: "bucket" }),
    "metrics/bucket_loss.yaml": agg("loss", { table: "bucket" }),
    "dashboards/bucket.yaml": dash("Bucket", RANGES.late, bucket),
    "dashboards/bucket_picker.yaml": dash("Bucket", "month_to_date", bucket, true),
    ...Object.fromEntries(
      Object.keys(DRIFT).flatMap((t) => {
        const block = { ...bridge, metric: `${t}_balance`, steps: [`${t}_gain`, `${t}_loss`] };
        return [
          [`metrics/${t}_balance.yaml`, agg("balance", { table: t, over_time: "last" })],
          [`metrics/${t}_gain.yaml`, agg("gain", { table: t })],
          [`metrics/${t}_loss.yaml`, agg("loss", { table: t })],
          [`dashboards/${t}.yaml`, dash("Drift", RANGES.late, block)],
          [`dashboards/${t}_picker.yaml`, dash("Drift", "month_to_date", block, true)],
        ];
      }),
    ),
    "metrics/gap_balance.yaml": agg("balance", { table: "gap", over_time: "last" }),
    "metrics/gap_gain.yaml": agg("gain", { table: "gap" }),
    "metrics/gap_loss.yaml": agg("loss", { table: "gap" }),
    "dashboards/gap.yaml": dash("Gap", RANGES.late, {
      ...bridge,
      metric: "gap_balance",
      steps: ["gap_gain", "gap_loss"],
    }),
    "dashboards/gap_picker.yaml": dash(
      "Gap",
      "month_to_date",
      { ...bridge, metric: "gap_balance", steps: ["gap_gain", "gap_loss"] },
      true,
    ),
    ...Object.fromEntries(
      Object.entries(RANGES).map(([key, range]) => [`dashboards/${key}.yaml`, dash("East", range)]),
    ),
    "dashboards/wide.yaml": dash("Wide", RANGES.late, wide),
    "dashboards/picker.yaml": dash("East", "month_to_date", bridge, true),
    "dashboards/wide_picker.yaml": dash("Wide", "month_to_date", wide, true),
    "dashboards/single_west.yaml": dash("West", { start: "2026-06-01", end: "2026-06-02" }),
    "metrics/east_balance.yaml": agg("balance", { over_time: "last", filters: east }),
    "metrics/east_gain.yaml": agg("gain", { filters: east }),
    "metrics/east_loss.yaml": agg("loss", { filters: east }),
    "segments/east.yaml": { label: "East", filters: east },
    "dashboards/metric_filter.yaml": {
      title: "Ledger",
      period: { asOf: "2026-06-12", range: RANGES.late, compare: "none" },
      blocks: [{ ...bridge, metric: "east_balance", steps: ["east_gain", "east_loss"] }],
    },
    "dashboards/multiple.yaml": {
      title: "Ledger",
      period: { asOf: "2026-06-12", range: RANGES.late, compare: "none" },
      filters: [
        { type: "select", id: "group", column: "region", multiple: true, default: ["East"] },
      ],
      blocks: [bridge],
    },
    "dashboards/segment.yaml": {
      title: "Ledger",
      period: { asOf: "2026-06-12", range: RANGES.late, compare: "none" },
      filters: [{ type: "segment", id: "seg", segments: ["east"], default: ["east"] }],
      blocks: [bridge],
    },
  });
  await mkdir(path.join(project.root, "data"), { recursive: true });
  oracle = await Oracle.open();
  await oracle.run(`CREATE TABLE ledger(d DATE, region VARCHAR, balance DECIMAL(30,2), gain DECIMAL(30,2), loss DECIMAL(30,2));
    INSERT INTO ledger VALUES
      ('2026-06-01', 'West', 1, 1, 0),
      ('2026-06-03', 'East', 15, 15, 0),
      ('2026-06-06', 'East', 11, 0, -4),
      ('2026-06-08', 'East', 11.05, 0.05, 0),
      ('2026-06-12', 'East', 11.05, 0, 0),
      ('2026-06-03', 'Wide', 1000000000000000.00, 1000000000000000.00, 0),
      ('2026-06-04', 'Wide', 1100000000000000.01, 100000000000000.01, 0),
      ('2026-06-06', 'Wide', 1000000000000000.01, -100000000000000.00, 0),
      ('2026-06-12', 'Wide', 1000000000000000.01, 0, 0),
      ('2026-06-03', 'Float', 0.1, 0.1, 0),
      ('2026-06-04', 'Float', 0.2, 0.1, 0),
      ('2026-06-05', 'Float', 0.5, 0.2, 0.1),
      ('2026-06-06', 'Float', 0.4, 0.1, -0.2);
    CREATE TABLE float AS SELECT CAST(d AS DATE) AS d, 'Float' AS region, CAST(balance AS DOUBLE) AS balance, CAST(gain AS DOUBLE) AS gain, CAST(0 AS DOUBLE) AS loss FROM (VALUES
      ('2026-06-03', '100', '100'),
      ('2026-06-04', '1000000000000100', '1000000000000000'),
      ('2026-06-06', '100.125', '-999999999999999.875'),
      ('2026-06-12', '100.125', '0')
    ) AS t(d,balance,gain);
    COPY float TO '${path.join(project.root, "data/float.parquet")}' (FORMAT parquet);
    CREATE TABLE cancel AS SELECT CAST(d AS DATE) AS d, 'Cancel' AS region, CAST(balance AS DOUBLE) AS balance, CAST(gain AS DOUBLE) AS gain, CAST(0 AS DOUBLE) AS loss FROM (VALUES
      ('2026-06-03', '100', '100'),
      ('2026-06-04', '10000000000000102', '10000000000000002'),
      ('2026-06-05', '10000000000000103', '1'),
      ('2026-06-06', '101', '-10000000000000002'),
      ('2026-06-12', '101', '0')
    ) AS t(d, balance, gain);
    COPY cancel TO '${path.join(project.root, "data/cancel.parquet")}' (FORMAT parquet);
    CREATE TABLE bucket AS SELECT CAST(d AS DATE) AS d, 'Bucket' AS region, CAST(balance AS DOUBLE) AS balance, CAST(gain AS DOUBLE) AS gain, CAST(0 AS DOUBLE) AS loss FROM (VALUES
      ('2026-06-03', '100', '100'),
      ('2026-06-04', '10000000000000102', '10000000000000002'),
      ('2026-06-04', '0', '1'),
      ('2026-06-06', '101', '-10000000000000002'),
      ('2026-06-12', '101', '0')
    ) AS t(d, balance, gain);
    COPY bucket TO '${path.join(project.root, "data/bucket.parquet")}' (FORMAT parquet);
    CREATE TABLE gap AS SELECT CAST(d AS DATE) AS d, 'Gap' AS region, CAST(balance AS DOUBLE) AS balance, CAST(gain AS DOUBLE) AS gain, CAST(0 AS DOUBLE) AS loss FROM (VALUES
      ('2026-06-03', '100.5', '100.5'),
      ('2026-06-04', '150.25', '0.25'),
      ('2026-06-12', '150.25', '0')
    ) AS t(d, balance, gain);
    COPY gap TO '${path.join(project.root, "data/gap.parquet")}' (FORMAT parquet);
    ${Object.entries(DRIFT)
      .map(
        ([t, [open, gain, close]]) => `
    CREATE TABLE ${t} AS SELECT CAST(d AS DATE) AS d, 'Drift' AS region, CAST(balance AS DOUBLE) AS balance, CAST(gain AS DOUBLE) AS gain, CAST(0 AS DOUBLE) AS loss FROM (VALUES
      ('2026-06-03', ${open}, ${open}),
      ('2026-06-04', ${close}, ${gain}),
      ('2026-06-12', ${close}, 0)
    ) AS t(d, balance, gain);
    COPY ${t} TO '${path.join(project.root, `data/${t}.parquet`)}' (FORMAT parquet);`,
      )
      .join("")}
    COPY (SELECT * FROM ledger WHERE region = 'Wide') TO '${path.join(project.root, "data/wide.parquet")}' (FORMAT parquet);
    COPY ledger TO '${path.join(project.root, "data/ledger.parquet")}' (FORMAT parquet)`);
  const config = project.project.config.spec;
  if (config === undefined) throw new Error("no config");
  db = await createDuckDbExecutor({ root: project.root, config });
});

afterAll(async () => {
  await db?.close();
  oracle?.close();
  await removeProjects();
});

function blockOf(data: DashboardData | undefined): WaterfallData {
  const found = data?.blocks.find((b) => b.id === "bridge");
  if (found?.type !== "waterfall") throw new Error("no waterfall");
  return found;
}

const values = (b: WaterfallData) => [
  b.opening,
  b.steps[0]?.value,
  b.steps[1]?.value,
  b.closing,
  b.unexplained ?? null,
];

const day = (s: string) => `DATE '${s}'`;

async function expected(group: string, { start, end }: Range) {
  const own =
    group === "Float"
      ? "float"
      : group === "Cancel" || group === "Bucket"
        ? group.toLowerCase()
        : "ledger";
  const table = group === "East" ? "ledger" : "own";
  // DuckDB's sum() of DOUBLE depends on the order it adds rows in; fsum() is the correctly rounded total.
  const add = own === "ledger" ? "sum" : "fsum";
  const [row] = await oracle.rows(`
    WITH own AS (SELECT * FROM ${own} WHERE region = '${group}'),
    dates AS (
      SELECT
        (SELECT max(d) FROM own WHERE d < ${day(start)}) AS prior,
        (SELECT min(d) FROM own WHERE d >= ${day(start)} AND d < ${day(end)}) AS first_day,
        (SELECT max(d) FROM ${table} WHERE d >= ${day(start)} AND d < ${day(end)}) AS last_day
    ),
    moves AS (
      SELECT *, CASE WHEN prior IS NOT NULL OR first_day IS NULL THEN ${day(start)}
                     WHEN first_day + 1 < ${day(end)} THEN first_day + 1
                     ELSE first_day END AS moves_from
      FROM dates
    )
    SELECT
      (SELECT CAST(${add}(balance) AS DOUBLE) FROM own WHERE d = coalesce(prior, first_day)) AS opening,
      (SELECT CAST(coalesce(${add}(gain), 0) AS DOUBLE) FROM own WHERE d >= moves_from AND d < ${day(end)} AND (prior IS NOT NULL OR d > first_day)) AS gain,
      (SELECT CAST(coalesce(${add}(loss), 0) AS DOUBLE) FROM own WHERE d >= moves_from AND d < ${day(end)} AND (prior IS NOT NULL OR d > first_day)) AS loss,
      (SELECT CASE WHEN last_day IS NULL THEN NULL ELSE CAST(coalesce(${add}(balance), 0) AS DOUBLE) END FROM own WHERE d = last_day) AS closing,
      strftime(moves_from, '%Y-%m-%d') AS moves_from
    FROM moves`);
  if (row === undefined) throw new Error("no oracle row");
  return row;
}

async function browser(name: string, range: Range): Promise<DashboardData> {
  const base = (await runDashboard(project.project, name, db, NOW)).data;
  if (base === undefined) throw new Error("no data");
  const periods = (await runPeriodData(project.project, name, db, base, NOW)).data;
  if (periods?.custom === undefined) throw new Error("no custom range data");
  return customRangeDashboard(periods.custom, periods.filter, range);
}

it("ties exact DECIMAL snapshot boundaries in build and browser", async () => {
  const range = { ...RANGES.late, start: "2026-06-03" };
  const want = await expected("Wide", range);
  const [exact] = await oracle.rows(`
    WITH wide AS (SELECT * FROM ledger WHERE region = 'Wide'
                  AND d >= ${day(range.start)} AND d < ${day(range.end)})
    SELECT CAST(arg_max(balance, d) - arg_min(balance, d) AS VARCHAR) AS snapshot_delta,
           CAST(sum(gain) FILTER (WHERE d > (SELECT min(d) FROM wide)) AS VARCHAR) AS step
    FROM wide`);
  expect(exact).toEqual({ snapshot_delta: "0.01", step: "0.01" });
  const b = blockOf((await runDashboard(project.project, "wide", db, NOW)).data);
  const custom = blockOf(await browser("wide_picker", range));
  expect(values(custom)).toEqual(values(b));
  expect(values(b)).toEqual([want.opening, want.gain, want.loss, want.closing, null]);
});

it.each([
  ["float", "Float"],
  ["float_sql", "Float"],
  ["cancel", "Cancel"],
])("adds retained DOUBLE days exactly on %s, as fsum does", async (name, group) => {
  const range = { ...RANGES.late, start: "2026-06-03" };
  const want = await expected(group, range);
  const b = blockOf((await runDashboard(project.project, name, db, NOW)).data);
  const custom = blockOf(await browser(`${name}_picker`, range));
  const digits = (v: unknown) => (typeof v === "number" ? Number(v.toPrecision(15)) : v);
  expect(values(custom)).toEqual(values(b));
  expect(values(b)).toEqual(
    [want.opening, want.gain, want.loss, want.closing].map(digits).concat([null]),
  );
});

it("draws no Unexplained bar when a day's DOUBLE sum rounds at 1e16", async () => {
  const range = { ...RANGES.late, start: "2026-06-03" };
  const want = await expected("Bucket", range);
  expect([want.opening, want.gain, want.closing]).toEqual([100, 1, 101]);
  const b = blockOf((await runDashboard(project.project, "bucket", db, NOW)).data);
  const custom = blockOf(await browser("bucket_picker", range));
  for (const block of [b, custom]) {
    expect([block.opening, block.closing, block.unexplained]).toEqual([100, 101, undefined]);
    // DuckDB returns each day's DOUBLE sum rounded to 53 bits, so at 1e16 the step may differ from fsum over rows by a few units.
    expect(Math.abs((block.steps[0]?.value ?? 0) - 1)).toBeLessThanOrEqual(1e16 * 2 ** -52);
  }
});

it("still draws an Unexplained bar for a real DOUBLE gap", async () => {
  const range = { ...RANGES.late, start: "2026-06-03" };
  const b = blockOf((await runDashboard(project.project, "gap", db, NOW)).data);
  const custom = blockOf(await browser("gap_picker", range));
  for (const block of [b, custom]) {
    expect(values(block)).toEqual([100.5, 0.25, 0, 150.25, 49.5]);
  }
});

it.each(Object.entries(DRIFT))(
  "draws a DOUBLE gap above 1e-12 of the bridge's size, %s",
  async (t, [open, gain, close]) => {
    const range = { ...RANGES.late, start: "2026-06-03" };
    const b = blockOf((await runDashboard(project.project, t, db, NOW)).data);
    const custom = blockOf(await browser(`${t}_picker`, range));
    const gap = close - open - gain;
    expect(gap).toBeGreaterThan(4 * 1e-12 * (open + gain + close));
    for (const block of [b, custom]) {
      expect(values(block).slice(0, 4)).toEqual([open, gain, 0, close]);
      expect(block.unexplained).toBeCloseTo(gap, 6);
    }
  },
);
