import { readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type BarData,
  type BlockData,
  crossKey,
  type DashboardData,
  type KpiData,
  type SegmentData,
  type TableData,
} from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 240_000, hookTimeout: 240_000 });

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

const AS_OF = "2026-06-30";
const STATES = ["CA", "California", "ca", "TX", "Texas", "NY", "Atlantis", "", null];
const CHANNELS = ["Email", "Social", "Paid", "", null];

function csv(seed: number): string {
  const random = rng(seed);
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)] as T;
  const cell = (v: string | null) => (v === null ? "" : JSON.stringify(v));
  const rows = ["ordered_at,state,channel,tier,status,amount,customer"];
  const start = Date.parse("2025-05-01T00:00:00Z");
  const end = Date.parse(`${AS_OF}T23:00:00Z`);
  for (let i = 0; i < 1200; i++) {
    const at = new Date(start + random() * (end - start)).toISOString();
    const tier = random() < 0.05 ? "" : String(1 + Math.floor(random() * 3));
    const status = pick(["paid", "paid", "paid", "refunded"]);
    const amount = random() < 0.04 ? "" : (Math.floor(random() * 30000) / 100).toFixed(2);
    rows.push(
      [
        at,
        cell(pick(STATES)),
        cell(pick(CHANNELS)),
        tier,
        status,
        amount,
        `c${Math.floor(random() * 40)}`,
      ].join(","),
    );
  }
  return `${rows.join("\n")}\n`;
}

const PERIOD = { asOf: AS_OF, range: "last_12_months", compare: "previous_period" };
const PRESETS = {
  type: "period",
  id: "period",
  options: ["last_30_days", "last_90_days", "last_12_months"],
  default: "last_12_months",
  custom: false,
};
const SQL: Record<string, string> = {
  revenue: "coalesce(sum(amount) FILTER (WHERE status = 'paid'), 0)",
  orders: "count(*)",
  customers: "count(DISTINCT customer)",
  refund_rate: "count(*) FILTER (WHERE status = 'refunded') / nullif(count(*), 0)",
  avg_amount: "avg(amount)",
};
const KPIS = Object.keys(SQL).map((m) => ({ type: "kpi", id: `k_${m}`, metric: m }));
const BY_CHANNEL = { type: "bar", id: "by_channel", metrics: ["revenue"], by: "channel" };
const BY_TIER = { type: "pie", id: "by_tier", metric: "orders", by: "tier" };
const BY_STATE = {
  type: "table",
  id: "by_state",
  by: ["state"],
  metrics: ["revenue", "customers"],
};
const MAP = { type: "map", id: "states", geo: "us-states", region: "state", value: "revenue" };
const SPELLINGS: Record<string, string[]> = {
  California: ["CA", "California", "ca"],
  Texas: ["TX", "Texas"],
  "New York": ["NY"],
  Atlantis: ["Atlantis"],
};

const DASHBOARDS: Record<string, unknown> = {
  picks: {
    title: "Picks",
    period: PERIOD,
    filters: [PRESETS],
    blocks: [...KPIS, BY_CHANNEL, BY_TIER, BY_STATE, MAP],
  },
  headers: {
    title: "Headers",
    period: PERIOD,
    filters: [
      PRESETS,
      { type: "select", id: "channel", label: "Channel", column: "channel" },
      { type: "segment", id: "segments", segments: ["big"] },
    ],
    blocks: [...KPIS, BY_CHANNEL, BY_TIER],
  },
  covered: {
    title: "Covered",
    period: PERIOD,
    filters: [{ type: "select", id: "state", column: "state" }],
    blocks: [...KPIS, MAP, BY_CHANNEL],
  },
  wide: {
    title: "Wide",
    period: PERIOD,
    filters: [
      { type: "select", id: "channel", label: "Channel", column: "channel" },
      { type: "segment", id: "segments", segments: ["big"] },
    ],
    blocks: [
      ...KPIS,
      BY_TIER,
      { type: "table", id: "by_customer", by: ["customer"], metrics: ["revenue"], limit: 50 },
    ],
  },
};

let root: string;
let oracle: Oracle;
let report: { diagnostics: { code: string; message: string; pointer?: string }[] };
const pages = new Map<string, SegmentData>();
const quote = (v: string) => `'${v.replaceAll("'", "''")}'`;

/** A pick's data, put together from its combination's state apart from the runtime's code. */
function views(data: SegmentData, key: string): [string, DashboardData][] {
  const [header = ""] = JSON.parse(key) as string[];
  const pick = data.picks?.[key];
  const base = data.states[header];
  if (pick === undefined || base === undefined) throw new Error(`no pick ${key}`);
  const put = (view: DashboardData, own: BlockData[] = []) => ({
    ...view,
    blocks: view.blocks.map((b) => own.find((o) => o.id === b.id) ?? b),
  });
  const shown = base.data.periodFilter?.selected;
  return [
    ["shown", put(base.data, pick.blocks[""] ?? (shown ? pick.blocks[shown] : undefined))],
    ...Object.entries(base.periods?.presets ?? {}).map(([k, v]): [string, DashboardData] => [
      k,
      put(v, pick.blocks[k]),
    ]),
  ];
}

const pickWhere = (id: string, value: unknown) =>
  id === "state_2"
    ? `state IN (${(SPELLINGS[String(value)] ?? [String(value)]).map(quote).join(", ")})`
    : id === "tier"
      ? `tier = ${Number(value)}`
      : `${id} = ${quote(String(value))}`;

function headerWhere(select: Record<string, unknown[]> | undefined, segments: string[]): string {
  const parts = Object.entries(select ?? {})
    .filter(([id, values]) => values.length > 0 && !["state", "tier"].includes(id))
    .filter(([id]) => id === "channel")
    .map(([, values]) => `channel IN (${values.map((v) => quote(String(v))).join(", ")})`);
  if (segments.includes("big")) parts.push("amount >= 100");
  return parts.length === 0 ? "TRUE" : parts.join(" AND ");
}

function near(a: unknown, b: unknown): boolean {
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a ?? null) === (b ?? null) || ((a ?? 0) === 0 && (b ?? 0) === 0);
  }
  return Math.abs(Number(a) - Number(b)) <= 1e-9 * Math.max(1, Math.abs(Number(b)));
}

const kpi = (data: DashboardData, id: string) =>
  data.blocks.find((b): b is KpiData => b.id === id && b.type === "kpi");

async function checkKpis(data: DashboardData, where: string, label: string): Promise<string[]> {
  const span = kpi(data, "k_orders")?.current;
  if (span === undefined) return [`${label}: no window`];
  const [want = {}] = await oracle.rows(
    `SELECT ${Object.entries(SQL)
      .map(([k, v]) => `${v} AS ${k}`)
      .join(
        ", ",
      )} FROM orders WHERE ${where} AND CAST(ordered_at AS DATE) >= DATE ${quote(span.start)} AND CAST(ordered_at AS DATE) < DATE ${quote(span.end)}`,
  );
  return Object.keys(SQL).flatMap((m) => {
    const got = kpi(data, `k_${m}`)?.value;
    return near(got, want[m]) ? [] : [`${label} ${m}: ${got} != ${want[m]}`];
  });
}

async function checkChannels(data: DashboardData, where: string, label: string): Promise<string[]> {
  const bar = data.blocks.find((b): b is BarData => b.id === "by_channel");
  const span = kpi(data, "k_orders")?.current;
  if (bar === undefined || span === undefined || bar.axis.kind !== "category") return [];
  const rows = await oracle.rows(
    `SELECT channel, ${SQL.revenue} AS v FROM orders WHERE ${where} AND channel IS NOT NULL AND channel <> '' AND CAST(ordered_at AS DATE) >= DATE ${quote(span.start)} AND CAST(ordered_at AS DATE) < DATE ${quote(span.end)} GROUP BY channel`,
  );
  const axis = bar.axis;
  return rows.flatMap((row) => {
    const at = axis.categories.indexOf(String(row.channel));
    const got = at < 0 ? undefined : bar.series[0]?.values[at];
    return near(got, row.v) ? [] : [`${label} bar ${row.channel}: ${got} != ${row.v}`];
  });
}

async function checkStates(data: DashboardData, where: string, label: string): Promise<string[]> {
  const table = data.blocks.find((b): b is TableData => b.id === "by_state" && b.type === "table");
  const span = kpi(data, "k_orders")?.current;
  if (table === undefined || span === undefined) return [];
  const window = `CAST(ordered_at AS DATE) >= DATE ${quote(span.start)} AND CAST(ordered_at AS DATE) < DATE ${quote(span.end)}`;
  const rows = await oracle.rows(
    `SELECT state, grouping(state) AS whole, ${SQL.revenue} AS revenue, ${SQL.customers} AS customers FROM orders WHERE ${where} AND ${window} GROUP BY ROLLUP (state)`,
  );
  const problems: string[] = [];
  for (const row of table.rows.filter((r) => r.kind === undefined)) {
    const key = row.keys[0] ?? null;
    const want = rows.find((r) => r.whole === 0 && r.state === key);
    if (key === null || key === "") continue;
    for (const m of ["revenue", "customers"]) {
      if (!near(row.values[m], want?.[m])) {
        problems.push(`${label} table ${key} ${m}: ${row.values[m]} != ${want?.[m]}`);
      }
    }
  }
  const total = rows.find((r) => r.whole === 1);
  for (const m of ["revenue", "customers"]) {
    if (table.total && !near(table.total.values[m], total?.[m])) {
      problems.push(`${label} table total ${m}: ${table.total.values[m]} != ${total?.[m]}`);
    }
  }
  return problems;
}

beforeAll(async () => {
  oracle = await Oracle.open();
  const base = { type: "aggregate", table: "orders", time: "ordered_at" };
  const project = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "picks",
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "data/orders.csv": csv(11),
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
    ...Object.fromEntries(
      Object.entries(DASHBOARDS).map(([name, spec]) => [`dashboards/${name}.yaml`, spec]),
    ),
  });
  root = project.root;
  await oracle.run(
    `CREATE TABLE orders AS SELECT * FROM read_csv(${quote(path.join(root, "data/orders.csv"))}, header = true, columns = {'ordered_at': 'TIMESTAMPTZ', 'state': 'VARCHAR', 'channel': 'VARCHAR', 'tier': 'INTEGER', 'status': 'VARCHAR', 'amount': 'DECIMAL(18,2)', 'customer': 'VARCHAR'})`,
  );
  const built = await buildProject(root);
  expect(built.code, JSON.stringify(built.report)).toBe(0);
  report = built.report as typeof report;
  for (const name of Object.keys(DASHBOARDS)) {
    const html = await readFile(path.join(root, "dist", name, "index.html"), "utf8");
    const json = html.match(
      /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s,
    );
    pages.set(name, readSegments(JSON.parse(json?.[1] ?? "{}")));
  }
});

afterAll(async () => {
  oracle?.close();
  await removeProjects();
});

describe("crossfilter picks", () => {
  it("offers the categories each block shows, never a null or empty one, region spellings folded on the map", () => {
    const data = pages.get("picks") as SegmentData;
    const options = Object.fromEntries(
      (data.crossfilter ?? []).map((c) => [c.id, [c.blocks, c.options.map((o) => o.value)]]),
    );
    expect(options).toEqual({
      channel: [["by_channel"], ["Email", "Paid", "Social"]],
      tier: [["by_tier"], [1, 2, 3]],
      state: [["by_state"], ["Atlantis", "ca", "CA", "California", "NY", "Texas", "TX"]],
      state_2: [["states"], ["California", "New York", "Texas"]],
    });
  });

  it("matches SQL over the raw rows for every pick, in every preset, under every header filter", async () => {
    const problems: string[] = [];
    let checked = 0;
    for (const name of ["picks", "headers"]) {
      const data = pages.get(name) as SegmentData;
      for (const key of Object.keys(data.picks ?? {})) {
        const [header = "", id = "", option = ""] = JSON.parse(key) as string[];
        const pick = data.picks?.[key];
        const state = data.states[header];
        const value = pick?.select?.[id]?.[0];
        expect(crossKey(header, id, option)).toBe(key);
        const where = `${headerWhere(state?.select, state?.selected ?? [])} AND ${pickWhere(id, value)}`;
        for (const [view, d] of views(data, key)) {
          problems.push(...(await checkKpis(d, where, `${name} ${key} ${view}`)));
          if (id !== "channel")
            problems.push(...(await checkChannels(d, where, `${name} ${key} ${view}`)));
          if (!id.startsWith("state"))
            problems.push(...(await checkStates(d, where, `${name} ${key} ${view}`)));
          checked++;
        }
      }
    }
    expect(problems).toEqual([]);
    expect(checked).toBeGreaterThan(40);
  });

  it("keeps every category in the blocks that group by the picked column", () => {
    for (const name of ["picks", "headers"]) {
      const data = pages.get(name) as SegmentData;
      for (const key of Object.keys(data.picks ?? {})) {
        const [header = "", id = ""] = JSON.parse(key) as string[];
        const own = data.crossfilter?.find((c) => c.id === id)?.blocks ?? [];
        const base = data.states[header]?.data.blocks ?? [];
        const [, shown] = views(data, key)[0] ?? [];
        for (const block of own) {
          expect(
            shown?.blocks.find((b) => b.id === block),
            `${key} ${block}`,
          ).toEqual(base.find((b) => b.id === block));
        }
      }
    }
  });

  it("builds a pick for every value under every combination of the header filters", () => {
    const data = pages.get("headers") as SegmentData;
    const headers = Object.keys(data.states);
    expect(headers).toHaveLength(8);
    for (const header of headers) {
      const state = data.states[header];
      const tiers = state?.data.blocks.find((b) => b.id === "by_tier");
      const shown = tiers?.pick?.keys.filter((k) => k !== null) ?? [];
      for (const k of shown)
        expect(data.picks?.[crossKey(header, "tier", k)], `${header} ${k}`).toBeDefined();
    }
  });

  it("leaves a column a header select filters to that filter", () => {
    const data = pages.get("covered") as SegmentData;
    expect(data.crossfilter?.map((c) => c.id)).toEqual(["channel"]);
  });

  it("names the column it leaves out past the budget, with the state count", () => {
    const data = pages.get("wide") as SegmentData;
    expect(data.crossfilter?.map((c) => c.id)).toEqual(["tier"]);
    const warning = report.diagnostics.find(
      (d) => d.code === "HM4027" && d.message.includes('"wide"'),
    );
    expect(warning?.message).toMatch(
      /offers no pick of "customer" in "by_customer": 40 values × 8 combinations of the other filters would need (31\d|320) more states, past the 256 a page builds \(it has 32\)/,
    );
    expect(warning?.pointer).toBe("/blocks/6");
  });
});
