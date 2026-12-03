import { readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type BlockData,
  combinedState,
  type SegmentData,
  stateKey,
} from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 900_000, hookTimeout: 900_000 });

const FULL = process.env.HM_SWEEP === "full";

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
const TZ = "America/New_York";
const LONG = `L${"x".repeat(3000)}`;
const ATTR = '" data-hm-option="US" onmouseover="alert(1)';
const NUL = "a\u0000b";
const NUL_TOKEN = "a<NUL>b";
const COUNTRIES = [
  "US",
  "Canada",
  "Mexico",
  "Brazil",
  "Japan",
  NUL,
  LONG,
  ATTR,
  "<b>x</b>",
  "",
  null,
];
const CHANNELS = ["Email", "Social", "Paid", "Search", "Direct"];
const LAST = "2026-06-29T15:37:00Z";
function orders(seed: number) {
  const r = rng(seed);
  const pick = <T>(l: readonly T[]) => l[Math.floor(r() * l.length)] as T;
  const cell = (v: string | null) => (v === null ? "" : JSON.stringify(v === NUL ? NUL_TOKEN : v));
  const rows = ["ordered_at,country,channel,status,amount,qty,customer"];
  const start = Date.parse("2025-03-01T00:00:00Z");
  const end = Date.parse(LAST);
  for (let i = 0; i < 2500; i++) {
    const at = i === 0 ? LAST : new Date(start + r() * (end - start)).toISOString();
    rows.push(
      [
        at,
        cell(pick(COUNTRIES)),
        pick(CHANNELS),
        pick(["paid", "paid", "refunded"]),
        r() < 0.03 ? "" : (Math.floor(r() * 30000) / 100).toFixed(2),
        String(1 + Math.floor(r() * 9)),
        `c${Math.floor(r() * 50)}`,
      ].join(","),
    );
  }
  return `${rows.join("\n")}\n`;
}
function bal(seed: number) {
  const r = rng(seed);
  const rows = ["t,country,balance"];
  const start = Date.parse("2025-03-01T00:00:00Z");
  for (let d = start; d <= Date.parse("2026-06-29T00:00:00Z"); d += 86400000) {
    const day = new Date(d).toISOString().slice(0, 10);
    const n = (d - start) / 86400000;
    for (const c of ["US", "Canada", "Mexico", "Japan", "Brazil"]) {
      if (c === "Mexico" && day > "2026-06-10") continue;
      if (c === "Japan" && n % 7 !== 0) continue;
      if (c === "Brazil" && n % 3 === 1) continue;
      rows.push(`${day},${c},${(Math.floor(r() * 100000) / 100).toFixed(2)}`);
    }
  }
  return `${rows.join("\n")}\n`;
}
function visits(seed: number) {
  const r = rng(seed);
  const rows = ["visited_at,page"];
  const start = Date.parse("2025-03-01T00:00:00Z");
  const end = Date.parse(LAST);
  for (let i = 0; i < 2000; i++)
    rows.push(`${new Date(start + r() * (end - start)).toISOString()},p${Math.floor(r() * 5)}`);
  return `${rows.join("\n")}\n`;
}

const PERIOD = {
  type: "period",
  id: "period",
  options: [
    "last_7_days",
    "last_30_days",
    "month_to_date",
    "quarter_to_date",
    "year_to_date",
    "last_12_months",
    "all_time",
  ],
  default: "last_30_days",
};
const KPIS = [
  "balance",
  "revenue",
  "orders",
  "avg_amount",
  "max_amount",
  "min_amount",
  "refund_rate",
  "units",
  "visits",
  "customers",
  "median_amount",
].map((m) => ({ type: "kpi", id: `k_${m}`, metric: m }));
const NONADD = ["customers", "median_amount"];
const BLOCKS = [
  ...KPIS,
  { type: "line", id: "trend", metrics: ["revenue"], grain: "day" },
  { type: "line", id: "weekly", metrics: ["orders", "max_amount"], grain: "week" },
  { type: "line", id: "visits_trend", metrics: ["visits"], grain: "day" },
  { type: "line", id: "bal_trend", metrics: ["balance"], grain: "week" },
  { type: "bar", id: "by_channel", metrics: ["revenue"], by: "channel", limit: 2 },
  {
    type: "table",
    id: "by_country",
    by: ["country"],
    metrics: ["revenue", "orders", "avg_amount", "min_amount"],
    limit: 3,
    other: true,
  },
];
const BLOCKS_DISTINCT = [
  { type: "kpi", id: "k_revenue", metric: "revenue" },
  { type: "table", id: "t_distinct", by: ["channel"], metrics: ["customers", "revenue"] },
  { type: "bar", id: "b_distinct", metrics: ["customers"], by: "channel" },
  { type: "line", id: "l_distinct", metrics: ["median_amount"], grain: "month" },
];
const COUNTRY = (extra: Record<string, unknown> = {}) => ({
  type: "select",
  id: "country",
  column: "country",
  multiple: true,
  ...extra,
});
const CHANNEL = (extra: Record<string, unknown> = {}) => ({
  type: "select",
  id: "channel",
  column: "channel",
  multiple: true,
  ...extra,
});
const dash = (filters: unknown[], blocks: unknown[] = BLOCKS) => ({
  title: "D",
  period: { asOf: "latest_data", range: "last_30_days", compare: "previous_period" },
  filters,
  blocks,
});

const US_CANADA = ["US", "Canada"];
const EMAIL_PAID = ["Email", "Paid"];
const SETS: string[][] = [
  US_CANADA,
  [NUL, LONG],
  [ATTR, "<b>x</b>", "Japan"],
  ["US", "Canada", "Mexico", "Brazil", "Japan", NUL, LONG, ATTR],
];
const CH_SETS = [EMAIL_PAID, ["Social", "Search", "Direct"]];

const DASHBOARDS: Record<string, unknown> = {
  d: dash([PERIOD, COUNTRY()]),
  d_single: dash([PERIOD, { ...COUNTRY(), multiple: false }]),
  ...Object.fromEntries(SETS.map((s, i) => [`d_set${i}`, dash([PERIOD, COUNTRY({ default: s })])])),
  two: dash([PERIOD, COUNTRY(), CHANNEL()]),
  ...Object.fromEntries(
    CH_SETS.map((c, i) => [
      `two_set${i}`,
      dash([PERIOD, COUNTRY({ default: US_CANADA }), CHANNEL({ default: c })]),
    ]),
  ),
  two_single: dash([PERIOD, COUNTRY({ default: ["Japan"] }), CHANNEL({ default: EMAIL_PAID })]),
  distinct: dash([PERIOD, COUNTRY()], BLOCKS_DISTINCT),
  distinct_set: dash([PERIOD, COUNTRY({ default: US_CANADA })], BLOCKS_DISTINCT),
  nop: {
    title: "N",
    period: { asOf: "latest_data", range: "month_to_date", compare: "previous_period" },
    filters: [COUNTRY()],
    blocks: BLOCKS,
  },
  nop_set: {
    title: "N",
    period: { asOf: "latest_data", range: "month_to_date", compare: "previous_period" },
    filters: [COUNTRY({ default: US_CANADA })],
    blocks: BLOCKS,
  },
  q: dash([PERIOD, { type: "select", id: "qty", column: "qty", multiple: true }]),
  q_set: dash([
    PERIOD,
    { type: "select", id: "qty", column: "qty", multiple: true, default: [2, 5, 7] },
  ]),
  plain: dash([PERIOD]),
  plain_single: dash([PERIOD, CHANNEL({ multiple: false })]),
};

let root: string;
let oracle: Oracle;
const pages = new Map<string, string>();

const seg = (name: string) => {
  const m = (pages.get(name) ?? "").match(
    /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s,
  );
  if (!m) throw new Error(`no states in ${name}`);
  return readSegments(JSON.parse(m[1] ?? "null")) as SegmentData;
};
const keysFor = (data: SegmentData, id: string, set: string[]) => {
  const options = data.selects?.find((s) => s.id === id)?.options ?? [];
  const picked = options.filter((o) => set.includes(String(o.value)));
  return { keys: picked.map((o) => o.key), values: picked.map((o) => o.value) };
};
const combo = (data: SegmentData, chosen: Record<string, string[]>, base?: string) => {
  const ch: Record<string, string[]> = {};
  const vals: Record<string, (string | number | boolean)[]> = {};
  for (const [id, set] of Object.entries(chosen)) {
    const k = keysFor(data, id, set);
    if (k.keys.length !== set.length)
      throw new Error(
        "missing options for " +
          id +
          ": " +
          JSON.stringify(set).slice(0, 80) +
          " got " +
          k.keys.length,
      );
    ch[id] = k.keys;
    vals[id] = k.values as never;
  }
  const b =
    base ??
    stateKey(
      (data.selects ?? []).map((s) =>
        data.combine?.selects.includes(s.id) ? [] : (ch[s.id] ?? []),
      ) as never,
      "",
    );
  const st = combinedState(data.combine as never, b, ch, vals as never);
  if (!st) throw new Error(`no combined state at base ${b}`);
  return st;
};
const shownState = (data: SegmentData, sizes: Record<string, number>) =>
  Object.values(data.states).find((s) =>
    Object.entries(sizes).every(([id, n]) => (s.select?.[id] ?? []).length === n),
  );
const strip = (blocks: BlockData[]) =>
  blocks.map((b) => {
    if (b.type === "kpi" && NONADD.includes(b.metric)) return { id: b.id };
    if (b.type === "kpi") return { ...b, presetOnly: undefined, singleOnly: undefined };
    return b;
  });
const diffBlocks = (label: string, got: BlockData[], want: BlockData[]) => {
  const out: string[] = [];
  const a = strip(got),
    b = strip(want);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = JSON.stringify(a[i]),
      y = JSON.stringify(b[i]);
    if (x !== y) {
      let j = 0;
      while (j < x.length && x[j] === y?.[j]) j++;
      out.push(
        label +
          " block " +
          (a[i] as { id?: string })?.id +
          " @" +
          j +
          ": got …" +
          x?.slice(Math.max(0, j - 120), j + 160) +
          " WANT …" +
          y?.slice(Math.max(0, j - 120), j + 160),
      );
    }
  }
  return out;
};
const canon = (x: unknown) =>
  JSON.stringify(x)
    .replace(/q_[0-9a-f]{16}/g, "Q")
    .replaceAll('"d_single"', '"d"')
    .replaceAll('"multiple":false', '"multiple":true');
const canonPeriods = (periods: SegmentData["states"][string]["periods"]) => {
  const custom = periods?.custom;
  if (custom === undefined) return canon(periods);
  return {
    presets: canon(periods?.presets),
    cubes: Object.values(custom.cubes).map(canon).sort(),
    queries: Object.values(custom.queries).map(canon).sort(),
    rest: canon({
      ...custom,
      cubes: 0,
      queries: 0,
      plan: { ...custom.plan, queries: custom.plan.queries.map(canon).sort() },
    }),
  };
};
const sqlOf = (set: string[]) =>
  "country IN (" +
  set
    .map((v) => `'${v.replaceAll("'", "''").replaceAll("\u0000", "' || chr(0) || '")}'`)
    .join(", ") +
  ")";

describe.skipIf(!FULL)("multiple select sets against exact builds, full sweep", () => {
  beforeAll(async () => {
    const o = { type: "aggregate", table: "orders", time: "ordered_at" };
    const project = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "sweep",
        timezone: TZ,
        sources: {
          orders: { type: "parquet", path: "data/orders.parquet" },
          visits: { type: "csv", path: "data/visits.csv" },
          bal: { type: "csv", path: "data/bal.csv", snapshot: "t" },
        },
      },
      "raw/orders.csv": orders(5),
      "data/visits.csv": visits(9),
      "data/bal.csv": bal(3),
      "metrics/balance.yaml": metric({
        type: "aggregate",
        table: "bal",
        time: "t",
        over_time: "last",
        aggregate: "sum",
        column: "balance",
      }),
      "metrics/revenue.yaml": metric({
        ...o,
        aggregate: "sum",
        column: "amount",
        filters: [{ column: "status", op: "eq", value: "paid" }],
      }),
      "metrics/orders.yaml": metric({ ...o, aggregate: "count" }),
      "metrics/refunds.yaml": metric({
        ...o,
        aggregate: "count",
        filters: [{ column: "status", op: "eq", value: "refunded" }],
      }),
      "metrics/refund_rate.yaml": metric(
        { type: "ratio", numerator: "refunds", denominator: "orders" },
        { type: "percent" },
      ),
      "metrics/avg_amount.yaml": metric({ ...o, aggregate: "avg", column: "amount" }),
      "metrics/max_amount.yaml": metric({ ...o, aggregate: "max", column: "amount" }),
      "metrics/min_amount.yaml": metric({ ...o, aggregate: "min", column: "amount" }),
      "metrics/units.yaml": metric({ ...o, aggregate: "sum", column: "qty" }),
      "metrics/customers.yaml": metric({ ...o, aggregate: "count_distinct", column: "customer" }),
      "metrics/median_amount.yaml": metric({ ...o, aggregate: "median", column: "amount" }),
      "metrics/visits.yaml": metric({
        type: "aggregate",
        table: "visits",
        time: "visited_at",
        aggregate: "count",
      }),
      ...Object.fromEntries(
        Object.entries(DASHBOARDS).map(([n, s]) => [`dashboards/${n}.yaml`, s]),
      ),
    });
    root = project.root;
    oracle = await Oracle.open();
    await oracle.run(
      "CREATE TABLE orders AS SELECT ordered_at, CASE WHEN country = '" +
        NUL_TOKEN +
        "' THEN 'a' || chr(0) || 'b' ELSE country END AS country, channel, status, amount, qty, customer FROM read_csv('" +
        path.join(root, "raw/orders.csv") +
        "', header = true, columns = {'ordered_at': 'TIMESTAMPTZ', 'country': 'VARCHAR', 'channel': 'VARCHAR', 'status': 'VARCHAR', 'amount': 'DECIMAL(18,2)', 'qty': 'INTEGER', 'customer': 'VARCHAR'})",
    );
    await oracle.run(`COPY orders TO '${path.join(root, "data/orders.parquet")}' (FORMAT parquet)`);
    const built = await buildProject(root);
    expect(built.code, JSON.stringify(built.report).slice(0, 3000)).toBe(0);
    for (const name of Object.keys(DASHBOARDS)) {
      const html = await readFile(path.join(root, "dist", name, "index.html"), "utf8");
      pages.set(name, html);
    }
  });
  afterAll(() => oracle?.close());

  it("combined vs exact build: every preset, every block", () => {
    const data = seg("d");
    const problems: string[] = [];
    SETS.forEach((set, i) => {
      const exact = shownState(seg(`d_set${i}`), { country: set.length });
      if (!exact) {
        problems.push(`no exact state set${i}`);
        return;
      }
      const st = combo(data, { country: set });
      problems.push(...diffBlocks(`set${i} page`, st.data.blocks, exact.data.blocks));
      for (const [p, d] of Object.entries(exact.periods?.presets ?? {}))
        problems.push(
          ...diffBlocks(`set${i} ${p}`, st.periods?.presets[p]?.blocks ?? [], d.blocks),
        );
    });
    expect(problems).toEqual([]);
  });
  it("KPIs vs SQL oracle in every preset", async () => {
    const data = seg("d");
    const problems: string[] = [];
    const SQL: Record<string, string> = {
      revenue: "coalesce(sum(amount) FILTER (WHERE status = 'paid'), 0)",
      orders: "count(*)",
      avg_amount: "avg(amount)",
      max_amount: "max(amount)",
      min_amount: "min(amount)",
      units: "coalesce(sum(qty),0)",
      refund_rate: "count(*) FILTER (WHERE status = 'refunded') / nullif(count(*), 0)",
    };
    for (const set of SETS) {
      const st = combo(data, { country: set });
      for (const [p, d] of Object.entries(st.periods?.presets ?? {})) {
        for (const b of d.blocks) {
          if (b.type !== "kpi") continue;
          if (NONADD.includes(b.metric)) {
            if (b.value !== null || b.previousValue != null || !b.presetOnly)
              problems.push(`${p} ${b.metric} shows ${b.value}/${b.previousValue}`);
            continue;
          }
          if (b.metric === "visits" || b.metric === "balance") continue;
          if (b.presetOnly) problems.push(`${p} ${b.metric} dashed`);
          for (const [span, v] of [
            [b.current, b.value],
            [b.previous, b.previousValue],
          ] as const) {
            if (!span) continue;
            const day = `CAST(timezone('${TZ}', ordered_at) AS DATE)`;
            const endAt = (span as { endAt?: string }).endAt;
            const upper = endAt
              ? `timezone('${TZ}', ordered_at) < TIMESTAMP '${endAt}'`
              : `${day} < DATE '${span.end}'`;
            const [row] = await oracle.rows(
              "SELECT " +
                SQL[b.metric] +
                " AS v FROM orders WHERE " +
                sqlOf(set) +
                " AND " +
                day +
                " >= DATE '" +
                span.start +
                "' AND " +
                upper,
            );
            const want = row?.v === null || row?.v === undefined ? null : Number(row.v);
            const ok =
              (v === null && want === null) ||
              (typeof v === "number" &&
                want !== null &&
                Math.abs(v - want) <= 1e-9 * Math.max(1, Math.abs(want)));
            if (!ok)
              problems.push(
                set.length +
                  " " +
                  p +
                  " " +
                  b.metric +
                  " " +
                  span.start +
                  ".." +
                  span.end +
                  ": " +
                  v +
                  " != " +
                  want,
              );
          }
        }
      }
    }
    expect(problems).toEqual([]);
  });
  it("two combined selects", () => {
    const data = seg("two");
    const problems: string[] = [];
    CH_SETS.forEach((c, i) => {
      const exact = shownState(seg(`two_set${i}`), {
        country: US_CANADA.length,
        channel: c.length,
      });
      if (!exact) {
        problems.push(`no exact two_set${i}`);
        return;
      }
      const st = combo(data, { country: US_CANADA, channel: c });
      for (const [p, d] of Object.entries(exact.periods?.presets ?? {}))
        problems.push(
          ...diffBlocks(`two${i} ${p}`, st.periods?.presets[p]?.blocks ?? [], d.blocks),
        );
    });
    const ex = shownState(seg("two_single"), { country: 1, channel: 2 });
    if (ex) {
      const st = combo(data, { country: ["Japan"], channel: EMAIL_PAID });
      for (const [p, d] of Object.entries(ex.periods?.presets ?? {}))
        problems.push(
          ...diffBlocks(`single+set ${p}`, st.periods?.presets[p]?.blocks ?? [], d.blocks),
        );
    } else problems.push("no two_single state");
    expect(problems).toEqual([]);
  });
  it("integer select column", () => {
    const data = seg("q");
    const exact = shownState(seg("q_set"), { qty: 3 });
    const st = combo(data, { qty: ["2", "5", "7"] });
    const problems: string[] = [];
    if (!exact) problems.push("no exact q_set");
    for (const [p, d] of Object.entries(exact?.periods?.presets ?? {}))
      problems.push(...diffBlocks(`qty ${p}`, st.periods?.presets[p]?.blocks ?? [], d.blocks));
    expect(problems).toEqual([]);
  });
  it("no period filter", () => {
    const st = combo(seg("nop"), { country: US_CANADA });
    const exact = shownState(seg("nop_set"), { country: 2 });
    const problems = diffBlocks("nop", st.data.blocks, exact?.data.blocks ?? []);
    expect(problems).toEqual([]);
  });
  it("All and singles identical to single select", () => {
    const m = seg("d"),
      s = seg("d_single");
    const problems: string[] = [];
    for (const [k, st] of Object.entries(s.states)) {
      const o = m.states[k];
      if (!o) {
        problems.push(`missing ${k.slice(0, 60)}`);
        continue;
      }
      if (canon(o.data) !== canon(st.data)) problems.push(`data differs ${k.slice(0, 60)}`);
      if (JSON.stringify(canonPeriods(o.periods)) !== JSON.stringify(canonPeriods(st.periods)))
        problems.push(`periods differ ${k.slice(0, 60)}`);
    }
    expect(problems).toEqual([]);
  });
});
