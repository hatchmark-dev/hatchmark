import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DashboardData, WaterfallData } from "../../src/compiler/index.js";
import { runPeriodData } from "../../src/compiler/period-build.js";
import { customRangeDashboard } from "../../src/compiler/period-data.js";
import { runSegmentData } from "../../src/compiler/segment-build.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { checkReferences, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";
import {
  clipped,
  ended,
  type Horizon,
  horizonAt,
  localBound,
  type Range,
  wholeDay,
} from "./periods.oracle.js";

const NY = "America/New_York";

function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
const fmtLocal = new Intl.DateTimeFormat("en-CA", {
  timeZone: NY,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const localDate = (iso: string) => fmtLocal.format(new Date(iso));
const addDay = (d: string, n: number) => {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};

interface Opts {
  snapEnd: string;
  changeEnd: string;
  fx?: { at: string; mills: number };
}
function data(seed: number, o: Opts) {
  const rand = random(seed);
  const regions = ["West", "East", "Central", "North"];
  type C = { id: string; region: string; mills: number };
  const ev: { at: string; id: string; kind: string; mills: number; region: string }[] = [];
  const live = new Map<string, C>();
  let n = 0;
  for (let d = 0; d < 366; d++) {
    const date = addDay("2025-07-01", d);
    if (date > "2026-06-30") break;
    const hour = () => {
      const h = Math.floor(rand() * 24);
      const m = Math.floor(rand() * 60);
      return `${date}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00Z`;
    };
    const k = 1 + Math.floor(rand() * 3);
    for (let i = 0; i < k; i++) {
      let region = regions[Math.floor(rand() * 4)] as string;
      if (region === "North" && date < "2026-05-15") region = "West";
      const c = { id: `c${n++}`, region, mills: 0 };
      live.set(c.id, c);
      const mills = 1000 * (500 + Math.floor(rand() * 20000)) + 10 * Math.floor(rand() * 100);
      ev.push({ at: hour(), id: c.id, kind: "new", mills, region });
      c.mills += mills;
    }
    for (const c of [...live.values()]) {
      const roll = rand();
      if (roll < 0.004) {
        const mills = Math.round((c.mills * 0.2) / 10) * 10;
        ev.push({ at: hour(), id: c.id, kind: "expansion", mills, region: c.region });
        c.mills += mills;
      } else if (roll < 0.007 && c.mills > 600000) {
        ev.push({ at: hour(), id: c.id, kind: "contraction", mills: -333330, region: c.region });
        c.mills -= 333330;
      } else if (roll < 0.009) {
        ev.push({ at: hour(), id: c.id, kind: "churn", mills: -c.mills, region: c.region });
        c.mills = 0;
        live.delete(c.id);
      }
    }
  }
  if (o.fx) {
    const c = [...live.values()][0] as C;
    ev.push({ at: o.fx.at, id: c.id, kind: "fx", mills: o.fx.mills, region: c.region });
  }
  ev.sort((a, b) => (a.at < b.at ? -1 : 1));
  const bal = new Map<string, { mills: number; region: string }>();
  const snaps = ["snapshot_date,customer_id,arr,region"];
  const changes = ["changed_at,customer_id,kind,amount,churned,region"];
  let i = 0;
  for (let day = "2025-07-01"; day <= o.snapEnd || day <= o.changeEnd; day = addDay(day, 1)) {
    while (i < ev.length && localDate((ev[i] as { at: string }).at) <= day) {
      const e = ev[i++] as (typeof ev)[number];
      const b = bal.get(e.id) ?? { mills: 0, region: e.region };
      b.mills += e.mills;
      bal.set(e.id, b);
      if (localDate(e.at) <= o.changeEnd) {
        const amt = (e.mills / 1000).toFixed(3);
        const pos = e.kind === "churn" ? (-e.mills / 1000).toFixed(3) : "0";
        changes.push([e.at, e.id, e.kind, amt, pos, e.region].join(","));
      }
    }
    if (day <= o.snapEnd) {
      for (const [id, b] of bal)
        if (b.mills > 0) snaps.push([day, id, (b.mills / 1000).toFixed(3), b.region].join(","));
    }
    if (day >= "2026-06-30") break;
  }
  return { changes: `${changes.join("\n")}\n`, snapshots: `${snaps.join("\n")}\n` };
}

const usd = { type: "currency", currency: "USD" };
const usdDefault = { type: "currency" };
const step = (label: string, kind: string, format: unknown = usd) =>
  metric(
    {
      label,
      type: "aggregate",
      table: "changes",
      time: "changed_at",
      aggregate: "sum",
      column: "amount",
      filters: [{ column: "kind", op: "eq", value: kind }],
    },
    format,
  );
const snap = (label: string, over: string, aggregate = "sum", format: unknown = usd) =>
  metric(
    {
      label,
      type: "aggregate",
      table: "snapshots",
      time: "snapshot_date",
      aggregate,
      ...(aggregate === "count" ? {} : { column: "arr" }),
      over_time: over,
    },
    format,
  );
const METRICS: Record<string, unknown> = {
  arr: snap("ARR", "last"),
  arr_first: snap("ARR first", "first"),
  arr_avg: snap("ARR avg", "avg"),
  logos: snap("Customers", "last", "count", { type: "number" }),
  new_arr: step("New ARR", "new"),
  expansion_arr: step("Expansion ARR", "expansion", usdDefault),
  contraction_arr: step("Contraction ARR", "contraction"),
  churned_arr: metric(
    {
      label: "Churned ARR",
      type: "sql",
      table: "changes",
      time: "changed_at",
      sql: "-sum(churned)",
      additive: true,
      filters: [{ column: "kind", op: "eq", value: "churn" }],
    },
    usd,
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
    { type: "number", decimals: 0 },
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
};
const STEPS = ["new_arr", "expansion_arr", "contraction_arr", "churned_arr"];
const KINDS = ["new", "expansion", "contraction", "churn"];
const dash = (range: unknown, extra: Record<string, unknown> = {}) => ({
  title: "Bridge",
  period: { asOf: "2026-06-30", range, compare: "previous_period" },
  blocks: [
    { type: "waterfall", id: "bridge", metric: "arr", steps: STEPS },
    { type: "waterfall", id: "logos", metric: "logos", steps: ["new_logos", "lost_logos"] },
    { type: "kpi", id: "k_arr", metric: "arr" },
  ],
  ...extra,
});
const QUARTER = { last_complete: "quarter" };
const PICKED: Record<string, unknown> = {
  last_complete_quarter: QUARTER,
  month_to_date: "month_to_date",
  year_to_date: "year_to_date",
  all_time: "all_time",
};
const RANGES: Record<string, unknown> = {
  last_quarter: { last_complete: "quarter" },
  mtd: "month_to_date",
  ytd: "year_to_date",
  rolling: "last_90_days",
  dst: { start: "2026-03-08", end: "2026-04-05" },
  before_data: { start: "2025-06-01", end: "2025-09-01" },
  all: "all_time",
};
const DASHBOARDS: Record<string, unknown> = {
  ...Object.fromEntries(Object.entries(RANGES).map(([k, r]) => [k, dash(r)])),
  east: dash(
    { last_complete: "quarter" },
    { filters: [{ type: "select", id: "region", column: "region", default: "East" }] },
  ),
  seg: dash(
    { last_complete: "quarter" },
    { filters: [{ type: "segment", id: "seg", segments: ["east", "big"] }] },
  ),
  east_before_data: dash(RANGES.before_data, {
    filters: [{ type: "select", id: "region", column: "region", default: "East" }],
  }),
  seg_before_data: dash(RANGES.before_data, {
    filters: [{ type: "segment", id: "seg", segments: ["east", "big"] }],
  }),
  picker: dash(
    { last_complete: "quarter" },
    {
      filters: [
        {
          type: "period",
          id: "period",
          options: [{ last_complete: "quarter" }, "month_to_date", "year_to_date", "all_time"],
          default: { last_complete: "quarter" },
        },
      ],
    },
  ),
  wrong: {
    title: "W",
    period: { asOf: "2026-06-30", range: "year_to_date", compare: "none" },
    blocks: [
      { type: "waterfall", id: "first", metric: "arr_first", steps: STEPS },
      { type: "waterfall", id: "avg", metric: "arr_avg", steps: STEPS },
    ],
  },
};
const SEGMENTS = {
  east: { label: "East", filters: [{ column: "region", op: "eq", value: "East" }] },
  big: { label: "Big", filters: [{ column: "region", op: "in", values: ["East", "West"] }] },
};

type P = Awaited<ReturnType<typeof writeProject>>;
let oracle: Oracle;
const projects: Record<
  string,
  { p: P; changes: string; snaps: string; through: string; page: Horizon; own: Horizon }
> = {};
const ANCHORS = { week: "monday", quarter: "01-01", year: "01-01" };

async function make(name: string, o: Opts, dashboards = DASHBOARDS) {
  const d = data(7, o);
  const p = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "SaaS",
      timezone: NY,
      sources: {
        changes: { type: "csv", path: "data/changes.csv" },
        snapshots: { type: "csv", path: "data/snapshots.csv" },
      },
    },
    "data/changes.csv": d.changes,
    "data/snapshots.csv": d.snapshots,
    ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => [`metrics/${n}.yaml`, m])),
    ...Object.fromEntries(Object.entries(SEGMENTS).map(([n, m]) => [`segments/${n}.yaml`, m])),
    ...Object.fromEntries(Object.entries(dashboards).map(([n, m]) => [`dashboards/${n}.yaml`, m])),
  });
  const changes = path.join(p.root, "data/changes.csv");
  const snaps = path.join(p.root, "data/snapshots.csv");
  const [newest] = await oracle.rows(
    `SELECT epoch_us(max(changed_at)) + 1 AS c,
       (SELECT epoch_us(timezone('${NY}', CAST(max(snapshot_date) + 1 AS TIMESTAMP)))
        FROM read_csv('${snaps}', types={'snapshot_date':'DATE'})) AS s
     FROM read_csv('${changes}', types={'changed_at':'TIMESTAMPTZ'})`,
  );
  const [c, sn] = [BigInt(newest?.c as number), BigInt(newest?.s as number)];
  projects[name] = {
    p,
    changes,
    snaps,
    through: [o.snapEnd, o.changeEnd, "2026-06-30"].sort()[0] as string,
    page: horizonAt(c > sn ? c : sn, "2026-06-30", NY),
    own: horizonAt(c < sn ? c : sn, "2026-06-30", NY),
  };
}

const one = async (sql: string) => ((await oracle.rows(sql))[0]?.v as number | null) ?? null;
const local = (c: string) => `(${c} AT TIME ZONE '${NY}')`;

async function expected(proj: string, range: unknown, where: string) {
  const { changes, snaps, through, page, own } = projects[proj] as (typeof projects)[string];
  const all = range === "all_time";
  const explicit = typeof range === "object" && range !== null && "start" in range;
  const w = all
    ? undefined
    : clipped(ended(range as Range, page, ANCHORS).current, explicit ? wholeDay(own) : own);
  const S = `read_csv('${snaps}', types={'snapshot_date':'DATE'})`;
  const C = `read_csv('${changes}', types={'changed_at':'TIMESTAMPTZ'})`;
  const startT = w ? `TIMESTAMP '${w[0]} 00:00:00'` : "TIMESTAMP '1900-01-01 00:00:00'";
  const endT = w
    ? `TIMESTAMP '${localBound(w[1], NY).replace("T", " ")}'`
    : `TIMESTAMP '${addDay(through, 1)} 00:00:00'`;
  const last = (lo: string, hi: string, value: string) =>
    one(
      `WITH m AS (SELECT max(snapshot_date) d FROM ${S} WHERE snapshot_date >= ${lo} AND snapshot_date < ${hi})
       SELECT CASE WHEN (SELECT d FROM m) IS NULL THEN NULL ELSE CAST(${value} AS DOUBLE) END v
       FROM ${S} WHERE snapshot_date = (SELECT d FROM m)`,
    );
  const arr = `coalesce(sum(arr) FILTER (WHERE ${where}), 0)`;
  const logos = `count(*) FILTER (WHERE ${where})`;
  const before = all ? 0 : await last("DATE '1900-01-01'", startT, arr);
  const [first] =
    before === null
      ? await oracle.rows(
          `SELECT strftime(min(snapshot_date), '%Y-%m-%d') d FROM ${S}
           WHERE ${where} AND snapshot_date >= ${startT} AND snapshot_date < ${endT}`,
        )
      : [];
  const firstDay = first?.d as string | null | undefined;
  const opensAt = firstDay ? `DATE '${firstDay}'` : undefined;
  const stepsFrom = firstDay ? `TIMESTAMP '${addDay(firstDay, 1)} 00:00:00'` : startT;
  const at = (value: string) =>
    opensAt === undefined
      ? last("DATE '1900-01-01'", startT, value)
      : last(opensAt, `${opensAt} + 1`, value);
  const kinds = new Map(
    (
      await oracle.rows(
        `SELECT kind, CAST(sum(amount) AS DOUBLE) v, CAST(count(*) AS DOUBLE) n FROM ${C}
         WHERE ${where} AND ${local("changed_at")} >= ${stepsFrom} AND ${local("changed_at")} < ${endT}
         GROUP BY kind`,
      )
    ).map((r) => [r.kind as string, r]),
  );
  return {
    start: firstDay ? addDay(firstDay, 1) : w?.[0],
    opening: all ? 0 : await at(arr),
    closing: await last(startT, endT, arr),
    steps: KINDS.map((k) => (kinds.get(k)?.v as number | undefined) ?? 0),
    logos: [
      all ? 0 : await at(logos),
      (kinds.get("new")?.n as number | undefined) ?? 0,
      -((kinds.get("churn")?.n as number | undefined) ?? 0),
      await last(startT, endT, logos),
    ],
  };
}

const close = (actual: number | null | undefined, wanted: number | null | undefined) =>
  actual === wanted ||
  (actual != null &&
    wanted != null &&
    Math.abs(actual - wanted) <= 1e-9 * Math.max(1, Math.abs(wanted)));
const blockOf = (d: DashboardData | undefined, id: string) =>
  d?.blocks.find((x) => x.id === id) as WaterfallData;

async function audit(
  proj: string,
  range: unknown,
  data: DashboardData | undefined,
  diags: { code: string }[] | undefined,
  where = "TRUE",
): Promise<string[]> {
  const b = blockOf(data, "bridge");
  const lg = blockOf(data, "logos");
  const e = await expected(proj, range, where);
  const bad: string[] = [];
  if (JSON.stringify(data?.period.range) !== JSON.stringify(range))
    bad.push(`range ${JSON.stringify(data?.period.range)} != ${JSON.stringify(range)}`);
  if (e.start !== b.window?.start) bad.push(`window start ${b.window?.start} != ${e.start}`);
  if (!close(b.opening, e.opening)) bad.push("opening");
  if (!close(b.closing, e.closing)) bad.push("closing");
  b.steps.forEach((s, i) => {
    if (!close(s.value, e.steps[i])) bad.push(`step ${i}`);
  });
  const logos = [lg.opening, ...lg.steps.map((s) => s.value), lg.closing];
  if (JSON.stringify(logos) !== JSON.stringify(e.logos)) bad.push("logos");
  if (lg.unexplained !== undefined) bad.push("logos unexplained");
  const scale = Math.max(1, Math.abs(e.opening ?? 0), Math.abs(e.closing ?? 0));
  const gap =
    e.opening == null || e.closing == null
      ? 0
      : e.closing - e.opening - e.steps.reduce((a, c) => a + c, 0);
  if (Math.abs(gap) > 1e-9 * scale !== (b.unexplained !== undefined)) bad.push("unexplained");
  const warned = (diags ?? []).some((d) => d.code === "HM4092");
  if (diags && warned !== (b.unexplained !== undefined)) bad.push("HM4092");
  return bad;
}

beforeAll(async () => {
  oracle = await Oracle.open();
  await make("aligned", { snapEnd: "2026-06-30", changeEnd: "2026-06-30" });
  await make("snaplag", { snapEnd: "2026-06-25", changeEnd: "2026-06-30" });
  const quarter = { last_quarter: dash({ last_complete: "quarter" }) };
  const fx = (mills: number) => ({
    snapEnd: "2026-06-30",
    changeEnd: "2026-06-30",
    fx: { at: "2026-05-12T15:00:00Z", mills },
  });
  await make("fx_big", fx(1000), quarter);
  await make("fx_small", fx(1), quarter);
}, 120_000);
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

describe("waterfall against a SQL oracle on generated SaaS data", () => {
  it("rejects first and average snapshot balances (HM4090)", () => {
    const p = projects.aligned?.p as P;
    expect(p.diagnostics).toEqual([]);
    const found = checkReferences(p.project).filter((d) => d.file === "dashboards/wrong.yaml");
    expect(found.map((d) => [d.code, d.pointer])).toEqual([
      ["HM4090", "/blocks/0/metric"],
      ["HM4090", "/blocks/1/metric"],
    ]);
  });

  it.each(["aligned", "snaplag"])(
    "matches SQL for every range, %s",
    async (proj) => {
      const p = projects[proj]?.p as P;
      const bad: string[] = [];
      for (const name of Object.keys(RANGES)) {
        const out = await run(p.root, p.project, name);
        for (const b of await audit(proj, RANGES[name], out.data, out.diagnostics))
          bad.push(`${name}: ${b}`);
      }
      expect(bad).toEqual([]);
    },
    120_000,
  );

  it("draws a missed change as Unexplained, and not a change below the tolerance", async () => {
    for (const [proj, unexplained] of [
      ["fx_big", 1],
      ["fx_small", undefined],
    ] as const) {
      const p = projects[proj]?.p as P;
      const out = await run(p.root, p.project, "last_quarter");
      const gap = blockOf(out.data, "bridge").unexplained;
      if (unexplained === undefined) expect(gap).toBeUndefined();
      else expect(gap).toBeCloseTo(unexplained, 6);
    }
  }, 60_000);

  it("matches SQL under a select filter and every segment state", async () => {
    const p = projects.aligned?.p as P;
    const bad: string[] = [];
    for (const [name, range] of [
      ["east", QUARTER],
      ["east_before_data", RANGES.before_data],
    ] as const) {
      const east = await run(p.root, p.project, name);
      for (const b of await audit("aligned", range, east.data, east.diagnostics, "region = 'East'"))
        bad.push(`${name}: ${b}`);
    }
    const config = p.project.config.spec;
    if (config === undefined) throw new Error("no config");
    const executor = await createDuckDbExecutor({ root: p.root, config });
    try {
      for (const [name, range] of [
        ["seg", QUARTER],
        ["seg_before_data", RANGES.before_data],
      ] as const) {
        const base = (await run(p.root, p.project, name)).data as DashboardData;
        const seg = await runSegmentData(p.project, name, executor, base);
        for (const [key, state] of Object.entries(seg.data?.states ?? {})) {
          const conds: string[] = [];
          if (state.selected.includes("east")) conds.push("region = 'East'");
          if (state.selected.includes("big")) conds.push("region IN ('East','West')");
          const where = conds.join(" AND ") || "TRUE";
          for (const b of await audit("aligned", range, state.data, undefined, where))
            bad.push(`${name} ${key}: ${b}`);
        }
      }
    } finally {
      await executor.close();
    }
    expect(bad).toEqual([]);
  }, 120_000);

  it("matches SQL for period presets and custom ranges", async () => {
    const p = projects.aligned?.p as P;
    const config = p.project.config.spec;
    if (config === undefined) throw new Error("no config");
    const base = (await run(p.root, p.project, "picker")).data as DashboardData;
    const executor = await createDuckDbExecutor({ root: p.root, config });
    const bad: string[] = [];
    try {
      const periods = await runPeriodData(p.project, "picker", executor, base);
      const pd = periods.data;
      if (pd === undefined) throw new Error("no period data");
      for (const [key, d] of Object.entries(pd.presets)) {
        for (const b of await audit("aligned", PICKED[key], d as DashboardData, undefined))
          bad.push(`${key}: ${b}`);
      }
      const custom = pd.custom;
      if (custom === undefined) throw new Error("no custom range data");
      const span = custom.span;
      for (const range of [
        { start: "2026-03-08", end: "2026-03-09" },
        { start: "2026-02-01", end: "2026-03-15" },
        { start: "2026-06-01", end: span.end },
      ]) {
        const d = customRangeDashboard(custom, pd.filter, range);
        for (const b of await audit("aligned", range, d, undefined))
          bad.push(`${range.start}: ${b}`);
      }
    } finally {
      await executor.close();
    }
    expect(bad).toEqual([]);
  }, 180_000);
});
