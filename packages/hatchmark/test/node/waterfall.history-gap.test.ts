import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { DashboardData, WaterfallData } from "../../src/compiler/index.js";
import { runPeriodData } from "../../src/compiler/period-build.js";
import { customRangeDashboard } from "../../src/compiler/period-data.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const NY = "America/New_York";
type Range = { start: string; end: string };

function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
const localDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: NY,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const addDay = (d: string, n: number) => {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};
const pad = (n: number) => String(n).padStart(2, "0");

function ledger(snapFrom: string, cents: boolean) {
  const rand = random(11);
  type Event = { at: string; id: string; kind: string; amount: number; region: string };
  const events: Event[] = [];
  const live = new Map<string, { region: string; v: number }>();
  let n = 0;
  for (let d = 0; d < 365; d++) {
    const date = addDay("2025-07-01", d);
    const at = () => `${date}T${pad(Math.floor(rand() * 24))}:${pad(Math.floor(rand() * 60))}:00Z`;
    const regions =
      date < "2026-01-31" || date >= "2026-05-15" ? ["West", "East", "X"] : ["West", "East"];
    for (let k = 0; k < 2; k++) {
      const region = regions[Math.floor(rand() * regions.length)] as string;
      const id = `c${n++}`;
      const amount =
        100 * (1 + Math.floor(rand() * 50)) + (cents ? Math.round(rand() * 100) / 100 : 0);
      live.set(id, { region, v: amount });
      events.push({ at: at(), id, kind: "new", amount, region });
    }
    if (date === "2026-02-20") {
      for (const [id, c] of live) {
        if (c.region !== "X") continue;
        events.push({ at: `${date}T17:00:00Z`, id, kind: "churn", amount: -c.v, region: "X" });
        live.delete(id);
      }
    }
    for (const [id, c] of [...live]) {
      const r = rand();
      if (r < 0.01) {
        const amount = Math.round(c.v * 25) / 100;
        c.v = Math.round((c.v + amount) * 100) / 100;
        events.push({ at: at(), id, kind: "expansion", amount, region: c.region });
      } else if (r < 0.015 && c.v > 200) {
        c.v = Math.round((c.v - 50.05) * 100) / 100;
        events.push({ at: at(), id, kind: "contraction", amount: -50.05, region: c.region });
      } else if (r < 0.02) {
        events.push({ at: at(), id, kind: "churn", amount: -c.v, region: c.region });
        live.delete(id);
      }
    }
  }
  events.sort((a, b) => (a.at < b.at ? -1 : 1));
  const changes = ["changed_at,customer_id,kind,amount,region"];
  for (const e of events)
    changes.push([e.at, e.id, e.kind, e.amount.toFixed(2), e.region].join(","));
  const balances = new Map<string, { v: number; region: string }>();
  const snapshots = ["snapshot_date,customer_id,arr,region"];
  let i = 0;
  for (let day = "2025-07-01"; day <= "2026-06-30"; day = addDay(day, 1)) {
    while (i < events.length && localDay.format(new Date((events[i] as Event).at)) <= day) {
      const e = events[i++] as Event;
      const b = balances.get(e.id) ?? { v: 0, region: e.region };
      b.v = Math.round((b.v + e.amount) * 100) / 100;
      balances.set(e.id, b);
    }
    if (day < snapFrom) continue;
    for (const [id, b] of balances) {
      if (b.v > 0.001) snapshots.push([day, id, b.v.toFixed(2), b.region].join(","));
    }
  }
  return { changes: `${changes.join("\n")}\n`, snapshots: `${snapshots.join("\n")}\n` };
}

const usd = { type: "currency", currency: "USD" };
const KINDS = ["new", "expansion", "contraction", "churn"];
const STEPS = KINDS.map((k) => `${k}_arr`);
const step = (kind: string) =>
  metric(
    {
      label: kind,
      type: "aggregate",
      table: "changes",
      time: "changed_at",
      aggregate: "sum",
      column: "amount",
      filters: [{ column: "kind", op: "eq", value: kind }],
    },
    usd,
  );
const METRICS: Record<string, unknown> = {
  arr: metric(
    {
      label: "ARR",
      type: "aggregate",
      table: "snapshots",
      time: "snapshot_date",
      aggregate: "sum",
      column: "arr",
      over_time: "last",
    },
    usd,
  ),
  logos: metric(
    {
      label: "Logos",
      type: "aggregate",
      table: "snapshots",
      time: "snapshot_date",
      aggregate: "count",
      over_time: "last",
    },
    { type: "number" },
  ),
  new_logos: metric(
    {
      label: "New logos",
      type: "aggregate",
      table: "changes",
      time: "changed_at",
      aggregate: "count",
      filters: [{ column: "kind", op: "eq", value: "new" }],
    },
    { type: "number" },
  ),
  lost_logos: metric({
    label: "Lost logos",
    type: "sql",
    table: "changes",
    time: "changed_at",
    sql: "-count(*)",
    additive: true,
    filters: [{ column: "kind", op: "eq", value: "churn" }],
  }),
  ...Object.fromEntries(KINDS.map((k) => [`${k}_arr`, step(k)])),
};
const blocks = [
  { type: "waterfall", id: "bridge", metric: "arr", steps: STEPS },
  { type: "waterfall", id: "logos", metric: "logos", steps: ["new_logos", "lost_logos"] },
];
const X = [{ type: "select", id: "region", column: "region", default: "X" }];
const dash = (range: unknown, filters: unknown[] = []) => ({
  title: "Bridge",
  period: { asOf: "2026-06-30", range, compare: "none" },
  blocks,
  filters,
});
const RANGES: Record<string, Range> = {
  before_data: { start: "2025-06-01", end: "2025-09-01" },
  first_month: { start: "2025-07-01", end: "2025-08-01" },
  last_day: { start: "2025-06-01", end: "2025-07-11" },
  mid: { start: "2025-10-01", end: "2026-01-01" },
  around_gap: { start: "2026-04-01", end: "2026-06-15" },
  after_gap: { start: "2026-05-01", end: "2026-06-15" },
};
const PICKER = {
  type: "period",
  id: "period",
  options: [{ last_complete: "quarter" }, "month_to_date", "all_time"],
  default: { last_complete: "quarter" },
};
const CUSTOM: [string, string, Range[]][] = [
  [
    "picker",
    "TRUE",
    [
      { start: "2025-07-01", end: "2025-08-10" },
      { start: "2025-07-05", end: "2025-08-10" },
      { start: "2025-07-01", end: "2025-07-11" },
    ],
  ],
  [
    "x_picker",
    "region = 'X'",
    [
      { start: "2026-04-01", end: "2026-06-15" },
      { start: "2026-05-01", end: "2026-06-15" },
      { start: "2025-07-01", end: "2025-08-10" },
    ],
  ],
];

type Project = Awaited<ReturnType<typeof writeProject>>;
let oracle: Oracle;
const projects: Record<string, Project> = {};

beforeAll(async () => {
  oracle = await Oracle.open();
  for (const [name, snapFrom, cents] of [
    ["aligned", "2025-07-01", false],
    ["lagged", "2025-07-10", true],
  ] as const) {
    const data = ledger(snapFrom, cents);
    projects[name] = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "SaaS",
        timezone: NY,
        sources: {
          changes: { type: "csv", path: "data/changes.csv" },
          snapshots: { type: "csv", path: "data/snapshots.csv" },
        },
      },
      "data/changes.csv": data.changes,
      "data/snapshots.csv": data.snapshots,
      ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => [`metrics/${n}.yaml`, m])),
      ...Object.fromEntries(
        Object.entries(RANGES).flatMap(([k, r]) => [
          [`dashboards/${k}.yaml`, dash(r)],
          [`dashboards/x_${k}.yaml`, dash(r, X)],
        ]),
      ),
      "dashboards/picker.yaml": dash({ last_complete: "quarter" }, [PICKER]),
      "dashboards/x_picker.yaml": dash({ last_complete: "quarter" }, [PICKER, ...X]),
    });
  }
}, 180_000);

afterAll(async () => {
  oracle?.close();
  await removeProjects();
});

async function expected(project: Project, w: Range, where: string) {
  const S = `read_csv('${path.join(project.root, "data/snapshots.csv")}', types={'snapshot_date':'DATE'})`;
  const C = `read_csv('${path.join(project.root, "data/changes.csv")}', types={'changed_at':'TIMESTAMPTZ'})`;
  const local = `CAST(changed_at AT TIME ZONE '${NY}' AS DATE)`;
  const text = async (sql: string) => ((await oracle.rows(sql))[0]?.d as string | null) ?? null;
  const at = async (day: string, value: string) =>
    ((
      await oracle.rows(
        `SELECT CAST(${value} AS DOUBLE) v FROM ${S} WHERE snapshot_date = DATE '${day}'`,
      )
    )[0]?.v as number | null) ?? null;
  const days = (filter: string, lo: string, hi: string) =>
    `FROM ${S} WHERE ${filter} AND snapshot_date >= DATE '${lo}' AND snapshot_date < DATE '${hi}'`;
  const firstEver = await text(
    `SELECT strftime(min(snapshot_date), '%Y-%m-%d') d FROM ${S} WHERE ${where}`,
  );
  const prior = await text(
    `SELECT strftime(max(snapshot_date), '%Y-%m-%d') d ${days("TRUE", "1900-01-01", w.start)}`,
  );
  const last = await text(
    `SELECT strftime(max(snapshot_date), '%Y-%m-%d') d ${days("TRUE", w.start, w.end)}`,
  );
  const late = firstEver === null || firstEver >= w.start;
  const first = late
    ? await text(`SELECT strftime(min(snapshot_date), '%Y-%m-%d') d ${days(where, w.start, w.end)}`)
    : null;
  const start = first === null ? w.start : addDay(first, 1) < w.end ? addDay(first, 1) : first;
  const movesFrom = first === null ? w.start : addDay(first, 1);
  const open = late ? first : prior;
  const arr = `coalesce(sum(arr) FILTER (WHERE ${where}), 0)`;
  const logos = `count(*) FILTER (WHERE ${where})`;
  const rows = await oracle.rows(
    `SELECT kind, CAST(sum(amount) AS DOUBLE) v, CAST(count(*) AS DOUBLE) n FROM ${C} WHERE ${where} AND ${local} >= DATE '${movesFrom}' AND ${local} < DATE '${w.end}' GROUP BY kind`,
  );
  const kinds = new Map(rows.map((r) => [r.kind as string, r]));
  const count = (k: string) => (kinds.get(k)?.n as number | undefined) ?? 0;
  return {
    start,
    arr: [
      open === null ? null : await at(open, arr),
      ...KINDS.map((k) => (kinds.get(k)?.v as number | undefined) ?? 0),
      last === null ? null : await at(last, arr),
    ],
    logos: [
      open === null ? null : await at(open, logos),
      count("new"),
      -count("churn"),
      last === null ? null : await at(last, logos),
    ],
  };
}

const near = (a: unknown, b: unknown) =>
  a === b ||
  (typeof a === "number" &&
    typeof b === "number" &&
    Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b)));

function bridge(data: DashboardData | undefined, id: string): WaterfallData {
  const found = data?.blocks.find((b) => b.id === id);
  if (found?.type !== "waterfall") throw new Error(`no waterfall ${id}`);
  return found;
}

async function check(
  label: string,
  project: Project,
  w: Range,
  data: DashboardData | undefined,
  where: string,
) {
  const want = await expected(project, w, where);
  const arr = bridge(data, "bridge");
  const logos = bridge(data, "logos");
  const got = (b: WaterfallData) => [b.opening, ...b.steps.map((s) => s.value), b.closing];
  expect(arr.window?.start, label).toBe(want.start);
  expect(arr.unexplained, label).toBeUndefined();
  expect(logos.unexplained, label).toBeUndefined();
  for (const [b, values] of [
    [arr, want.arr],
    [logos, want.logos],
  ] as const) {
    const values2 = got(b);
    expect(
      values2.every((v, i) => near(v, values[i])),
      `${label} ${b.id}: ${JSON.stringify(values2)} vs SQL ${JSON.stringify(values)}`,
    ).toBe(true);
  }
}

it("opens late only for a group with no row before the period, on the build path", async () => {
  for (const [name, project] of Object.entries(projects)) {
    for (const [key, range] of Object.entries(RANGES)) {
      await check(
        `${name}/${key}`,
        project,
        range,
        (await run(project.root, project.project, key)).data,
        "TRUE",
      );
      const x = await run(project.root, project.project, `x_${key}`);
      await check(`${name}/x_${key}`, project, range, x.data, "region = 'X'");
    }
  }
}, 120_000);

it("opens late only for a group with no row before the period, on custom ranges", async () => {
  for (const [name, project] of Object.entries(projects)) {
    const config = project.project.config.spec;
    if (config === undefined) throw new Error("no config");
    for (const [dashboard, where, ranges] of CUSTOM) {
      const base = (await run(project.root, project.project, dashboard)).data as DashboardData;
      const executor = await createDuckDbExecutor({ root: project.root, config });
      try {
        const periods = (await runPeriodData(project.project, dashboard, executor, base)).data;
        if (periods?.custom === undefined) throw new Error("no custom range data");
        for (const range of ranges) {
          const data = customRangeDashboard(periods.custom, periods.filter, range);
          await check(
            `${name}/${dashboard} ${range.start}..${range.end}`,
            project,
            range,
            data,
            where,
          );
        }
      } finally {
        await executor.close();
      }
    }
  }
}, 120_000);
