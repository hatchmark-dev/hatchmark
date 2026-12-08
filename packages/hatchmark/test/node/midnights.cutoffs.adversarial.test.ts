import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  customRangeDashboard,
  type DashboardData,
  type KpiData,
  type LineData,
  runDashboard,
  runPeriodData,
} from "../../src/compiler/index.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, writeProject } from "./fixture.js";

const FULL = process.env.HM_SWEEP === "full";
vi.setConfig({ testTimeout: 600_000, hookTimeout: 120_000 });

let oracle: Oracle;
beforeAll(async () => {
  oracle = await Oracle.open();
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const iso = (ms: number) => new Date(ms).toISOString();
const justBefore = (ms: number) => `${iso(ms - 1).slice(0, -1)}999Z`;

const TRANSITIONS: [string, string][] = [
  ["America/Havana", "2020-11-01"],
  ["Atlantic/Azores", "2024-10-27"],
  ["America/St_Johns", "2009-11-01"],
  ["America/Santiago", "2024-09-08"],
  ["Pacific/Apia", "2011-12-30"],
  ["UTC", "2024-09-08"],
  ["America/Havana", "2025-11-02"],
  ["America/Havana", "2020-03-08"],
  ["Atlantic/Azores", "2024-03-31"],
  ["America/St_Johns", "2006-10-29"],
  ["America/St_Johns", "2006-04-02"],
  ["America/Santiago", "2024-04-07"],
  ["America/Goose_Bay", "2010-11-07"],
  ["America/New_York", "2024-11-03"],
  ["America/New_York", "2024-03-10"],
  ["America/Asuncion", "2023-10-01"],
  ["Asia/Amman", "2021-10-29"],
  ["Australia/Lord_Howe", "2024-04-07"],
  ["Australia/Sydney", "2024-10-06"],
  ["Pacific/Chatham", "2024-09-29"],
  ["Pacific/Chatham", "2024-04-07"],
  ["Europe/London", "2024-10-27"],
];
const CASES = FULL ? TRANSITIONS : TRANSITIONS.slice(0, 6);
const AS_OFS = [-1, 0, 1];
const HORIZON_OFFSETS_MIN = FULL ? [-65, -5, 0, 5, 35, 65, 95] : [0, 35];

const TS = "{'at':'TIMESTAMPTZ','v':'INTEGER'}";
const ld = (zone: string) => `CAST(timezone('${zone}', "at") AS DATE)`;

async function firstInstantMs(zone: string, day: string): Promise<number> {
  const [row] = await oracle.rows(
    `SELECT min(us) AS us FROM (SELECT unnest(range(epoch_us(TIMESTAMPTZ '${day} 00:00:00+00') - 2 * 86400000000, epoch_us(TIMESTAMPTZ '${day} 00:00:00+00') + 2 * 86400000000, 60000000)) AS us)
     WHERE CAST(timezone('${zone}', make_timestamptz(us)) AS DATE) >= DATE '${day}'`,
  );
  return Number(row?.us) / 1000;
}

function grid(fromMs: number, toMs: number, last?: string): string {
  const rows = ["at,v"];
  for (let t = fromMs, i = 0; t < toMs; t += 10 * 60_000, i++)
    rows.push(`${iso(t)},${1 + (i % 7)}`);
  if (last !== undefined) rows.push(`${last},1000`);
  return `${rows.join("\n")}\n`;
}

/**
 * The rows a cutoff keeps: local date at most date, and before an instant when one is measured. A
 * range that ends after a measured instant keeps whole days only: the dates before the latest one
 * begun by that instant.
 */
interface OracleCut {
  file: string;
  columns: string;
  localDate: string;
  zone: string;
  date: string;
  before?: string;
  whole?: true;
}

const kept = (cut: OracleCut, start: string, end: string) =>
  [
    `${cut.localDate} BETWEEN DATE '${start}' AND DATE '${end}'`,
    `${cut.localDate} <= DATE '${cut.date}'`,
    ...(cut.before === undefined ? [] : [`"at" < ${cut.before}`]),
    ...(cut.before === undefined || cut.whole === undefined
      ? []
      : [
          `${cut.localDate} < (SELECT max(CAST(timezone('${cut.zone}', ${cut.before} - to_minutes(i)) AS DATE)) FROM range(0, 2880) r(i))`,
        ]),
  ].join(" AND ");

async function oracleSum(cut: OracleCut, start: string, end: string): Promise<number> {
  const [row] = await oracle.rows(
    `SELECT coalesce(sum(v), 0) AS s FROM read_csv('${cut.file}', header=true, columns=${cut.columns}) WHERE ${kept(cut, start, end)}`,
  );
  return Number(row?.s);
}

async function oracleDays(cut: OracleCut, start: string, end: string) {
  const rows = await oracle.rows(
    `SELECT strftime(${cut.localDate}, '%Y-%m-%d') AS d, sum(v) AS s FROM read_csv('${cut.file}', header=true, columns=${cut.columns}) WHERE ${kept(cut, start, end)} GROUP BY 1`,
  );
  return Object.fromEntries(rows.map((r) => [r.d as string, Number(r.s)]));
}

const kpi = (data: DashboardData | undefined) =>
  data?.blocks.find((b) => b.id === "k") as KpiData | undefined;

type Opened = Awaited<ReturnType<typeof open>>;

/**
 * Every window kind ending at one cutoff reads the rows the oracle keeps: a forward-shifted
 * comparison, a fixed range and its day chart, and the same range bound through a period filter in
 * SQL and in day cubes, with its forward comparison.
 */
async function crossCheck(
  label: string,
  p: Opened,
  names: { compare: string; range: string; rolling?: true },
  asOf: string,
  cut: OracleCut,
): Promise<unknown[]> {
  const wrong: unknown[] = [];
  const want = (s: number, e: number) => oracleSum(cut, addDays(asOf, s), addDays(asOf, e));
  const whole = { ...cut, whole: true as const };
  const wantWhole = (s: number, e: number) => oracleSum(whole, addDays(asOf, s), addDays(asOf, e));
  const same = (path: string, got: number | null | undefined, expected: number) => {
    if ((got ?? 0) !== expected) wrong.push({ label, path, got, want: expected });
  };
  const compared = await runDashboard(p.project, names.compare, p.executor);
  if (compared.data === undefined)
    return [{ label, path: "comparison", diagnostics: compared.diagnostics.map((d) => d.message) }];
  const k = kpi(compared.data);
  same("comparison current", k?.value, await want(-6, 0));
  same("comparison previous", k?.previousValue, await want(-5, 0));

  const ranged = await runDashboard(p.project, names.range, p.executor);
  const rangeCut = names.rolling ? cut : whole;
  same("range", kpi(ranged.data)?.value, await oracleSum(rangeCut, addDays(asOf, -5), asOf));
  const line = ranged.data?.blocks.find((b) => b.id === "day") as LineData | undefined;
  if (line?.axis.kind === "time") {
    const days = await oracleDays(rangeCut, addDays(asOf, -5), asOf);
    const got: Record<string, number> = Object.fromEntries(
      line.axis.buckets.map((d, i) => [d, line.series[0]?.values[i] ?? 0]),
    );
    for (const d of new Set([...Object.keys(days), ...Object.keys(got)]))
      if ((got[d] ?? 0) !== (days[d] ?? 0))
        wrong.push({ label, path: "day chart", date: d, got: got[d], want: days[d] ?? 0 });
  } else wrong.push({ label, path: "day chart", missing: true });

  const range = { start: addDays(asOf, -5), end: addDays(asOf, 1) };
  const bound = await runDashboard(p.project, names.compare, p.executor, undefined, { p: range });
  same("bound range", kpi(bound.data)?.value, await wantWhole(-5, 0));
  same("bound range previous", kpi(bound.data)?.previousValue, await wantWhole(-4, 0));
  const periods = await runPeriodData(
    p.project,
    names.compare,
    p.executor,
    compared.data as DashboardData,
  );
  const custom = periods.data?.custom;
  if (custom === undefined) wrong.push({ label, path: "cubes", diagnostics: periods.diagnostics });
  else if (range.end <= custom.span.end) {
    const c = kpi(customRangeDashboard(custom, "p", range));
    same("cube range", c?.value, await wantWhole(-5, 0));
    same("cube range previous", c?.previousValue, await wantWhole(-4, 0));
  } else wrong.push({ label, path: "cubes", span: custom.span });
  return wrong;
}

const dashboards = (metrics: string[], asOf: string, suffix: string) => ({
  [`dashboards/compare_${suffix}.yaml`]: {
    title: "Compare",
    period: { asOf, range: { last: 7, unit: "day" }, compare: { shift: { unit: "day", by: 1 } } },
    filters: [
      {
        type: "period",
        id: "p",
        options: [{ last: 7, unit: "day" }, "month_to_date"],
        default: { last: 7, unit: "day" },
      },
    ],
    blocks: metrics.map((m, i) => ({ type: "kpi", id: i === 0 ? "k" : m, metric: m })),
  },
  [`dashboards/range_${suffix}.yaml`]: {
    title: "Range",
    period: {
      asOf,
      range:
        asOf === "latest_data"
          ? { last: 6, unit: "day" }
          : { start: addDays(asOf, -5), end: addDays(asOf, 1) },
      compare: "none",
    },
    blocks: [
      ...metrics.map((m, i) => ({ type: "kpi", id: i === 0 ? "k" : m, metric: m })),
      { type: "line", id: "day", metrics: [metrics[0]], grain: "day" },
    ],
  },
});

async function open(
  zone: string,
  files: Record<string, unknown>,
  sources: Record<string, unknown>,
) {
  const fx = await writeProject({
    "hatchmark.yaml": { ...PROJECT_DEFAULTS, name: "Cutoffs", timezone: zone, sources },
    ...Object.fromEntries(
      Object.keys(sources).map((name) => [
        `metrics/${name}.yaml`,
        metric({ type: "aggregate", table: name, aggregate: "sum", column: "v", time: "at" }),
      ]),
    ),
    ...files,
  });
  const bad = fx.diagnostics.filter((d) => d.severity === "error");
  if (bad.length > 0) throw new Error(JSON.stringify(bad).slice(0, 2000));
  const config = fx.project.config.spec;
  if (config === undefined) throw new Error("the project has no config");
  const executor = await createDuckDbExecutor({ root: fx.root, config, threads: 1 });
  return { ...fx, executor };
}

describe("every window kind ends where its cutoff does, a civil date or a measured instant", () => {
  it.each(CASES)("civil cutoffs in %s around %s", async (zone, day) => {
    const first = await firstInstantMs(zone, day);
    const dates = ["at,v"];
    for (let d = addDays(day, -40); d <= day; d = addDays(d, 1))
      dates.push(`${d},${Number(d.slice(-2))}`);
    const asOfs = AS_OFS.map((n) => addDays(day, n));
    const files: Record<string, unknown> = {
      "orders.csv": grid(first - 40 * DAY_MS, first + 10 * DAY_MS),
      "dates.csv": `${dates.join("\n")}\n`,
    };
    const sources: Record<string, unknown> = {
      fixed: { type: "csv", path: "orders.csv" },
      asof: { type: "csv", path: "orders.csv", freshness: { through: "as_of" } },
      declared: { type: "csv", path: "orders.csv", freshness: { through: day } },
      dates: { type: "csv", path: "dates.csv" },
    };
    const ends: number[] = [];
    for (const [i, a] of asOfs.entries()) {
      const end = await firstInstantMs(zone, addDays(a, 1));
      ends.push(end);
      files[`other${i}.csv`] = grid(0, 0, justBefore(end + HOUR_MS));
      sources[`other${i}`] = {
        type: "csv",
        path: `other${i}.csv`,
        freshness: { lag: { hours: 1 } },
      };
      for (const m of ["fixed", "asof", "declared", "dates"])
        Object.assign(files, dashboards([m, `other${i}`], a, `${m}_${i}`));
    }
    const p = await open(zone, files, sources);
    const wrong: unknown[] = [];
    try {
      const ts = { file: `${p.root}/orders.csv`, columns: TS, localDate: ld(zone), zone };
      for (const [i, a] of asOfs.entries()) {
        const declared = a < day ? a : day;
        const cuts: Record<string, OracleCut> = {
          fixed: { ...ts, date: a },
          asof: { ...ts, date: a, before: `TIMESTAMPTZ '${iso(ends[i] as number)}'` },
          declared: { ...ts, date: declared },
          dates: {
            file: `${p.root}/dates.csv`,
            columns: "{'at':'DATE','v':'INTEGER'}",
            localDate: '"at"',
            zone,
            date: declared,
          },
        };
        for (const [m, cut] of Object.entries(cuts))
          wrong.push(
            ...(await crossCheck(
              `${m} as of ${a}`,
              p,
              { compare: `compare_${m}_${i}`, range: `range_${m}_${i}` },
              a,
              cut,
            )),
          );
      }
    } finally {
      await p.executor.close();
    }
    expect(wrong).toEqual([]);
  });

  it.each(CASES)("measured cutoffs in %s around %s", async (zone, day) => {
    const first = await firstInstantMs(zone, day);
    const asOfs = AS_OFS.map((n) => addDays(day, n));
    const wrong: unknown[] = [];
    for (const off of HORIZON_OFFSETS_MIN) {
      const horizon = first + off * 60_000;
      const files: Record<string, unknown> = {
        "orders.csv": grid(
          first - 40 * DAY_MS,
          horizon + HOUR_MS - 60_000,
          justBefore(horizon + HOUR_MS),
        ),
      };
      for (const [i, a] of asOfs.entries())
        Object.assign(files, dashboards(["lagged"], a, `lagged_${i}`));
      Object.assign(files, dashboards(["raw"], "latest_data", "latest"));
      const p = await open(zone, files, {
        lagged: { type: "csv", path: "orders.csv", freshness: { lag: { hours: 1 } } },
        raw: { type: "csv", path: "orders.csv" },
      });
      try {
        const file = `${p.root}/orders.csv`;
        const max = `(SELECT max("at") FROM read_csv('${file}', header=true, columns=${TS}))`;
        const ts = { file, columns: TS, localDate: ld(zone), zone };
        for (const [i, a] of asOfs.entries())
          wrong.push(
            ...(await crossCheck(
              `lag 1h, horizon ${iso(horizon)}, as of ${a}`,
              p,
              { compare: `compare_lagged_${i}`, range: `range_lagged_${i}` },
              a,
              { ...ts, date: a, before: `${max} + INTERVAL '1 microsecond' - INTERVAL '1 hour'` },
            )),
          );
        const [latest] = await oracle.rows(
          `SELECT strftime(max(CAST(timezone('${zone}', ${max} - to_minutes(i)) AS DATE)), '%Y-%m-%d') AS d FROM range(0, 2880) r(i)`,
        );
        const a = latest?.d as string;
        wrong.push(
          ...(await crossCheck(
            `latest data, horizon ${iso(horizon + HOUR_MS)}`,
            p,
            { compare: "compare_latest", range: "range_latest", rolling: true },
            a,
            { ...ts, date: a, before: `${max} + INTERVAL '1 microsecond'` },
          )),
        );
      } finally {
        await p.executor.close();
      }
    }
    expect(wrong).toEqual([]);
  });
});
