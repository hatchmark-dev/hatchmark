import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  customRangeDashboard,
  type DashboardData,
  type DateSpan,
  type KpiData,
  type LineData,
  runDashboard,
  runPeriodData,
} from "../../src/compiler/index.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, writeProject } from "./fixture.js";

const FULL = process.env.HM_SWEEP === "full";
const sweep = <T>(all: T[], ci: (t: T) => boolean): T[] => (FULL ? all : all.filter(ci));
const CI_ZONES = new Set([
  "America/Havana",
  "Atlantic/Azores",
  "America/Santiago",
  "America/St_Johns",
  "Pacific/Apia",
  "UTC",
]);
const onePerZone = <T extends readonly unknown[]>() => {
  const seen = new Set<unknown>();
  return (c: T) => {
    if (!CI_ZONES.has(c[0] as string) || seen.has(c[0])) return false;
    seen.add(c[0]);
    return true;
  };
};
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
const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");

function grid(fromMs: number, toMs: number, stepMin = 10): string {
  const rows = ["at,v"];
  for (let t = fromMs; t < toMs; t += stepMin * 60_000) rows.push(`${iso(t)},1`);
  return `${rows.join("\n")}\n`;
}

const BLOCKS = [
  { type: "kpi", id: "k", metric: "orders" },
  { type: "line", id: "day", metrics: ["orders"], grain: "day" },
  { type: "line", id: "week", metrics: ["orders"], grain: "week" },
  { type: "line", id: "month", metrics: ["orders"], grain: "month" },
];

async function makeProject(
  zone: string,
  csv: string,
  dashboards: Record<string, unknown>,
  anchors?: unknown,
  extraFiles: Record<string, unknown> = {},
  extraSources: Record<string, unknown> = {},
) {
  const fx = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Attack",
      timezone: zone,
      ...(anchors ? { anchors } : {}),
      sources: { orders: { type: "csv", path: "orders.csv" }, ...extraSources },
    },
    "orders.csv": csv,
    "metrics/orders.yaml": metric({
      type: "aggregate",
      table: "orders",
      aggregate: "sum",
      column: "v",
      time: "at",
    }),
    ...extraFiles,
    ...Object.fromEntries(Object.entries(dashboards).map(([n, d]) => [`dashboards/${n}.yaml`, d])),
  });
  const bad = fx.diagnostics.filter((d) => d.severity === "error");
  if (bad.length) throw new Error(JSON.stringify(bad).slice(0, 2000));
  const config = fx.project.config.spec;
  if (config === undefined)
    throw new Error(
      JSON.stringify((fx.project.config as unknown as { diagnostics: unknown }).diagnostics).slice(
        0,
        2000,
      ),
    );
  const executor = await createDuckDbExecutor({ root: fx.root, config, threads: 1 });
  return { ...fx, executor, csvPath: path.join(fx.root, "orders.csv") };
}

const ld = (zone: string) => `CAST(timezone('${zone}', "at") AS DATE)`;
const wallAt = (zone: string, wall: string) =>
  `timezone('${zone}', TIMESTAMP '${wall.replace("T", " ")}')`;

let COLS = "{'at':'TIMESTAMPTZ','v':'INTEGER'}";
let WHERE = "TRUE";
let HORIZON_MS: number | undefined;
let CUT_AT_HORIZON = false;
const endCut = (zone: string, wall: string, current: boolean) =>
  current && HORIZON_MS !== undefined
    ? `make_timestamptz(${HORIZON_MS * 1000})`
    : wallAt(zone, wall);
async function oracleSum(
  file: string,
  zone: string,
  span: DateSpan,
  current = false,
): Promise<number | null> {
  const conds = [WHERE, `${ld(zone)} >= DATE '${span.start}'`, `${ld(zone)} < DATE '${span.end}'`];
  if (span.startAt) conds.push(`"at" >= ${wallAt(zone, span.startAt)}`);
  if (span.endAt) conds.push(`"at" < ${endCut(zone, span.endAt, current)}`);
  if (CUT_AT_HORIZON && HORIZON_MS !== undefined)
    conds.push(`"at" < make_timestamptz(${HORIZON_MS * 1000})`);
  const [row] = await oracle.rows(
    `SELECT count(*) AS n, sum(v) AS s FROM read_csv('${file}', header=true, columns=${COLS}) WHERE ${conds.join(" AND ")}`,
  );
  return Number(row?.n) === 0 ? null : Number(row?.s);
}

async function oracleBuckets(file: string, zone: string, buckets: string[], window: DateSpan) {
  const conds = [
    WHERE,
    `${ld(zone)} >= DATE '${window.start}'`,
    `${ld(zone)} < DATE '${window.end}'`,
  ];
  if (window.endAt) conds.push(`"at" < ${endCut(zone, window.endAt, true)}`);
  else if (CUT_AT_HORIZON && HORIZON_MS !== undefined)
    conds.push(`"at" < make_timestamptz(${HORIZON_MS * 1000})`);
  const rows = await oracle.rows(
    `SELECT strftime(${ld(zone)}, '%Y-%m-%d') AS d, sum(v) AS s FROM read_csv('${file}', header=true, columns=${COLS}) WHERE ${conds.join(" AND ")} GROUP BY 1`,
  );
  const out = buckets.map(() => 0);
  for (const r of rows) {
    let i = -1;
    for (let j = 0; j < buckets.length; j++) if ((buckets[j] as string) <= (r.d as string)) i = j;
    if (i >= 0) out[i] = (out[i] as number) + Number(r.s);
  }
  return out;
}

async function checkPage(
  label: string,
  page: DashboardData | undefined,
  zone: string,
  file: string,
) {
  const wrong: unknown[] = [];
  if (!page) return [{ label, missing: true }];
  for (const b of page.blocks) {
    if (b.type === "kpi") {
      const k = b as KpiData;
      if (k.current) {
        const want = await oracleSum(file, zone, k.current, true);
        if (k.value !== want)
          wrong.push({ label, block: b.id, part: "current", span: k.current, got: k.value, want });
      }
      if (k.previous) {
        const raw = await oracleSum(file, zone, k.previous);
        const want =
          raw === null && (k.previous.start !== k.previous.end || k.previous.endAt) ? 0 : raw;
        if ((k.previousValue ?? null) !== want)
          wrong.push({
            label,
            block: b.id,
            part: "previous",
            span: k.previous,
            got: k.previousValue,
            want,
          });
      }
    }
    if (b.type === "line") {
      const l = b as LineData;
      if (l.axis.kind !== "time") continue;
      const want = await oracleBuckets(file, zone, l.axis.buckets, l.axis.window);
      const got = (l.series[0]?.values ?? []).map((v) => v ?? 0);
      if (JSON.stringify(got) !== JSON.stringify(want))
        wrong.push({
          label,
          block: b.id,
          window: l.axis.window,
          buckets: l.axis.buckets.slice(-6),
          got: got.slice(-6),
          want: want.slice(-6),
          diffAt: got.findIndex((g, i) => g !== want[i]),
        });
    }
  }
  return wrong;
}

type Case = { zone: string; day: string; asOfs: number[] };
const ALL_CASES: Case[] = [
  { zone: "America/Havana", day: "2020-11-01", asOfs: [-1, 0, 1, 6, 29, 30] },
  { zone: "America/Havana", day: "2020-03-08", asOfs: [-1, 0, 1] },
  { zone: "America/Havana", day: "2025-11-02", asOfs: [-1, 0, 1, 28] },
  { zone: "Atlantic/Azores", day: "2024-10-27", asOfs: [-1, 0, 1, 4, 5] },
  { zone: "Atlantic/Azores", day: "2024-03-31", asOfs: [-1, 0, 1] },
  { zone: "America/Santiago", day: "2024-09-08", asOfs: [-1, 0, 1] },
  { zone: "America/Santiago", day: "2024-04-07", asOfs: [-1, 0, 1] },
  { zone: "America/Asuncion", day: "2023-10-01", asOfs: [-1, 0, 1, 30, 91] },
  { zone: "Asia/Beirut", day: "2024-10-27", asOfs: [-1, 0, 1] },
  { zone: "Africa/Cairo", day: "2024-04-26", asOfs: [-1, 0, 1] },
  { zone: "Asia/Amman", day: "2021-10-29", asOfs: [-1, 0, 1] },
  { zone: "Australia/Lord_Howe", day: "2024-04-07", asOfs: [-1, 0, 1] },
  { zone: "Pacific/Chatham", day: "2024-09-29", asOfs: [-1, 0, 1] },
  { zone: "America/St_Johns", day: "2006-10-29", asOfs: [-1, 0, 1, 2] },
  { zone: "America/St_Johns", day: "2006-04-02", asOfs: [-1, 0, 1] },
  { zone: "America/Goose_Bay", day: "2010-11-07", asOfs: [-1, 0, 1, 24] },
  { zone: "Pacific/Apia", day: "2011-12-30", asOfs: [-1, 0, 1, 2] },
];
const CASES = sweep(
  ALL_CASES,
  (c) =>
    `${c.zone} ${c.day}` === "America/Havana 2025-11-02" ||
    `${c.zone} ${c.day}` === "America/St_Johns 2006-10-29",
);
const RANGES: unknown[] = [
  { to_date: "day" },
  { to_date: "week" },
  "month_to_date",
  "quarter_to_date",
  "year_to_date",
  { last_complete: "day" },
  { last_complete: "week" },
  "last_complete_month",
  { last: 7, unit: "day" },
  { last: 2, unit: "week" },
];
const COMPARES: unknown[] = [
  "previous_period",
  "previous_year",
  { shift: { unit: "week", by: -1 } },
  { shift: { unit: "day", by: 1 } },
];

describe("full-day windows and comparisons around transition days match DuckDB local dates", () => {
  it.each(CASES)("$zone $day", async ({ zone, day, asOfs }) => {
    const md = day.slice(5);
    const anchors = day.endsWith("-01")
      ? { week: "sunday", quarter: md, year: md }
      : { week: "sunday" };
    const dashboards: Record<string, unknown> = {};
    for (const a of asOfs)
      RANGES.forEach((range, ri) => {
        COMPARES.forEach((compare, ci) => {
          dashboards[`d_${a < 0 ? "m" + -a : a}_${ri}_${ci}`] = {
            title: "D",
            period: { asOf: addDays(day, a), range, compare },
            blocks: BLOCKS,
          };
        });
      });
    [
      [-1, 0],
      [0, 1],
      [-1, 1],
      [-7, 0],
      [0, 7],
      [-30, 1],
    ].forEach(([s, e], i) => {
      COMPARES.forEach((compare, ci) => {
        dashboards[`c_${i}_${ci}`] = {
          title: "D",
          period: {
            asOf: addDays(day, 40),
            range: { start: addDays(day, s as number), end: addDays(day, e as number) },
            compare,
          },
          blocks: BLOCKS,
        };
      });
    });
    const from = Date.parse(`${addDays(day, -500)}T00:00:00Z`);
    const to = Date.parse(`${addDays(day, 60)}T00:00:00Z`);
    const p = await makeProject(zone, grid(from, to, 30), dashboards, anchors);
    const wrong: unknown[] = [];
    try {
      for (const name of Object.keys(dashboards)) {
        const r = await runDashboard(p.project, name, p.executor);
        const errs = r.diagnostics.filter((d) => d.severity === "error");
        if (errs.length) wrong.push({ name, errs: errs.map((e) => e.code) });
        wrong.push(...(await checkPage(name, r.data, zone, p.csvPath)));
      }
    } finally {
      await p.executor.close();
    }
    expect(wrong).toEqual([]);
  });
});

async function firstInstantMs(zone: string, day: string): Promise<number> {
  const [row] = await oracle.rows(
    `SELECT min(us) AS us FROM (SELECT unnest(range(epoch_us(TIMESTAMPTZ '${day} 00:00:00+00') - 86400000000, epoch_us(TIMESTAMPTZ '${day} 00:00:00+00') + 86400000000, 60000000)) AS us)
     WHERE CAST(timezone('${zone}', make_timestamptz(us)) AS DATE) >= DATE '${day}'`,
  );
  return Number(row?.us) / 1000;
}

async function localDateOf(zone: string, ms: number): Promise<string> {
  const us = Math.round(ms * 1000);
  const [row] = await oracle.rows(
    `SELECT strftime(max(CAST(timezone('${zone}', make_timestamptz(us)) AS DATE)), '%Y-%m-%d') AS d
     FROM (SELECT unnest(range(${us} - 2 * 86400000000, ${us}, 60000000)) AS us UNION ALL SELECT ${us})`,
  );
  return row?.d as string;
}

const H_CASES: [string, string][] = [
  ["America/Havana", "2020-11-01"],
  ["America/Havana", "2025-11-02"],
  ["America/Havana", "2025-11-03"],
  ["Atlantic/Azores", "2024-10-27"],
  ["Atlantic/Azores", "2024-10-28"],
  ["America/Santiago", "2024-09-08"],
  ["America/Santiago", "2024-04-07"],
  ["America/Asuncion", "2023-10-01"],
  ["Asia/Amman", "2021-10-29"],
  ["Asia/Beirut", "2024-10-27"],
  ["Australia/Lord_Howe", "2024-04-07"],
  ["Pacific/Chatham", "2024-04-07"],
  ["America/New_York", "2024-11-03"],
  ["America/St_Johns", "2006-10-29"],
  ["America/Goose_Bay", "2010-11-07"],
  ["America/St_Johns", "2006-04-02"],
];
const H_OFFSETS = [-5, 5, 35, 65, 95, 125, 155, 725];
const H_RANGES: unknown[] = [
  { to_date: "day" },
  { to_date: "week" },
  "month_to_date",
  "year_to_date",
  { last_complete: "day" },
  { last_complete: "week" },
  "last_complete_month",
  { last: 7, unit: "day" },
];

describe("horizons inside a transition day: windows, comparisons and as-of dates match DuckDB local dates", () => {
  it.each(sweep(H_CASES, ([zone]) => zone === "America/St_Johns"))("%s %s", async (zone, day) => {
    const first = await firstInstantMs(zone, day);
    const md = day.slice(5);
    const anchors = day.endsWith("-01")
      ? { week: "sunday", quarter: md, year: md }
      : { week: "sunday" };
    const wrong: unknown[] = [];
    for (const off of H_OFFSETS) {
      const horizon = first + off * 60_000;
      HORIZON_MS = horizon;
      const from = first - 400 * DAY_MS;
      const dashboards: Record<string, unknown> = {};
      H_RANGES.forEach((range, ri) => {
        COMPARES.forEach((compare, ci) => {
          dashboards[`h_${ri}_${ci}`] = {
            title: "D",
            period: { asOf: "latest_data", range, compare },
            blocks: BLOCKS,
          };
        });
      });
      const start = from - (from % 600_000);
      const csv = grid(start, horizon, 10);
      const p = await makeProject(zone, csv, dashboards, anchors);
      const lastRow = start + Math.floor((horizon - 1 - start) / 600_000) * 600_000;
      const asOfWant = await localDateOf(zone, lastRow);
      try {
        for (const name of Object.keys(dashboards)) {
          const r = await runDashboard(p.project, name, p.executor);
          const label = `${off}min ${name}`;
          if (r.data?.asOf !== asOfWant) wrong.push({ label, asOf: r.data?.asOf, asOfWant });
          const errs = r.diagnostics.filter((d) => d.severity === "error");
          if (errs.length) wrong.push({ label, errs: errs.map((e) => e.code) });
          wrong.push(...(await checkPage(label, r.data, zone, p.csvPath)));
        }
      } finally {
        await p.executor.close();
      }
    }
    HORIZON_MS = undefined;
    expect(wrong).toEqual([]);
  });
});

describe("custom ranges with comparisons agree across day cubes, SQL and local dates", () => {
  const C_CASES: [string, string][] = [
    ["America/Havana", "2020-11-01"],
    ["America/Havana", "2025-11-02"],
    ["Atlantic/Azores", "2024-10-27"],
    ["America/Santiago", "2024-09-08"],
    ["America/Asuncion", "2023-10-01"],
    ["Asia/Amman", "2021-10-29"],
    ["Australia/Lord_Howe", "2024-04-07"],
    ["America/St_Johns", "2006-10-29"],
    ["Pacific/Apia", "2011-12-31"],
  ];
  it.each(sweep(C_CASES, ([zone]) => zone === "America/Havana" || zone === "America/St_Johns"))(
    "%s %s",
    async (zone, day) => {
      const from = Date.parse(`${addDays(day, -400)}T00:00:00Z`);
      const to = Date.parse(`${addDays(day, 10)}T00:00:00Z`);
      const wrong: unknown[] = [];
      for (const compare of [
        "previous_period",
        "previous_year",
        { shift: { unit: "week", by: -1 } },
        { shift: { unit: "day", by: 1 } },
      ]) {
        const p = await makeProject(
          zone,
          grid(from, to, 10),
          {
            d: {
              title: "D",
              period: { asOf: addDays(day, 5), range: "all_time", compare },
              filters: [
                {
                  type: "period",
                  id: "p",
                  options: ["all_time", "month_to_date", { last: 7, unit: "day" }],
                  default: "all_time",
                },
              ],
              blocks: BLOCKS,
            },
          },
          { week: "sunday" },
        );
        try {
          const base = await runDashboard(p.project, "d", p.executor);
          const periods = await runPeriodData(
            p.project,
            "d",
            p.executor,
            base.data as DashboardData,
          );
          const custom = periods.data?.custom;
          if (!custom) throw new Error(`no custom: ${JSON.stringify(periods.diagnostics)}`);
          for (const [key, preset] of Object.entries(periods.data?.presets ?? {}))
            wrong.push(
              ...(await checkPage(
                `${JSON.stringify(compare)} preset ${key}`,
                preset,
                zone,
                p.csvPath,
              )),
            );
          const pairs = [
            [-1, 0],
            [-1, 1],
            [0, 1],
            [0, 2],
            [1, 2],
            [-7, 0],
            [-6, 1],
            [-31, 1],
          ];
          for (const [s, e] of pairs) {
            const range = { start: addDays(day, s as number), end: addDays(day, e as number) };
            const bound = await runDashboard(p.project, "d", p.executor, undefined, { p: range });
            const label = `${JSON.stringify(compare)} ${range.start}..${range.end}`;
            wrong.push(...(await checkPage(`${label} sql`, bound.data, zone, p.csvPath)));
            wrong.push(
              ...(await checkPage(
                `${label} cubes`,
                customRangeDashboard(custom, "p", range),
                zone,
                p.csvPath,
              )),
            );
            const ks = bound.data?.blocks.find((b) => b.id === "k") as KpiData | undefined;
            const kc = customRangeDashboard(custom, "p", range).blocks.find((b) => b.id === "k") as
              | KpiData
              | undefined;
            if (
              JSON.stringify([ks?.current, ks?.previous]) !==
              JSON.stringify([kc?.current, kc?.previous])
            )
              wrong.push({
                label,
                spans: { sql: [ks?.current, ks?.previous], cubes: [kc?.current, kc?.previous] },
              });
          }
        } finally {
          await p.executor.close();
        }
      }
      expect(wrong).toEqual([]);
    },
  );
});

describe("keyed cubes: select sets combined in the browser with a horizon in a transition day", () => {
  const K_CASES: [string, string, number][] = [
    ["America/Havana", "2020-11-01", 35],
    ["America/Havana", "2020-11-01", 95],
    ["America/Havana", "2025-11-02", 35],
    ["Atlantic/Azores", "2024-10-27", 35],
    ["Asia/Amman", "2021-10-29", 35],
    ["Australia/Lord_Howe", "2024-04-07", 125],
  ];
  it.each(sweep(K_CASES, onePerZone()))("%s %s +%imin", async (zone, day, off) => {
    const { readFile } = await import("node:fs/promises");
    const { readSegments } = await import("@hatchmark/render/compiler/state-patch.js");
    const { combinedState, stateKey } = await import("../../src/compiler/index.js");
    const { buildProject } = await import("./fixture.js");
    const first = await firstInstantMs(zone, day);
    const horizon = first + off * 60_000;
    HORIZON_MS = horizon;
    const start = Date.parse(`${addDays(day, -45)}T00:00:00Z`);
    const keys = ["a", "b", "c", "d", "e"];
    const rows = ["at,v,k"];
    let i = 0;
    for (let t = start; t < horizon; t += 600_000, i++)
      rows.push(`${iso(t)},${(i % 5) + 1},${keys[(i * 3) % 5]}`);
    const fx = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Keyed",
        timezone: zone,
        sources: { orders: { type: "csv", path: "orders.csv" } },
      },
      "orders.csv": `${rows.join("\n")}\n`,
      "metrics/orders.yaml": metric({
        type: "aggregate",
        table: "orders",
        aggregate: "sum",
        column: "v",
        time: "at",
      }),
      "dashboards/d.yaml": {
        title: "D",
        period: { asOf: "latest_data", range: "month_to_date", compare: "previous_period" },
        filters: [
          {
            type: "period",
            id: "p",
            options: [
              { to_date: "day" },
              "month_to_date",
              { last: 7, unit: "day" },
              { last_complete: "day" },
              { to_date: "week" },
            ],
            default: "month_to_date",
          },
          { type: "select", id: "k", column: "k", multiple: true },
        ],
        blocks: [
          { type: "kpi", id: "k1", metric: "orders" },
          { type: "line", id: "day", metrics: ["orders"], grain: "day" },
        ],
      },
    });
    const built = await buildProject(fx.root);
    expect(built.code, JSON.stringify(built.report).slice(0, 2000)).toBe(0);
    const html = await readFile(path.join(fx.root, "dist", "d", "index.html"), "utf8");
    const m = html.match(/<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s);
    const data = readSegments(
      JSON.parse(m?.[1] ?? "null"),
    ) as import("../../src/compiler/index.js").SegmentData;
    const file = path.join(fx.root, "orders.csv");
    const wrong: unknown[] = [];
    COLS = "{'at':'TIMESTAMPTZ','v':'INTEGER','k':'VARCHAR'}";
    try {
      expect(data.combine?.selects).toEqual(["k"]);
      for (const set of [
        ["a", "b"],
        ["a", "c", "e"],
        ["b", "c", "d", "e"],
      ]) {
        const options = data.selects?.find((s) => s.id === "k")?.options ?? [];
        const chosen = options.filter((o) => set.includes(o.key));
        const state = combinedState(
          data.combine as NonNullable<typeof data.combine>,
          stateKey([[]], ""),
          { k: chosen.map((o) => o.key) },
          { k: chosen.map((o) => o.value) },
        );
        if (!state) throw new Error("no combined state");
        WHERE = `k IN (${set.map((k) => `'${k}'`).join(",")})`;
        wrong.push(...(await checkPage(`${set} default`, state.data, zone, file)));
        for (const [preset, d] of Object.entries(state.periods?.presets ?? {}))
          wrong.push(...(await checkPage(`${set} ${preset}`, d, zone, file)));
        const custom = state.periods?.custom;
        if (custom) {
          for (const [s, e] of [
            [-1, 0],
            [0, 1],
            [-3, 1],
          ]) {
            const range = { start: addDays(day, s as number), end: addDays(day, e as number) };
            if (range.end > custom.span.end) continue;
            wrong.push(
              ...(await checkPage(
                `${set} custom ${range.start}..${range.end}`,
                customRangeDashboard(custom, "p", range),
                zone,
                file,
              )),
            );
          }
        }
      }
    } finally {
      COLS = "{'at':'TIMESTAMPTZ','v':'INTEGER'}";
      WHERE = "TRUE";
      HORIZON_MS = undefined;
    }
    expect(wrong).toEqual([]);
  });
});

describe("lagging sources and a ratio over sources in different zones read through the laggiest horizon", () => {
  const L_CASES: [string, string, number][] = [
    ["America/Havana", "2020-11-01", 35],
    ["America/Havana", "2020-11-01", 65],
    ["America/Havana", "2025-11-02", 35],
    ["Atlantic/Azores", "2024-10-27", 35],
    ["America/Santiago", "2024-09-08", 5],
    ["Asia/Amman", "2021-10-29", 35],
    ["Australia/Lord_Howe", "2024-04-07", 105],
  ];
  it.each(sweep(L_CASES, onePerZone()))("%s %s visits through +%imin", async (zone, day, off) => {
    const first = await firstInstantMs(zone, day);
    const visitsHorizon = first + off * 60_000;
    const ordersEnd = first + 30 * 3_600_000;
    const start = Date.parse(`${addDays(day, -40)}T00:00:00Z`);
    const orders = grid(start, ordersEnd, 10);
    const visitRows = ["at,n"];
    const instants: number[] = [];
    for (let t = start; t < visitsHorizon; t += 600_000) instants.push(t);
    const locals = await oracle.rows(
      `SELECT strftime(CAST(timezone('America/Chicago', make_timestamptz(us)) AS TIMESTAMP), '%Y-%m-%d %H:%M:%S') AS w FROM (SELECT unnest([${instants.map((t) => t * 1000).join(",")}]) AS us)`,
    );
    for (const r of locals) visitRows.push(`${r.w},2`);
    const signupRows = ["day,s"];
    for (let d = addDays(day, -40); d <= addDays(day, -1); d = addDays(d, 1))
      signupRows.push(`${d},3`);
    const fx = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Lag",
        timezone: zone,
        sources: {
          orders: { type: "csv", path: "orders.csv" },
          visits: { type: "csv", path: "visits.csv", timezone: "America/Chicago" },
          signups: { type: "csv", path: "signups.csv" },
        },
      },
      "orders.csv": orders,
      "visits.csv": `${visitRows.join("\n")}\n`,
      "signups.csv": `${signupRows.join("\n")}\n`,
      "metrics/orders.yaml": metric({
        type: "aggregate",
        table: "orders",
        aggregate: "sum",
        column: "v",
        time: "at",
      }),
      "metrics/visits.yaml": metric({
        type: "aggregate",
        table: "visits",
        aggregate: "sum",
        column: "n",
        time: "at",
      }),
      "metrics/signups.yaml": metric({
        type: "aggregate",
        table: "signups",
        aggregate: "sum",
        column: "s",
        time: "day",
      }),
      "metrics/conv.yaml": metric(
        { type: "ratio", numerator: "orders", denominator: "visits" },
        { type: "percent" },
      ),
      ...Object.fromEntries(
        [
          { to_date: "day" },
          "month_to_date",
          { last: 7, unit: "day" },
          { last_complete: "day" },
          { to_date: "week" },
        ].flatMap((range, i) =>
          ["previous_period", "previous_year"].map((compare, j) => [
            `dashboards/d${i}${j}.yaml`,
            {
              title: "D",
              period: { asOf: "latest_data", range, compare },
              blocks: ["orders", "visits", "conv", "signups"].map((m) => ({
                type: "kpi",
                id: m,
                metric: m,
              })),
            },
          ]),
        ),
      ),
    });
    const config = fx.project.config.spec;
    if (!config) throw new Error("config");
    const executor = await createDuckDbExecutor({ root: fx.root, config, threads: 1 });
    const src = {
      orders: `(SELECT "at", v FROM read_csv('${path.join(fx.root, "orders.csv")}', header=true, columns={'at':'TIMESTAMPTZ','v':'INTEGER'}))`,
      visits: `(SELECT timezone('America/Chicago', "at") AS "at", n AS v FROM read_csv('${path.join(fx.root, "visits.csv")}', header=true, columns={'at':'TIMESTAMP','n':'INTEGER'}))`,
    };
    const sum = async (table: string, span: DateSpan, cut: string | undefined) => {
      const c = [`${ld(zone)} >= DATE '${span.start}'`, `${ld(zone)} < DATE '${span.end}'`];
      if (span.startAt) c.push(`"at" >= ${wallAt(zone, span.startAt)}`);
      if (cut) c.push(`"at" < ${cut}`);
      const [row] = await oracle.rows(
        `SELECT count(*) AS n, sum(v) AS s FROM ${table} WHERE ${c.join(" AND ")}`,
      );
      return Number(row?.n) === 0 ? null : Number(row?.s);
    };
    const signups = async (span: DateSpan) => {
      const [row] = await oracle.rows(
        `SELECT count(*) AS n, sum(s) AS s FROM read_csv('${path.join(fx.root, "signups.csv")}', header=true, columns={'day':'DATE','s':'INTEGER'}) WHERE day >= DATE '${span.start}' AND day < DATE '${span.end}'`,
      );
      return Number(row?.n) === 0 ? null : Number(row?.s);
    };
    const wrong: unknown[] = [];
    const seen: unknown[] = [];
    try {
      for (let i = 0; i < 5; i++)
        for (let j = 0; j < 2; j++) {
          const name = `d${i}${j}`;
          const r = await runDashboard(fx.project, name, executor);
          const page = r.data;
          for (const id of ["orders", "visits", "conv", "signups"]) {
            const k = page?.blocks.find((b) => b.id === id) as KpiData | undefined;
            if (!k) {
              wrong.push({ name, id, missing: true, diags: r.diagnostics.map((d) => d.code) });
              continue;
            }
            seen.push({
              name,
              id,
              cur: k.current,
              prev: k.previous,
              v: k.value,
              pv: k.previousValue,
            });
            for (const [part, span, got] of [
              ["current", k.current, k.value],
              ["previous", k.previous, k.previousValue],
            ] as const) {
              if (!span) continue;
              const cut = span.endAt
                ? part === "current" && id !== "signups"
                  ? undefined
                  : wallAt(zone, span.endAt)
                : undefined;
              const curCut = (h: number) =>
                span.endAt && part === "current" ? `make_timestamptz(${h * 1000})` : cut;
              let want: number | null;
              if (id === "orders")
                want = await sum(
                  src.orders,
                  span,
                  curCut(Math.min(ordersEnd, Number.POSITIVE_INFINITY)),
                );
              else if (id === "visits") want = await sum(src.visits, span, curCut(visitsHorizon));
              else if (id === "signups") want = await signups(span);
              else {
                const a = await sum(src.orders, span, curCut(visitsHorizon));
                const b = await sum(src.visits, span, curCut(visitsHorizon));
                want = a === null || b === null || b === 0 ? null : a / b;
              }
              const w =
                part === "previous" && want === null && id !== "conv" && span.start !== span.end
                  ? 0
                  : want;
              const ok =
                got === w ||
                (typeof got === "number" && typeof w === "number" && Math.abs(got - w) < 1e-9);
              if (!ok) wrong.push({ name, id, part, span, got, want: w });
            }
          }
        }
    } finally {
      await executor.close();
    }
    expect(wrong).toEqual([]);
  });
});

describe("a horizon one microsecond before or at a day's first instant, and a skipped calendar day", () => {
  const M_CASES: [string, string][] = [
    ["America/Havana", "2020-11-01"],
    ["Atlantic/Azores", "2024-10-27"],
    ["America/Santiago", "2024-09-08"],
    ["Asia/Amman", "2021-10-29"],
    ["Pacific/Apia", "2011-12-31"],
    ["America/St_Johns", "2006-10-29"],
  ];
  it.each(sweep(M_CASES, onePerZone()))("%s %s", async (zone, day) => {
    const first = await firstInstantMs(zone, day);
    const wrong: unknown[] = [];
    for (const lastUs of [
      first * 1000 - 1,
      first * 1000,
      first * 1000 + 3_600_000_000 - 1,
      first * 1000 + 3_600_000_000,
    ]) {
      const start = first - 20 * DAY_MS;
      const rows = ["at,v"];
      for (let t = start; t * 1000 < lastUs; t += 600_000) rows.push(`${iso(t)},1`);
      const sec = Math.floor(lastUs / 1_000_000);
      const frac = String(lastUs - sec * 1_000_000).padStart(6, "0");
      rows.push(`${new Date(sec * 1000).toISOString().slice(0, 19)}.${frac}Z,1`);
      const dashboards: Record<string, unknown> = {};
      [
        { to_date: "day" },
        { last_complete: "day" },
        { to_date: "week" },
        { last: 3, unit: "day" },
        "month_to_date",
      ].forEach((range, ri) => {
        ["previous_period", "previous_year"].forEach((compare, ci) => {
          dashboards[`m${ri}${ci}`] = {
            title: "D",
            period: { asOf: "latest_data", range, compare },
            blocks: BLOCKS,
          };
        });
      });
      const p = await makeProject(zone, `${rows.join("\n")}\n`, dashboards, { week: "sunday" });
      HORIZON_MS = undefined;
      const asOfWant = await localDateOf(zone, Math.floor(lastUs / 1000));
      try {
        for (const name of Object.keys(dashboards)) {
          const r = await runDashboard(p.project, name, p.executor);
          const label = `${lastUs - first * 1000}us ${name}`;
          if (r.data?.asOf !== asOfWant) wrong.push({ label, asOf: r.data?.asOf, asOfWant });
          const errs = r.diagnostics.filter((d) => d.severity === "error");
          if (errs.length) wrong.push({ label, errs: errs.map((e) => e.code) });
          const page = r.data;
          for (const b of page?.blocks ?? []) {
            if (b.type !== "kpi") continue;
            const k = b as KpiData;
            if (!k.current) continue;
            const c = [
              `${ld(zone)} >= DATE '${k.current.start}'`,
              `${ld(zone)} < DATE '${k.current.end}'`,
            ];
            const [row] = await oracle.rows(
              `SELECT count(*) AS n FROM read_csv('${p.csvPath}', header=true, columns={'at':'TIMESTAMPTZ','v':'INTEGER'}) WHERE ${c.join(" AND ")}`,
            );
            const want = Number(row?.n) === 0 ? null : Number(row?.n);
            if (k.value !== want)
              wrong.push({ label, part: "current", span: k.current, got: k.value, want });
          }
          wrong.push(
            ...(await checkPage(label, page, zone, p.csvPath)).filter(
              (w) => (w as { part?: string }).part !== "current",
            ),
          );
        }
      } finally {
        await p.executor.close();
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe("a DATE source under a timestamp operand's horizon reads the dates its span names", () => {
  const D_CASES: [string, string, number][] = [
    ["America/Havana", "2020-11-01", 35],
    ["Atlantic/Azores", "2024-10-27", 35],
    ["America/Santiago", "2024-09-08", 5],
    ["America/St_Johns", "2006-10-29", 35],
    ["America/St_Johns", "2006-10-29", 0],
    ["America/Goose_Bay", "2010-11-07", 45],
  ];
  it.each(sweep(D_CASES, onePerZone()))("%s %s orders through +%imin", async (zone, day, off) => {
    const first = await firstInstantMs(zone, day);
    const horizon = first + off * 60_000 + 1;
    const start = Date.parse(`${addDays(day, -40)}T00:00:00Z`);
    const signupRows = ["day,s"];
    for (let d = addDays(day, -40); d <= addDays(day, 1); d = addDays(d, 1))
      signupRows.push(`${d},${Number(d.slice(8)) + 100}`);
    const fx = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Dates",
        timezone: zone,
        sources: {
          orders: { type: "csv", path: "orders.csv" },
          signups: { type: "csv", path: "signups.csv" },
        },
      },
      "orders.csv": grid(start, horizon, 10),
      "signups.csv": `${signupRows.join("\n")}\n`,
      "metrics/orders.yaml": metric({
        type: "aggregate",
        table: "orders",
        aggregate: "sum",
        column: "v",
        time: "at",
      }),
      "metrics/signups.yaml": metric({
        type: "aggregate",
        table: "signups",
        aggregate: "sum",
        column: "s",
        time: "day",
      }),
      "metrics/per.yaml": metric({ type: "ratio", numerator: "signups", denominator: "orders" }),
      ...Object.fromEntries(
        [{ to_date: "day" }, "month_to_date", { last: 7, unit: "day" }].map((range, i) => [
          `dashboards/d${i}.yaml`,
          {
            title: "D",
            period: { asOf: "latest_data", range, compare: "previous_period" },
            blocks: [
              ...["orders", "signups", "per"].map((m) => ({ type: "kpi", id: m, metric: m })),
              { type: "line", id: "sl", metrics: ["signups"], grain: "day" },
            ],
          },
        ]),
      ),
    });
    const config = fx.project.config.spec;
    if (!config) throw new Error("config");
    const executor = await createDuckDbExecutor({ root: fx.root, config, threads: 1 });
    const ordersSrc = `read_csv('${path.join(fx.root, "orders.csv")}', header=true, columns={'at':'TIMESTAMPTZ','v':'INTEGER'})`;
    const signupsSrc = `read_csv('${path.join(fx.root, "signups.csv")}', header=true, columns={'day':'DATE','s':'INTEGER'})`;
    const wrong: unknown[] = [];
    const seen: unknown[] = [];
    try {
      for (let i = 0; i < 3; i++) {
        const r = await runDashboard(fx.project, `d${i}`, executor);
        const kpis = Object.fromEntries(
          ["orders", "signups", "per"].map((id) => [
            id,
            r.data?.blocks.find((b) => b.id === id) as KpiData | undefined,
          ]),
        );
        const sl = r.data?.blocks.find((b) => b.id === "sl") as LineData | undefined;
        seen.push({
          d: i,
          asOf: r.data?.asOf,
          ...Object.fromEntries(
            Object.entries(kpis).map(([k, v]) => [
              k,
              [v?.current, v?.value, v?.previous, v?.previousValue],
            ]),
          ),
          sl:
            sl?.axis.kind === "time"
              ? [sl.axis.window, sl.axis.buckets.slice(-3), sl.series[0]?.values.slice(-3)]
              : undefined,
        });
        for (const part of ["current", "previous"] as const) {
          const k = kpis.signups;
          const span = k?.[part];
          if (!span) continue;
          const [row] = await oracle.rows(
            `SELECT count(*) AS n, sum(s) AS s FROM ${signupsSrc} WHERE day >= DATE '${span.start}' AND day < DATE '${span.end}'`,
          );
          const want =
            Number(row?.n) === 0
              ? span.start === span.end
                ? null
                : part === "previous"
                  ? 0
                  : null
              : Number(row?.s);
          const got = part === "current" ? k?.value : k?.previousValue;
          if (got !== want) wrong.push({ d: i, id: "signups", part, span, got, want });
          const p = kpis.per;
          const pspan = p?.[part];
          if (pspan) {
            const [a] = await oracle.rows(
              `SELECT sum(s) AS s FROM ${signupsSrc} WHERE day >= DATE '${pspan.start}' AND day < DATE '${pspan.end}'`,
            );
            const cut = pspan.endAt
              ? part === "current"
                ? `make_timestamptz(${horizon * 1000})`
                : wallAt(zone, pspan.endAt)
              : "TIMESTAMPTZ '9999-01-01 00:00:00+00'";
            const [b] = await oracle.rows(
              `SELECT sum(v) AS s FROM ${ordersSrc} WHERE ${ld(zone)} >= DATE '${pspan.start}' AND ${ld(zone)} < DATE '${pspan.end}' AND "at" < ${cut}`,
            );
            const wantP =
              a?.s == null || b?.s == null || Number(b.s) === 0 ? null : Number(a.s) / Number(b.s);
            const gotP = part === "current" ? p?.value : p?.previousValue;
            const ok =
              gotP === wantP ||
              (typeof gotP === "number" &&
                typeof wantP === "number" &&
                Math.abs(gotP - wantP) < 1e-9);
            if (!ok) wrong.push({ d: i, id: "per", part, span: pspan, got: gotP, want: wantP });
          }
        }
      }
    } finally {
      await executor.close();
    }
    expect(wrong).toEqual([]);
  });
});

describe("a range clipped at a fixed as-of date reads the same rows as the range that ends there", () => {
  it.each([
    ["America/St_Johns", "2006-10-28"],
    ["America/Goose_Bay", "2010-11-06"],
    ["America/Havana", "2020-10-31"],
    ["America/New_York", "2024-11-02"],
  ])("%s as of %s", async (zone, asOf) => {
    const from = Date.parse(`${addDays(asOf, -30)}T00:00:00Z`);
    const to = Date.parse(`${addDays(asOf, 30)}T00:00:00Z`);
    const dash = (end: string) => ({
      title: "D",
      period: { asOf, range: { start: addDays(asOf, -5), end }, compare: "none" },
      blocks: [
        { type: "kpi", id: "k", metric: "orders" },
        { type: "line", id: "day", metrics: ["orders"], grain: "day" },
      ],
    });
    const p = await makeProject(zone, grid(from, to, 10), {
      ends: dash(addDays(asOf, 1)),
      clipped: dash(addDays(asOf, 8)),
    });
    const out: Record<string, unknown> = {};
    try {
      for (const name of ["ends", "clipped"]) {
        const r = await runDashboard(p.project, name, p.executor);
        const k = r.data?.blocks.find((b) => b.id === "k") as KpiData;
        const l = r.data?.blocks.find((b) => b.id === "day") as LineData;
        out[name] = {
          span: k.current,
          value: k.value,
          last:
            l.axis.kind === "time"
              ? [l.axis.buckets.at(-1), l.series[0]?.values.at(-1)]
              : undefined,
        };
      }
      const [row] = await oracle.rows(
        `SELECT sum(v) AS s FROM read_csv('${p.csvPath}', header=true, columns={'at':'TIMESTAMPTZ','v':'INTEGER'}) WHERE ${ld(zone)} BETWEEN DATE '${addDays(asOf, -5)}' AND DATE '${asOf}'`,
      );
      out.oracle = Number(row?.s);
    } finally {
      await p.executor.close();
    }
    expect((out.clipped as { value: unknown }).value).toBe(out.oracle);
    expect((out.ends as { value: unknown }).value).toBe(out.oracle);
  });
});

describe("a forward-shifted comparison clipped at a fixed as-of date reads the dates its span names", () => {
  it.each([
    ["America/St_Johns", "2006-10-28"],
    ["America/Goose_Bay", "2010-11-06"],
    ["America/New_York", "2024-11-02"],
  ])("%s as of %s", async (zone, asOf) => {
    const from = Date.parse(`${addDays(asOf, -30)}T00:00:00Z`);
    const to = Date.parse(`${addDays(asOf, 30)}T00:00:00Z`);
    const blocks = [{ type: "kpi", id: "k", metric: "orders" }];
    const p = await makeProject(zone, grid(from, to, 10), {
      shifted: {
        title: "D",
        period: {
          asOf,
          range: { last: 7, unit: "day" },
          compare: { shift: { unit: "day", by: 1 } },
        },
        blocks,
      },
      same: {
        title: "D",
        period: {
          asOf,
          range: { start: addDays(asOf, -5), end: addDays(asOf, 1) },
          compare: "none",
        },
        blocks,
      },
    });
    try {
      const a = (await runDashboard(p.project, "shifted", p.executor)).data?.blocks[0] as KpiData;
      const b = (await runDashboard(p.project, "same", p.executor)).data?.blocks[0] as KpiData;
      const [row] = await oracle.rows(
        `SELECT sum(v) AS s FROM read_csv('${p.csvPath}', header=true, columns={'at':'TIMESTAMPTZ','v':'INTEGER'}) WHERE ${ld(zone)} BETWEEN DATE '${addDays(asOf, -5)}' AND DATE '${asOf}'`,
      );
      expect(a.previous).toEqual(b.current);
      expect(a.previousValue).toBe(Number(row?.s));
      expect(b.value).toBe(Number(row?.s));
    } finally {
      await p.executor.close();
    }
  });
});

describe("a DATE source complete through the as-of date leaves another source's windows on that date", () => {
  it.each([
    ["America/St_Johns", "2006-10-28"],
    ["America/Goose_Bay", "2010-11-06"],
    ["America/New_York", "2024-11-02"],
  ])("%s as of %s", async (zone, asOf) => {
    const from = Date.parse(`${addDays(asOf, -30)}T00:00:00Z`);
    const to = Date.parse(`${addDays(asOf, 30)}T00:00:00Z`);
    const signups = ["day,s"];
    for (let d = addDays(asOf, -30); d <= asOf; d = addDays(d, 1)) signups.push(`${d},1`);
    const blocks = [
      { type: "kpi", id: "k", metric: "orders" },
      { type: "kpi", id: "s", metric: "signups" },
    ];
    const dash = (range: unknown, compare: unknown) => ({
      title: "D",
      period: { asOf, range, compare },
      blocks,
    });
    const p = await makeProject(
      zone,
      grid(from, to, 10),
      {
        shifted: dash({ last: 7, unit: "day" }, { shift: { unit: "day", by: 1 } }),
        ends: dash({ start: addDays(asOf, -5), end: addDays(asOf, 1) }, "none"),
        clipped: dash({ start: addDays(asOf, -5), end: addDays(asOf, 8) }, "none"),
        today: dash({ to_date: "day" }, { shift: { unit: "day", by: 1 } }),
      },
      undefined,
      {
        "signups.csv": `${signups.join("\n")}\n`,
        "metrics/signups.yaml": metric({
          type: "aggregate",
          table: "signups",
          aggregate: "sum",
          column: "s",
          time: "day",
        }),
      },
      { signups: { type: "csv", path: "signups.csv" } },
    );
    const wrong: unknown[] = [];
    try {
      for (const name of ["shifted", "ends", "clipped", "today"]) {
        const r = await runDashboard(p.project, name, p.executor);
        const k = r.data?.blocks.find((b) => b.id === "k") as KpiData;
        for (const [span, got] of [
          [k.current, k.value],
          [k.previous, k.previousValue],
        ] as const) {
          if (!span) continue;
          const want = await oracleSum(p.csvPath, zone, span);
          if (got !== want) wrong.push({ zone, name, span, got, want });
        }
      }
    } finally {
      await p.executor.close();
    }
    expect(wrong).toEqual([]);
  });
});

describe("a last complete day is whole when the horizon is inside an earlier date's fall-back return", () => {
  it.each([
    ["America/St_Johns", "2006-10-29", 90],
    ["America/Goose_Bay", "2010-11-07", 90],
    ["America/New_York", "2024-11-03", 90],
  ])("%s %s latest row +%imin, lag 1h", async (zone, day, off) => {
    const first = await firstInstantMs(zone, day);
    const latest = first + off * 60_000;
    const start = Date.parse(`${addDays(day, -10)}T00:00:00Z`);
    const fx = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "L",
        timezone: zone,
        sources: { orders: { type: "csv", path: "orders.csv", freshness: { lag: { hours: 1 } } } },
      },
      "orders.csv": grid(start, latest + 1, 5),
      "metrics/orders.yaml": metric({
        type: "aggregate",
        table: "orders",
        aggregate: "sum",
        column: "v",
        time: "at",
      }),
      "dashboards/d.yaml": {
        title: "D",
        period: { asOf: "latest_data", range: { last_complete: "day" }, compare: "none" },
        blocks: [{ type: "kpi", id: "k", metric: "orders" }],
      },
    });
    const config = fx.project.config.spec;
    if (!config) throw new Error("the project has no config");
    const executor = await createDuckDbExecutor({ root: fx.root, config, threads: 1 });
    try {
      const r = await runDashboard(fx.project, "d", executor);
      const k = r.data?.blocks[0] as KpiData;
      const whole = await oracleSum(path.join(fx.root, "orders.csv"), zone, {
        start: k.current?.start ?? "",
        end: k.current?.end ?? "",
      });
      expect(k.current?.endAt).toBeUndefined();
      expect(k.value).toBe(whole);
    } finally {
      await executor.close();
    }
  });
});

describe("a measured horizon inside a fall-back return: SQL, cubes and charts cut at the instant", () => {
  const R_CASES: [string, string, number][] = [
    ["America/St_Johns", "2006-10-29", 75],
    ["America/St_Johns", "2006-10-29", 90],
    ["America/St_Johns", "2006-10-29", 100],
    ["America/St_Johns", "2006-10-29", 125],
    ["America/Goose_Bay", "2010-11-07", 90],
    ["America/Havana", "2020-11-01", 90],
  ];
  it.each(sweep(R_CASES, ([zone, , off]) => zone === "America/St_Johns" && off === 90))(
    "%s %s latest row +%imin, lag 1h",
    async (zone, day, off) => {
      const first = await firstInstantMs(zone, day);
      const latest = first + off * 60_000;
      const through = latest - 3_600_000 + 0.001;
      const start = Date.parse(`${addDays(day, -40)}T00:00:00Z`);
      const csv = grid(start, latest + 1, 5);
      const fx = await writeProject({
        "hatchmark.yaml": {
          ...PROJECT_DEFAULTS,
          name: "Lag",
          timezone: zone,
          anchors: { week: "sunday" },
          sources: {
            orders: { type: "csv", path: "orders.csv", freshness: { lag: { hours: 1 } } },
          },
        },
        "orders.csv": csv,
        "metrics/orders.yaml": metric({
          type: "aggregate",
          table: "orders",
          aggregate: "sum",
          column: "v",
          time: "at",
        }),
        ...Object.fromEntries(
          (
            [
              [{ to_date: "day" }, "previous_period"],
              [{ last: 3, unit: "day" }, { shift: { unit: "day", by: 1 } }],
              ["month_to_date", "previous_period"],
              [{ to_date: "week" }, "previous_year"],
              [{ last_complete: "day" }, "previous_period"],
            ] as const
          ).map(([range, compare], i) => [
            `dashboards/d${i}.yaml`,
            {
              title: "D",
              period: { asOf: "latest_data", range, compare },
              filters: [{ type: "period", id: "p", options: [range, "all_time"], default: range }],
              blocks: BLOCKS,
            },
          ]),
        ),
      });
      const config = fx.project.config.spec;
      if (!config)
        throw new Error(
          JSON.stringify((fx.project.config as unknown as { diagnostics: unknown }).diagnostics),
        );
      const executor = await createDuckDbExecutor({ root: fx.root, config, threads: 1 });
      const file = path.join(fx.root, "orders.csv");
      const wrong: unknown[] = [];
      HORIZON_MS = through;
      CUT_AT_HORIZON = true;
      try {
        for (let i = 0; i < 5; i++) {
          const name = `d${i}`;
          const base = await runDashboard(fx.project, name, executor);
          wrong.push(...(await checkPage(`${off} ${name} base`, base.data, zone, file)));
          const periods = await runPeriodData(
            fx.project,
            name,
            executor,
            base.data as DashboardData,
          );
          const custom = periods.data?.custom;
          if (!custom) {
            wrong.push({ name, noCustom: periods.diagnostics.map((d) => d.code) });
            continue;
          }
          for (const [s, e] of [
            [-2, 0],
            [-2, 1],
            [-1, 1],
            [0, 1],
            [-3, -1],
          ]) {
            const range = { start: addDays(day, s as number), end: addDays(day, e as number) };
            if (range.end > custom.span.end || range.start < custom.span.start) continue;
            const bound = await runDashboard(fx.project, name, executor, undefined, { p: range });
            const cubes = customRangeDashboard(custom, "p", range);
            wrong.push(
              ...(await checkPage(
                `${off} ${name} ${range.start}..${range.end} sql`,
                bound.data,
                zone,
                file,
              )),
            );
            wrong.push(
              ...(await checkPage(
                `${off} ${name} ${range.start}..${range.end} cubes`,
                cubes,
                zone,
                file,
              )),
            );
            const a = bound.data?.blocks.find((b) => b.id === "k") as KpiData | undefined;
            const b = cubes.blocks.find((x) => x.id === "k") as KpiData | undefined;
            if (a?.value !== b?.value || a?.previousValue !== b?.previousValue)
              wrong.push({
                name,
                range,
                sql: [a?.current, a?.value, a?.previous, a?.previousValue],
                cubes: [b?.current, b?.value, b?.previous, b?.previousValue],
              });
          }
        }
      } finally {
        HORIZON_MS = undefined;
        CUT_AT_HORIZON = false;
        await executor.close();
      }
      expect(wrong).toEqual([]);
    },
  );
});
