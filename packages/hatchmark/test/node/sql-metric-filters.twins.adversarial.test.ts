import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { DashboardData, TableData } from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runDashboard } from "../../src/compiler/index.js";
import { customRangeDashboard, type PeriodData } from "../../src/compiler/period-data.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, loadAt, metric, Oracle, removeProjects, writeProject } from "./fixture.js";
import { periodsOf } from "./periods.oracle.js";

vi.setConfig({ testTimeout: 900_000, hookTimeout: 900_000 });

const SEEDS = Number(process.env.HM_FSG_SEEDS ?? (process.env.HM_SWEEP === "full" ? 3 : 1));
const SEED = Number(process.env.HM_FSG_SEED ?? 6100);

function rng(seed: number): () => number {
  let s = (seed * 2654435761) >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const DAY = 86_400_000;
const addDays = (d: string, n: number) =>
  new Date(Date.parse(d + "T00:00:00Z") + n * DAY).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) =>
  Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / DAY);

const PAID = [{ column: "status", op: "eq", value: "paid" }];
const MIXED = [
  { column: "status", op: "in", values: ["paid", "pending"] },
  { column: "channel", op: "neq", value: "Retail" },
];
const WEB = [{ column: "channel", op: "eq", value: "Web" }];
const time = { table: "orders", time: "ordered_at" };

type Pair = {
  native: Record<string, unknown>;
  sql: Record<string, unknown>;
  pred: string;
  expr: string;
  kind: "count" | "sum";
};
const PAIRS: Record<string, Pair> = {
  c1: {
    native: { type: "aggregate", aggregate: "count", filters: PAID, ...time },
    sql: { type: "sql", sql: "count(*)", additive: true, filters: PAID, ...time },
    pred: "status = 'paid'",
    expr: "*",
    kind: "count",
  },
  s1: {
    native: { type: "aggregate", aggregate: "sum", column: "amount", filters: PAID, ...time },
    sql: { type: "sql", sql: "sum(amount)", additive: true, filters: PAID, ...time },
    pred: "status = 'paid'",
    expr: "amount",
    kind: "sum",
  },
  c2: {
    native: { type: "aggregate", aggregate: "count", column: "amount", filters: MIXED, ...time },
    sql: { type: "sql", sql: "COUNT( amount )", additive: true, filters: MIXED, ...time },
    pred: "status IN ('paid', 'pending') AND channel IS DISTINCT FROM 'Retail'",
    expr: "amount",
    kind: "count",
  },
  s2: {
    native: { type: "aggregate", aggregate: "sum", column: "amount", filters: WEB, ...time },
    sql: { type: "sql", sql: 'sum("amount")', additive: true, filters: WEB, ...time },
    pred: "channel = 'Web'",
    expr: "amount",
    kind: "sum",
  },
  c3: {
    native: {
      type: "aggregate",
      aggregate: "count",
      filters: [...PAID, { column: "amount", op: "gt", value: 100 }],
      ...time,
    },
    sql: {
      type: "sql",
      sql: "count(CASE WHEN amount > 100 THEN 1 END)",
      additive: true,
      filters: PAID,
      ...time,
    },
    pred: "status = 'paid' AND amount > 100",
    expr: "*",
    kind: "count",
  },
};
const UNCHANGED: Record<string, Record<string, unknown>> = {
  u1: { type: "sql", sql: "coalesce(sum(amount), 99)", additive: true, filters: PAID, ...time },
  u2: { type: "sql", sql: "sum(amount) * 2", additive: true, filters: PAID, ...time },
  u3: { type: "sql", sql: "max(amount) - min(amount)", additive: false, filters: PAID, ...time },
  u4: { type: "sql", sql: "count(DISTINCT customer_id)", additive: false, filters: PAID, ...time },
  u5: { type: "sql", sql: "sum(amount)", additive: false, filters: PAID, ...time },
  u6: { type: "sql", sql: "sum(amount)", additive: true, ...time },
  u7: { type: "sql", sql: "sum(flag)", additive: true, filters: PAID, ...time },
};

const NON_ADDITIVE = new Set(["unc_u3", "unc_u4", "unc_u5"]);
const blocks = (m: string, cohort: boolean) => {
  const pct = NON_ADDITIVE.has(m) ? {} : { percentOfTotal: [m] };
  return [
    { type: "kpi", id: "kpi", metric: m },
    { type: "table", id: "t", by: ["channel"], metrics: [m], ...pct },
    { type: "table", id: "other", by: ["channel"], metrics: [m], limit: 2, other: true, ...pct },
    { type: "table", id: "other1", by: ["channel"], metrics: [m], limit: 1, other: true },
    { type: "table", id: "sub", by: ["tier", "channel"], metrics: [m], subtotals: true, ...pct },
    { type: "bar_list", id: "bars", metric: m, by: "channel", limit: 3 },
    { type: "line", id: "daily", metrics: [m], grain: "day" },
    { type: "line", id: "split", metrics: [m], grain: "week", split: "channel" },
    { type: "map", id: "map", geo: "us-states", region: "state", value: m },
    { type: "heatmap", id: "heat", x: "channel", y: "tier", value: m },
    ...(cohort ? [{ type: "cohort", id: "cohort", metric: m, entity: "customer_id" }] : []),
  ];
};

type Variant = { name: string; filters: unknown[]; where: string };
const PERIOD_FILTER = (gap: [string, string]) => ({
  type: "period",
  id: "period",
  options: [
    { last: 30, unit: "day" },
    { last: 7, unit: "day" },
    { last_complete: "month" },
    { to_date: "month" },
    { start: gap[0], end: gap[1] },
  ],
  default: { last: 30, unit: "day" },
});

let oracle: Oracle;
const problems: string[] = [];

beforeAll(async () => {
  oracle = await Oracle.open();
});
afterAll(async () => {
  oracle?.close();
  await removeProjects();
});

const rename = (data: unknown, from: string, to: string) =>
  JSON.parse(JSON.stringify(data).replaceAll(from, to));

async function project(seed: number) {
  const random = rng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)] as T;
  const tz = pick(["UTC", "America/New_York", "Asia/Kolkata", "Pacific/Auckland"]);
  const type = pick(["DECIMAL(12,2)", "DOUBLE", "INTEGER", "BIGINT"]);
  const first = "2026-03-01";
  const length = 100;
  const last = addDays(first, length - 1);
  const gap: [string, string] = [addDays(first, 70), addDays(first, 76)];
  const rows: string[] = [];
  let id = 0;
  const amt = () => {
    if (process.env.HM_FSG_NULLS && random() < 0.06) return "NULL";
    const v = Math.round((random() * 400 - 80) * 4) / 4;
    return type.startsWith("DECIMAL") || type === "DOUBLE" ? v.toFixed(2) : String(Math.round(v));
  };
  for (let i = 0; i < length; i++) {
    const day = addDays(first, i);
    if (day >= gap[0] && day < gap[1] && random() < 0.7) continue;
    const n = Math.floor(random() * 9);
    for (let k = 0; k < n; k++) {
      const channel = pick(["Web", "Web", "Retail", "Wholesale", "Marketplace", null]);
      let status = pick(["paid", "paid", "refunded", "pending"]);
      if (channel === "Marketplace") status = "refunded";
      if (channel === null) status = pick(["refunded", "pending"]);
      if (channel === "Retail") status = random() < 0.9 ? "paid" : "pending";
      if (channel === "Wholesale" && i > 40) status = "refunded";
      const state = pick(["California", "Texas", "New York", "Atlantis", null, "Ohio"]);
      const tier = pick(["Gold", "Silver", null]);
      const customer = random() < 0.08 ? "NULL" : "'C" + Math.floor(random() * 40) + "'";
      const hh = String(Math.floor(random() * 24)).padStart(2, "0");
      const q = (v: string | null) => (v === null ? "NULL" : "'" + v + "'");
      rows.push(
        "(" +
          [
            id++,
            "timezone('" + tz + "', TIMESTAMP '" + day + " " + hh + ":17:00')",
            q(channel),
            q(status),
            q(state),
            q(tier),
            customer,
            "CAST(" + amt() + " AS " + type + ")",
            random() < 0.5 ? "true" : "false",
          ].join(", ") +
          ")",
      );
    }
  }
  const metrics: Record<string, unknown> = {};
  for (const [k, p] of Object.entries(PAIRS)) {
    metrics["metrics/nat_" + k + ".yaml"] = metric({ label: "M", ...p.native });
    metrics["metrics/sql_" + k + ".yaml"] = metric({ label: "M", ...p.sql });
  }
  for (const [k, spec] of Object.entries(UNCHANGED))
    metrics["metrics/unc_" + k + ".yaml"] = metric({ label: "M", ...spec });
  const names = [
    ...Object.keys(PAIRS).flatMap((k) => ["nat_" + k, "sql_" + k]),
    ...Object.keys(UNCHANGED).map((k) => "unc_" + k),
  ];
  const variants: Variant[] = [
    { name: "plain", filters: [], where: "TRUE" },
    {
      name: "mkt",
      filters: [{ type: "select", id: "ch", column: "channel", default: "Marketplace" }],
      where: "channel = 'Marketplace'",
    },
    {
      name: "seg",
      filters: [{ type: "segment", id: "sg", segments: ["west"], default: ["west"] }],
      where: "state = 'California'",
    },
  ];
  const dashboards: Record<string, unknown> = {};
  for (const n of names)
    for (const v of variants)
      dashboards["dashboards/" + n + "__" + v.name + ".yaml"] = {
        title: "D",
        period: { asOf: last, range: "last_30_days", compare: "previous_period" },
        filters: [...(v.name === "plain" ? [PERIOD_FILTER(gap)] : []), ...v.filters],
        blocks: blocks(n, false),
      };
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "fsg-" + seed,
      timezone: tz,
      sources: { orders: { type: "parquet", path: "data/orders.parquet" } },
    },
    "segments/west.yaml": {
      label: "West",
      filters: [{ column: "state", op: "eq", value: "California" }],
    },
    ...metrics,
    ...dashboards,
  });
  await mkdir(path.join(root, "data"), { recursive: true });
  const file = path.join(root, "data", "orders.parquet");
  await oracle.run("DROP TABLE IF EXISTS o");
  await oracle.run(
    "CREATE TABLE o (order_id INTEGER, ordered_at TIMESTAMPTZ, channel VARCHAR, status VARCHAR, state VARCHAR, tier VARCHAR, customer_id VARCHAR, amount " +
      type +
      ", flag BOOLEAN)",
  );
  for (let i = 0; i < rows.length; i += 300)
    await oracle.run("INSERT INTO o VALUES " + rows.slice(i, i + 300).join(", "));
  await oracle.run("COPY o TO '" + file + "' (FORMAT parquet)");
  await oracle.run("DROP TABLE IF EXISTS raw_" + seed);
  await oracle.run(
    "CREATE TABLE raw_" +
      seed +
      " AS SELECT *, CAST(timezone('" +
      tz +
      "', ordered_at) AS DATE) AS d FROM read_parquet('" +
      file +
      "')",
  );
  return { seed, root, tz, type, names, variants, gap, last };
}

type P = Awaited<ReturnType<typeof project>>;

async function serverRun(p: P) {
  const { project: loaded, diagnostics } = await loadAt(p.root);
  const errors = diagnostics.filter((d) => d.severity === "error");
  const config = loaded.config.spec;
  if (config === undefined) throw new Error("invalid config");
  const executor = await createDuckDbExecutor({ root: p.root, config });
  const out: Record<string, DashboardData | string> = {};
  try {
    for (const name of loaded.dashboards.keys()) {
      try {
        const r = await runDashboard(loaded, name, executor);
        const errs = r.diagnostics.filter((d) => d.severity === "error");
        out[name] = r.data ?? "no data: " + JSON.stringify(errs);
      } catch (e) {
        out[name] = "threw: " + String(e);
      }
    }
  } finally {
    await executor.close();
  }
  return { out, errors };
}

function ranges(p: P, span: { start: string; end: string }): [string, string][] {
  const random = rng(p.seed + 99);
  const out: [string, string][] = [
    [p.gap[0], p.gap[1]],
    [span.start, addDays(span.start, 1)],
    [addDays(span.end, -1), span.end],
    [span.start, span.end],
  ];
  const total = daysBetween(span.start, span.end);
  while (out.length < 14) {
    const s = addDays(span.start, Math.floor(random() * (total - 1)));
    const len = 1 + Math.floor(random() * 30);
    out.push([s, addDays(s, Math.min(len, daysBetween(s, span.end)))]);
  }
  return out;
}

function windowSql(
  p: P,
  w: { start: string; end: string; startAt?: string; endAt?: string },
): string {
  const at = (bound: string, op: string) =>
    bound.endsWith("Z")
      ? "ordered_at " + op + " TIMESTAMPTZ '" + bound + "'"
      : "timezone('" + p.tz + "', ordered_at) " + op + " TIMESTAMP '" + bound + "'";
  return [
    w.startAt ? at(w.startAt, ">=") : "d >= DATE '" + w.start + "'",
    w.endAt ? at(w.endAt, "<") : "d < DATE '" + w.end + "'",
  ].join(" AND ");
}

async function checkTable(p: P, label: string, data: DashboardData, k: string, where: string) {
  const pair = PAIRS[k] as Pair;
  const m = "sql_" + k;
  const t = data.blocks.find((b) => b.id === "t") as TableData | undefined;
  if (t === undefined || t.window === undefined) return;
  const value =
    pair.kind === "count"
      ? "count(" + pair.expr + ") FILTER (WHERE " + pair.pred + ")"
      : "coalesce(sum(" + pair.expr + ") FILTER (WHERE " + pair.pred + "), 0)";
  const w = windowSql(p, t.window) + " AND " + where;
  const want = await oracle.rows(
    "SELECT channel, CAST(" +
      value +
      " AS DOUBLE) AS v FROM raw_" +
      p.seed +
      " WHERE " +
      w +
      " GROUP BY channel",
  );
  const total = await oracle.rows(
    "SELECT CAST(" + value + " AS DOUBLE) AS v FROM raw_" + p.seed + " WHERE " + w,
  );
  const got = new Map(
    t.rows
      .filter((r) => r.kind === undefined)
      .map((r) => [JSON.stringify(r.keys[0] ?? null), r.values[m] ?? null]),
  );
  const exp = new Map(want.map((r) => [JSON.stringify(r.channel ?? null), Number(r.v)]));
  const near = (a: unknown, b: number) =>
    typeof a === "number" && Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(b));
  for (const [key, v] of exp) {
    if (!got.has(key))
      problems.push(label + " " + m + " table drops " + key + " (oracle " + v + ")");
    else if (!near(got.get(key), v))
      problems.push(label + " " + m + " table " + key + " got " + got.get(key) + " want " + v);
  }
  for (const key of got.keys())
    if (!exp.has(key)) problems.push(label + " " + m + " table has extra row " + key);
  const tv = Number(total[0]?.v ?? 0);
  if (t.total && !near(t.total.values[m] ?? null, tv))
    problems.push(label + " " + m + " total got " + t.total.values[m] + " want " + tv);
}

const strip = (data: unknown, k: string) =>
  k !== "c3" || typeof data !== "object" || data === null
    ? data
    : {
        ...(data as DashboardData),
        blocks: (data as DashboardData).blocks.map((b) =>
          b.type === "map"
            ? { ...b, match: undefined, pick: undefined }
            : b.type === "bar_list"
              ? {
                  ...b,
                  rows: b.rows.filter((r) => r.value !== 0),
                  more: undefined,
                  pick: undefined,
                }
              : b,
        ),
      };
function compareBlocks(label: string, natRaw: unknown, sqlRaw: unknown, k: string) {
  const nat = strip(natRaw, k);
  const sql = strip(sqlRaw, k);
  const a = JSON.stringify(nat);
  const b = JSON.stringify(rename(sql, "sql_" + k, "nat_" + k));
  if (a === b) return;
  const na = (nat as DashboardData).blocks ?? [];
  const sb = (rename(sql, "sql_" + k, "nat_" + k) as DashboardData).blocks ?? [];
  const ids = na.map((x) => x.id);
  const diffs = ids.filter(
    (id) =>
      JSON.stringify(na.find((x) => x.id === id)) !== JSON.stringify(sb.find((x) => x.id === id)),
  );
  problems.push(
    label +
      " sql_" +
      k +
      " differs from native in blocks " +
      JSON.stringify(diffs.length ? diffs : "(dashboard)") +
      (typeof nat === "string" || typeof sql === "string"
        ? " " + String(nat).slice(0, 200) + " | " + String(sql).slice(0, 200)
        : ""),
  );
}

describe("filtered sql counts and sums keep empty groups like their native twins", () => {
  const ps: P[] = [];
  const server: Record<number, Record<string, DashboardData | string>> = {};
  const payloads: Record<number, Record<string, PeriodData>> = {};
  beforeAll(async () => {
    for (let i = 0; i < SEEDS; i++) {
      const p = await project(SEED + i);
      ps.push(p);
      const { out, errors } = await serverRun(p);
      if (errors.length)
        problems.push("seed " + p.seed + " load errors " + JSON.stringify(errors).slice(0, 600));
      server[p.seed] = out;
      const built = await buildProject(p.root);
      if ((built.report as { ok?: boolean })?.ok !== true)
        problems.push(
          "seed " +
            p.seed +
            " build " +
            JSON.stringify(
              (
                (built.report as { diagnostics?: { severity: string }[] })?.diagnostics ?? []
              ).filter((d) => d.severity === "error"),
            ).slice(0, 1500),
        );
      const loaded: Record<string, PeriodData> = {};
      payloads[p.seed] = loaded;
      for (const n of p.names) {
        try {
          loaded[n] = periodsOf(
            await readFile(path.join(p.root, "dist", n + "__plain", "index.html"), "utf8"),
          ) as PeriodData;
        } catch (e) {
          problems.push("seed " + p.seed + " " + n + " payload " + String(e).slice(0, 200));
        }
      }
    }
  });

  it("server runs: sql twin equals native in every block and variant", () => {
    for (const p of ps) {
      for (const k of Object.keys(PAIRS))
        for (const v of p.variants.map((x) => x.name))
          compareBlocks(
            "seed " + p.seed + " server " + v,
            server[p.seed]?.["nat_" + k + "__" + v],
            server[p.seed]?.["sql_" + k + "__" + v],
            k,
          );
    }
    expect(problems.filter((x) => x.includes("server"))).toEqual([]);
  });

  it("server runs: table rows and totals match the DuckDB oracle", async () => {
    for (const p of ps)
      for (const k of Object.keys(PAIRS))
        for (const v of p.variants) {
          const data = server[p.seed]?.["sql_" + k + "__" + v.name];
          if (typeof data !== "object" || data === undefined) continue;
          await checkTable(p, "seed " + p.seed + " oracle " + v.name, data, k, v.where);
        }
    expect(problems.filter((x) => x.includes("oracle"))).toEqual([]);
  });

  it("presets and custom ranges computed in the browser: sql twin equals native and the oracle", async () => {
    for (const p of ps) {
      for (const n of p.names) {
        const pay = payloads[p.seed]?.[n];
        if (!pay) continue;
      }
      for (const k of Object.keys(PAIRS)) {
        const nat = payloads[p.seed]?.["nat_" + k];
        const sql = payloads[p.seed]?.["sql_" + k];
        if (!nat || !sql) continue;
        for (const key of Object.keys(nat.presets)) {
          compareBlocks("seed " + p.seed + " preset " + key, nat.presets[key], sql.presets[key], k);
          await checkTable(
            p,
            "seed " + p.seed + " preset-oracle " + key,
            sql.presets[key] as DashboardData,
            k,
            "TRUE",
          );
        }
        if (!nat.custom || !sql.custom) {
          problems.push(
            "seed " + p.seed + " " + k + " custom: native " + !!nat.custom + " sql " + !!sql.custom,
          );
          continue;
        }
        for (const [s, e] of ranges(p, nat.custom.span)) {
          const a = customRangeDashboard(nat.custom, "period", { start: s, end: e });
          const b = customRangeDashboard(sql.custom, "period", { start: s, end: e });
          compareBlocks("seed " + p.seed + " custom " + s + ".." + e, a, b, k);
          await checkTable(p, "seed " + p.seed + " custom-oracle " + s + ".." + e, b, k, "TRUE");
        }
      }
    }
    expect(problems).toEqual([]);
  });
});
