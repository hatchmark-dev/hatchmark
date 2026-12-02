import { readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { funnelHeading } from "@hatchmark/render/funnel.js";
import { cssPaint, DEFAULT_THEME, renderDashboardBlocks } from "@hatchmark/render/index.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import {
  combinedState,
  customRangeDashboard,
  type DashboardData,
  type FunnelData,
  type SegmentData,
  stateKey,
} from "../../src/compiler/index.js";
import { runPeriodData } from "../../src/compiler/period-build.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { loadAt, metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CHANNELS = ["Paid", "Organic", "Email", "Social"];

function events(): string {
  const r = rng(369);
  const out = ["day,user_id,event,channel"];
  for (let d = 0; d < 180; d++) {
    const day = new Date(Date.UTC(2026, 0, 1 + d)).toISOString().slice(0, 10);
    const n = 10 + Math.floor(r() * 15);
    for (let s = 0; s < n; s++) {
      const user = `u${Math.floor(r() * 120)}`;
      const ch = CHANNELS[Math.floor(r() * (day < "2026-04-01" ? 4 : 3))] as string;
      out.push(`${day},${user},session,${ch}`);
      if (r() >= 0.6) continue;
      out.push(`${day},${user},view,${ch}`);
      if (r() >= 0.4) continue;
      out.push(`${day},${user},cart,${ch}`);
      if (r() >= 0.5) continue;
      out.push(`${day},${user},order,${ch}`);
      const k = 1 + Math.floor(r() * 3);
      for (let i = 0; i < k; i++) out.push(`${day},${user},item,${ch}`);
    }
  }
  return `${out.join("\n")}\n`;
}

const ev = (label: string, e: string, aggregate = "count", table = "events") =>
  metric({
    label,
    type: "aggregate",
    table,
    time: "day",
    aggregate,
    ...(aggregate === "count_distinct" ? { column: "user_id" } : {}),
    filters: [{ column: "event", op: "eq", value: e }],
  });

const METRICS: Record<string, unknown> = {
  sessions: ev("Sessions", "session"),
  carts: ev("Carts", "cart"),
  orders: ev("Orders", "order"),
  items: ev("Items", "item"),
  users: ev("Users", "session", "count_distinct"),
  viewers: ev("Viewers", "view", "count_distinct"),
  buyers: ev("Buyers", "order", "count_distinct"),
  late_orders: ev("Late orders", "order", "count", "late"),
};

const PERIOD = {
  type: "period",
  id: "period",
  options: ["last_30_days", "last_90_days", "month_to_date", "all_time"],
  default: "last_90_days",
};
const MULTI = {
  type: "select",
  id: "channel",
  column: "channel",
  label: "Channel",
  multiple: true,
};
const STEPS: Record<string, string[]> = {
  counts: ["sessions", "carts", "orders", "items"],
  distinct: ["users", "viewers", "buyers"],
  mixed: ["sessions", "users", "buyers", "orders"],
  horizon: ["sessions", "orders", "late_orders"],
  dsingle: ["users", "viewers", "buyers"],
  social: ["sessions", "carts", "orders", "items"],
};
const dash = (steps: string[], filters: unknown[]) => ({
  title: "F",
  period: { asOf: "2026-06-30", range: "last_90_days", compare: "none" },
  filters,
  blocks: [{ type: "funnel", id: "funnel", steps }],
});
const DASHBOARDS: Record<string, unknown> = {
  counts: dash(STEPS.counts as string[], [PERIOD, MULTI]),
  distinct: dash(STEPS.distinct as string[], [PERIOD, MULTI]),
  mixed: dash(STEPS.mixed as string[], [PERIOD, MULTI]),
  horizon: dash(STEPS.horizon as string[], [PERIOD]),
  dsingle: dash(STEPS.dsingle as string[], [PERIOD]),
  social: dash(STEPS.social as string[], [
    PERIOD,
    { type: "select", id: "channel", column: "channel", default: "Social" },
  ]),
};
const SQL: Record<string, string> = {
  sessions: "count(*) FILTER (WHERE event = 'session')",
  carts: "count(*) FILTER (WHERE event = 'cart')",
  orders: "count(*) FILTER (WHERE event = 'order')",
  items: "count(*) FILTER (WHERE event = 'item')",
  users: "count(DISTINCT user_id) FILTER (WHERE event = 'session')",
  viewers: "count(DISTINCT user_id) FILTER (WHERE event = 'view')",
  buyers: "count(DISTINCT user_id) FILTER (WHERE event = 'order')",
};

let root: string;
let oracle: Oracle;
let csv: string;
let lateCsv: string;
const pages = new Map<string, SegmentData>();

async function oracleOf(steps: string[], span: { start: string; end: string }, where = "TRUE") {
  const values: number[] = [];
  for (const s of steps) {
    const [file, expr] = s === "late_orders" ? [lateCsv, SQL.orders] : [csv, SQL[s] as string];
    const [row] = await oracle.rows(
      `SELECT ${expr} AS n FROM read_csv('${file}') WHERE ${where} AND day >= DATE '${span.start}' AND day < DATE '${span.end}'`,
    );
    values.push(Number(row?.n));
  }
  const div = (a: number, b: number) => (b === 0 ? null : a / b);
  return {
    values,
    shares: values.slice(1).map((v, i) => div(v, values[i] as number)),
    overall: div(values.at(-1) as number, values[0] as number),
  };
}

const funnelOf = (d: DashboardData | undefined) => {
  const found = d?.blocks.find((b) => b.id === "funnel");
  if (found === undefined) throw new Error("no funnel block");
  return found as FunnelData;
};

const near = (a: unknown, e: number | null) =>
  e === null
    ? a === null || a === undefined
    : typeof a === "number" && Math.abs(a - e) <= 1e-12 * Math.max(1, Math.abs(e));

/**
 * Every step equals SQL, or is null and named in withheld; shares next to a withheld step are
 * null, every other share equals SQL.
 */
async function expectMatches(tag: string, b: FunnelData, where = "TRUE", steps?: string[]) {
  const names = steps ?? b.steps.map((s) => s.metric);
  const window = b.window;
  if (window === undefined) throw new Error(`${tag}: no window`);
  const o = await oracleOf(names, window, where);
  const withheld = new Set(b.withheld?.metrics ?? []);
  const bad: string[] = [];
  b.steps.forEach((s, i) => {
    if (s.value === null && withheld.has(s.metric)) return;
    if (!near(s.value, o.values[i] as number)) bad.push(`v${i}=${s.value} want ${o.values[i]}`);
    if (i === 0) return;
    const before = b.steps[i - 1];
    if (before?.value === null && withheld.has(before.metric)) return;
    if (!near(s.fromPrevious, o.shares[i - 1] as number | null)) {
      bad.push(`r${i}=${s.fromPrevious} want ${o.shares[i - 1]}`);
    }
  });
  const ends = [b.steps[0], b.steps.at(-1)];
  if (
    !ends.some((s) => s?.value === null && withheld.has(s.metric)) &&
    !near(b.overall, o.overall)
  ) {
    bad.push(`overall=${b.overall} want ${o.overall}`);
  }
  expect(bad, tag).toEqual([]);
  for (const name of withheld)
    expect(b.steps.find((s) => s.metric === name)?.value, tag).toBe(null);
}

const card = (data: DashboardData) =>
  (
    renderDashboardBlocks(data).match(
      /<section class="hm-card hm-funnel-card".*?<\/section>/s,
    )?.[0] ?? ""
  )
    .replace(/<[^>]+>/g, "|")
    .replace(/\|+/g, "|");

beforeAll(async () => {
  const all = events();
  const written = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Adv",
      timezone: "UTC",
      sources: {
        events: { type: "csv", path: "data/events.csv" },
        late: { type: "csv", path: "data/late.csv" },
      },
    },
    "data/events.csv": all,
    "data/late.csv": all
      .split("\n")
      .filter((l) => l === "" || l.startsWith("day") || l < "2026-06-10")
      .join("\n"),
    ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => [`metrics/${n}.yaml`, m])),
    ...Object.fromEntries(Object.entries(DASHBOARDS).map(([n, d]) => [`dashboards/${n}.yaml`, d])),
  });
  root = written.root;
  csv = path.join(root, "data/events.csv");
  lateCsv = path.join(root, "data/late.csv");
  oracle = await Oracle.open();
  let out = "";
  const code = await cli(["build", "--json", "--cwd", root], {
    stdout: (t) => {
      out += t;
    },
    stderr: () => {},
    cwd: root,
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  expect(code, out.slice(-3000)).toBe(0);
  for (const name of Object.keys(DASHBOARDS)) {
    const html = await readFile(path.join(root, "dist", name, "index.html"), "utf8");
    const m = html.match(/<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s);
    if (m) pages.set(name, readSegments(JSON.parse(m[1] as string)));
  }
}, 120_000);
afterAll(async () => {
  oracle?.close();
  await removeProjects();
});

describe("funnel attacks against a SQL oracle", () => {
  it.each(Object.keys(DASHBOARDS))(
    "%s: every preset and custom range",
    async (name) => {
      const { project } = await loadAt(root);
      const config = project.config.spec;
      if (config === undefined) throw new Error("no config");
      const where = name === "social" ? "channel = 'Social'" : "TRUE";
      const out = await run(root, project, name);
      await expectMatches(`${name} default`, funnelOf(out.data), where);
      const executor = await createDuckDbExecutor({ root, config });
      try {
        const periods = (await runPeriodData(project, name, executor, out.data as DashboardData))
          .data;
        for (const [key, d] of Object.entries(periods?.presets ?? {})) {
          const b = funnelOf(d);
          if (b.window) await expectMatches(`${name} preset ${key}`, b, where);
        }
        const custom = periods?.custom;
        if (custom === undefined || periods === undefined) throw new Error("no custom range data");
        for (const range of [
          { start: "2026-02-10", end: "2026-04-20" },
          { start: "2026-06-01", end: custom.span.end },
        ]) {
          const data = customRangeDashboard(custom, periods.filter, range);
          const b = funnelOf(data);
          await expectMatches(`${name} custom ${range.start}`, b, where);
          const shown = card(data);
          if (b.steps.some((s) => s.value === null)) {
            expect(shown, name).not.toMatch(/No [a-z ]+ in this period/);
          }
        }
        const distinct = STEPS[name]?.filter((s) => ["users", "viewers", "buyers"].includes(s));
        const b = funnelOf(
          customRangeDashboard(custom, periods.filter, { start: "2026-02-10", end: "2026-04-20" }),
        );
        expect(b.withheld?.metrics ?? [], name).toEqual(distinct);
      } finally {
        await executor.close();
      }
    },
    120_000,
  );

  it("names the step whose source has not reached a custom range", async () => {
    const { project } = await loadAt(root);
    const config = project.config.spec;
    if (config === undefined) throw new Error("no config");
    const out = await run(root, project, "horizon");
    const executor = await createDuckDbExecutor({ root, config });
    try {
      const periods = (await runPeriodData(project, "horizon", executor, out.data as DashboardData))
        .data;
      if (periods?.custom === undefined) throw new Error("no custom range data");
      const data = customRangeDashboard(periods.custom, periods.filter, {
        start: "2026-06-12",
        end: periods.custom.span.end,
      });
      const b = funnelOf(data);
      expect(b.empty).toBe("no_data");
      expect(b.lagging).toBe("late_orders");
      expect(card(data)).toContain("|No Late orders data for this period yet|");
    } finally {
      await executor.close();
    }
  });

  it.each([
    [["Paid", "Email"]],
    [["Paid", "Organic", "Email"]],
    [["Social"]],
    [["Social", "Email"]],
  ])("sets of channels %j in the browser path", async (set) => {
    for (const name of ["counts", "distinct", "mixed"]) {
      const data = pages.get(name);
      if (data?.combine === undefined) throw new Error(`${name}: no combine data`);
      const options = data.selects?.find((s) => s.id === "channel")?.options ?? [];
      const chosen = options.filter((o) => set.includes(String(o.value)));
      const state = combinedState(
        data.combine,
        stateKey([[]], ""),
        { channel: chosen.map((o) => o.key) },
        { channel: chosen.map((o) => o.value) },
      );
      const where = `channel IN (${set.map((s) => `'${s}'`).join(",")})`;
      for (const [key, d] of Object.entries(state?.periods?.presets ?? {})) {
        const b = funnelOf(d);
        if (b.window) await expectMatches(`${name} ${set} ${key}`, b, where);
      }
      if (state === undefined) throw new Error("no state");
      const b = funnelOf(state.data);
      if (b.steps.some((s) => s.value === null)) {
        expect(card(state.data), `${name} ${set}`).not.toMatch(/No [a-z ]+ in this period/);
      }
    }
  });
});

describe("funnel on a partial last day", () => {
  it("reads through the horizon and says the last day is in progress", async () => {
    const r = rng(7);
    const rows = ["event_at,event"];
    const start = Date.parse("2026-04-01T00:00:00Z");
    const end = Date.parse("2026-06-01T10:00:00Z");
    for (let i = 0; i < 4000; i++) {
      const at = new Date(start + r() * (end - start)).toISOString().replace("T", " ").slice(0, 19);
      rows.push(`${at},session`);
      if (r() < 0.3) rows.push(`${at},order`);
    }
    const tm = (label: string, e: string) =>
      metric({
        label,
        type: "aggregate",
        table: "ts",
        time: "event_at",
        aggregate: "count",
        filters: [{ column: "event", op: "eq", value: e }],
      });
    const w = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "TS",
        timezone: "America/New_York",
        sources: { ts: { type: "csv", path: "data/ts.csv" } },
      },
      "data/ts.csv": `${rows.join("\n")}\n`,
      "metrics/s.yaml": tm("Sessions", "session"),
      "metrics/o.yaml": tm("Orders", "order"),
      "dashboards/mtd.yaml": {
        title: "T",
        period: { asOf: "latest_data", range: "month_to_date", compare: "none" },
        blocks: [{ type: "funnel", id: "funnel", steps: ["s", "o"] }],
      },
    });
    const out = await run(w.root, w.project, "mtd");
    const data = out.data as DashboardData;
    const b = funnelOf(data);
    const lo = b.window?.startAt ?? b.window?.start;
    const hi = b.window?.endAt;
    expect(hi).toBeDefined();
    const local =
      "(CAST(event_at AS TIMESTAMP) AT TIME ZONE 'UTC') AT TIME ZONE 'America/New_York'";
    const [row] = await oracle.rows(
      `SELECT count(*) FILTER (WHERE event = 'session') AS s, count(*) FILTER (WHERE event = 'order') AS o FROM read_csv('${path.join(w.root, "data/ts.csv")}') WHERE ${local} >= TIMESTAMP '${lo}' AND ${local} < TIMESTAMP '${hi}'`,
    );
    expect(b.steps.map((s) => s.value)).toEqual([Number(row?.s), Number(row?.o)]);
    const ctx = { data, theme: DEFAULT_THEME, paint: cssPaint, geographies: {} };
    expect(funnelHeading(b, ctx).subtitle).toMatch(/in progress \(through /);
  });
});
