import path from "node:path";
import type {
  BarListData,
  DashboardData,
  TableData,
} from "@hatchmark/render/compiler/dashboard-data.js";
import { renderFragment } from "@hatchmark/render/page.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runPeriodData } from "../../src/compiler/period-build.js";
import { customRangeDashboard } from "../../src/compiler/period-data.js";
import { runSegmentData } from "../../src/compiler/segment-build.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { checkReferences } from "../../src/spec/index.js";
import { Oracle, removeProjects, run, writeProject } from "./fixture.js";

type Key = string | number | boolean | null;
type Row = { key: Key; v: number | null; rank: number | null };

const FULL = process.env.HM_SWEEP === "full";
const TZ = "America/New_York";
const pad = (n: number) => String(n).padStart(2, "0");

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
  "Netherlands",
  "Brazil",
  "India",
  "Spain",
  "Italy",
  "",
];
const CHANNELS = ["Online store", "Marketplace", "Retail partners", "Wholesale"];

function data(): Record<string, string> {
  const rand = rng(126);
  const quarter = (lo: number, hi: number) =>
    (Math.round((lo + rand() * (hi - lo)) * 4) / 4).toFixed(2);
  const ord = ["order_id,ordered_at,country,channel,status,amount,customer_id,store_id,mobile"];
  const push = (at: string, country: string, channel: string, status: string, amount: string) =>
    ord.push(
      [
        ord.length - 1,
        at,
        country,
        channel,
        status,
        amount,
        `c${Math.floor(rand() * 120)}`,
        1 + Math.floor(rand() * 12),
        rand() < 0.4,
      ].join(","),
    );
  for (let i = 0; i < 2400; i++) {
    const t =
      Date.UTC(2026, 9, 1) + Math.floor(rand() * (Date.UTC(2026, 11, 10) - Date.UTC(2026, 9, 1)));
    const at = `${new Date(t).toISOString().slice(0, 19)}Z`;
    const country = COUNTRIES[Math.floor(rand() ** 1.5 * COUNTRIES.length)] ?? "";
    const channel = CHANNELS[Math.floor(rand() ** 1.3 * CHANNELS.length)] ?? "";
    const refund = rand() < (channel === "Wholesale" ? 0.55 : 0.08);
    push(
      at,
      country,
      channel,
      refund ? "refunded" : "paid",
      (refund ? "-" : "") + quarter(10, 250),
    );
  }
  push("2026-11-10T15:00:00Z", "Refundia", "Marketplace", "refunded", "-80.00");
  push("2026-11-11T15:00:00Z", "Refundia", "Marketplace", "refunded", "-45.50");
  push("2026-11-12T15:00:00Z", "Zeroland", "Online store", "paid", "120.00");
  push("2026-11-13T15:00:00Z", "Zeroland", "Online store", "refunded", "-120.00");
  push("2026-11-01T04:30:00Z", "Edgeland", "Online store", "paid", "7.00");
  push("2026-11-01T03:59:00Z", "Edgeland", "Online store", "paid", "1000.00");
  push("2026-12-01T04:59:00Z", "Edgeland", "Online store", "paid", "8.00");
  push("2026-12-01T05:00:00Z", "Edgeland", "Online store", "paid", "5000.00");

  const ret = ["returned_on,country,amount"];
  for (let i = 0; i < 500; i++) {
    const d = new Date(Date.UTC(2026, 9, 1) + Math.floor(rand() * 70) * 86400e3)
      .toISOString()
      .slice(0, 10);
    ret.push([d, COUNTRIES[Math.floor(rand() ** 1.4 * 13)], quarter(5, 60)].join(","));
  }
  ret.push("2026-11-20,Iceland,40.00", "2026-12-05,Canada,1.00");

  const traps = ["at,cat,amount"];
  const t = (cat: string, amount: string, day = 5) =>
    traps.push(`2026-11-${pad(day)}T15:00:00Z,${cat},${amount}`);
  for (const [cat, amount] of [
    ["Alpha", "30"],
    ["alpha", "30"],
    ["Charlie", "30"],
    ["Bravo", "40"],
    ["item 10", "30"],
    ["item 9", "30"],
    ["Delta", "10"],
    ["Echo", "0"],
    ["Foxtrot", "-5"],
    ["Golf", "-30"],
    ['"(empty)"', "12"],
    ['"<b>&x</b>"" onmouseover=x"', "11"],
    ["Canada", "9"],
    ['"Canada "', "9"],
    ["NaNland", "3"],
    ["Infland", "2"],
    ["NegInfland", "1"],
  ] as const)
    t(cat, amount);
  t("", "30");
  t('""', "30");
  t("Point3a", "0.1");
  t("Point3a", "0.2", 6);
  t("Point3b", "0.3");
  t("Austin", "10.10");
  t("Austin", "20.20", 6);
  t("Boston", "30.30");
  traps.push("2026-12-03T15:00:00Z,Alpha,1");

  const huge = ["at,cat,big"];
  for (const [cat, big] of [
    ["H1", "9007199254740993"],
    ["H2", "9007199254740992"],
    ["H3", "9007199254740991"],
    ["H4", "-9007199254740993"],
  ])
    huge.push(`2026-11-07T15:00:00Z,${cat},${big}`);
  huge.push("2026-12-03T15:00:00Z,H1,1");

  const csv = (lines: string[]) => `${lines.join("\n")}\n`;
  return {
    "data/orders.csv": csv(ord),
    "data/returns.csv": csv(ret),
    "data/traps.csv": csv(traps),
    "data/huge.csv": csv(huge),
  };
}

const CONFIG = {
  version: 1,
  name: "Bar lists",
  dataDir: "data",
  metricsDir: "metrics",
  dashboardsDir: "dashboards",
  outDir: "dist",
  locale: "en-US",
  currency: "USD",
  timezone: TZ,
  anchors: { week: "sunday" },
  telemetry: false,
  sources: Object.fromEntries(
    ["orders", "returns", "traps", "huge"].map((s) => [s, { type: "csv", path: `data/${s}.csv` }]),
  ),
};

const usd = { type: "currency", currency: "USD" };
const num = { type: "number" };
const M = (label: string, body: Record<string, unknown>, format: unknown = usd) => ({
  label,
  format,
  better: "up",
  ...body,
});
const O = (label: string, body: Record<string, unknown>, format?: unknown) =>
  M(label, { type: "aggregate", table: "orders", time: "ordered_at", ...body }, format);
const paid = [{ column: "status", op: "eq", value: "paid" }];
const trapSql = (label: string, sql: string) =>
  M(label, { type: "sql", table: "traps", time: "at", sql, additive: false }, num);
const METRICS: Record<string, unknown> = {
  revenue: O("Revenue", { aggregate: "sum", column: "amount", filters: paid }),
  net: O("Net revenue", { aggregate: "sum", column: "amount" }),
  orders: O("Orders", { aggregate: "count" }, num),
  refunds_n: O(
    "Refunds",
    { aggregate: "count", filters: [{ column: "status", op: "eq", value: "refunded" }] },
    num,
  ),
  customers: O("Customers", { aggregate: "count_distinct", column: "customer_id" }, num),
  aov: O("AOV", { aggregate: "avg", column: "amount" }),
  max_amt: O("Largest order", { aggregate: "max", column: "amount" }),
  refund_rate: M(
    "Refund rate",
    { type: "ratio", numerator: "refunds_n", denominator: "orders" },
    { type: "percent" },
  ),
  returns_amt: M("Returns", {
    type: "aggregate",
    table: "returns",
    time: "returned_on",
    aggregate: "sum",
    column: "amount",
  }),
  return_rate: M(
    "Return rate",
    { type: "ratio", numerator: "returns_amt", denominator: "revenue" },
    { type: "percent" },
  ),
  trap_amt: M(
    "Trap amount",
    { type: "aggregate", table: "traps", time: "at", aggregate: "sum", column: "amount" },
    num,
  ),
  trap_nan: trapSql(
    "Trap special",
    "sum(amount) * max(CASE WHEN cat = 'NaNland' THEN 'nan'::DOUBLE WHEN cat = 'Infland' THEN 'inf'::DOUBLE WHEN cat = 'NegInfland' THEN '-inf'::DOUBLE ELSE 1 END)",
  ),
  big_sum: M(
    "Big",
    { type: "aggregate", table: "huge", time: "at", aggregate: "sum", column: "big" },
    num,
  ),
};

const PERIOD = { asOf: "2026-12-15", range: "last_complete_month", compare: "none" };
const WIN = { start: "2026-11-01", end: "2026-12-01" };
type Block = { type: string; id: string; [k: string]: unknown };
const BL = (id: string, metric: string, by: string, extra = {}): Block => ({
  type: "bar_list",
  id,
  metric,
  by,
  ...extra,
});
const TB = (id: string, metric: string, by: string): Block => ({
  type: "table",
  id,
  metrics: [metric],
  by: [by],
  limit: 1000,
});

const ORDER_METRICS = ["revenue", "net", "orders", "customers", "aov", "max_amt", "refund_rate"];
const MULTI = ["returns_amt", "return_rate"];
const BYS = ["country", "channel", "store_id", "mobile"];
const MAIN: Block[] = [
  ...ORDER_METRICS.flatMap((m) =>
    (FULL ? BYS : ["country", "store_id"]).flatMap((by) => [
      BL(`d_${m}_${by}`, m, by, { limit: 50 }),
      BL(`a_${m}_${by}`, m, by, { limit: 50, order: "asc" }),
    ]),
  ),
  ...MULTI.flatMap((m) => [
    BL(`d_${m}`, m, "country", { limit: 50 }),
    BL(`a_${m}`, m, "country", { limit: 50, order: "asc" }),
    TB(`t_${m}`, m, "country"),
  ]),
  BL("traps", "trap_amt", "cat", { limit: 50 }),
  BL("traps_asc", "trap_amt", "cat", { limit: 50, order: "asc" }),
  BL("nan", "trap_nan", "cat", { limit: 50 }),
  BL("nan_asc", "trap_nan", "cat", { limit: 50, order: "asc" }),
  BL("big", "big_sum", "cat", { limit: 50 }),
  ...[1, 2, 3, 4, 5, 23, 24, 25, 50].map((n) => BL(`lim${n}`, "trap_amt", "cat", { limit: n })),
  BL("default", "revenue", "country"),
  BL("orders_by_id", "net", "order_id"),
];

const sel = (id: string, column: string, value: unknown, multiple = false) => ({
  type: "select",
  id,
  column,
  ...(multiple ? { multiple } : {}),
  default: value,
});
const PERIOD_FILTER = {
  type: "period",
  id: "period",
  options: [{ last_complete: "month" }, { last: 7, unit: "day" }, { to_date: "month" }, "all_time"],
  default: { last_complete: "month" },
};
const LISTED = ["revenue", "net", "orders", "customers", "aov", "refund_rate"];
const DASHBOARDS: Record<string, unknown> = {
  main: { title: "Main", period: PERIOD, blocks: MAIN },
  mixed: {
    title: "A filter one source cannot take",
    period: PERIOD,
    filters: [sel("ch", "channel", "Marketplace")],
    blocks: [BL("mixed", "return_rate", "country")],
  },
  one: {
    title: "One channel",
    period: PERIOD,
    filters: [sel("ch", "channel", "Marketplace")],
    blocks: LISTED.map((m) => BL(m, m, "country", { limit: 50 })),
  },
  many: {
    title: "Two channels and one store",
    period: PERIOD,
    filters: [sel("ch", "channel", ["Online store", "Wholesale"], true), sel("st", "store_id", 3)],
    blocks: LISTED.map((m) => BL(m, m, "country", { limit: 50 })),
  },
  self: {
    title: "Filter on by",
    period: PERIOD,
    filters: [sel("c", "country", "Canada")],
    blocks: [BL("self", "revenue", "country")],
  },
  nothing: {
    title: "No match",
    period: PERIOD,
    filters: [sel("c", "country", "Atlantis")],
    blocks: [BL("none", "revenue", "country")],
  },
  empty: {
    title: "Empty",
    period: { asOf: "2027-03-15", range: "month_to_date", compare: "none" },
    blocks: [BL("none", "revenue", "country")],
  },
  segments: {
    title: "Segments",
    period: PERIOD,
    filters: [{ type: "segment", id: "segments", segments: ["online", "big"] }],
    blocks: LISTED.map((m) => BL(m, m, "country", { limit: 50 })),
  },
  periods: {
    title: "Periods",
    period: PERIOD,
    filters: [PERIOD_FILTER],
    blocks: ["revenue", "net", "orders", "customers", "refund_rate", "trap_amt"].map((m) =>
      BL(m, m, m === "trap_amt" ? "cat" : "country", { limit: 50 }),
    ),
  },
};
const SEGMENTS: Record<string, unknown> = {
  online: { label: "Online", filters: [{ column: "channel", op: "eq", value: "Online store" }] },
  big: { label: "Big orders", filters: [{ column: "amount", op: "gte", value: 100 }] },
};

let oracle: Oracle;
let root: string;
let project: Awaited<ReturnType<typeof writeProject>>["project"];
let loadDiagnostics: unknown[];
const built: Record<string, Awaited<ReturnType<typeof run>>> = {};
const file = (t: string) => path.join(root, "data", `${t}.csv`);
const local = (col: string) => `(CAST("${col}" AS TIMESTAMPTZ) AT TIME ZONE '${TZ}')`;
const SOURCES: Record<string, { time: string; date?: boolean }> = {
  orders: { time: "ordered_at" },
  returns: { time: "returned_on", date: true },
  traps: { time: "at" },
  huge: { time: "at" },
};

function windowSql(table: string, w: { start: string; end: string }): string {
  const s = SOURCES[table] as { time: string; date?: boolean };
  const t = s.date ? `CAST(${s.time} AS TIMESTAMP)` : local(s.time);
  return `${t} >= TIMESTAMP '${w.start}' AND ${t} < TIMESTAMP '${w.end}'`;
}

const PAID = "coalesce(sum(amount) FILTER (WHERE status = 'paid'), 0)";
const ORDER_SQL: Record<string, string> = {
  revenue: PAID,
  net: "sum(amount)",
  orders: "count(*)",
  refunds_n: "count(*) FILTER (WHERE status = 'refunded')",
  customers: "count(DISTINCT customer_id)",
  aov: "avg(amount)",
  max_amt: "max(amount)",
  refund_rate: "count(*) FILTER (WHERE status = 'refunded') / count(*)",
};
const READS: Record<string, string> = {
  revenue: "status = 'paid'",
  refunds_n: "status = 'refunded'",
};

async function grouped(
  table: string,
  expr: string,
  by: string,
  w: { start: string; end: string },
  where = "TRUE",
) {
  const rows = await oracle.rows(
    "SELECT " +
      by +
      " AS k, CAST(" +
      expr +
      " AS DOUBLE) AS v FROM read_csv('" +
      file(table) +
      "') WHERE " +
      windowSql(table, w) +
      " AND (" +
      where +
      ") GROUP BY " +
      by,
  );
  return new Map(rows.map((r) => [r.k as Key, (r.v as number | null) ?? null]));
}

async function metricValues(
  metric: string,
  by: string,
  w: { start: string; end: string },
  where = "TRUE",
) {
  const reads = (m: string) => `(${where}) AND ${READS[m] ?? "TRUE"}`;
  if (metric in ORDER_SQL) {
    return grouped("orders", ORDER_SQL[metric] as string, by, w, reads(metric));
  }
  const orders = await grouped("orders", PAID, by, w, reads("revenue"));
  const returns = await grouped("returns", "sum(amount)", by, w, where);
  const keys = new Set([...orders.keys(), ...returns.keys()]);
  const out = new Map<Key, number | null>();
  for (const k of keys) {
    const rev = orders.get(k) ?? 0;
    const ret = returns.get(k) ?? 0;
    if (metric === "returns_amt") {
      if (returns.has(k)) out.set(k, ret);
    } else if (metric === "return_rate") out.set(k, rev === 0 ? null : ret / rev);
  }
  return out;
}

const collate = new Intl.Collator("en-US", { numeric: true }).compare;
function tieBreak(a: Key, b: Key): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  if (typeof a !== typeof b) return typeof a < typeof b ? -1 : 1;
  if (typeof a === "string" && typeof b === "string") return collate(a, b) || (a < b ? -1 : 1);
  return a < b ? -1 : 1;
}

function expected(values: Map<Key, number | null>, order: "asc" | "desc"): Row[] {
  const valued = [...values]
    .filter(([, v]) => v !== null && Number.isFinite(v))
    .map(([k, v]) => [k, Number.isInteger(v) ? v : Number((v as number).toPrecision(15))]) as [
    Key,
    number,
  ][];
  const missing = [...values].filter(([, v]) => v === null || !Number.isFinite(v)).map(([k]) => k);
  const dir = order === "desc" ? -1 : 1;
  valued.sort(([ka, a], [kb, b]) => (a === b ? tieBreak(ka, kb) : a < b ? -dir : dir));
  const rows: Row[] = valued.map(([key, v]) => ({
    key,
    v,
    rank: 1 + valued.filter(([, o]) => (order === "desc" ? o > v : o < v)).length,
  }));
  return [...rows, ...missing.sort(tieBreak).map((key) => ({ key, v: null, rank: null }))];
}

function list(d: DashboardData | undefined, id: string): BarListData {
  const b = d?.blocks.find((x) => x.id === id);
  if (b?.type !== "bar_list") throw new Error(`no bar list ${id}`);
  return b;
}

function same(actual: number | null, want: number | null): boolean {
  if (want === null || actual === null) return actual === want;
  return Math.abs(actual - want) <= 1e-9 * Math.max(1, Math.abs(want));
}

function diff(b: BarListData, want: Row[], limit: number): string[] {
  const shown = want.slice(0, limit);
  const problems: string[] = [];
  if (b.rows.length !== shown.length)
    problems.push(`${b.id}: ${b.rows.length} rows, want ${shown.length}`);
  shown.forEach((w, i) => {
    const r = b.rows[i];
    if (r === undefined) return;
    if (r.key !== w.key || !same(r.value, w.v) || (r.rank ?? null) !== w.rank)
      problems.push(
        b.id +
          "[" +
          i +
          "]: got " +
          JSON.stringify([r.key, r.value, r.rank ?? null]) +
          " want " +
          JSON.stringify([w.key, w.v, w.rank]),
      );
  });
  if (b.more !== want.length - shown.length)
    problems.push(`${b.id}: more ${b.more} want ${want.length - shown.length}`);
  return problems;
}

async function check(
  d: DashboardData | undefined,
  id: string,
  w = WIN,
  where = "TRUE",
  limit = 50,
) {
  const b = list(d, id);
  const metric = b.metric;
  const values =
    metric.startsWith("trap") || metric === "big_sum"
      ? await grouped(
          metric === "big_sum" ? "huge" : "traps",
          metric === "big_sum" ? "sum(big)" : "sum(amount)",
          b.column,
          w,
          where,
        )
      : await metricValues(metric, b.column, w, where);
  return diff(b, expected(values, b.order), limit);
}

async function periodData() {
  const config = project.config.spec;
  const base = built.periods?.data;
  if (config === undefined || base === undefined) throw new Error("no periods");
  const executor = await createDuckDbExecutor({ root, config });
  try {
    return await runPeriodData(project, "periods", executor, base);
  } finally {
    await executor.close();
  }
}

beforeAll(async () => {
  oracle = await Oracle.open();
  const written = await writeProject({
    "hatchmark.yaml": CONFIG,
    ...data(),
    ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => [`metrics/${n}.yaml`, m])),
    ...Object.fromEntries(Object.entries(SEGMENTS).map(([n, s]) => [`segments/${n}.yaml`, s])),
    ...Object.fromEntries(Object.entries(DASHBOARDS).map(([n, d]) => [`dashboards/${n}.yaml`, d])),
  });
  root = written.root;
  project = written.project;
  loadDiagnostics = written.diagnostics;
  for (const name of Object.keys(DASHBOARDS)) built[name] = await run(root, project, name);
}, 120_000);
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

describe("bar_list rows against an independent SQL oracle", () => {
  it("loads and builds every dashboard without errors", () => {
    expect(loadDiagnostics).toEqual([]);
    expect(built.mixed?.diagnostics.map((d) => d.code)).toEqual(["HM2013"]);
    expect(checkReferences(project).map((d) => [d.code, d.file])).toEqual([
      ["HM2013", "dashboards/mixed.yaml"],
      ["HM4041", "dashboards/periods.yaml"],
    ]);
    for (const [name, b] of Object.entries(built))
      if (name !== "mixed")
        expect([name, b.diagnostics.filter((d) => d.severity === "error")]).toEqual([name, []]);
  });

  it("matches SQL for every order metric, by column and direction", async () => {
    const problems: string[] = [];
    for (const b of (DASHBOARDS.main as { blocks: Block[] }).blocks)
      if (
        b.type === "bar_list" &&
        (ORDER_METRICS.includes(b.metric as string) || MULTI.includes(b.metric as string))
      )
        problems.push(
          ...(await check(
            built.main?.data,
            b.id,
            WIN,
            "TRUE",
            (b.limit as number | undefined) ?? 10,
          )),
        );
    expect(problems).toEqual([]);
  });

  it("agrees with the table block for metrics that join two sources", () => {
    for (const m of MULTI) {
      const t = built.main?.data?.blocks.find((x) => x.id === `t_${m}`) as TableData;
      const fromTable = new Map(
        t.rows.filter((r) => r.kind === undefined).map((r) => [r.keys[0], r.values[m] ?? null]),
      );
      const b = list(built.main?.data, `d_${m}`);
      const listed = new Map<unknown, unknown>(b.rows.map((r) => [r.key, r.value]));
      expect(listed).toEqual(new Map([...fromTable].filter(([k]) => listed.has(k))));
      const unread = [...fromTable].filter(([k]) => !listed.has(k));
      expect([m, unread.every(([, v]) => v === null)]).toEqual([m, true]);
    }
  });

  it("ranks ties, zero, negatives, look-alike labels and the empty key like SQL", async () => {
    expect(await check(built.main?.data, "traps")).toEqual([]);
    expect(await check(built.main?.data, "traps_asc")).toEqual([]);
  });

  it("respects every limit and counts the rest", async () => {
    const problems: string[] = [];
    for (const n of [1, 2, 3, 4, 5, 23, 24, 25, 50])
      problems.push(...(await check(built.main?.data, `lim${n}`, WIN, "TRUE", n)));
    expect(problems).toEqual([]);
    expect(list(built.main?.data, "default").rows.length).toBe(10);
  });

  it("keeps BIGINT sums past 2^53 in order", async () => {
    expect(await check(built.main?.data, "big")).toEqual([]);
  });

  it("does not let NaN or infinite values scramble the order", () => {
    for (const id of ["nan", "nan_asc"]) {
      const b = list(built.main?.data, id);
      const finite = b.rows.filter((r) => typeof r.value === "number" && Number.isFinite(r.value));
      const vals = finite.map((r) => r.value as number);
      const sorted = [...vals].sort((x, y) => (b.order === "desc" ? y - x : x - y));
      expect([id, vals]).toEqual([id, sorted]);
      const firstOdd = b.rows.findIndex(
        (r) => r.value === null || !Number.isFinite(r.value as number),
      );
      const lastFinite = b.rows
        .map((r) => typeof r.value === "number" && Number.isFinite(r.value))
        .lastIndexOf(true);
      if (firstOdd !== -1) expect([id, firstOdd > lastFinite]).toEqual([id, true]);
    }
  });

  it("applies single and multiple select filters, a filter on by, and a filter matching nothing", async () => {
    const problems: string[] = [];
    for (const m of LISTED) {
      problems.push(...(await check(built.one?.data, m, WIN, "channel = 'Marketplace'")));
      problems.push(
        ...(await check(
          built.many?.data,
          m,
          WIN,
          "channel IN ('Online store', 'Wholesale') AND store_id = 3",
        )),
      );
    }
    problems.push(...(await check(built.self?.data, "self", WIN, "country = 'Canada'")));
    expect(problems).toEqual([]);
    const none = list(built.nothing?.data, "none");
    expect([none.rows, none.more]).toEqual([[], 0]);
    const empty = list(built.empty?.data, "none");
    expect([empty.rows, empty.more, empty.empty]).toEqual([[], 0, "no_data"]);
  });

  it("matches SQL in every segment combination", async () => {
    const config = project.config.spec;
    if (config === undefined || built.segments?.data === undefined) throw new Error("no segments");
    const executor = await createDuckDbExecutor({ root, config });
    try {
      const result = await runSegmentData(project, "segments", executor, built.segments.data);
      expect(result.diagnostics).toEqual([]);
      const where: Record<string, string> = {
        online: "channel = 'Online store'",
        big: "amount >= 100",
      };
      const problems: string[] = [];
      for (const state of Object.values(result.data?.states ?? {})) {
        const clause = state.selected.map((s) => where[s]).join(" AND ") || "TRUE";
        for (const m of LISTED) {
          problems.push(
            ...(await check(state.data, m, WIN, clause)).map(
              (p) => `${state.selected.join("+")} ${p}`,
            ),
          );
        }
      }
      expect(problems).toEqual([]);
    } finally {
      await executor.close();
    }
  });

  it("matches SQL for every period preset and for custom ranges", async () => {
    const periods = await periodData();
    expect(periods.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const p = periods.data;
    if (p === undefined) throw new Error("no period data");
    const problems: string[] = [];
    const ids = ["revenue", "net", "orders", "customers", "refund_rate", "trap_amt"];
    for (const [key, preset] of Object.entries(p.presets)) {
      for (const id of ids) {
        const b = list(preset, id);
        const w = b.window ? { start: b.window.start, end: b.window.end } : undefined;
        if (w === undefined) continue;
        problems.push(...(await check(preset, id, w)).map((x) => `${key} ${x}`));
      }
    }
    const custom = p.custom;
    expect(custom).toBeDefined();
    const windows = [
      { start: "2026-11-05", end: "2026-11-20" },
      { start: "2026-11-01", end: "2026-11-02" },
      { start: "2026-10-20", end: "2026-11-08" },
      ...(FULL
        ? [
            { start: "2026-10-01", end: "2026-12-01" },
            { start: "2026-11-29", end: "2026-12-01" },
          ]
        : []),
    ];
    for (const w of windows) {
      if (custom === undefined || w.start < custom.span.start || w.end > custom.span.end) continue;
      const d = customRangeDashboard(custom, p.filter, w);
      for (const id of ids) {
        if (custom.presetOnly.includes(list(d, id).metric)) continue;
        problems.push(...(await check(d, id, w)).map((x) => `${w.start}..${w.end} ${x}`));
      }
    }
    expect(problems).toEqual([]);
  });
});

describe("bar_list ties on the custom range path", () => {
  it("ranks equal currency totals as one tie whether a preset or a custom range computes them", async () => {
    const p = (await periodData()).data;
    if (p?.custom === undefined) throw new Error("no custom range data");
    const pick = (b: BarListData) =>
      b.rows.filter((r) => r.key === "Austin" || r.key === "Boston").map((r) => [r.key, r.rank]);
    const preset = pick(list(built.periods?.data, "trap_amt"));
    const custom = pick(list(customRangeDashboard(p.custom, p.filter, WIN), "trap_amt"));
    expect(preset).toEqual([
      ["Austin", 3],
      ["Boston", 3],
    ]);
    expect(custom).toEqual(preset);
  });
});

describe("bar_list rendering of the same data", () => {
  it("escapes names, shows every rank, and counts what is hidden", () => {
    const d = built.main?.data as DashboardData;
    const html = renderFragment(d);
    expect(html).not.toContain("<b>&x</b>");
    const lim5 = list(d, "lim5");
    expect(html).toContain(`top 5 of ${5 + lim5.more}`);
    expect(html).toContain(`${lim5.more} more categories not shown.`);
  });

  it("states the same count of categories in the subtitle and the note, in the page locale", () => {
    for (const locale of ["en-US", "de-DE"]) {
      const d = { ...(built.main?.data as DashboardData), locale };
      const b = list(d, "orders_by_id");
      expect(b.more).toBeGreaterThan(1000);
      const html = renderFragment({ ...d, blocks: [b] });
      const total = (b.rows.length + b.more).toLocaleString(locale);
      const more = b.more.toLocaleString(locale);
      expect([locale, html.includes(`top 10 of ${total}`)]).toEqual([locale, true]);
      expect([locale, html.includes(`${more} more categories not shown.`)]).toEqual([locale, true]);
    }
  });

  it("shows the ranks the data holds, blank for missing values", () => {
    const d = built.main?.data as DashboardData;
    const b = list(d, "nan");
    const html = renderFragment({ ...d, blocks: [b] });
    const ranks = [...html.matchAll(/<span class="hm-ml-k">(\d*)<\/span>/g)].map((m) => m[1]);
    expect(ranks).toEqual(b.rows.map((r) => (r.rank === undefined ? "" : String(r.rank))));
  });
});
