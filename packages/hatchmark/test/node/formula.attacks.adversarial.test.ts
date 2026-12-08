import { readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  crossKey,
  customRangeDashboard,
  type DashboardData,
  type KpiData,
  type LineData,
  runDashboardBindings,
  type SegmentData,
  type TableData,
} from "../../src/compiler/index.js";
import { createHatchmarkServer } from "../../src/mcp/index.js";
import { createDuckDbExecutor, nodeMcpHost } from "../../src/node/index.js";
import { PROJECT_DEFAULTS, type Project } from "../../src/spec/index.js";
import {
  buildProject,
  checkProject,
  metric,
  Oracle,
  removeProjects,
  run,
  writeProject,
} from "./fixture.js";

vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

type Value = number | null;
type Span = { start: string; end: string; endAt?: string };

let seed = 1328;
const rnd = () => {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
  return seed / 2 ** 32;
};
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
const REGIONS = ["West", "East", "South", ""] as const;
const at = (day: number, hour: number) =>
  new Date(Date.UTC(2025, 9, 1) + day * 86_400_000 + hour * 3_600_000).toISOString();

const ORDERS = ["ordered_at,channel,region,tier,customer,amount,adj"];
for (let i = 0; i < 500; i++) {
  const amount =
    rnd() < 0.05 ? "" : String(Math.round((rnd() * 400 - (rnd() < 0.1 ? 450 : 0)) * 100) / 100);
  ORDERS.push(
    [
      at(Math.floor(rnd() * 286), Math.floor(rnd() * 24)),
      pick(["web", "store"]),
      pick(REGIONS),
      pick(["gold", "silver"]),
      "c" + Math.floor(rnd() * 25),
      amount,
      0,
    ].join(","),
  );
}
ORDERS.push("2026-05-10T10:00:00Z,web,West,gold,c1,10,5");
ORDERS.push("2026-05-11T10:00:00Z,store,East,silver,c2,20,-5");
ORDERS.push("2026-07-14T18:00:00Z,web,South,gold,c3,7,0");
const REFUNDS = ["refunded_at,channel,region,amount"];
for (let i = 0; i < 200; i++) {
  REFUNDS.push(
    [
      at(Math.floor(rnd() * 262), Math.floor(rnd() * 24)),
      pick(["web", "store"]),
      pick([...REGIONS, "North"]),
      rnd() < 0.05 ? "" : String(Math.round(rnd() * 120 * 100) / 100),
    ].join(","),
  );
}
REFUNDS.push("2026-06-20T15:00:00Z,web,West,3");

const div = (a: Value, b: Value): Value => (a === null || b === null || b === 0 ? null : a / b);
const sub = (a: Value, b: Value): Value => (a === null || b === null ? null : a - b);
const add = (a: Value, b: Value): Value => (a === null || b === null ? null : a + b);
const mul = (a: Value, b: Value): Value => (a === null || b === null ? null : a * b);

type L = {
  revenue: Value;
  orders_n: Value;
  customers: Value;
  web_revenue: Value;
  refunds: Value;
  adj: Value;
};
const LAGGY = new Set(["net", "f_cover", "cover", "f_ratio", "f_nested"]);
const F: Record<string, (l: L) => Value> = {
  net: (l) => sub(l.revenue, l.refunds),
  f_cover: (l) => div(l.revenue, l.refunds),
  cover: (l) => div(l.revenue, l.refunds),
  f_ratio: (l) => sub(mul(div(l.revenue, l.orders_n), 2), div(l.refunds, l.customers)),
  f_nested: (l) =>
    add(
      sub(mul(div(l.revenue, l.orders_n), 2), div(l.refunds, l.customers)),
      mul(sub(l.revenue, l.refunds), 0.5),
    ),
  f_share: (l) => div(l.web_revenue, l.revenue),
  f_cd: (l) => add(mul(l.customers, 3), 1000),
  f_zero: (l) => div(l.revenue, l.adj),
  customers: (l) => l.customers,
};
const NON_FOLDABLE = new Set(["f_ratio", "f_nested", "f_cd", "customers"]);
const FORMULA_EXPR: Record<string, string> = {
  net: "revenue - refunds",
  f_cover: "revenue / refunds",
  f_ratio: "aov * 2 - refunds / customers",
  f_nested: "f_ratio + net * 0.5",
  f_share: "web_revenue / revenue",
  f_cd: "customers * 3 + 1000",
  f_zero: "revenue / adj",
};
const KPIS = ["net", "f_cover", "cover", "f_ratio", "f_nested", "f_share", "f_cd", "f_zero"];
const agg = (table: string, time: string, extra: Record<string, unknown>) =>
  metric({ type: "aggregate", table, time, ...extra });

const files: Record<string, unknown> = {
  "hatchmark.yaml": {
    ...PROJECT_DEFAULTS,
    name: "Attacks",
    timezone: "UTC",
    sources: {
      orders: { type: "csv", path: "data/orders.csv" },
      refunds: { type: "csv", path: "data/refunds.csv" },
    },
    query: { columns: { orders: ["region", "channel", "tier"], refunds: ["region", "channel"] } },
  },
  "data/orders.csv": ORDERS.join("\n") + "\n",
  "data/refunds.csv": REFUNDS.join("\n") + "\n",
  "segments/web.yaml": { label: "Web", filters: [{ column: "channel", op: "eq", value: "web" }] },
  "metrics/revenue.yaml": agg("orders", "ordered_at", { aggregate: "sum", column: "amount" }),
  "metrics/adj.yaml": agg("orders", "ordered_at", { aggregate: "sum", column: "adj" }),
  "metrics/orders_n.yaml": agg("orders", "ordered_at", { aggregate: "count" }),
  "metrics/customers.yaml": agg("orders", "ordered_at", {
    aggregate: "count_distinct",
    column: "customer",
  }),
  "metrics/web_revenue.yaml": agg("orders", "ordered_at", {
    aggregate: "sum",
    column: "amount",
    filters: [{ column: "channel", op: "eq", value: "web" }],
  }),
  "metrics/refunds.yaml": agg("refunds", "refunded_at", { aggregate: "sum", column: "amount" }),
  "metrics/aov.yaml": metric({ type: "ratio", numerator: "revenue", denominator: "orders_n" }),
  "metrics/cover.yaml": metric({ type: "ratio", numerator: "revenue", denominator: "refunds" }),
  ...Object.fromEntries(
    Object.entries(FORMULA_EXPR).map(([n, expr]) => [
      "metrics/" + n + ".yaml",
      metric(
        { label: n, type: "formula", expr },
        n === "f_share"
          ? { type: "percent" }
          : n === "net"
            ? { type: "currency", currency: "USD" }
            : { type: "number" },
      ),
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
      ...KPIS.map((n) => ({ type: "kpi", id: "k_" + n, metric: n })),
      {
        type: "kpi",
        id: "k_title",
        metric: "revenue",
        title: "Revenue, net {{net}} share {{f_share}}",
      },
      { type: "line", id: "trend", metrics: ["net", "f_share"], grain: "month" },
      {
        type: "table",
        id: "t",
        by: ["region"],
        metrics: ["net", "f_cd", "f_ratio", "f_nested", "customers", "f_zero", "f_share"],
        limit: 2,
        other: true,
      },
      {
        type: "table",
        id: "t2",
        by: ["region", "channel"],
        metrics: ["net", "f_cd", "f_zero"],
        subtotals: true,
        limit: 1,
        other: true,
      },
    ],
  },
  "dashboards/sel.yaml": {
    title: "Sel",
    period: { asOf: "2026-07-15", range: { last_complete: "quarter" }, compare: "previous_period" },
    filters: [{ type: "select", id: "region", label: "Region", column: "region", multiple: true }],
    blocks: [
      ...KPIS.map((n) => ({ type: "kpi", id: "k_" + n, metric: n })),
      {
        type: "table",
        id: "t",
        by: ["channel"],
        metrics: ["net", "f_cd", "f_ratio", "f_share", "f_zero"],
      },
      { type: "table", id: "t2", by: ["channel"], metrics: ["net"] },
    ],
  },
  "dashboards/cross.yaml": {
    title: "Cross",
    period: { asOf: "2026-07-15", range: "last_12_months", compare: "none" },
    blocks: [
      { type: "bar_list", id: "by_tier", metric: "revenue", by: "tier" },
      { type: "bar_list", id: "by_channel", metric: "revenue", by: "channel" },
      ...KPIS.map((n) => ({ type: "kpi", id: "k_" + n, metric: n })),
      { type: "table", id: "t", by: ["region"], metrics: ["net", "f_cd", "f_share", "cover"] },
    ],
  },
};

let root = "";
let project: Project;
let oracle: Oracle;
let H_ORD = "";
let H_REF = "";

beforeAll(async () => {
  const written = await writeProject(files);
  root = written.root;
  project = written.project;
  oracle = await Oracle.open();
  await oracle.run(
    "CREATE TABLE o AS SELECT * FROM read_csv('" +
      path.join(root, "data/orders.csv") +
      "', types = {'region': 'VARCHAR', 'amount': 'DOUBLE', 'adj': 'DOUBLE', 'ordered_at': 'TIMESTAMP'})",
  );
  await oracle.run(
    "CREATE TABLE r AS SELECT * FROM read_csv('" +
      path.join(root, "data/refunds.csv") +
      "', types = {'region': 'VARCHAR', 'amount': 'DOUBLE', 'refunded_at': 'TIMESTAMP'})",
  );
  const [h] = await oracle.rows(
    "SELECT strftime(max(ordered_at), '%Y-%m-%dT%H:%M:%S') ho, (SELECT strftime(max(refunded_at), '%Y-%m-%dT%H:%M:%S') FROM r) hr FROM o",
  );
  H_ORD = String(h?.ho);
  H_REF = String(h?.hr);
});
afterAll(async () => {
  oracle?.close();
  await removeProjects();
});

const lit = (v: unknown) => (v === null ? "NULL" : "'" + String(v).replaceAll("'", "''") + "'");
const n = (v: unknown): Value => (v === null || v === undefined ? null : Number(v));
const minTs = (a: string, b: string) => (a < b ? a : b);

function cut(span: Span, name: string, asOf = "2026-07-15T23:59:59"): string {
  const h = minTs(LAGGY.has(name) ? minTs(H_ORD, H_REF) : H_ORD, asOf);
  return h;
}
async function leaves(span: Span, name: string, where = "TRUE", whereO = "TRUE"): Promise<L> {
  const h = cut(span, name);
  const w = (c: string) =>
    c +
    " >= TIMESTAMP '" +
    span.start +
    "' AND " +
    c +
    " < TIMESTAMP '" +
    span.end +
    "' AND " +
    c +
    " <= TIMESTAMP '" +
    h +
    "'" +
    (span.endAt ? " AND " + c + " <= TIMESTAMP '" + span.endAt.replace("Z", "") + "'" : "");
  const [o] = await oracle.rows(
    "SELECT coalesce(sum(amount),0) revenue, count(*) orders_n, count(DISTINCT customer) customers, coalesce(sum(amount) FILTER (WHERE channel='web'),0) web_revenue, coalesce(sum(adj),0) adj FROM o WHERE " +
      w("ordered_at") +
      " AND " +
      where +
      " AND " +
      whereO,
  );
  const [r] = await oracle.rows(
    "SELECT coalesce(sum(amount),0) refunds FROM r WHERE " + w("refunded_at") + " AND " + where,
  );
  return {
    revenue: n(o?.revenue),
    orders_n: n(o?.orders_n),
    customers: n(o?.customers),
    web_revenue: n(o?.web_revenue),
    adj: n(o?.adj),
    refunds: n(r?.refunds),
  };
}
const near = (a: Value | undefined, b: Value) =>
  a === b ||
  (typeof a === "number" && b !== null && Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b)));
const find = <T>(d: DashboardData | undefined, id: string) =>
  d?.blocks.find((b) => b.id === id) as T | undefined;

async function kpis(
  label: string,
  data: DashboardData | undefined,
  where: string,
  whereO = "TRUE",
  custom = false,
) {
  const problems: string[] = [];
  for (const name of KPIS) {
    const b = find<KpiData>(data, "k_" + name);
    if (custom && NON_FOLDABLE.has(name)) {
      if (b?.presetOnly !== true || b.value !== null)
        problems.push(label + " k_" + name + " should be presetOnly: " + b?.value);
      continue;
    }
    if (b?.current === undefined) {
      problems.push(label + " k_" + name + ": missing");
      continue;
    }
    const hWant = cut(b.current, name);
    if (b.current.endAt !== undefined && b.current.endAt.replace("Z", "").slice(0, 19) > hWant)
      problems.push(label + " k_" + name + " endAt " + b.current.endAt + " past horizon " + hWant);
    const v = F[name]!(
      await leaves({ start: b.current.start, end: b.current.end }, name, where, whereO),
    );
    if (!near(b.value, v))
      problems.push(
        label + " k_" + name + " " + b.value + " want " + v + " " + JSON.stringify(b.current),
      );
    if (b.previous !== undefined) {
      const p = F[name]!(await leaves(b.previous, name, where, whereO));
      if (!near(b.previousValue, p))
        problems.push(
          label +
            " k_" +
            name +
            " prev " +
            b.previousValue +
            " want " +
            p +
            " " +
            JSON.stringify(b.previous),
        );
    }
  }
  const fc = find<KpiData>(data, "k_f_cover");
  const rc = find<KpiData>(data, "k_cover");
  if (
    JSON.stringify([fc?.value, fc?.previousValue, fc?.current, fc?.previous]) !==
    JSON.stringify([rc?.value, rc?.previousValue, rc?.current, rc?.previous])
  )
    problems.push(
      label +
        " formula revenue/refunds differs from the ratio: " +
        JSON.stringify([fc?.value, fc?.previousValue, fc?.current, fc?.previous]) +
        " vs " +
        JSON.stringify([rc?.value, rc?.previousValue, rc?.current, rc?.previous]),
    );
  return problems;
}

async function table(
  label: string,
  data: DashboardData | undefined,
  id: string,
  where: string,
  whereO = "TRUE",
  custom = false,
) {
  const b = find<TableData>(data, id);
  if (b?.window === undefined) return [label + " " + id + ": missing"];
  const problems: string[] = [];
  const cols = b.by.map((x) => x.column);
  const span = (m: string) => {
    const w = b.windows?.[m] ?? b.window!;
    return { start: w.start, end: w.end };
  };
  const shownLeaf = b.rows.filter((r) => r.kind === undefined);
  for (const row of b.rows) {
    let match: string;
    if (row.kind === "other") {
      const parent = row.keys
        .slice(0, (row.level ?? 1) - 1 >= 0 ? row.keys.length - 1 : 0)
        .filter((k) => k !== undefined);
      const siblings = shownLeaf.filter((r) => parent.every((k, i) => r.keys[i] === k));
      const pre =
        parent.map((k, i) => cols[i] + " IS NOT DISTINCT FROM " + lit(k)).join(" AND ") || "TRUE";
      const not = siblings.map(
        (r) =>
          "(" +
          cols.map((c, i) => c + " IS NOT DISTINCT FROM " + lit(r.keys[i])).join(" AND ") +
          ")",
      );
      match = pre + (not.length ? " AND NOT (" + not.join(" OR ") + ")" : "");
    } else {
      const keys = row.keys.slice(0, row.level ?? row.keys.length);
      match =
        keys.map((k, i) => cols[i] + " IS NOT DISTINCT FROM " + lit(k)).join(" AND ") || "TRUE";
    }
    for (const m of b.metrics) {
      const l = await leaves(span(m), m, where + " AND " + match, whereO);
      const missing = l.orders_n === 0 && row.kind !== "other" ? { ...l, customers: null } : l;
      const want = (row.kind === "other" || custom) && NON_FOLDABLE.has(m) ? null : F[m]!(missing);
      if (!near(row.values[m], want))
        problems.push(
          label +
            " " +
            id +
            " " +
            JSON.stringify(row.keys) +
            " " +
            (row.kind ?? "") +
            " " +
            m +
            " " +
            row.values[m] +
            " want " +
            want,
        );
    }
  }
  for (const m of b.metrics) {
    if (b.total === undefined) break;
    const want =
      custom && NON_FOLDABLE.has(m) ? null : F[m]!(await leaves(span(m), m, where, whereO));
    if (!near(b.total.values[m], want))
      problems.push(label + " " + id + " total " + m + " " + b.total.values[m] + " want " + want);
  }
  return problems;
}

async function page(label: string, data: DashboardData | undefined, where: string) {
  const p = [
    ...(await kpis(label, data, where)),
    ...(await table(label, data, "t", where)),
    ...(await table(label, data, "t2", where)),
  ];
  const tk = find<KpiData>(data, "k_title");
  const net = find<KpiData>(data, "k_net");
  const share = find<KpiData>(data, "k_f_share");
  if (tk?.titleValues?.net?.value !== net?.value)
    p.push(label + " title net " + tk?.titleValues?.net?.value + " vs kpi " + net?.value);
  if (tk?.titleValues?.f_share?.value !== share?.value)
    p.push(label + " title share " + tk?.titleValues?.f_share?.value + " vs kpi " + share?.value);
  const trend = find<LineData>(data, "trend");
  if (trend) {
    const { buckets, window } = trend.axis;
    for (const s of trend.series) {
      for (const [i, start] of buckets.entries()) {
        const next = buckets[i + 1] ?? window.end;
        const end = next < window.end ? next : window.end;
        const from = start > window.start ? start : window.start;
        const through = s.partial?.find((x) => x.index === i)?.through;
        const want = F[s.metric]!(
          await leaves(
            { start: from, end, ...(through ? { endAt: through } : {}) },
            s.metric,
            where,
          ),
        );
        const h = cut({ start: from, end }, s.metric);
        const beyond = from > h;
        if (!near(s.values[i], beyond ? null : want))
          p.push(
            label +
              " trend " +
              s.metric +
              " " +
              start +
              " " +
              s.values[i] +
              " want " +
              (beyond ? null : want),
          );
      }
    }
  }
  return p;
}

function embedded<T>(html: string, attr: string): T | undefined {
  const m = html.match(
    new RegExp('<script type="application/json" ' + attr + "[^>]*>(.*?)</script>", "s"),
  );
  return m ? (JSON.parse(m[1] ?? "null") as T) : undefined;
}

describe("formula metrics against a SQL oracle with lagging operands", () => {
  it("static page vs SQL", async () => {
    const result = await run(root, project, "main");
    const diags = result.diagnostics.filter((d) => d.severity === "error" || d.code === "HM4023");
    expect(diags).toEqual([]);
    expect(await page("static", result.data, "TRUE")).toEqual([]);
  });

  it("segments, presets and browser custom ranges vs SQL and vs the server", async () => {
    await buildProject(root, ["--no-cache"]);
    const html = await readFile(path.join(root, "dist", "main", "index.html"), "utf8");
    const seg = readSegments(embedded(html, "data-hm-segments")) as SegmentData;
    const problems: string[] = [];
    for (const key of Object.keys(seg.states)) {
      const state = seg.states[key];
      const where = key === "web" ? "channel = 'web'" : "TRUE";
      problems.push(...(await page("[" + key + "] page", state?.data, where)));
      for (const [preset, d] of Object.entries(state?.periods?.presets ?? {}))
        problems.push(...(await page("[" + key + "] " + preset, d, where)));
      const custom = state?.periods?.custom;
      if (custom === undefined || state?.periods === undefined) {
        problems.push("no custom");
        continue;
      }
      for (const range of [
        { start: "2026-04-01", end: "2026-07-01" },
        { start: "2026-06-01", end: "2026-07-15" },
        { start: "2026-05-10", end: "2026-05-12" },
        { start: "2026-06-19", end: "2026-06-22" },
      ]) {
        let d: DashboardData;
        try {
          d = customRangeDashboard(custom, state.periods.filter, range);
        } catch (e) {
          problems.push("custom " + range.start + " threw " + String(e));
          continue;
        }
        problems.push(
          ...(await kpis(
            "[" + key + "] custom " + range.start + ".." + range.end,
            d,
            where,
            "TRUE",
            true,
          )),
        );
        problems.push(
          ...(await table("[" + key + "] custom " + range.start, d, "t", where, "TRUE", true)),
        );
      }
    }
    expect(problems).toEqual([]);
  });

  it("crossfilter picks, including a column only one operand's source has", async () => {
    await buildProject(root, ["--no-cache"]);
    const html = await readFile(path.join(root, "dist", "cross", "index.html"), "utf8");
    const seg = readSegments(embedded(html, "data-hm-segments")) as SegmentData;
    const problems: string[] = [];
    const base = seg.states[""]?.data as DashboardData;
    for (const [column, key] of [
      ["channel", "web"],
      ["channel", "store"],
      ["tier", "gold"],
    ] as const) {
      const blocks = seg.picks?.[crossKey("", column, key)]?.blocks[""];
      if (blocks === undefined) {
        problems.push("pick " + column + "=" + key + ": none");
        continue;
      }
      const data = {
        ...base,
        blocks: base.blocks.map((b) => blocks.find((x) => x.id === b.id) ?? b),
      } as DashboardData;
      if (column === "channel") {
        problems.push(...(await kpis("pick " + key, data, column + " = '" + key + "'")));
        problems.push(...(await table("pick " + key, data, "t", column + " = '" + key + "'")));
      } else {
        for (const k of KPIS) {
          const b = find<KpiData>(data, "k_" + k);
          const b0 = find<KpiData>(base, "k_" + k);
          const touchesRefunds = LAGGY.has(k);
          if (touchesRefunds) {
            if (b?.value !== b0?.value)
              problems.push(
                "tier pick " +
                  k +
                  " filtered one side only: " +
                  b?.value +
                  " vs unfiltered " +
                  b0?.value,
              );
          } else if (b?.current) {
            const want = F[k]!(await leaves(b.current, k, "TRUE", "tier = 'gold'"));
            if (!near(b.value, want))
              problems.push("tier pick " + k + " " + b.value + " want " + want);
          }
        }
      }
    }
    expect(problems).toEqual([]);
  });
});

describe("formula metrics through bindings and query_metric", () => {
  it("select bindings vs SQL", async () => {
    const executor = await createDuckDbExecutor({ root, config: project.config.spec! });
    try {
      const sets = [{ region: ["West"] }, { region: ["North"] }, { region: ["West", "East"] }, {}];
      const wh = ["region = 'West'", "region = 'North'", "region IN ('West', 'East')", "TRUE"];
      const runs = await runDashboardBindings(project, "sel", executor, sets);
      const problems: string[] = [];
      for (const [i, r] of runs.entries()) {
        problems.push(...(await kpis("sel " + i, r.data, wh[i]!)));
        problems.push(...(await table("sel " + i, r.data, "t", wh[i]!)));
      }
      expect(problems).toEqual([]);
    } finally {
      await executor.close();
    }
  });

  it("query_metric at the laggiest operand vs SQL", async () => {
    const [client, server] = InMemoryTransport.createLinkedPair();
    const handle = serveStdio(() => createHatchmarkServer(nodeMcpHost(root, {})), {
      transport: server,
    });
    const c = new Client(
      { name: "t", version: "1" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    try {
      await c.connect(client);
      const names = ["net", "f_cover", "f_nested", "f_share", "f_cd", "f_zero"];
      const answer = (await c.callTool({
        name: "query_metric",
        arguments: { metrics: names, dashboard: "main" },
      })) as {
        isError?: boolean;
        structuredContent?: { values?: { metric: string; value: Value; current: Span }[] };
      };
      expect(answer.isError, JSON.stringify(answer).slice(0, 400)).toBeFalsy();
      const problems: string[] = [];
      for (const v of answer.structuredContent?.values ?? []) {
        const want = F[v.metric]!(await leaves(v.current, v.metric));
        if (!near(v.value, want))
          problems.push(
            "mcp " + v.metric + " " + v.value + " want " + want + " " + JSON.stringify(v.current),
          );
      }
      expect(answer.structuredContent?.values?.map((v) => v.metric)).toEqual(names);
      expect(problems).toEqual([]);
    } finally {
      await c.close();
      await handle.close();
    }
  });
});

describe("formula metric checks", () => {
  it("rejects cycles through formulas and ratios with HM2004", async () => {
    const { root: r } = await writeProject({
      ...files,
      "metrics/c1.yaml": metric({ type: "formula", expr: "c2 + 1" }),
      "metrics/c2.yaml": metric({ type: "formula", expr: "c1 * 2" }),
      "metrics/c3.yaml": metric({ type: "formula", expr: "c3 + revenue" }),
      "metrics/c4.yaml": metric({ type: "ratio", numerator: "c5", denominator: "revenue" }),
      "metrics/c5.yaml": metric({ type: "formula", expr: "c4 + 1" }),
    });
    const res = await checkProject(r);
    const codes = (res.report as { diagnostics: { code: string; file?: string }[] }).diagnostics
      .filter((d) => d.code === "HM2004")
      .map((d) => path.basename(d.file ?? ""));
    expect(codes.sort()).toEqual(["c1.yaml", "c2.yaml", "c3.yaml", "c4.yaml", "c5.yaml"]);
  });

  it("rejects a select filter one formula operand's source lacks (HM2013)", async () => {
    const { root: r } = await writeProject({
      ...files,
      "dashboards/sel.yaml": {
        title: "Sel",
        period: { asOf: "2026-07-15", range: "last_12_months", compare: "none" },
        filters: [{ type: "select", id: "tier", column: "tier" }],
        blocks: [{ type: "kpi", id: "k", metric: "net" }],
      },
    });
    const res = await checkProject(r);
    const codes = (res.report as { diagnostics: { code: string }[] }).diagnostics.map(
      (d) => d.code,
    );
    expect(codes).toContain("HM2013");
  });
});

describe("formula metric precision", () => {
  it("BIGINT sums above 2^53 and DECIMAL(18,2) near 2^53 cents", async () => {
    const o2 = await Oracle.open();
    const { root: r, project: p } = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Big",
        timezone: "UTC",
        sources: {
          big: { type: "csv", path: "data/big.csv" },
          dec: { type: "parquet", path: "data/dec.parquet" },
        },
      },
      "data/big.csv":
        "ts,a,b\n2026-03-01T00:00:00Z,9007199254740993,9007199254740992\n2026-03-02T00:00:00Z,0,0\n",
      "metrics/qa.yaml": agg("big", "ts", { aggregate: "sum", column: "a" }),
      "metrics/qb.yaml": agg("big", "ts", { aggregate: "sum", column: "b" }),
      "metrics/da.yaml": agg("dec", "ts", { aggregate: "sum", column: "a" }),
      "metrics/db.yaml": agg("dec", "ts", { aggregate: "sum", column: "b" }),
      "metrics/qdiff.yaml": metric({ type: "formula", expr: "qa - qb" }),
      "metrics/qtrip.yaml": metric({ type: "formula", expr: "qa * 3 - qb * 3" }),
      "metrics/ddiff.yaml": metric({ type: "formula", expr: "da - db" }),
      "metrics/dsum.yaml": metric({ type: "formula", expr: "da + 0.01" }),
      "dashboards/d.yaml": {
        title: "D",
        period: {
          asOf: "2026-03-05",
          range: { start: "2026-03-01", end: "2026-03-03" },
          compare: "none",
        },
        blocks: ["qa", "qdiff", "qtrip", "da", "ddiff", "dsum"].map((m) => ({
          type: "kpi",
          id: m,
          metric: m,
        })),
      },
    });
    await o2.run(
      "COPY (SELECT TIMESTAMP '2026-03-01' ts, 90071992547409.93::DECIMAL(18,2) a, 90071992547409.92::DECIMAL(18,2) b UNION ALL SELECT TIMESTAMP '2026-03-02', 0, 0) TO '" +
        path.join(r, "data/dec.parquet") +
        "' (FORMAT parquet)",
    );
    const [w] = await o2.rows(
      "SELECT (9007199254740993::HUGEINT - 9007199254740992)::DOUBLE qdiff, (9007199254740993::HUGEINT*3 - 9007199254740992::HUGEINT*3)::DOUBLE qtrip, (90071992547409.93::DECIMAL(18,2) - 90071992547409.92::DECIMAL(18,2))::DOUBLE ddiff, (90071992547409.93::DECIMAL(18,2) + 0.01)::DOUBLE dsum, 90071992547409.93::DECIMAL(18,2)::DOUBLE da, 9007199254740993::DOUBLE qa",
    );
    o2.close();
    const res = await run(r, p, "d");
    const got = Object.fromEntries(
      ["qa", "qdiff", "qtrip", "da", "ddiff", "dsum"].map((m) => [
        m,
        find<KpiData>(res.data, m)?.value,
      ]),
    );
    const diags = res.diagnostics
      .filter((d) => d.code === "HM4004" || d.severity === "error")
      .map((d) => d.code + " " + d.message);
    expect({ got, diags }).toEqual({ got: w, diags });
  });
});
