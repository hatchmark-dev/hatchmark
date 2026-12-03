import { readFile } from "node:fs/promises";
import path from "node:path";
import type {
  BarData,
  DashboardData,
  LineData,
} from "@hatchmark/render/compiler/dashboard-data.js";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { combinedState, stateKey } from "../../src/compiler/index.js";
import { customRangeDashboard } from "../../src/compiler/period-data.js";
import type { SegmentData } from "../../src/compiler/segment-build.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

type Key = string | number | boolean | null;
type Row = Record<string, string | number | null>;

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const COUNTRIES = [
  "United States",
  "United Kingdom",
  "Canada",
  "Germany",
  "Australia",
  "France",
  "Japan",
  "Mexico",
  "Brazil",
  "Spain",
  "India",
  "Region 10",
  "Region 9",
  null,
];
const CHANNELS = ["Online store", "Marketplace", "Retail partners", "Wholesale"];

function makeRows(): Row[] {
  const rand = rng(283);
  const rows: Row[] = [];
  let id = 0;
  const start = Date.UTC(2026, 0, 1);
  const end = Date.UTC(2026, 5, 15, 12);
  for (let i = 0; i < 2600; i++) {
    const t = start + Math.floor(rand() * (end - start));
    const country = COUNTRIES[Math.floor(rand() ** 1.5 * COUNTRIES.length)] ?? null;
    const channel = CHANNELS[Math.floor(rand() ** 1.2 * CHANNELS.length)] ?? "";
    const refunded = rand() < (channel === "Wholesale" ? 0.4 : 0.08);
    const amount = Math.round(5 + rand() * 300);
    rows.push({
      order_id: id++,
      ordered_at: new Date(t).toISOString(),
      country,
      channel,
      status: refunded ? "refunded" : "paid",
      amount,
      refund_amt: refunded ? amount : 0,
      customer_id: `c${Math.floor(rand() * 120)}`,
    });
  }
  for (let i = 0; i < 6; i++) {
    rows.push({
      order_id: id++,
      ordered_at: new Date(Date.UTC(2026, 1 + Math.min(i, 3), 3 + i, 10)).toISOString(),
      country: "Iceland",
      channel: "Online store",
      status: "refunded",
      amount: 40,
      refund_amt: 40,
      customer_id: "c999",
    });
  }
  rows.push({
    order_id: id++,
    ordered_at: "2026-06-05T10:00:00.000Z",
    country: "Iceland",
    channel: "Online store",
    status: "paid",
    amount: 40,
    refund_amt: 0,
    customer_id: "c999",
  });
  return rows;
}

function balance(rows: Row[]): void {
  const totals = new Map<string | number | null, number>();
  for (const r of rows) {
    const country = r.country ?? null;
    totals.set(country, (totals.get(country) ?? 0) + Number(r.amount));
  }
  const ranked = [...totals.entries()].sort((a, b) => b[1] - a[1]);
  const [eighth, ninth] = [ranked[7], ranked[8]];
  if (!eighth || !ninth) throw new Error("not enough countries");
  const gap = eighth[1] - ninth[1];
  if (gap > 0) {
    rows.push({
      order_id: rows.length,
      ordered_at: "2026-03-14T09:00:00.000Z",
      country: ninth[0],
      channel: "Marketplace",
      status: "paid",
      amount: gap,
      refund_amt: 0,
      customer_id: "c1",
    });
  }
}

const cell = (v: Row[string]) =>
  v === null ? "" : typeof v === "string" ? JSON.stringify(v) : String(v);
const toCsv = (rows: Row[]) => {
  const cols = Object.keys(rows[0] ?? {});
  return `${[cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c] ?? null)).join(","))].join("\n")}\n`;
};

const base = { type: "aggregate", table: "orders", time: "ordered_at" };
const M = {
  revenue: metric({ ...base, aggregate: "sum", column: "amount" }),
  orders: metric({ ...base, aggregate: "count" }),
  refunded: metric({
    ...base,
    aggregate: "count",
    filters: [{ column: "status", op: "eq", value: "refunded" }],
  }),
  paid: metric({
    ...base,
    aggregate: "count",
    filters: [{ column: "status", op: "eq", value: "paid" }],
  }),
  aov: metric({ ...base, aggregate: "avg", column: "amount" }),
  maxamt: metric({ ...base, aggregate: "max", column: "amount" }),
  customers: metric({ ...base, aggregate: "count_distinct", column: "customer_id" }),
  med: metric({ ...base, aggregate: "median", column: "amount" }),
  signed: metric({
    type: "sql",
    table: "orders",
    time: "ordered_at",
    sql: "sum(case when status = 'refunded' then -3 * amount else amount end)",
    additive: true,
  }),
  net: metric({
    type: "sql",
    table: "orders",
    time: "ordered_at",
    sql: "sum(amount) - sum(refund_amt)",
    additive: true,
  }),
  spread: metric({
    type: "sql",
    table: "orders",
    time: "ordered_at",
    sql: "max(amount) - min(amount)",
    additive: false,
  }),
  refund_rate: metric(
    { type: "ratio", numerator: "refunded", denominator: "orders" },
    { type: "percent" },
  ),
  refund_per_paid: metric(
    { type: "ratio", numerator: "refunded", denominator: "paid" },
    { type: "percent" },
  ),
};

const SQL: Record<string, string> = {
  revenue: "SUM(amount)::DOUBLE",
  orders: "COUNT(*)::DOUBLE",
  refunded: "(COUNT(*) FILTER (WHERE status = 'refunded'))::DOUBLE",
  paid: "(COUNT(*) FILTER (WHERE status = 'paid'))::DOUBLE",
  aov: "AVG(amount)::DOUBLE",
  maxamt: "MAX(amount)::DOUBLE",
  customers: "COUNT(DISTINCT customer_id)::DOUBLE",
  med: "MEDIAN(amount)::DOUBLE",
  net: "(SUM(amount) - SUM(refund_amt))::DOUBLE",
  signed: "SUM(CASE WHEN status = 'refunded' THEN -3 * amount ELSE amount END)::DOUBLE",
  spread: "(MAX(amount) - MIN(amount))::DOUBLE",
  refund_rate:
    "(COUNT(*) FILTER (WHERE status = 'refunded'))::DOUBLE / NULLIF(COUNT(*), 0)::DOUBLE",
  refund_per_paid:
    "(COUNT(*) FILTER (WHERE status = 'refunded'))::DOUBLE / NULLIF(COUNT(*) FILTER (WHERE status = 'paid'), 0)::DOUBLE",
};
const FOLDABLE = new Set([
  "signed",
  "revenue",
  "orders",
  "refunded",
  "paid",
  "aov",
  "maxamt",
  "net",
  "refund_rate",
  "refund_per_paid",
]);

const line = (id: string, metrics: string[], extra: Record<string, unknown> = {}) => ({
  type: "line",
  id,
  metrics,
  grain: "month",
  facet: "country",
  ...extra,
});

export const BLOCKS = [
  line("l_revenue", ["revenue"]),
  line("l_rate", ["refund_rate"]),
  line("l_aov", ["aov"]),
  line("l_max", ["maxamt"]),
  line("l_customers", ["customers"]),
  line("l_med", ["med"]),
  line("l_net", ["net"]),
  line("l_spread", ["spread"]),
  line("l_per_paid", ["refund_per_paid"]),
  line("l_multi", ["revenue", "customers"]),
  line("l_hide", ["revenue"], { incomplete: "hide" }),
  line("l_per_paid_hide", ["refund_per_paid"], { incomplete: "hide" }),
  {
    type: "bar",
    id: "b_signed",
    metrics: ["signed"],
    by: "channel",
    split: "status",
    stack: true,
    orientation: "horizontal",
    facet: "country",
  },
  {
    type: "bar",
    id: "b_signed_lim",
    metrics: ["signed"],
    by: "channel",
    orientation: "horizontal",
    limit: 2,
    facet: "country",
  },
  line("b_signed_time", ["signed"], { type: "bar", split: "status", stack: true }),
  line("l_split_hide", ["revenue"], { split: "channel", incomplete: "hide" }),
  line("a_split_hide", ["revenue"], { type: "area", split: "channel", incomplete: "hide" }),
  line("a_stack_hide", ["revenue"], {
    type: "area",
    split: "channel",
    stack: true,
    incomplete: "hide",
  }),
  line("b_split_hide", ["revenue"], {
    type: "bar",
    split: "channel",
    stack: true,
    incomplete: "hide",
  }),
  line("l_rate_hide", ["refund_rate"], { incomplete: "hide" }),
  line("l_net_hide", ["net"], { incomplete: "hide" }),
  line("l_cust_hide", ["customers"], { incomplete: "hide" }),
  line("l_channel", ["revenue"], { facet: "channel" }),
  line("a_pct", ["revenue"], { type: "area", split: "channel", stack: "percent" }),
  line("a_pct_net", ["net"], { type: "area", split: "channel", stack: "percent" }),
  line("a_stack_net", ["net"], { type: "area", split: "channel", stack: true }),
  line("b_time", ["revenue"], { type: "bar", split: "channel", stack: true }),
  line("b_time_net", ["net"], { type: "bar", split: "channel", stack: true }),
  {
    type: "bar",
    id: "b_cat",
    metrics: ["net"],
    by: "channel",
    orientation: "horizontal",
    limit: 3,
    facet: "country",
  },
  { type: "bar", id: "b_cat_rate", metrics: ["refund_rate"], by: "channel", facet: "country" },
  { type: "bar", id: "b_cat_lim", metrics: ["revenue"], by: "channel", limit: 2, facet: "country" },
  {
    type: "bar",
    id: "b_cat_split",
    metrics: ["revenue"],
    by: "channel",
    split: "status",
    facet: "country",
  },
  line("b_time_split_hide", ["refund_rate"], { type: "bar", split: "channel", incomplete: "hide" }),
  line("l_med_hide", ["med"], { incomplete: "hide" }),
  line("l_spread_hide", ["spread"], { incomplete: "hide" }),
];

const DASH = {
  title: "Facet attacks",
  period: { asOf: "2026-06-15", range: "year_to_date", compare: "none" },
  filters: [
    {
      type: "period",
      id: "period",
      options: ["year_to_date", { last_complete: "month" }],
      default: "year_to_date",
    },
    { type: "select", id: "channel", column: "channel", multiple: true },
    { type: "segment", id: "segments", segments: ["big"] },
  ],
  blocks: BLOCKS,
};

let oracle: Oracle;
let root = "";
let report: unknown;
let code = -1;
let html = "";
let seg: SegmentData | undefined;

const embedded = <T>(page: string, attr: string): T | undefined => {
  const m = page.match(
    new RegExp(`<script type="application/json" ${attr}[^>]*>(.*?)</script>`, "s"),
  );
  if (!m) return undefined;
  const parsed = JSON.parse(m[1] ?? "null");
  return (attr === "data-hm-segments" ? readSegments(parsed) : parsed) as T;
};

beforeAll(async () => {
  oracle = await Oracle.open();
  const rows = makeRows();
  balance(rows);
  const project = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "attack",
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "data/orders.csv": toCsv(rows),
    "segments/big.yaml": { label: "Big", filters: [{ column: "amount", op: "gte", value: 150 }] },
    ...Object.fromEntries(Object.entries(M).map(([n, m]) => [`metrics/${n}.yaml`, m])),
    "dashboards/attack.yaml": DASH,
  });
  root = project.root;
  await oracle.run(
    `CREATE TABLE orders AS SELECT * FROM read_csv('${root}/data/orders.csv', header = true, columns = {'order_id': 'INTEGER', 'ordered_at': 'TIMESTAMPTZ', 'country': 'VARCHAR', 'channel': 'VARCHAR', 'status': 'VARCHAR', 'amount': 'DOUBLE', 'refund_amt': 'DOUBLE', 'customer_id': 'VARCHAR'})`,
  );
  const built = await buildProject(root);
  code = built.code;
  report = built.report;
  html = await readFile(path.join(root, "dist", "attack", "index.html"), "utf8").catch(() => "");
  seg = embedded<SegmentData>(html, "data-hm-segments");
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

const q = (s: string) => `'${s.replaceAll("'", "''")}'`;
const inKeys = (col: string, keys: Key[]) => {
  const list = keys.filter((k) => k !== null).map((k) => q(String(k)));
  return `(${[list.length ? `${col} IN (${list.join(",")})` : "FALSE", keys.includes(null) ? `${col} IS NULL` : "FALSE"].join(" OR ")})`;
};
const MONTH = "strftime(date_trunc('month', ordered_at), '%Y-%m-%d')";
const collate = new Intl.Collator("en-US", { numeric: true }).compare;
const keyCmp = (a: Key, b: Key) =>
  a === b
    ? 0
    : a === null
      ? 1
      : b === null
        ? -1
        : collate(String(a), String(b)) || (String(a) < String(b) ? -1 : 1);
const near = (got: unknown, want: number | null | undefined, empty: boolean) => {
  if (want === null || want === undefined)
    return got === null || got === undefined || (empty && got === 0);
  return typeof got === "number" && Math.abs(got - want) <= 1e-9 * Math.max(1, Math.abs(want));
};

interface Scope {
  label: string;
  where: string;
}

function windowWhere(block: LineData | BarData, data: DashboardData): string {
  const w =
    block.axis.kind === "time"
      ? block.axis.window
      : (data as unknown as { period?: { current?: unknown } }).period?.current;
  const span = w as { start: string; end: string; startAt?: string; endAt?: string } | undefined;
  if (!span) return "TRUE";
  const from = span.startAt ?? `${span.start}T00:00:00Z`;
  const to = span.endAt ?? `${span.end}T00:00:00Z`;
  return `ordered_at >= TIMESTAMPTZ ${q(from)} AND ordered_at < TIMESTAMPTZ ${q(to)}`;
}

export const WINDOWS: string[] = [];

async function checkBlock(
  block: LineData | BarData,
  data: DashboardData,
  scope: Scope,
  opts: { custom?: boolean } = {},
): Promise<string[]> {
  const out: string[] = [];
  const tag = `[${scope.label}] ${block.id}`;
  const facet = block.facet;
  if (facet === undefined) return [`${tag}: no facet`];
  const ww = windowWhere(block, data);
  if (!WINDOWS.includes(ww)) WINDOWS.push(ww);
  const where = `${scope.where} AND ${ww}`;
  const spec = BLOCKS.find((b) => b.id === block.id) as Record<string, unknown>;
  const metrics = spec.metrics as string[];
  const first = metrics[0] ?? "";
  const col = (spec.facet as string) ?? "country";
  const shownCats =
    block.axis.kind === "category" && spec.limit !== undefined
      ? ` AND ${inKeys(spec.by as string, block.axis.categories)}`
      : "";
  const totals = await oracle.rows(
    `SELECT ${col} AS k, ${SQL[first]} AS v FROM orders WHERE ${where}${shownCats} GROUP BY 1`,
  );
  const order = totals
    .map((r) => ({ k: (r.k ?? null) as Key, v: r.v === null ? null : Number(r.v) }))
    .sort((a, b) =>
      a.v === b.v ? keyCmp(a.k, b.k) : a.v === null ? 1 : b.v === null ? -1 : b.v - a.v,
    )
    .map((r) => r.k);
  const foldable = metrics.every((m) => FOLDABLE.has(m));
  const cut = order.length > 9 ? 8 : order.length;
  const rest = order.slice(cut);
  const shown = facet.panels.filter((p) => p.other === undefined).map((p) => p.key ?? null);
  const orderOk = JSON.stringify(shown) === JSON.stringify(order.slice(0, cut));
  const allNull = facet.panels.every((p) =>
    p.series.every((x) => x.values.every((v) => v === null)),
  );
  if (!orderOk && !(opts.custom && allNull))
    out.push(
      `${tag}: order ${JSON.stringify(shown)} vs SQL ${JSON.stringify(order.slice(0, cut))}`,
    );
  const otherPanel = facet.panels.find((p) => p.other !== undefined);
  if (rest.length > 0 && foldable && otherPanel?.other !== rest.length)
    out.push(`${tag}: Other ${otherPanel?.other} vs ${rest.length}`);
  if (rest.length > 0 && !foldable && (otherPanel || facet.omitted !== rest.length))
    out.push(
      `${tag}: non-additive Other=${Boolean(otherPanel)} omitted=${facet.omitted} vs ${rest.length}`,
    );
  if (rest.length === 0 && (otherPanel || facet.omitted))
    out.push(`${tag}: unexpected Other/omitted with ${order.length} values`);
  const time = block.axis.kind === "time";
  const positions: Key[] =
    block.axis.kind === "time"
      ? block.axis.buckets
      : block.axis.kind === "category"
        ? block.axis.categories
        : [];
  const posExpr = time ? MONTH : (spec.by as string);
  const split = spec.split as string | undefined;
  for (const panel of facet.panels) {
    const keys = panel.other === undefined ? [panel.key ?? null] : rest;
    if (panel.other !== undefined && !orderOk) continue;
    for (const s of panel.series) {
      const m = s.metric;
      if (opts.custom && !FOLDABLE.has(m) && s.values.every((v) => v === null)) continue;
      const splitCond = split ? inKeys(split, [s.splitValue ?? null]) : "TRUE";
      const rows = await oracle.rows(
        `SELECT ${posExpr} AS p, ${SQL[m]} AS v FROM orders WHERE ${inKeys(col, keys)} AND ${splitCond} AND ${where} GROUP BY 1`,
      );
      const truth = new Map(rows.map((r) => [String(r.p), r.v === null ? null : Number(r.v)]));
      positions.forEach((p, i) => {
        const got = s.values[i];
        const want = truth.get(String(p));
        if (got === null && spec.incomplete === "hide") {
          const whole = block.series.find((w) => w.key === s.key)?.values[i];
          if (whole === null) return;
        }
        if (!near(got, want, !truth.has(String(p))))
          out.push(`${tag} ${panel.label} ${s.label} @${p}: got ${got} want ${want}`);
      });
    }
    if (panel.totals) {
      const rows = await oracle.rows(
        `SELECT ${posExpr} AS p, ${SQL[first]} AS v FROM orders WHERE ${inKeys(col, keys)} AND ${where} GROUP BY 1`,
      );
      const truth = new Map(rows.map((r) => [String(r.p), r.v === null ? null : Number(r.v)]));
      positions.forEach((p, i) => {
        const got = panel.totals?.[i];
        if (!near(got, truth.get(String(p)), !truth.has(String(p))))
          out.push(`${tag} ${panel.label} TOTAL @${p}: got ${got} want ${truth.get(String(p))}`);
      });
      if (spec.stack === "percent") {
        for (const s of panel.series) {
          positions.forEach((p, i) => {
            const t = truth.get(String(p));
            const v = s.values[i];
            const share = s.share?.[i];
            if (
              t &&
              typeof v === "number" &&
              share !== undefined &&
              share !== null &&
              Math.abs(share - v / t) > 1e-9
            )
              out.push(`${tag} ${panel.label} ${s.label} SHARE @${p}: ${share} vs ${v / t}`);
          });
        }
      }
    }
  }
  return out;
}

function stateScope(key: string, state: SegmentData["states"][string]): Scope {
  const parts: string[] = [];
  for (const [col, vals] of Object.entries(state.select ?? {})) {
    if (vals.length > 0)
      parts.push(
        inKeys(
          col,
          vals.map((v) => v as Key),
        ),
      );
  }
  if (state.selected.includes("big")) parts.push("amount >= 150");
  return { label: key || "(none)", where: parts.length ? parts.join(" AND ") : "TRUE" };
}

const FULL = process.env.HM_SWEEP === "full";

const sampled = () =>
  Object.entries(seg?.states ?? {}).filter((_, i, all) => FULL || i === 0 || i === all.length - 1);

const faceted = (data: DashboardData) =>
  data.blocks.filter(
    (b): b is LineData | BarData => "facet" in b && (b as LineData).facet !== undefined,
  );

describe("faceted panels against SQL across filter states and periods", () => {
  it("builds", () => {
    const _diags = (
      (report as { diagnostics?: { code: string; severity: string; message: string }[] })
        .diagnostics ?? []
    ).filter((d) => d.severity !== "note");
    expect(code, JSON.stringify(report).slice(0, 3000)).toBe(0);
    expect(seg).toBeDefined();
  });

  it("every state x preset: panels equal SQL", async () => {
    const problems: string[] = [];
    let _checked = 0;
    for (const [key, state] of sampled()) {
      const scope = stateScope(key, state);
      const presets = Object.entries(state.periods?.presets ?? { default: state.data });
      for (const [preset, data] of presets) {
        for (const block of faceted(data)) {
          _checked++;
          problems.push(
            ...(await checkBlock(block, data, { ...scope, label: `${scope.label}|${preset}` })),
          );
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it("custom ranges: panels equal SQL", async () => {
    const problems: string[] = [];
    let _checked = 0;
    const ranges = [
      { start: "2026-02-10", end: "2026-04-20" },
      { start: "2026-05-01", end: "2026-06-01" },
    ];
    for (const [key, state] of sampled()) {
      const custom = state.periods?.custom;
      if (!custom) {
        problems.push(`${key}: no custom data`);
        continue;
      }
      const scope = stateScope(key, state);
      for (const range of ranges) {
        const data = customRangeDashboard(custom, "period", range);
        for (const block of faceted(data)) {
          _checked++;
          problems.push(
            ...(await checkBlock(
              block,
              data,
              { ...scope, label: `${scope.label}|${range.start}` },
              { custom: true },
            )),
          );
        }
      }
    }
    expect(problems).toEqual([]);
  });
});

describe("faceted panels against SQL for combined multi-select sets", () => {
  it("matches SQL over each combined set, panel order included", async () => {
    const problems: string[] = [];
    let checked = 0;
    const combine = (seg as unknown as { combine?: unknown })?.combine;
    const select = (
      seg as unknown as { selects?: { id: string; options: { key: string; value: string }[] }[] }
    ).selects?.find((s) => s.id === "channel");
    const sets = [
      ["Online store", "Marketplace"],
      ["Marketplace", "Retail partners", "Wholesale"],
      ["Online store", "Wholesale"],
    ].slice(0, FULL ? undefined : 1);
    for (const segments of ["", "big"]) {
      for (const set of sets) {
        const options = (select?.options ?? []).filter((o) => set.includes(String(o.value)));
        const state = combinedState(
          combine as never,
          stateKey([[]], segments),
          { channel: options.map((o) => o.key) },
          { channel: options.map((o) => o.value) as never },
        );
        if (!state) {
          problems.push(`no combined state ${set.join("+")}|${segments}`);
          continue;
        }
        const scope = {
          label: set.join("+") + (segments ? "|big" : ""),
          where: inKeys("channel", set) + (segments ? " AND amount >= 150" : ""),
        };
        for (const [preset, data] of Object.entries(
          state.periods?.presets ?? { default: state.data },
        )) {
          for (const block of faceted(data).filter((b) => b.withheld === undefined)) {
            checked++;
            problems.push(
              ...(await checkBlock(block, data, { ...scope, label: `${scope.label}|${preset}` })),
            );
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(0);
    expect(problems).toEqual([]);
  });
});
