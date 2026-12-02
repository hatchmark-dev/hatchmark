import { chartRuntimeData, chartTable } from "@hatchmark/render/describe.js";
import { formatValue } from "@hatchmark/render/format.js";
import { chartTargets, percentText } from "@hatchmark/render/target.js";
import { DEFAULT_THEME } from "@hatchmark/render/theme.js";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { BarData, DashboardData, LineData, Value } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, removeProjects, run, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 120_000 });
afterAll(removeProjects);

const DAY = 86_400_000;
const dn = (s: string) => Math.round(Date.parse(`${s.slice(0, 10)}T00:00:00Z`) / DAY);
const ds = (n: number) => new Date(n * DAY).toISOString().slice(0, 10);
const START = dn("2026-01-01");
const END = dn("2026-04-01");
const HORIZON = dn("2026-03-19");
const SHARE = (HORIZON - START) / (END - START);
const REGIONS = ["East", "West", "Central", null] as const;
const CHANNELS = ["online", "retail"];

interface Row {
  day: number;
  region: string | null;
  channel: string;
  amount: number;
}
const ROWS: Row[] = [];
for (let n = START; n < HORIZON; n++) {
  REGIONS.forEach((region, k) => {
    if (region === null && n % 6 !== 0) return;
    const i = n - START;
    ROWS.push({
      day: n,
      region,
      channel: CHANNELS[(i + k) % 2] as string,
      amount: 10 + ((i * 7 + k * 13) % 23),
    });
  });
}
const PLAN: Record<string, Record<string, number>> = {
  East: { "2026-01-01": 300, "2026-02-01": 280, "2026-03-01": 320 },
  West: { "2026-01-01": 250, "2026-02-01": 260, "2026-03-01": 270 },
  Central: { "2026-01-01": 200, "2026-02-01": 210, "2026-03-01": 230 },
};
const INLINE: Record<string, number> = { "2026-01-01": 900, "2026-02-01": 850, "2026-03-01": 950 };
const PLAN_CSV = [
  "month,region,amount",
  ...Object.entries(PLAN).flatMap(([g, m]) => Object.entries(m).map(([k, v]) => `${k},${g},${v}`)),
].join("\n");

const monthStart = (n: number) => dn(`${ds(n).slice(0, 8)}01`);
const nextMonth = (n: number) => {
  const d = new Date(monthStart(n) * DAY);
  return Math.round(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / DAY);
};
function planOver(plans: Record<string, number>[], from: number, to: number): number | null {
  let sum: number | null = null;
  for (let n = from; n < to; n++)
    for (const p of plans) {
      const v = p[ds(monthStart(n))];
      if (v !== undefined) sum = (sum ?? 0) + v / (nextMonth(n) - monthStart(n));
    }
  return sum;
}
type Scope = {
  region?: string | null | undefined;
  channel?: string | undefined;
  from: number;
  to: number;
};
const inScope = (rows: Row[], s: Scope) =>
  rows.filter(
    (r) =>
      r.day >= s.from &&
      r.day < s.to &&
      (s.region === undefined || r.region === s.region) &&
      (s.channel === undefined || r.channel === s.channel),
  );
const plansFor = (region: string | null | undefined, inline: boolean) =>
  inline
    ? [INLINE]
    : region === undefined
      ? Object.values(PLAN)
      : region === null
        ? []
        : [PLAN[region] as Record<string, number>];

interface Expected {
  label: string;
  goal: (number | null)[];
  pace: (number | null)[];
  att: (number | null)[];
}

function oracle(rows: Row[], blk: LineData | BarData, inline: boolean): Expected[] {
  const t = blk.target;
  if (!t) return [];
  const out: Expected[] = [];
  const axis = blk.axis as {
    kind: string;
    buckets?: string[];
    categories?: (string | null)[];
    column?: string;
  };
  const positions =
    axis.kind === "time"
      ? (axis.buckets ?? []).map((b, i, all) => {
          const from = Math.max(dn(b), START);
          const to = Math.min(all[i + 1] ? dn(all[i + 1] as string) : nextMonth(dn(b)), END);
          return { from, to, cat: undefined as string | null | undefined };
        })
      : (axis.categories ?? []).map((c) => ({ from: START, to: END, cat: c }));
  const one = (
    region: string | null | undefined,
    channel: string | undefined,
    label: string,
    total: boolean,
  ) => {
    const e: Expected = { label, goal: [], pace: [], att: [] };
    for (const p of positions) {
      const reg = axis.kind === "category" && axis.column === "region" ? p.cat : region;
      const ch =
        axis.kind === "category" && axis.column === "channel" ? (p.cat as string) : channel;
      const goal = planOver(plansFor(reg, inline), p.from, p.to);
      const partial = p.to > HORIZON;
      const pace =
        partial && goal !== null
          ? goal * (axis.kind === "time" ? (HORIZON - p.from) / (p.to - p.from) : SHARE)
          : null;
      const rs = inScope(rows, {
        region: reg,
        channel: total
          ? axis.kind === "category" && axis.column === "channel"
            ? ch
            : undefined
          : ch,
        from: p.from,
        to: Math.min(p.to, END),
      });
      const shown = rs.length > 0 ? rs.reduce((a, r) => a + r.amount, 0) : null;
      const against = pace ?? goal;
      e.goal.push(goal);
      e.pace.push(pace);
      e.att.push(shown === null || against === null || against <= 0 ? null : shown / against);
    }
    return e;
  };
  const split = blk.series.some((s) => s.splitValue !== undefined);
  const splitCol = split
    ? blk.series.some((s) => REGIONS.includes(s.splitValue as never))
      ? "region"
      : "channel"
    : undefined;
  for (const s of blk.series.filter((x) => x.target)) {
    out.push(
      one(
        splitCol === "region" ? (s.splitValue as string | null) : undefined,
        splitCol === "channel" ? (s.splitValue as string) : undefined,
        `series ${s.label}`,
        false,
      ),
    );
  }
  if (t.values) out.push(one(undefined, undefined, "total", true));
  if (t.window) {
    const goal = planOver(plansFor(undefined, inline), START, END) as number;
    const rs = inScope(rows, { from: START, to: END });
    const a = rs.reduce((x, r) => x + r.amount, 0) / (goal * SHARE);
    out.push({
      label: "window",
      goal: positions.map(() => goal),
      pace: positions.map(() => goal * SHARE),
      att: positions.map(() => a),
    });
  }
  return out;
}

async function build(rows: Row[], blocks: unknown[]): Promise<DashboardData> {
  const { root, project } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "scope",
      sources: {
        orders: { type: "csv", path: "data/orders.csv" },
        plan: { type: "csv", path: "data/plan.csv" },
      },
    },
    "data/orders.csv": [
      "day,region,channel,amount",
      ...rows.map((r) => [ds(r.day), r.region ?? "", r.channel, r.amount].join(",")),
    ].join("\n"),
    "data/plan.csv": PLAN_CSV,
    "metrics/revenue.yaml": metric({
      type: "aggregate",
      table: "orders",
      aggregate: "sum",
      column: "amount",
      time: "day",
      targets: [
        { id: "plan", grain: "month", table: "plan", date: "month", value: "amount" },
        { id: "inline", grain: "month", values: INLINE },
      ],
    }),
    "dashboards/d.yaml": {
      title: "D",
      period: {
        asOf: "2026-03-20",
        range: { start: "2026-01-01", end: "2026-04-01" },
        compare: "none",
      },
      blocks,
    },
  });
  const out = await run(root, project, "d");
  if (!out.data) throw new Error(JSON.stringify(out.diagnostics));
  return out.data as DashboardData;
}

interface Case {
  id: string;
  block: Record<string, unknown>;
  inline: boolean;
}
const CASES: Case[] = [];
for (const split of [false, true]) {
  const sp = (col: string) => (split ? { split: col } : {});
  const tag = split ? "split" : "plain";
  CASES.push({
    id: `line_${tag}`,
    inline: false,
    block: { type: "line", metrics: ["revenue"], grain: "month", ...sp("region"), target: "plan" },
  });
  for (const stack of [false, true, "percent"] as const) {
    const st = stack === false ? {} : { stack };
    const s = String(stack);
    CASES.push({
      id: `area_${tag}_${s}`,
      inline: false,
      block: {
        type: "area",
        metrics: ["revenue"],
        grain: "month",
        ...sp("region"),
        ...st,
        target: "plan",
      },
    });
    CASES.push({
      id: `tbar_${tag}_${s}`,
      inline: false,
      block: {
        type: "bar",
        metrics: ["revenue"],
        grain: "month",
        ...sp("region"),
        ...st,
        target: "plan",
      },
    });
    CASES.push({
      id: `cpos_${tag}_${s}`,
      inline: false,
      block: {
        type: "bar",
        metrics: ["revenue"],
        by: "region",
        ...sp("channel"),
        ...st,
        target: "plan",
      },
    });
    CASES.push({
      id: `cwin_${tag}_${s}`,
      inline: true,
      block: {
        type: "bar",
        metrics: ["revenue"],
        by: "channel",
        ...sp("region"),
        ...st,
        target: "inline",
      },
    });
    CASES.push({
      id: `cwlim_${tag}_${s}`,
      inline: true,
      block: {
        type: "bar",
        metrics: ["revenue"],
        by: "region",
        limit: 1,
        ...sp("channel"),
        ...st,
        target: "inline",
      },
    });
  }
}

const ctx = (data: DashboardData) => ({ data, theme: DEFAULT_THEME, paint: { attrs: () => "" } });
function tableGrid(html: string): string[][][] {
  return [...html.matchAll(/<table>(.*?)<\/table>/g)].map((m) =>
    [...(m[1] as string).matchAll(/<tr>(.*?)<\/tr>/g)].map((r) =>
      [...(r[1] as string).matchAll(/<t[hd][^>]*>(.*?)<\/t[hd]>/g)].map((c) => c[1] as string),
    ),
  );
}

async function sweep(name: string, rows: Row[]) {
  const data = await build(
    rows,
    CASES.map((c) => ({ id: c.id, ...c.block })),
  );
  const violations: string[] = [];
  const gaps: string[] = [];
  for (const c of CASES) {
    const blk = data.blocks.find((b) => b.id === c.id) as LineData | BarData;
    const ex = oracle(rows, blk, c.inline);
    const tg = chartTargets(blk, ctx(data));
    if (!tg) {
      violations.push(`${c.id}: no targets`);
      continue;
    }
    const fmt = (v: Value | undefined) =>
      typeof v === "number" ? formatValue(v, tg.metric, data.locale, "full") : "";
    const pc = (v: Value | undefined) => (typeof v === "number" ? percentText(v, data.locale) : "");
    const rt =
      (
        chartRuntimeData(blk, ctx(data)) as {
          targets?: { label: string; text: string[]; pace?: string[]; att?: string[] }[];
        }
      ).targets ?? [];
    const grids = tableGrid(chartTable(blk, ctx(data), "C"));
    const tGrid = grids.find((g) => (g[0] ?? []).some((h) => h.endsWith(" attained")));
    const wGrid = grids.find((g) => (g[0] ?? [])[0] === "Target");
    if (rt.length !== ex.length)
      violations.push(`${c.id}: tooltip has ${rt.length} target rows, scopes ${ex.length}`);
    ex.forEach((e, j) => {
      const row = rt[j];
      const track = e.label === "window" ? undefined : tg.tracks[j];
      e.goal.forEach((g, i) => {
        const where = `${c.id} ${e.label} [${i}]`;
        const want = { goal: fmt(g), pace: fmt(e.pace[i]), att: pc(e.att[i]) };
        const got = {
          goal: row?.text[i] ?? "",
          pace: row?.pace?.[i] ?? "",
          att: row?.att?.[i] ?? "",
        };
        for (const k of ["goal", "pace", "att"] as const) {
          if (got[k] === want[k]) continue;
          (got[k] === "" ? gaps : violations).push(
            `${where} tooltip ${k} shows '${got[k]}' want '${want[k]}'`,
          );
        }
        if (track && tGrid) {
          const head = tGrid[0] ?? [];
          const r = tGrid[i + 1] ?? [];
          const cell = (h: string) => {
            const at = head.indexOf(h);
            return at < 0 ? undefined : r[at];
          };
          const pairs: [string, string][] = [
            [track.label, want.goal],
            [`${track.label} attained`, want.att],
          ];
          if (track.pace?.some((v) => typeof v === "number"))
            pairs.push([`${track.label} pace`, want.pace]);
          for (const [h, w] of pairs) {
            const got2 = cell(h);
            const norm = got2 === "\u2014" ? "" : got2;
            if (norm !== w)
              ((norm ?? "") === "" ? gaps : violations).push(
                `${where} table '${h}' shows '${got2}' want '${w}'`,
              );
          }
        }
        if (
          track?.drawn &&
          typeof track.values[i] === "number" &&
          fmt(track.values[i]) !== want.goal
        )
          violations.push(`${where} mark at ${track.values[i]} want ${g}`);
      });
      if (e.label === "window" && wGrid) {
        const head = wGrid[0] ?? [];
        const r = wGrid[1] ?? [];
        const want: Record<string, string> = {
          Target: fmt(e.goal[0]),
          "Pace to date": fmt(e.pace[0]),
          Attained: pc(e.att[0]),
        };
        head.forEach((h, k) => {
          if (r[k] !== want[h])
            violations.push(`${c.id} window table '${h}' shows '${r[k]}' want '${want[h]}'`);
        });
      }
    });
    const plotted = blk.series.filter((s) => s.values.some((v) => v !== null));
    const drawn = tg.tracks.filter((t) => t.drawn);
    if (plotted.length === 1 && plotted[0]?.target && blk.percent !== true) {
      const own = plotted[0].target.values;
      for (const t of drawn)
        if (JSON.stringify(t.values) !== JSON.stringify(own))
          violations.push(
            c.id +
              ": the only plotted series is " +
              plotted[0].label +
              " with plan " +
              JSON.stringify(own) +
              ", but the plot draws '" +
              t.label +
              "' " +
              JSON.stringify(t.values) +
              " keyed '" +
              tg.label +
              "'",
          );
    }
  }
  console.log(
    name +
      " VIOLATIONS\n" +
      violations.join("\n") +
      "\n" +
      name +
      " GAPS (value omitted, not wrong)\n" +
      gaps.join("\n"),
  );
  return { violations, gaps };
}

describe("every goal, pace and attainment equals its own scope", () => {
  it("over every region", async () => {
    expect((await sweep("ALL", ROWS)).violations).toEqual([]);
  });
  it("with one plotted region and plan rows for the others", async () => {
    expect(
      (
        await sweep(
          "EAST",
          ROWS.filter((r) => r.region === "East"),
        )
      ).violations,
    ).toEqual([]);
  });
});
