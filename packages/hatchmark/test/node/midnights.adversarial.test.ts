import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  customRangeDashboard,
  type DashboardData,
  type KpiData,
  type LineData,
  runDashboard,
  runPeriodData,
} from "../../src/compiler/index.js";
import { formatInstant, parseInstant, startsLocalDay } from "../../src/compiler/instants.js";
import { boundInstant } from "../../src/compiler/windows.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const FULL = process.env.HM_SWEEP === "full";
vi.setConfig(FULL ? { testTimeout: 120_000, hookTimeout: 60_000 } : { testTimeout: 30_000 });

let oracle: Oracle;
beforeAll(async () => {
  oracle = await Oracle.open();
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

const MINUTE_US = 60_000_000;
const DAY_MS = 86_400_000;
const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const localDate = (zone: string, ts: string) => `CAST(timezone('${zone}', ${ts}) AS DATE)`;

/** The first instant, in UTC microseconds, whose local date in the zone is the date or later. */
async function firstInstants(zone: string, days: string[]): Promise<Map<string, bigint>> {
  const rows = await oracle.rows(
    `WITH d AS (SELECT CAST(x AS DATE) AS d, epoch_us(timezone('${zone}', CAST(x AS TIMESTAMP))) AS guess
       FROM (VALUES ${days.map((x) => `('${x}')`).join(",")}) t(x)),
     c AS (SELECT d, unnest(range(guess - ${180 * MINUTE_US}, guess + ${180 * MINUTE_US}, ${MINUTE_US})) AS us FROM d)
     SELECT strftime(d, '%Y-%m-%d') AS d, min(us) AS us FROM c
     WHERE ${localDate(zone, "make_timestamptz(us)")} >= d GROUP BY d`,
  );
  return new Map(rows.map((r) => [r.d as string, BigInt(r.us as number) * 1000n]));
}

const MIDNIGHT_ZONES: [string, number][] = [
  ["America/Havana", 2024],
  ["Atlantic/Azores", 2024],
  ["America/Santiago", 2024],
  ["America/Asuncion", 2024],
  ["Asia/Beirut", 2024],
  ["Asia/Gaza", 2024],
  ["America/Scoresbysund", 2024],
  ["America/St_Johns", 2009],
  ["Pacific/Apia", 2011],
  ["America/New_York", 2024],
  ["UTC", 2024],
  ...(FULL
    ? ([2021, 2022, 2023, 2025].flatMap((y) => [
        ["America/Havana", y],
        ["Atlantic/Azores", y],
        ["America/Santiago", y],
      ]) as [string, number][])
    : []),
];

describe("a date bound is the first instant of its local date, as DuckDB's local date says", () => {
  it.each(MIDNIGHT_ZONES)("every date and midnight instant of %s, %i", async (zone, year) => {
    const dates: string[] = [];
    for (let t = Date.UTC(year, 0, 1); t < Date.UTC(year + 1, 0, 1); t += DAY_MS) {
      dates.push(new Date(t).toISOString().slice(0, 10));
    }
    const first = await firstInstants(zone, dates);
    const wrong = dates.flatMap((date) => {
      const want = first.get(date);
      const got = boundInstant(date, zone);
      return got === want ? [] : [[date, formatInstant(got), want && formatInstant(want)]];
    });
    expect(wrong).toEqual([]);
    const near = [...first.values()].flatMap((ns) =>
      [-90, -60, -30, -1, 0, 1, 30, 60, 90].map((m) => ns / 1000n + BigInt(m * MINUTE_US)),
    );
    const rows = await oracle.rows(
      `SELECT us, strftime(${localDate(zone, "make_timestamptz(us)")}, '%Y-%m-%d') AS d
       FROM (VALUES ${near.map((us) => `(${us})`).join(",")}) t(us)`,
    );
    const starts = rows.flatMap((r) => {
      const ns = BigInt(r.us as number) * 1000n;
      return startsLocalDay(ns, zone) === (first.get(r.d as string) === ns) ? [] : [r.us];
    });
    expect(starts).toEqual([]);
  });
});

const EDGES: [string, string][] = [
  ["America/Havana", "2024-11-03"],
  ["Atlantic/Azores", "2024-10-27"],
  ["Asia/Amman", "2021-10-29"],
  ["America/Santiago", "2024-09-08"],
  ["America/New_York", "2024-11-03"],
  ["UTC", "2024-11-03"],
];
const OFFSETS = FULL
  ? Array.from({ length: 25 }, (_, i) => (i - 6) * 10)
  : [-10, 0, 10, 30, 60, 70, 720];

const orders = (zone: string, asOf: unknown, range: unknown, csv: string, extra = {}) =>
  writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Midnights",
      timezone: zone,
      sources: { orders: { type: "csv", path: "orders.csv" } },
    },
    "orders.csv": csv,
    "metrics/orders.yaml": metric({
      type: "aggregate",
      table: "orders",
      aggregate: "sum",
      column: "v",
      time: "at",
    }),
    "dashboards/d.yaml": {
      title: "D",
      period: { asOf, range, compare: "none" },
      blocks: [
        { type: "kpi", id: "orders", metric: "orders" },
        { type: "line", id: "daily", metrics: ["orders"], grain: "day" },
      ],
      ...extra,
    },
  });

describe("to-date KPIs at a zone's midnight edge count rows by local date, as UTC SQL does", () => {
  it.each(EDGES)("%s around %s", async (zone, day) => {
    const before = addDays(day, -1);
    const firsts = await firstInstants(zone, [day, `${day.slice(0, 4)}-01-01`, before]);
    const firstMidnight = firsts.get(day) as bigint;
    const wrong: unknown[] = [];
    for (const offset of OFFSETS) {
      const horizon = firstMidnight + BigInt(offset) * 60_000_000_000n;
      const data: bigint[] = [];
      for (let t = firstMidnight - 86_400_000_000_000n; t < horizon - 1000n; t += 600_000_000_000n)
        data.push(t);
      data.push(horizon - 1000n);
      const csv = `at,v\n${data.map((t) => `${formatInstant(t)},1`).join("\n")}\n`;
      const values = data.map((t) => `(make_timestamptz(${t / 1000n}))`).join(",");
      for (const asOf of [before, day]) {
        for (const range of [{ to_date: "day" }, "year_to_date"]) {
          const fixture = await orders(zone, asOf, range, csv);
          const { data: built } = await run(fixture.root, fixture.project, "d");
          const kpi = built?.blocks.find((b) => b.id === "orders") as KpiData | undefined;
          const from = range === "year_to_date" ? `${day.slice(0, 4)}-01-01` : asOf;
          const start = firsts.get(from) as bigint;
          const [sql] = await oracle.rows(
            `SELECT CASE WHEN ${horizon / 1000n} <= ${start / 1000n} THEN NULL ELSE (SELECT count(*) FROM (VALUES ${values}) r(ts)
               WHERE ${localDate(zone, "ts")} BETWEEN DATE '${from}' AND DATE '${asOf}' AND ts < make_timestamptz(${horizon / 1000n})) END AS v`,
          );
          const want = sql?.v === null || sql?.v === undefined ? null : Number(sql.v);
          const reason = want === null ? "no_data" : undefined;
          if ((kpi === undefined ? "missing" : kpi.value) !== want || kpi?.empty !== reason)
            wrong.push([offset, asOf, range, kpi?.value, kpi?.empty, want, reason]);
          const daily = built?.blocks.find((b) => b.id === "daily") as LineData | undefined;
          if (range !== "year_to_date" && want !== null) {
            const last = daily?.axis.kind === "time" ? daily.axis.buckets.at(-1) : undefined;
            const value = daily?.series[0]?.values.at(-1);
            if (last !== asOf || value !== want)
              wrong.push([offset, asOf, "daily", last, value, want]);
          }
        }
      }
    }
    expect(wrong).toEqual([]);
  });
});

it("counts a row in the first of two midnight hours east of UTC in that day's window", async () => {
  const fixture = await orders(
    "Asia/Amman",
    "latest_data",
    { to_date: "day" },
    "at,v\n2021-10-28T12:00:00Z,1\n2021-10-28T21:30:00Z,2\n",
  );
  const [row] = await oracle.rows(
    `SELECT strftime(${localDate("Asia/Amman", "TIMESTAMPTZ '2021-10-28T21:30:00Z'")}, '%Y-%m-%d') AS d`,
  );
  expect(row?.d).toBe("2021-10-29");
  const { data, diagnostics } = await run(fixture.root, fixture.project, "d");
  expect(data?.asOf).toBe("2021-10-29");
  const kpi = data?.blocks.find((b) => b.id === "orders") as KpiData | undefined;
  expect(kpi).toMatchObject({ value: 2 });
  expect(kpi?.empty).toBeUndefined();
  expect(diagnostics.map((d) => d.code)).not.toContain("HM4013");
});

const CUSTOM: [string, string][] = [
  ["America/Havana", "2025-11-02"],
  ["America/Havana", "2024-11-03"],
  ["Atlantic/Azores", "2024-10-27"],
  ["America/Santiago", "2024-09-08"],
  ["America/New_York", "2024-03-10"],
  ["UTC", "2024-11-03"],
];

describe("a custom range starting or ending on a zone's midnight edge agrees across day cubes, SQL and local dates", () => {
  it.each(CUSTOM)("%s around %s", async (zone, day) => {
    const firsts = await firstInstants(zone, [addDays(day, -2), addDays(day, 3)]);
    const from = firsts.get(addDays(day, -2)) as bigint;
    const to = firsts.get(addDays(day, 3)) as bigint;
    const rows: [bigint, number][] = [];
    for (let t = from, i = 0; t < to; t += 600_000_000_000n, i++) rows.push([t, (i % 7) + 1]);
    const csv = `at,v\n${rows.map(([t, v]) => `${formatInstant(t)},${v}`).join("\n")}\n`;
    const fixture = await orders(zone, addDays(day, 5), "all_time", csv, {
      filters: [{ type: "period", id: "p", options: ["all_time"], default: "all_time" }],
    });
    const config = fixture.project.config.spec;
    if (config === undefined) throw new Error("invalid hatchmark.yaml");
    const executor = await createDuckDbExecutor({ root: fixture.root, config, threads: 1 });
    const values = rows.map(([t, v]) => `(make_timestamptz(${t / 1000n}), ${v})`).join(",");
    const wrong: unknown[] = [];
    try {
      const base = await runDashboard(fixture.project, "d", executor);
      const periods = await runPeriodData(
        fixture.project,
        "d",
        executor,
        base.data as DashboardData,
      );
      expect(periods.diagnostics).toEqual([]);
      const custom = periods.data?.custom;
      if (custom === undefined) throw new Error("no custom range data");
      const ranges = [
        [-1, 0],
        [-1, 1],
        [0, 1],
        [0, 2],
        [1, 2],
        [-2, 0],
      ].map(([s, e]) => ({ start: addDays(day, s as number), end: addDays(day, e as number) }));
      for (const range of ranges) {
        const daily = await oracle.rows(
          `SELECT strftime(${localDate(zone, "ts")}, '%Y-%m-%d') AS d, sum(v) AS v FROM (VALUES ${values}) r(ts, v)
           WHERE ${localDate(zone, "ts")} >= DATE '${range.start}' AND ${localDate(zone, "ts")} < DATE '${range.end}'
           GROUP BY ALL ORDER BY d`,
        );
        const want = daily.reduce((s, r) => s + Number(r.v), 0);
        const bound = await runDashboard(fixture.project, "d", executor, undefined, { p: range });
        const cubes = customRangeDashboard(custom, "p", range);
        for (const [path, page] of [
          ["sql", bound.data],
          ["cubes", cubes],
        ] as const) {
          const kpi = page?.blocks.find((b) => b.id === "orders") as KpiData | undefined;
          const line = page?.blocks.find((b) => b.id === "daily") as LineData | undefined;
          const buckets = line?.axis.kind === "time" ? line.axis.buckets : [];
          const series = line?.series[0]?.values ?? [];
          const got = buckets.map((d, i) => ({ d, v: series[i] }));
          const wantDays = daily.map((r) => ({ d: r.d, v: Number(r.v) }));
          if (kpi?.value !== want || JSON.stringify(got) !== JSON.stringify(wantDays))
            wrong.push({ range, path, kpi: kpi?.value, want, got, wantDays });
        }
      }
    } finally {
      await executor.close();
    }
    expect(wrong).toEqual([]);
  });
});

it("keeps the bound text a date, so a day cube and SQL read the same local day", () => {
  expect(formatInstant(boundInstant("2024-11-03", "America/Havana"))).toBe(
    formatInstant(parseInstant("2024-11-03T04:00:00Z")),
  );
});
