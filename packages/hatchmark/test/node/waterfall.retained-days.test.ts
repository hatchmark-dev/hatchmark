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

const bridge = { type: "waterfall", id: "bridge", metric: "balance", steps: ["gain", "loss"] };
const wide = { ...bridge, metric: "wide_balance", steps: ["wide_gain", "wide_loss"] };
const float = { ...bridge, metric: "float_balance", steps: ["float_gain", "float_loss"] };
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
      ('2026-06-03', 'Wide', 100, 100000000000000.00, -99999999999900.00),
      ('2026-06-04', 'Wide', 100000000000100.01, 100000000000000.01, 0),
      ('2026-06-06', 'Wide', 100.01, -100000000000000.00, 0),
      ('2026-06-12', 'Wide', 100.01, 0, 0),
      ('2026-06-03', 'Float', 0.1, 0.1, 0),
      ('2026-06-04', 'Float', 0.2, 0.1, 0),
      ('2026-06-05', 'Float', 0.5, 0.2, 0.1),
      ('2026-06-06', 'Float', 0.4, 0.1, -0.2);
    CREATE TABLE float AS SELECT d, region, CAST(balance AS DOUBLE) AS balance, CAST(gain AS DOUBLE) AS gain, CAST(loss AS DOUBLE) AS loss FROM ledger WHERE region = 'Float';
    COPY float TO '${path.join(project.root, "data/float.parquet")}' (FORMAT parquet);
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
  const own = group === "Float" ? "float" : "ledger";
  const table = group === "East" ? "ledger" : "own";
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
      (SELECT CAST(sum(balance) AS DOUBLE) FROM own WHERE d = coalesce(prior, first_day)) AS opening,
      (SELECT CAST(coalesce(sum(gain), 0) AS DOUBLE) FROM own WHERE d >= moves_from AND d < ${day(end)} AND (prior IS NOT NULL OR d > first_day)) AS gain,
      (SELECT CAST(coalesce(sum(loss), 0) AS DOUBLE) FROM own WHERE d >= moves_from AND d < ${day(end)} AND (prior IS NOT NULL OR d > first_day)) AS loss,
      (SELECT CASE WHEN last_day IS NULL THEN NULL ELSE CAST(coalesce(sum(balance), 0) AS DOUBLE) END FROM own WHERE d = last_day) AS closing,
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

it("opens at the group's own first row on the build and browser paths, against SQL", async () => {
  for (const [name, range] of Object.entries(RANGES)) {
    const want = await expected("East", range);
    const b = blockOf((await runDashboard(project.project, name, db, NOW)).data);
    expect(values(blockOf(await browser("picker", range))), `${name} browser`).toEqual(values(b));
    if (want.opening === null) {
      expect([b.opening, b.closing], name).toEqual([null, want.closing]);
      continue;
    }
    expect(values(b), name).toEqual([want.opening, want.gain, want.loss, want.closing, null]);
    expect(b.window?.start, name).toBe(want.moves_from);
  }
});

it("opens at the filtered rows' first day under a metric filter, a segment and a multi-select", async () => {
  const want = await expected("East", RANGES.late);
  for (const name of ["metric_filter", "segment", "multiple"]) {
    const b = blockOf((await runDashboard(project.project, name, db, NOW)).data);
    expect(values(b), name).toEqual([want.opening, want.gain, want.loss, want.closing, null]);
    expect(b.window?.start, name).toBe(want.moves_from);
  }
});

it("keeps cents when retained DECIMAL days cancel", async () => {
  const range = { ...RANGES.late, start: "2026-06-03" };
  const want = await expected("Wide", range);
  const b = blockOf((await runDashboard(project.project, "wide", db, NOW)).data);
  const custom = blockOf(await browser("wide_picker", range));
  expect(values(custom)).toEqual(values(b));
  expect(values(b)).toEqual([want.opening, want.gain, want.loss, want.closing, null]);
});

it("adds retained DOUBLE days the way SQL does", async () => {
  const range = { ...RANGES.late, start: "2026-06-03" };
  const want = await expected("Float", range);
  const b = blockOf((await runDashboard(project.project, "float", db, NOW)).data);
  const custom = blockOf(await browser("float_picker", range));
  const digits = (v: unknown) => (typeof v === "number" ? Number(v.toPrecision(15)) : v);
  expect(values(custom)).toEqual(values(b));
  expect(values(b)).toEqual(
    [want.opening, want.gain, want.loss, want.closing].map(digits).concat([null]),
  );
});

it("starts a one-day window on its own day when that day opens the bridge", async () => {
  const b = blockOf((await runDashboard(project.project, "single_west", db, NOW)).data);
  expect(b.window).toEqual({ start: "2026-06-01", end: "2026-06-02" });
  expect(values(b)).toEqual([1, 0, 0, 1, null]);
});
