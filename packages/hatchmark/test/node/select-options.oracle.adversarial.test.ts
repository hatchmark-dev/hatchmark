import { readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });
const ROWS = process.env.HM_SWEEP === "full" ? 900 : 300;
function rng(seed: number) {
  let s = (seed * 2654435761) >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const AS_OF = "2026-06-30";
const STATES = ["CA", "California", "ca", "TX", "Texas", "NY", "Atlantis", "", null];
const CHANNELS = ["Email", "Social", "Paid", "", null];
function csv(seed: number) {
  const r = rng(seed);
  const pick = <T>(l: readonly T[]) => l[Math.floor(r() * l.length)] as T;
  const cell = (v: string | null) => (v === null ? "" : JSON.stringify(v));
  const rows = ["ordered_at,state,channel,status,amount,customer"];
  const start = Date.parse("2025-05-01T00:00:00Z");
  const end = Date.parse(AS_OF + "T23:00:00Z");
  for (let i = 0; i < ROWS; i++) {
    const at = new Date(start + r() * (end - start)).toISOString();
    rows.push(
      [
        at,
        cell(pick(STATES)),
        cell(pick(CHANNELS)),
        pick(["paid", "paid", "paid", "refunded"]),
        r() < 0.04 ? "" : (Math.floor(r() * 30000) / 100).toFixed(2),
        "c" + Math.floor(r() * 40),
      ].join(","),
    );
  }
  return rows.join("\n") + "\n";
}
const PERIOD = { asOf: AS_OF, range: "last_12_months", compare: "previous_period" };
const PRESETS = {
  type: "period",
  id: "period",
  options: ["last_30_days", "last_90_days", "last_12_months"],
  default: "last_12_months",
  custom: false,
};
const KM = ["revenue", "orders", "customers", "refund_rate", "avg_amount"];
const KPIS = KM.map((m) => ({ type: "kpi", id: "k_" + m, metric: m }));
const BLOCKS = [
  ...KPIS,
  { type: "bar", id: "by_state", metrics: ["revenue"], by: "state" },
  { type: "table", id: "tbl", by: ["state"], metrics: ["revenue", "customers"] },
];
const MAP_BLOCKS = [
  ...KPIS,
  { type: "map", id: "mp", geo: "us-states", region: "state", value: "revenue" },
];
const CH = (x: Record<string, unknown> = {}) => ({
  type: "select",
  id: "channel",
  label: "Channel",
  column: "channel",
  ...x,
});
const SQL: Record<string, string> = {
  revenue: "coalesce(sum(amount) FILTER (WHERE status = 'paid'), 0)",
  orders: "count(*)",
  customers: "count(DISTINCT customer)",
  refund_rate: "count(*) FILTER (WHERE status = 'refunded') / nullif(count(*), 0)",
  avg_amount: "avg(amount)",
};
const D = (filters: unknown[], blocks: unknown[] = BLOCKS) => ({
  title: "D",
  period: PERIOD,
  filters,
  blocks,
});
const DASH: Record<string, unknown> = {
  lp: D([PRESETS, CH({ options: ["Social", "Email"] })]),
  lm: D([CH({ options: ["Paid", "Email", "Social"], multiple: true, default: ["Email"] })]),
  lmp: D([PRESETS, CH({ options: ["Paid", "Email"], multiple: true })]),
  lmap: D(
    [{ type: "select", id: "state", column: "state", options: ["Texas", "CA", "Atlantis"] }],
    MAP_BLOCKS,
  ),
  lseg: D([
    PRESETS,
    CH({ options: ["Social", "Paid"] }),
    { type: "segment", id: "segments", segments: ["big"] },
  ]),
  lnum: D([{ type: "select", id: "amt", column: "status", options: ["refunded"] }], KPIS),
};
const fence = (o: Record<string, unknown>) =>
  [
    "\x60\x60\x60hatchmark",
    ...Object.entries(o).map(
      ([k, v]) => k + ": " + (Array.isArray(v) ? "[" + v.join(", ") + "]" : v),
    ),
    "\x60\x60\x60",
    "",
  ].join("\n");
const REPORT = (filters: string[]) =>
  [
    "---",
    "title: R",
    "period: { asOf: " + AS_OF + ", range: last_12_months, compare: previous_period }",
    "filters:",
    ...filters,
    "---",
    "",
    "Visits came to {{visits}}.",
    "",
    fence({ type: "kpi", id: "k_visits0", metric: "visits" }),
    fence({ type: "kpi", id: "k_revenue", metric: "revenue" }),
    fence({ type: "kpi", id: "k_orders", metric: "orders" }),
    fence({ type: "kpi", id: "k_customers", metric: "customers" }),
    fence({ type: "kpi", id: "k_refund_rate", metric: "refund_rate" }),
    fence({ type: "kpi", id: "k_avg_amount", metric: "avg_amount" }),
    "Revenue was {{revenue}}.",
    "",
    "---",
    "",
    fence({ type: "bar", id: "by_state", metrics: ["revenue"], by: "state" }),
    fence({ type: "kpi", id: "k_visits1", metric: "visits" }),
    fence({ type: "table", id: "tbl", by: ["state"], metrics: ["revenue", "customers"] }),
    fence({ type: "map", id: "mp", geo: "us-states", region: "state", value: "revenue" }),
    "Closing note.",
    "",
    fence({ type: "kpi", id: "k_visits2", metric: "visits" }),
  ].join("\n");
const REPORTS: Record<string, string> = {
  r1: REPORT([
    "  - { type: select, id: channel, label: Channel, column: channel, options: [Social, Email, Paid] }",
  ]),
  r2: REPORT([
    "  - { type: select, id: channel, label: Channel, column: channel, options: [Paid, Email] }",
    "  - { type: select, id: st, label: State, column: state }",
  ]),
  r3: REPORT(["  - { type: select, id: channel, label: Channel, column: channel }"]),
};
let root: string;
let oracle: Oracle;
const pages = new Map<string, string>();
const q = (v: string) => "'" + v.replaceAll("'", "''") + "'";
const seg = (html: string) =>
  readSegments(
    JSON.parse(
      html.match(/<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s)?.[1] ??
        "null",
    ),
  );
function near(a: unknown, b: unknown) {
  if (a == null || b == null)
    return (a ?? null) === (b ?? null) || ((a ?? 0) === 0 && (b ?? 0) === 0);
  return Math.abs(Number(a) - Number(b)) <= 1e-9 * Math.max(1, Math.abs(Number(b)));
}
const span = (w: any) =>
  "CAST(ordered_at AS DATE) >= DATE " +
  q(w.start) +
  " AND CAST(ordered_at AS DATE) < DATE " +
  q(w.end);
async function checkData(
  data: any,
  where: string,
  label: string,
  out: string[],
  visitsWant?: number,
) {
  for (const b of data.blocks) {
    if (b.type === "kpi" && b.metric !== "visits") {
      const [row] = await oracle.rows(
        "SELECT " + SQL[b.metric] + " AS v FROM orders WHERE " + where + " AND " + span(b.current),
      );
      if (!near(b.value, row?.v)) out.push(label + " " + b.id + ": " + b.value + " != " + row?.v);
    } else if (b.type === "kpi" && b.metric === "visits" && visitsWant !== undefined) {
      if (!near(b.value, visitsWant))
        out.push(label + " " + b.id + " visits " + b.value + " != " + visitsWant);
    } else if (b.type === "text" && b.values?.revenue) {
      const w = data.blocks.find((x: any) => x.id === "k_revenue")?.current;
      const [row] = await oracle.rows(
        "SELECT " + SQL.revenue + " AS v FROM orders WHERE " + where + " AND " + span(w),
      );
      if (!near(b.values.revenue.value, row?.v))
        out.push(label + " " + b.id + " prose " + b.values.revenue.value + " != " + row?.v);
    } else if (b.type === "bar") {
      const w = b.reads[0].window;
      const got = Object.fromEntries(
        b.axis.categories.map((c: string, i: number) => [c, b.series[0].values[i]]),
      );
      const rows = await oracle.rows(
        "SELECT coalesce(state,'<null>') AS k, " +
          SQL.revenue +
          " AS v FROM orders WHERE " +
          where +
          " AND " +
          span(w) +
          " AND state IS NOT NULL AND state <> '' GROUP BY 1",
      );
      for (const r of rows)
        if (!near(got[r.k as string], r.v))
          out.push(label + " bar " + r.k + ": " + got[r.k as string] + " != " + r.v);
      for (const k of Object.keys(got))
        if (!rows.some((r) => r.k === k)) out.push(label + " bar extra " + k + "=" + got[k]);
    } else if (b.type === "table") {
      const rows = await oracle.rows(
        "SELECT state AS k, " +
          SQL.revenue +
          " AS revenue, count(DISTINCT customer) AS customers FROM orders WHERE " +
          where +
          " AND " +
          span(b.window) +
          " GROUP BY ROLLUP(state)",
      );
      for (const r of rows) {
        const g = r.k === null ? null : b.rows.find((x: any) => x.keys[0] === r.k);
        if (r.k === null) continue;
        if (!g) {
          if (r.k !== "") out.push(label + " table missing " + r.k);
          continue;
        }
        if (!near(g.values.revenue, r.revenue) || !near(g.values.customers, r.customers))
          out.push(
            label +
              " table " +
              r.k +
              " " +
              JSON.stringify(g.values) +
              " != " +
              r.revenue +
              "/" +
              r.customers,
          );
      }
      const [tot] = await oracle.rows(
        "SELECT " +
          SQL.revenue +
          " AS revenue, count(DISTINCT customer) AS customers FROM orders WHERE " +
          where +
          " AND " +
          span(b.window),
      );
      if (
        !near(b.total.values.revenue, tot?.revenue) ||
        !near(b.total.values.customers, tot?.customers)
      )
        out.push(
          label +
            " table total " +
            JSON.stringify(b.total.values) +
            " != " +
            String(tot?.revenue) +
            "/" +
            String(tot?.customers),
        );
    } else if (b.type === "map") {
      const regions = b.regions ?? b.values ?? b.rows;
      if (regions === undefined) out.push(label + " map shape unknown");
      const total = (Array.isArray(regions) ? regions : Object.values(regions)).reduce(
        (s: number, r: any) => s + Number(r.value ?? r.values?.revenue ?? 0),
        0,
      );
      const w = b.window ?? b.current ?? b.reads?.[0]?.window;
      if (w) {
        const [row] = await oracle.rows(
          "SELECT " +
            SQL.revenue +
            " AS v FROM orders WHERE " +
            where +
            " AND " +
            span(w) +
            " AND upper(state) IN ('CA','CALIFORNIA','TX','TEXAS','NY')",
        );
        if (!near(total, row?.v)) out.push(label + " map sum " + total + " != " + row?.v);
      }
    }
  }
}
beforeAll(async () => {
  oracle = await Oracle.open();
  const base = { type: "aggregate", table: "orders", time: "ordered_at" };
  const files: Record<string, unknown> = {
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "adv",
      timezone: "UTC",
      sources: {
        orders: { type: "csv", path: "data/orders.csv" },
        visits: { type: "csv", path: "data/visits.csv" },
      },
    },
    "data/orders.csv": csv(11),
    "data/visits.csv":
      "day,visits\n" +
      Array.from(
        { length: 400 },
        (_, i) =>
          new Date(Date.parse("2025-06-01") + i * 864e5).toISOString().slice(0, 10) +
          "," +
          (100 + (i % 37)),
      ).join("\n") +
      "\n",
    "segments/big.yaml": { label: "Big", filters: [{ column: "amount", op: "gte", value: 100 }] },
    "metrics/revenue.yaml": metric({
      ...base,
      aggregate: "sum",
      column: "amount",
      filters: [{ column: "status", op: "eq", value: "paid" }],
    }),
    "metrics/orders.yaml": metric({ ...base, aggregate: "count" }),
    "metrics/customers.yaml": metric({ ...base, aggregate: "count_distinct", column: "customer" }),
    "metrics/refunded.yaml": metric({
      ...base,
      aggregate: "count",
      filters: [{ column: "status", op: "eq", value: "refunded" }],
    }),
    "metrics/refund_rate.yaml": metric(
      { type: "ratio", numerator: "refunded", denominator: "orders" },
      { type: "percent" },
    ),
    "metrics/avg_amount.yaml": metric({ ...base, aggregate: "avg", column: "amount" }),
    "metrics/visits.yaml": metric({
      type: "aggregate",
      table: "visits",
      time: "day",
      aggregate: "sum",
      column: "visits",
    }),
    ...Object.fromEntries(Object.entries(DASH).map(([n, s]) => ["dashboards/" + n + ".yaml", s])),
    ...Object.fromEntries(Object.entries(REPORTS).map(([n, s]) => ["reports/" + n + ".md", s])),
  };
  const p = await writeProject(files);
  root = p.root;
  await oracle.run(
    "CREATE TABLE orders AS SELECT * FROM read_csv(" +
      q(path.join(root, "data/orders.csv")) +
      ", header = true, columns = {'ordered_at': 'TIMESTAMPTZ', 'state': 'VARCHAR', 'channel': 'VARCHAR', 'status': 'VARCHAR', 'amount': 'DECIMAL(18,2)', 'customer': 'VARCHAR'})",
  );
  await oracle.run(
    "CREATE TABLE visits AS SELECT * FROM read_csv(" +
      q(path.join(root, "data/visits.csv")) +
      ", header = true)",
  );
  const built = await buildProject(root);
  expect((built.report as any).diagnostics.filter((d: any) => d.severity === "error")).toEqual([]);
  expect(built.code).toBe(0);
  for (const n of [...Object.keys(DASH), ...Object.keys(REPORTS)])
    pages.set(n, await readFile(path.join(root, "dist", n, "index.html"), "utf8"));
});
afterAll(removeProjects);
afterAll(() => oracle?.close());
const whereOf = (sel: Record<string, unknown[]> | undefined) =>
  Object.entries(sel ?? {})
    .map(([id, vals]) =>
      vals.length === 0
        ? "TRUE"
        : (id === "channel"
            ? "channel"
            : id === "st"
              ? "state"
              : id === "amt"
                ? "status"
                : "state") +
          " IN (" +
          vals.map((v) => q(String(v))).join(", ") +
          ")",
    )
    .join(" AND ") || "TRUE";
it("every state and preset of every page matches SQL", async () => {
  const out: string[] = [];
  for (const [name, html] of pages) {
    const s = seg(html);
    if (!s) {
      out.push(name + ": no states");
      continue;
    }
    for (const [key, st] of Object.entries<any>(s.states)) {
      if (
        DASH[name] !== undefined &&
        JSON.stringify(DASH[name]).includes('"type":"period"') &&
        !st.periods
      )
        out.push(`${name} ${key}: no period presets`);
      let where = whereOf(st.select);
      if (name === "r2" && (st.select.st ?? []).length > 0) {
        const sp: Record<string, string[]> = {
          Texas: ["TX", "Texas"],
          California: ["CA", "California", "ca"],
          "New York": ["NY"],
          Atlantis: ["Atlantis"],
        };
        where =
          "channel IN (" +
          st.select.channel.map((v: string) => q(v)).join(",") +
          ") AND state IN (" +
          (st.select.st as string[])
            .flatMap((v) => sp[v] ?? [v])
            .map(q)
            .join(",") +
          ")";
      }
      if (name === "lmap") {
        const sp: Record<string, string[]> = {
          Texas: ["TX", "Texas"],
          California: ["CA", "California", "ca"],
          Atlantis: ["Atlantis"],
        };
        where =
          "state IN (" +
          (st.select.state as string[])
            .flatMap((v) => sp[v] ?? [v])
            .map(q)
            .join(",") +
          ")";
      }
      if (st.selected?.includes("big")) where += " AND amount >= 100";
      const [vw] = await oracle.rows(
        "SELECT sum(visits) AS v FROM visits WHERE day >= DATE " +
          q(
            st.data.blocks.find((b: any) => b.metric === "visits")?.current?.start ?? "1900-01-01",
          ) +
          " AND day < DATE " +
          q(st.data.blocks.find((b: any) => b.metric === "visits")?.current?.end ?? "2999-01-01"),
      );
      await checkData(st.data, where, name + " " + key, out, vw?.v as number);
      for (const [preset, d] of Object.entries<any>(st.periods?.presets ?? {}))
        await checkData(d, where, name + " " + key + " " + preset, out);
    }
  }
  expect(out.filter((x) => !x.includes("bar extra null"))).toEqual([]);
});
