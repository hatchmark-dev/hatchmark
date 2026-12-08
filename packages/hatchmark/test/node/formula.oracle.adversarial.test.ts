import { readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type BarData,
  crossKey,
  customRangeDashboard,
  type DashboardData,
  type KpiData,
  type LineData,
  runDashboardBindings,
  type SegmentData,
  type TableData,
  type TextData,
} from "../../src/compiler/index.js";
import { createHatchmarkServer } from "../../src/mcp/index.js";
import { createDuckDbExecutor, nodeMcpHost } from "../../src/node/index.js";
import { PROJECT_DEFAULTS, type Project } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

type Value = number | null;
type Span = { start: string; end: string; endAt?: string };

let seed = 20261208;
const rnd = () => {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
  return seed / 2 ** 32;
};
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
const REGIONS = ["West", "East", "South", ""] as const;
const CHANNELS = ["web", "store", "partner"] as const;
const instant = (day: number, hour: number) =>
  new Date(Date.UTC(2025, 6, 1) + day * 86_400_000 + hour * 3_600_000).toISOString();

const ORDERS: string[] = ["ordered_at,channel,region,amount"];
const REFUNDS: string[] = ["refunded_at,channel,region,amount"];
for (let i = 0; i < 420; i++) {
  const amount =
    rnd() < 0.06 ? "" : String(Math.round((rnd() * 300 - (rnd() < 0.1 ? 320 : 0)) * 100) / 100);
  ORDERS.push(
    `${instant(Math.floor(rnd() * 395), Math.floor(rnd() * 24))},${pick(CHANNELS)},${pick(REGIONS)},${amount}`,
  );
}
for (let i = 0; i < 160; i++) {
  const amount = rnd() < 0.05 ? "" : String(Math.round(rnd() * 90 * 100) / 100);
  REFUNDS.push(
    `${instant(Math.floor(rnd() * 395), Math.floor(rnd() * 24))},${pick(["web", "store"])},${pick(REGIONS)},${amount}`,
  );
}
ORDERS.push("2026-03-11T10:00:00Z,partner,North,");
REFUNDS.push("2026-03-12T10:00:00Z,partner,North,15");
ORDERS.push("2026-07-30T10:00:00Z,web,West,1");
REFUNDS.push("2026-07-30T11:00:00Z,web,West,1");

const sub = (a: Value, b: Value): Value => (a === null || b === null ? null : a - b);
const mul = (a: Value, b: Value): Value => (a === null || b === null ? null : a * b);
const div = (a: Value, b: Value): Value => (a === null || b === null || b === 0 ? null : a / b);

type Leaves = { revenue: Value; refunds: Value; orders_n: Value; aov: Value };
const FORMULAS: Record<string, [string, (l: Leaves) => Value]> = {
  net: ["revenue - refunds", (l) => sub(l.revenue, l.refunds)],
  net_rate: ["(revenue - refunds) / revenue", (l) => div(sub(l.revenue, l.refunds), l.revenue)],
  net_per_order: ["net / orders_n", (l) => div(sub(l.revenue, l.refunds), l.orders_n)],
  guarded: [
    "coalesce(aov, 0) * 2 - min(refunds, 50)",
    (l) => sub(mul(l.aov ?? 0, 2), l.refunds === null ? null : Math.min(l.refunds, 50)),
  ],
  scaled: [
    "-net * 0.5 + abs(refunds) + 10",
    (l) => {
      const n = sub(l.revenue, l.refunds);
      return n === null || l.refunds === null ? null : -n * 0.5 + Math.abs(l.refunds) + 10;
    },
  ],
};
const NAMES = Object.keys(FORMULAS);
const TARGET: Record<string, number> = {
  "2026-01-01": 900,
  "2026-02-01": 1100,
  "2026-03-01": 1300,
  "2026-04-01": 1500,
  "2026-05-01": 1700,
  "2026-06-01": 1900,
};

const aggregate = (table: string, time: string, extra: Record<string, unknown>) =>
  metric({ type: "aggregate", table, time, ...extra });
const files: Record<string, unknown> = {
  "hatchmark.yaml": {
    ...PROJECT_DEFAULTS,
    name: "Formulas",
    timezone: "UTC",
    sources: {
      orders: { type: "csv", path: "data/orders.csv" },
      refunds: { type: "csv", path: "data/refunds.csv" },
    },
    query: { columns: { orders: ["region", "channel"], refunds: ["region", "channel"] } },
  },
  "data/orders.csv": `${ORDERS.join("\n")}\n`,
  "data/refunds.csv": `${REFUNDS.join("\n")}\n`,
  "segments/web.yaml": { label: "Web", filters: [{ column: "channel", op: "eq", value: "web" }] },
  "metrics/revenue.yaml": aggregate("orders", "ordered_at", { aggregate: "sum", column: "amount" }),
  "metrics/refunds.yaml": aggregate("refunds", "refunded_at", {
    aggregate: "sum",
    column: "amount",
  }),
  "metrics/orders_n.yaml": aggregate("orders", "ordered_at", { aggregate: "count" }),
  "metrics/aov.yaml": aggregate("orders", "ordered_at", { aggregate: "avg", column: "amount" }),
  "metrics/median_amount.yaml": metric({
    type: "sql",
    table: "orders",
    time: "ordered_at",
    sql: "median(amount)",
    additive: false,
  }),
  "metrics/median_gap.yaml": metric({ type: "formula", expr: "median_amount - aov" }),
  ...Object.fromEntries(
    Object.entries(FORMULAS).map(([name, [expr]]) => [
      `metrics/${name}.yaml`,
      metric({
        label: name,
        type: "formula",
        expr,
        ...(name === "net" ? { targets: [{ id: "plan", grain: "month", values: TARGET }] } : {}),
      }),
    ]),
  ),
  "dashboards/main.yaml": {
    title: "Main",
    period: { asOf: "2026-07-15", range: { last_complete: "quarter" }, compare: "previous_period" },
    filters: [
      {
        type: "period",
        id: "period",
        options: [{ last_complete: "quarter" }, { last: 30, unit: "day" }, "last_12_months"],
        default: { last_complete: "quarter" },
        custom: true,
      },
      { type: "segment", id: "audience", label: "Audience", segments: ["web"] },
    ],
    blocks: [
      { type: "kpi", id: "k_net", metric: "net", target: "plan" },
      ...NAMES.slice(1).map((name) => ({ type: "kpi", id: `k_${name}`, metric: name })),
      { type: "kpi", id: "k_median_gap", metric: "median_gap", compare: "none" },
      { type: "line", id: "trend", metrics: ["net", "net_rate"], grain: "month" },
      { type: "bar", id: "by_region", metrics: ["net", "guarded"], by: "region" },
      {
        type: "table",
        id: "table",
        by: ["region", "channel"],
        metrics: NAMES,
        subtotals: true,
        limit: 5,
        other: true,
      },
      { type: "text", id: "note", markdown: "Net was {{net}}." },
    ],
  },
  "dashboards/sel.yaml": {
    title: "Select",
    period: { asOf: "2026-07-15", range: { last_complete: "quarter" }, compare: "previous_period" },
    filters: [{ type: "select", id: "region", label: "Region", column: "region", multiple: true }],
    blocks: [
      ...NAMES.map((name) => ({ type: "kpi", id: `k_${name}`, metric: name })),
      { type: "table", id: "table", by: ["channel"], metrics: NAMES },
    ],
  },
  "dashboards/cross.yaml": {
    title: "Cross",
    period: { asOf: "2026-07-15", range: "last_12_months", compare: "none" },
    blocks: [
      ...NAMES.map((name) => ({ type: "kpi", id: `k_${name}`, metric: name })),
      { type: "bar_list", id: "by_channel", metric: "revenue", by: "channel" },
      { type: "table", id: "table", by: ["region"], metrics: NAMES },
    ],
  },
};

let root = "";
let project: Project;
let oracle: Oracle;

beforeAll(async () => {
  const written = await writeProject(files);
  root = written.root;
  project = written.project;
  oracle = await Oracle.open();
  await oracle.run(
    `CREATE TABLE o AS SELECT * FROM read_csv('${path.join(root, "data/orders.csv")}', types = {'region': 'VARCHAR', 'amount': 'DOUBLE'})`,
  );
  await oracle.run(
    `CREATE TABLE r AS SELECT * FROM read_csv('${path.join(root, "data/refunds.csv")}', types = {'region': 'VARCHAR', 'amount': 'DOUBLE'})`,
  );
});
afterAll(async () => {
  oracle?.close();
  await removeProjects();
});

const lit = (v: string | null) => (v === null ? "NULL" : `'${v.replaceAll("'", "''")}'`);
const windowSql = (column: string, span: Span) =>
  [
    `${column} >= TIMESTAMP '${span.start}'`,
    `${column} < TIMESTAMP '${span.end}'`,
    ...(span.endAt ? [`${column} <= TIMESTAMP '${span.endAt.replace("Z", "")}'`] : []),
  ].join(" AND ");

async function leaves(span: Span, where = "TRUE"): Promise<Leaves> {
  const [o] = await oracle.rows(
    `SELECT coalesce(sum(amount), 0) revenue, count(*) orders_n, avg(amount) aov FROM o WHERE ${windowSql("ordered_at", span)} AND ${where}`,
  );
  const [r] = await oracle.rows(
    `SELECT coalesce(sum(amount), 0) refunds FROM r WHERE ${windowSql("refunded_at", span)} AND ${where}`,
  );
  const n = (v: unknown): Value => (v === null || v === undefined ? null : Number(v));
  return {
    revenue: n(o?.revenue),
    orders_n: n(o?.orders_n),
    aov: n(o?.aov),
    refunds: n(r?.refunds),
  };
}

const near = (a: Value | undefined, b: Value) =>
  a === b ||
  (typeof a === "number" && b !== null && Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b)));

function find<T>(data: DashboardData | undefined, id: string): T | undefined {
  return data?.blocks.find((b) => b.id === id) as T | undefined;
}

async function kpis(label: string, data: DashboardData | undefined, where: string, names = NAMES) {
  const problems: string[] = [];
  for (const name of names) {
    const block = find<KpiData>(data, `k_${name}`);
    if (block?.current === undefined) {
      problems.push(`${label} k_${name}: no block or window`);
      continue;
    }
    const want = (FORMULAS[name] as [string, (l: Leaves) => Value])[1];
    const value = want(await leaves(block.current, where));
    if (!near(block.value, value)) problems.push(`${label} k_${name} ${block.value} want ${value}`);
    if (block.previous !== undefined) {
      const previous = want(await leaves(block.previous, where));
      if (!near(block.previousValue, previous))
        problems.push(`${label} k_${name} previous ${block.previousValue} want ${previous}`);
    }
  }
  return problems;
}

async function table(label: string, data: DashboardData | undefined, where: string, id = "table") {
  const block = find<TableData>(data, id);
  const span = block?.window;
  if (block === undefined || span === undefined) return [`${label} ${id}: no block or window`];
  const problems: string[] = [];
  const cols = block.by.map((b) => b.column);
  for (const row of block.rows) {
    const keys = row.kind === "other" ? undefined : row.keys.slice(0, row.level ?? row.keys.length);
    let match: string;
    if (keys === undefined) {
      const shown = block.rows
        .filter((r) => r.kind === undefined)
        .map(
          (r) =>
            `(${cols.map((c, i) => `${c} IS NOT DISTINCT FROM ${lit(r.keys[i] as string | null)}`).join(" AND ")})`,
        );
      match = shown.length === 0 ? "TRUE" : `NOT (${shown.join(" OR ")})`;
    } else {
      match =
        keys
          .map((k, i) => `${cols[i]} IS NOT DISTINCT FROM ${lit(k as string | null)}`)
          .join(" AND ") || "TRUE";
    }
    const l = await leaves(span, `${where} AND ${match}`);
    for (const name of block.metrics) {
      const value = (FORMULAS[name] as [string, (l: Leaves) => Value])[1](l);
      if (!near(row.values[name], value))
        problems.push(
          `${label} ${id} ${JSON.stringify(row.keys)} ${row.kind ?? ""} ${name} ${row.values[name]} want ${value}`,
        );
    }
  }
  if (block.total !== undefined) {
    const l = await leaves(span, where);
    for (const name of block.metrics) {
      const value = (FORMULAS[name] as [string, (l: Leaves) => Value])[1](l);
      if (!near(block.total.values[name], value))
        problems.push(`${label} ${id} total ${name} ${block.total.values[name]} want ${value}`);
    }
  }
  return problems;
}

async function page(label: string, data: DashboardData | undefined, where: string) {
  const problems = [...(await kpis(label, data, where)), ...(await table(label, data, where))];
  const trend = find<LineData>(data, "trend");
  if (trend === undefined) problems.push(`${label} trend missing`);
  else {
    const { buckets } = trend.axis;
    for (const series of trend.series) {
      for (const [i, start] of buckets.entries()) {
        const next = buckets[i + 1] ?? trend.axis.window.end;
        const end = next < trend.axis.window.end ? next : trend.axis.window.end;
        const from = start > trend.axis.window.start ? start : trend.axis.window.start;
        const through = series.partial?.find((p) => p.index === i)?.through;
        const span: Span = { start: from, end, ...(through ? { endAt: `${through}Z` } : {}) };
        const want = (FORMULAS[series.metric] as [string, (l: Leaves) => Value])[1](
          await leaves(span, where),
        );
        if (!near(series.values[i], want))
          problems.push(
            `${label} trend ${series.metric} ${start} ${series.values[i]} want ${want}`,
          );
      }
    }
  }
  const bars = find<BarData>(data, "by_region");
  const kpi = find<KpiData>(data, "k_net");
  if (bars === undefined || bars.axis.kind !== "category" || kpi?.current === undefined)
    problems.push(`${label} by_region missing`);
  else {
    for (const series of bars.series) {
      for (const [i, key] of bars.axis.categories.entries()) {
        const want = (FORMULAS[series.metric] as [string, (l: Leaves) => Value])[1](
          await leaves(
            kpi.current,
            `${where} AND region IS NOT DISTINCT FROM ${lit(key as string | null)}`,
          ),
        );
        if (!near(series.values[i], want))
          problems.push(
            `${label} by_region ${series.metric} ${String(key)} ${series.values[i]} want ${want}`,
          );
      }
    }
  }
  return problems;
}

function embedded<T>(html: string, attr: string): T | undefined {
  const m = html.match(
    new RegExp(`<script type="application/json" ${attr}[^>]*>(.*?)</script>`, "s"),
  );
  return m ? (JSON.parse(m[1] ?? "null") as T) : undefined;
}

describe("formula metrics against an independent SQL oracle", () => {
  it("builds every block that shows a formula, with no HM4023", async () => {
    const built = await buildProject(root, ["--no-cache"]);
    const diagnostics = (built.report as { diagnostics: { code: string; severity: string }[] })
      .diagnostics;
    expect(
      diagnostics.filter((d) => d.code === "HM4023" || d.severity === "error"),
      JSON.stringify(diagnostics),
    ).toEqual([]);
    expect(built.code).toBe(0);
  });

  it("matches SQL on the static page: KPIs with comparison and target, series, bars, table, text", async () => {
    const result = await run(root, project, "main");
    expect(await page("static", result.data, "TRUE")).toEqual([]);
    const kpi = find<KpiData>(result.data, "k_net");
    expect(kpi?.current).toEqual({ start: "2026-04-01", end: "2026-07-01" });
    expect(kpi?.target?.value).toBe(1500 + 1700 + 1900);
    expect(near(kpi?.target?.attainment, div(kpi?.value ?? null, 5100))).toBe(true);
    const note = find<TextData>(result.data, "note");
    expect(note?.values.net?.value).toBe(kpi?.value);
  });

  it("matches SQL in every segment state, period preset and a custom range", async () => {
    await buildProject(root, ["--no-cache"]);
    const html = await readFile(path.join(root, "dist", "main", "index.html"), "utf8");
    const seg = readSegments(embedded(html, "data-hm-segments")) as SegmentData;
    const problems: string[] = [];
    const keys = Object.keys(seg.states);
    expect(keys.sort()).toEqual(["", "web"]);
    for (const key of keys) {
      const state = seg.states[key];
      const where = key === "web" ? "channel = 'web'" : "TRUE";
      problems.push(...(await page(`[${key}] page`, state?.data, where)));
      for (const [preset, data] of Object.entries(state?.periods?.presets ?? {}))
        problems.push(...(await page(`[${key}] ${preset}`, data, where)));
      const custom = state?.periods?.custom;
      if (custom === undefined || state?.periods === undefined) {
        problems.push(`[${key}] no custom range`);
        continue;
      }
      for (const range of [
        { start: "2026-02-03", end: "2026-05-19" },
        { start: "2026-03-11", end: "2026-03-13" },
        { start: "2025-08-01", end: "2026-07-16" },
      ]) {
        const data = customRangeDashboard(custom, state.periods.filter, range);
        problems.push(...(await kpis(`[${key}] custom ${range.start}`, data, where)));
        problems.push(...(await table(`[${key}] custom ${range.start}`, data, where)));
        expect(find<KpiData>(data, "k_median_gap")?.presetOnly).toBe(true);
      }
    }
    expect(problems).toEqual([]);
  });

  it("matches SQL for select filter bindings", async () => {
    const config = project.config.spec;
    if (config === undefined) throw new Error("no config");
    const executor = await createDuckDbExecutor({ root, config });
    try {
      const sets = [{ region: ["West"] }, { region: ["North"] }, { region: ["West", "East"] }, {}];
      const runs = await runDashboardBindings(project, "sel", executor, sets);
      const where = ["region = 'West'", "region = 'North'", "region IN ('West', 'East')", "TRUE"];
      const problems: string[] = [];
      for (const [i, r] of runs.entries()) {
        problems.push(...(await kpis(`sel ${i}`, r.data, where[i] as string)));
        problems.push(...(await table(`sel ${i}`, r.data, where[i] as string)));
      }
      expect(problems).toEqual([]);
    } finally {
      await executor.close();
    }
  });

  it("matches SQL for crossfilter picks", async () => {
    await buildProject(root, ["--no-cache"]);
    const html = await readFile(path.join(root, "dist", "cross", "index.html"), "utf8");
    const seg = readSegments(embedded(html, "data-hm-segments")) as SegmentData;
    expect(seg.crossfilter?.map((c) => c.id)).toEqual(["channel", "region"]);
    const problems: string[] = [];
    const picks: [string, string, string][] = [
      ...CHANNELS.map((c): [string, string, string] => ["channel", c, `channel = '${c}'`]),
      ["region", "West", "region = 'West'"],
      ["region", "North", "region = 'North'"],
    ];
    for (const [column, key, where] of picks) {
      const blocks = seg.picks?.[crossKey("", column, key)]?.blocks[""];
      if (blocks === undefined) {
        problems.push(`pick ${column}=${key}: none`);
        continue;
      }
      const data = { ...(seg.states[""]?.data as DashboardData), blocks };
      problems.push(...(await kpis(`pick ${key}`, data, where)));
      if (column === "channel") problems.push(...(await table(`pick ${key}`, data, where)));
    }
    expect(problems).toEqual([]);
  });

  it("answers query_metric with the same numbers", async () => {
    const [client, server] = InMemoryTransport.createLinkedPair();
    const handle = serveStdio(() => createHatchmarkServer(nodeMcpHost(root, {})), {
      transport: server,
    });
    const c = new Client(
      { name: "test", version: "1" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    try {
      await c.connect(client);
      const answer = (await c.callTool({
        name: "query_metric",
        arguments: { metrics: NAMES, dashboard: "main" },
      })) as {
        isError?: boolean;
        structuredContent?: { values?: { metric: string; value: Value; current: Span }[] };
      };
      expect(answer.isError).toBeFalsy();
      const problems: string[] = [];
      for (const v of answer.structuredContent?.values ?? []) {
        const want = (FORMULAS[v.metric] as [string, (l: Leaves) => Value])[1](
          await leaves(v.current),
        );
        if (!near(v.value, want)) problems.push(`mcp ${v.metric} ${v.value} want ${want}`);
      }
      expect(answer.structuredContent?.values?.map((v) => v.metric)).toEqual(NAMES);
      const grouped = (await c.callTool({
        name: "query_metric",
        arguments: {
          metrics: ["net", "net_rate"],
          by: ["region"],
          range: { start: "2026-01-01", end: "2026-06-30" },
          filters: [{ column: "channel", op: "eq", value: "web" }],
        },
      })) as { isError?: boolean; structuredContent?: { table?: unknown } };
      expect(grouped.isError, JSON.stringify(grouped).slice(0, 500)).toBeFalsy();
      expect(problems).toEqual([]);
    } finally {
      await c.close();
      await handle.close();
    }
  });
});

describe("formula metrics over point-in-time and DATE operands against SQL", () => {
  const SNAP_DAYS = [
    "2026-01-05",
    "2026-01-20",
    "2026-02-11",
    "2026-03-03",
    "2026-03-30",
    "2026-04-14",
    "2026-05-02",
    "2026-05-27",
    "2026-06-20",
    "2026-07-20",
  ];
  const DEBT_DAYS = [
    "2026-01-09",
    "2026-02-02",
    "2026-02-25",
    "2026-03-30",
    "2026-04-28",
    "2026-05-15",
    "2026-06-29",
    "2026-07-20",
  ];
  const balances = ["day,region,balance"];
  for (const day of SNAP_DAYS)
    for (const region of ["West", "East", "South"])
      balances.push(`${day},${region},${rnd() < 0.1 ? "" : Math.round(rnd() * 10000) / 100}`);
  const debts = ["day,region,amount"];
  for (const day of DEBT_DAYS)
    for (const region of ["West", "East"])
      debts.push(`${day},${region},${Math.round(rnd() * 4000) / 100}`);
  const costs = ["day,region,cost"];
  for (let d = 0; d < 200; d++) {
    const day = new Date(Date.UTC(2026, 0, 1) + d * 86_400_000).toISOString().slice(0, 10);
    costs.push(`${day},${pick(["West", "East"])},${Math.round(rnd() * 5000) / 100}`);
  }
  let base = "";
  let loaded: Project;

  beforeAll(async () => {
    const written = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Point formulas",
        timezone: "UTC",
        anchors: { week: "monday" },
        sources: {
          orders: { type: "csv", path: "data/orders.csv" },
          balances: { type: "csv", path: "data/balances.csv", snapshot: "day" },
          debts: { type: "csv", path: "data/debts.csv", snapshot: "day" },
          costs: { type: "csv", path: "data/costs.csv" },
        },
      },
      "data/orders.csv": `${ORDERS.join("\n")}\n`,
      "data/balances.csv": `${balances.join("\n")}\n`,
      "data/debts.csv": `${debts.join("\n")}\n`,
      "data/costs.csv": `${costs.join("\n")}\n`,
      "metrics/revenue.yaml": aggregate("orders", "ordered_at", {
        aggregate: "sum",
        column: "amount",
      }),
      "metrics/costs.yaml": aggregate("costs", "day", { aggregate: "sum", column: "cost" }),
      "metrics/balance.yaml": aggregate("balances", "day", {
        aggregate: "sum",
        column: "balance",
        over_time: "last",
      }),
      "metrics/debt.yaml": aggregate("debts", "day", {
        aggregate: "sum",
        column: "amount",
        over_time: "last",
      }),
      "metrics/equity.yaml": metric({ type: "formula", expr: "balance - debt * 1.5" }),
      "metrics/margin.yaml": metric({ type: "formula", expr: "revenue - costs" }),
      "dashboards/d.yaml": {
        title: "D",
        period: {
          asOf: "2026-06-30",
          range: { start: "2026-01-01", end: "2026-07-01" },
          compare: "previous_period",
        },
        blocks: [
          { type: "kpi", id: "k_equity", metric: "equity", compare: "none" },
          { type: "line", id: "equity", metrics: ["equity"], grain: "month" },
          { type: "line", id: "margin", metrics: ["margin"], grain: "week" },
          { type: "table", id: "t", by: ["region"], metrics: ["equity"] },
        ],
      },
    });
    base = written.root;
    loaded = written.project;
    await oracle.run(
      `CREATE TABLE b AS SELECT * FROM read_csv('${path.join(base, "data/balances.csv")}', types = {'balance': 'DOUBLE'})`,
    );
    await oracle.run(
      `CREATE TABLE d AS SELECT * FROM read_csv('${path.join(base, "data/debts.csv")}', types = {'amount': 'DOUBLE'})`,
    );
    await oracle.run(
      `CREATE TABLE c AS SELECT * FROM read_csv('${path.join(base, "data/costs.csv")}', types = {'cost': 'DOUBLE'})`,
    );
  });

  const lastAt = async (
    table: string,
    column: string,
    start: string,
    end: string,
    where = "TRUE",
  ) => {
    const snapshot = `(SELECT max(day) FROM ${table} WHERE day >= DATE '${start}' AND day < DATE '${end}')`;
    const [row] = await oracle.rows(
      `SELECT ${snapshot} AS snap, (SELECT count(*) FROM ${table} WHERE ${where}) AS seen, (SELECT coalesce(sum(${column}), 0) FROM ${table} WHERE day = ${snapshot} AND ${where}) AS v`,
    );
    if (row?.snap === null || row?.snap === undefined || Number(row?.seen) === 0) return null;
    return Number(row?.v);
  };
  const equity = async (start: string, end: string, where = "TRUE") => {
    const balance = await lastAt("b", "balance", start, end, where);
    const debt = await lastAt("d", "amount", start, end, where);
    return balance === null || debt === null ? null : balance - debt * 1.5;
  };

  it("reads each point-in-time operand at its own last snapshot, then combines", async () => {
    const result = await run(base, loaded, "d");
    expect(result.diagnostics.filter((x) => x.severity === "error" || x.code === "HM4023")).toEqual(
      [],
    );
    const problems: string[] = [];
    const kpi = find<KpiData>(result.data, "k_equity");
    const want = await equity("2026-01-01", "2026-07-01");
    if (!near(kpi?.value, want)) problems.push(`kpi ${kpi?.value} want ${want}`);
    const line = find<LineData>(result.data, "equity");
    for (const [i, start] of (line?.axis.buckets ?? []).entries()) {
      const end = line?.axis.buckets[i + 1] ?? "2026-07-01";
      const v = await equity(start, end);
      if (!near(line?.series[0]?.values[i], v))
        problems.push(`equity ${start} ${line?.series[0]?.values[i]} want ${v}`);
    }
    const t = find<TableData>(result.data, "t");
    for (const row of t?.rows ?? []) {
      const v = await equity(
        "2026-01-01",
        "2026-07-01",
        `region IS NOT DISTINCT FROM ${lit(row.keys[0] as string | null)}`,
      );
      if (!near(row.values.equity, v))
        problems.push(`table ${String(row.keys[0])} ${row.values.equity} want ${v}`);
    }
    if (!near(t?.total?.values.equity, want))
      problems.push(`table total ${t?.total?.values.equity} want ${want}`);
    expect(problems).toEqual([]);
  });

  it("buckets a TIMESTAMP and a DATE operand at the block's week grain", async () => {
    const result = await run(base, loaded, "d");
    const line = find<LineData>(result.data, "margin");
    const problems: string[] = [];
    const buckets = line?.axis.buckets ?? [];
    expect(buckets.length).toBeGreaterThan(20);
    for (const [i, start] of buckets.entries()) {
      const from = start;
      const next = buckets[i + 1] ?? "2026-07-01";
      const end = next < "2026-07-01" ? next : "2026-07-01";
      const [row] = await oracle.rows(
        `SELECT (SELECT coalesce(sum(amount), 0) FROM o WHERE ordered_at >= TIMESTAMP '${from}' AND ordered_at < TIMESTAMP '${end}') - (SELECT coalesce(sum(cost), 0) FROM c WHERE day >= DATE '${from}' AND day < DATE '${end}') v`,
      );
      const v = Number(row?.v);
      if (!near(line?.series[0]?.values[i], v))
        problems.push(`margin ${start} ${line?.series[0]?.values[i]} want ${v}`);
    }
    expect(problems).toEqual([]);
  });
});
