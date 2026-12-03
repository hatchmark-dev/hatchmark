import { readFile } from "node:fs/promises";
import path from "node:path";
import type { DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { runDashboard } from "../../src/compiler/index.js";
import { customRangeDashboard, type PeriodData } from "../../src/compiler/period-data.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import type { RangeSpec } from "../../src/spec/index.js";
import { loadAt, Oracle, removeProjects, writeProject } from "./fixture.js";

const TZ = "America/New_York";
const DAY = 86_400_000;
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const ms = (d: string) => Date.parse(`${d}T00:00:00Z`);
const addDays = (d: string, n: number) => iso(ms(d) + n * DAY);
const FIRST = "2023-01-01";
const LAST = "2026-10-06";

const SHIFTS = [
  { unit: "month", by: -1 },
  { unit: "month", by: -3 },
  { unit: "month", by: -6 },
  { unit: "month", by: -12 },
  { unit: "month", by: 1 },
  { unit: "quarter", by: -1 },
  { unit: "quarter", by: -4 },
  { unit: "quarter", by: 1 },
  { unit: "week", by: -1 },
  { unit: "day", by: -1 },
] as const;
const AGGS = ["sum", "count", "avg"] as const;
const kid = (agg: string, s: { unit: string; by: number }) =>
  `${agg}_${s.unit}_${s.by < 0 ? "m" : "p"}${Math.abs(s.by)}`;

const one = (d: string) => ({ start: d, end: addDays(d, 1) });
const RANGES: { start: string; end: string }[] = [
  one("2024-02-29"),
  one("2024-02-28"),
  one("2025-02-28"),
  one("2024-03-31"),
  one("2026-01-31"),
  { start: "2025-12-31", end: "2026-01-15" },
  { start: "2026-04-30", end: "2026-06-01" },
  { start: "2026-01-31", end: "2026-03-01" },
  { start: "2026-06-30", end: "2026-07-31" },
  one("2026-07-31"),
  one("2023-01-31"),
  { start: "2023-01-31", end: "2023-03-01" },
  { start: "2026-08-31", end: "2026-10-07" },
  one("2026-09-30"),
  { start: "2025-11-30", end: "2026-02-28" },
  one("2024-11-30"),
  { start: "2023-05-31", end: "2023-06-30" },
  one("2024-08-31"),
  { start: "2026-02-01", end: "2026-03-01" },
  { start: "2026-02-22", end: "2026-03-01" },
  one("2026-10-06"),
  { start: "2026-10-05", end: "2026-10-07" },
  { start: "2026-09-30", end: "2026-10-07" },
  { start: "2024-12-31", end: "2025-12-31" },
  { start: "2023-12-31", end: "2024-03-01" },
];

let root = "";
let payload: PeriodData;
let oracle: Oracle;

beforeAll(async () => {
  const rows = ["date,amount"];
  for (let d = FIRST, i = 1; d <= LAST; d = addDays(d, 1), i++) rows.push(`${d},${i}`);
  const files: Record<string, unknown> = {
    "hatchmark.yaml": {
      version: 1,
      name: "EndAligned",
      dataDir: "data",
      metricsDir: "metrics",
      dashboardsDir: "dashboards",
      outDir: "dist",
      locale: "en-US",
      currency: "USD",
      timezone: TZ,
      anchors: { week: "sunday" },
      telemetry: false,
      sources: { daily: { type: "csv", path: "data/daily.csv", freshness: { column: "date" } } },
    },
    "data/daily.csv": `${rows.join("\n")}\n`,
    "dashboards/d.yaml": {
      title: "d",
      period: { asOf: "latest_data", range: "last_7_days", compare: "none" },
      filters: [
        {
          type: "period",
          id: "period",
          default: { last: 7, unit: "day" },
          options: [{ last: 7, unit: "day" }, { last: 30, unit: "day" }, { to_date: "month" }],
        },
      ],
      blocks: AGGS.flatMap((agg) =>
        SHIFTS.map((s) => ({
          type: "kpi",
          id: kid(agg, s),
          metric: agg,
          compare: { shift: { unit: s.unit, by: s.by } },
        })),
      ),
    },
  };
  for (const agg of AGGS)
    files[`metrics/${agg}.yaml`] = {
      label: agg,
      format: { type: "number" },
      better: "up",
      type: "aggregate",
      table: "daily",
      aggregate: agg,
      ...(agg === "count" ? {} : { column: "amount" }),
      time: "date",
    };
  root = (await writeProject(files)).root;
  let out = "";
  const code = await cli(["build", "--json", "--cwd", root], {
    stdout: (t) => {
      out += t;
    },
    stderr: (t) => {
      out += t;
    },
    cwd: root,
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  expect(code, out).toBe(0);
  const html = await readFile(path.join(root, "dist", "d", "index.html"), "utf8");
  const m = /<script type="application\/json" data-hm-periods>(.*?)<\/script>/s.exec(html);
  if (!m) throw new Error("no period data");
  payload = JSON.parse(m[1] as string);
  oracle = await Oracle.open();
  await oracle.run(
    `CREATE TABLE daily AS SELECT * FROM read_csv('${path.join(root, "data", "daily.csv")}', header = true, columns = {'date': 'DATE', 'amount': 'DOUBLE'})`,
  );
}, 180_000);

afterAll(async () => {
  oracle?.close();
  await removeProjects();
});

async function want(
  w: { start: string; end: string },
  s: { unit: string; by: number },
  agg: string,
) {
  const months = s.unit === "quarter" ? 3 * s.by : s.by;
  const days = s.unit === "week" ? 7 * s.by : s.by;
  const mv =
    s.unit === "day" || s.unit === "week"
      ? (d: string) => `(${d} + INTERVAL (${days}) DAY)::DATE`
      : (d: string) =>
          `(CASE WHEN ${d} = last_day(${d}) THEN last_day(${d} + INTERVAL (${months}) MONTH) ELSE (${d} + INTERVAL (${months}) MONTH)::DATE END)`;
  const whole =
    s.unit !== "day" && s.unit !== "week" && w.start.endsWith("-01") && w.end.endsWith("-01");
  const expr = agg === "count" ? "count(*)" : `${agg}(amount)`;
  const [row] = await oracle.rows(`
    WITH w AS (SELECT DATE '${w.start}' AS s, DATE '${w.end}' AS e,
                      least(DATE '${w.end}', DATE '${LAST}' + 1) - 1 AS last),
    p AS (
      SELECT ${whole ? `(s + INTERVAL (${months}) MONTH)::DATE` : mv("s")} AS s,
             least(${mv("last")} + 1,
                   ${whole ? `(e + INTERVAL (${months}) MONTH)::DATE` : `${mv("(e - 1)")} + 1`}) AS e
      FROM w)
    , q AS (SELECT s, greatest(s, least(e, DATE '${LAST}' + 1)) AS e FROM p)
    SELECT
      (SELECT ${expr} FROM daily, w WHERE date >= w.s AND date <= w.last) AS value,
      (SELECT CASE WHEN q.s >= q.e THEN NULL ELSE ${agg === "avg" ? "" : "coalesce("}(SELECT ${expr} FROM daily WHERE date >= q.s AND date < q.e)${agg === "avg" ? "" : ", 0)"} END FROM q) AS previous,
      (SELECT strftime(s, '%Y-%m-%d') FROM q) AS ps,
      (SELECT strftime(e, '%Y-%m-%d') FROM q) AS pe`);
  return { value: row?.value ?? null, previous: row?.previous ?? null, ps: row?.ps, pe: row?.pe };
}

async function buildPath(w: { start: string; end: string }): Promise<DashboardData> {
  const { project } = await loadAt(root);
  const config = project.config.spec;
  if (config === undefined) throw new Error("invalid hatchmark.yaml");
  const executor = await createDuckDbExecutor({ root, config });
  try {
    const run = await runDashboard(project, "d", executor, undefined, {
      period: w as unknown as RangeSpec,
    });
    if (!run.data) throw new Error(JSON.stringify(run.diagnostics));
    return run.data;
  } finally {
    await executor.close();
  }
}

type K = { previous?: { start: string; end: string }; value?: unknown; previousValue?: unknown };
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const close = (a: unknown, b: unknown) => {
  const x = num(a);
  const y = num(b);
  if (x === null || y === null) return x === y;
  return Math.abs(x - y) <= 1e-9 * Math.max(1, Math.abs(y));
};

describe("month and quarter shifts of month-end starts: build, browser and a DuckDB oracle", () => {
  it("every range and shift agrees across the three", async () => {
    const problems: string[] = [];
    let cells = 0;
    for (const w of RANGES) {
      const build = Object.fromEntries((await buildPath(w)).blocks.map((b) => [b.id, b as K]));
      let browserData: DashboardData | undefined;
      try {
        browserData = customRangeDashboard(
          payload.custom as NonNullable<PeriodData["custom"]>,
          payload.filter,
          w,
        );
      } catch (e) {
        problems.push(`${w.start}..${w.end} browser throws: ${(e as Error).message}`);
      }
      const browser = Object.fromEntries((browserData?.blocks ?? []).map((b) => [b.id, b as K]));
      for (const s of SHIFTS)
        for (const agg of AGGS) {
          cells++;
          const id = kid(agg, s);
          const o = await want(w, s, agg);
          const tag = `${w.start}..${w.end} ${id}`;
          const b = build[id];
          const r = browser[id];
          const bounds = (k: K | undefined) => `${k?.previous?.start}..${k?.previous?.end}`;
          if (bounds(b) !== `${o.ps}..${o.pe}`)
            problems.push(`${tag} build bounds ${bounds(b)} oracle ${o.ps}..${o.pe}`);
          if (!close(b?.value, o.value) || !close(b?.previousValue, o.previous))
            problems.push(
              `${tag} build ${num(b?.value)}/${num(b?.previousValue)} oracle ${o.value}/${o.previous}`,
            );
          if (browserData) {
            if (bounds(r) !== bounds(b))
              problems.push(`${tag} browser bounds ${bounds(r)} build ${bounds(b)}`);
            if (!close(r?.value, b?.value) || !close(r?.previousValue, b?.previousValue))
              problems.push(
                `${tag} browser ${num(r?.value)}/${num(r?.previousValue)} build ${num(b?.value)}/${num(b?.previousValue)}`,
              );
          }
        }
    }
    expect(cells).toBe(RANGES.length * SHIFTS.length * AGGS.length);
    expect(problems).toEqual([]);
  }, 900_000);

  it("the last_7_days preset starting on Sep 30 matches the oracle bounds", async () => {
    const { project } = await loadAt(root);
    const config = project.config.spec;
    if (config === undefined) throw new Error("invalid");
    const executor = await createDuckDbExecutor({ root, config });
    try {
      const run = await runDashboard(project, "d", executor);
      const blocks = Object.fromEntries((run.data?.blocks ?? []).map((b) => [b.id, b as K]));
      const got: Record<string, unknown> = {};
      const expected: Record<string, unknown> = {};
      for (const s of SHIFTS) {
        const b = blocks[kid("sum", s)];
        got[kid("sum", s)] = { ...b?.previous, previous: num(b?.previousValue) };
        const o = await want({ start: "2026-09-30", end: "2026-10-07" }, s, "sum");
        expected[kid("sum", s)] = { start: o.ps, end: o.pe, previous: num(o.previous) };
      }
      expect(got).toEqual(expected);
    } finally {
      await executor.close();
    }
  }, 120_000);
});
