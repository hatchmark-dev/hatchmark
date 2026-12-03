import { readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type BlockData,
  combinedState,
  customRangeDashboard,
  type DashboardData,
  type KpiData,
  type SegmentData,
  stateKey,
} from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, writeProject } from "./fixture.js";
import { ended, horizonAt, type Range, windowSpan } from "./periods.oracle.js";

const ANCHORS = { week: "monday", quarter: "01-01", year: "01-01" };
const windowOf = (range: unknown, newest: bigint) =>
  range === "all_time"
    ? undefined
    : windowSpan(
        ended(range as Range, horizonAt(newest + 1n, AS_OF, "UTC"), ANCHORS).current,
        "UTC",
      );
async function newestOrder(file: string): Promise<bigint> {
  oracle ??= await Oracle.open();
  const [row] = await oracle.rows(
    `SELECT epoch_us(max(CAST(ordered_at AS TIMESTAMPTZ))) AS n FROM read_csv('${file}', header = true)`,
  );
  return BigInt(row?.n as number);
}

vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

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
const CUSTOMERS = 40;

function csv(seed: number): string {
  const random = rng(seed);
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)] as T;
  const cell = (v: string | null) => (v === null ? "" : JSON.stringify(v));
  const rows = ["ordered_at,state,channel,status,amount,customer"];
  const start = Date.parse("2025-05-01T00:00:00Z");
  const end = Date.parse(`${AS_OF}T23:00:00Z`);
  for (let i = 0; i < 1200; i++) {
    const at = new Date(start + random() * (end - start)).toISOString();
    const amount = random() < 0.04 ? "" : (Math.floor(random() * 30000) / 100).toFixed(2);
    const customer =
      random() < 0.03 ? "" : `c${String(Math.floor(random() * CUSTOMERS)).padStart(2, "0")}`;
    rows.push(
      [
        at,
        cell(pick(STATES)),
        cell(pick(CHANNELS)),
        pick(["paid", "paid", "paid", "refunded"]),
        amount,
        customer,
      ].join(","),
    );
  }
  return `${rows.join("\n")}\n`;
}

const PRESETS = {
  type: "period",
  id: "period",
  options: ["last_30_days", "last_90_days", "last_12_months", "all_time"],
  default: "last_12_months",
};
const KPIS = ["revenue", "orders", "customers", "refund_rate", "avg_amount"].map((m) => ({
  type: "kpi",
  id: `k_${m}`,
  metric: m,
}));
const COMBINABLE = ["revenue", "orders", "refund_rate", "avg_amount"];
const BLOCKS = [
  ...KPIS,
  { type: "bar", id: "by_channel", metrics: ["revenue"], by: "channel", limit: 2 },
  { type: "line", id: "trend", metrics: ["revenue", "orders"], grain: "month" },
  {
    type: "table",
    id: "by_state",
    by: ["state"],
    metrics: ["revenue", "orders", "avg_amount"],
    limit: 3,
    other: true,
  },
];
const MAP_BLOCKS = [
  ...KPIS,
  { type: "map", id: "states", geo: "us-states", region: "state", value: "revenue" },
];
const CUSTOMER = (extra: Record<string, unknown> = {}) => ({
  type: "select",
  id: "customer",
  column: "customer",
  multiple: true,
  ...extra,
});
const STATE = (extra: Record<string, unknown> = {}) => ({
  type: "select",
  id: "state",
  column: "state",
  multiple: true,
  ...extra,
});
const SEGMENT = { type: "segment", id: "segments", segments: ["big"] };

const dashboard = (filters: unknown[], blocks: unknown[] = BLOCKS, period?: unknown) => ({
  title: "D",
  period: period ?? { asOf: AS_OF, range: "last_12_months", compare: "previous_period" },
  filters,
  blocks,
});

const random = rng(7);
const sample = (keys: readonly string[], n: number): string[] => {
  const out = new Set<string>();
  while (out.size < n) out.add(keys[Math.floor(random() * keys.length)] as string);
  return keys.filter((k) => out.has(k));
};
const CUSTOMER_KEYS = Array.from({ length: CUSTOMERS }, (_, i) => `c${String(i).padStart(2, "0")}`);
const CUSTOMER_SETS = [2, 3, 5, 17, 39].map((n) => sample(CUSTOMER_KEYS, n));
const STATE_SETS = [
  ["California", "Texas"],
  ["Atlantis", "New York"],
  ["California", "Atlantis", "Texas"],
];

const DASHBOARDS: Record<string, unknown> = {
  c: dashboard([PRESETS, CUSTOMER()]),
  single: dashboard([PRESETS, { ...CUSTOMER(), multiple: false }]),
  ...Object.fromEntries(
    CUSTOMER_SETS.map((set, i) => [`c_set${i}`, dashboard([PRESETS, CUSTOMER({ default: set })])]),
  ),
  nop: dashboard([CUSTOMER()]),
  nop_set: dashboard([CUSTOMER({ default: CUSTOMER_SETS[2] })]),
  m: dashboard([SEGMENT, STATE()], MAP_BLOCKS),
  ...Object.fromEntries(
    STATE_SETS.map((set, i) => [
      `m_set${i}`,
      dashboard([{ ...SEGMENT, default: ["big"] }, STATE({ default: set })], MAP_BLOCKS),
    ]),
  ),
};

const SQL: Record<string, string> = {
  revenue: "coalesce(sum(amount) FILTER (WHERE status = 'paid'), 0)",
  orders: "count(*)",
  customers: "count(DISTINCT customer)",
  refund_rate: "count(*) FILTER (WHERE status = 'refunded') / nullif(count(*), 0)",
  avg_amount: "avg(amount)",
};

let root: string;
let oracle: Oracle;
const pages = new Map<string, string>();

beforeAll(async () => {
  const base = { type: "aggregate", table: "orders", time: "ordered_at" };
  const project = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "combine",
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "data/orders.csv": csv(11),
    "segments/big.yaml": { label: "Big", filters: [{ column: "amount", op: "gte", value: 150 }] },
    "metrics/revenue.yaml": metric({
      ...base,
      aggregate: "sum",
      column: "amount",
      filters: [{ column: "status", op: "eq", value: "paid" }],
    }),
    "metrics/orders.yaml": metric({ ...base, aggregate: "count" }),
    "metrics/customers.yaml": metric({ ...base, aggregate: "count_distinct", column: "customer" }),
    "metrics/refunds.yaml": metric({
      ...base,
      aggregate: "count",
      filters: [{ column: "status", op: "eq", value: "refunded" }],
    }),
    "metrics/refund_rate.yaml": metric(
      { type: "ratio", numerator: "refunds", denominator: "orders" },
      { type: "percent" },
    ),
    "metrics/avg_amount.yaml": metric({ ...base, aggregate: "avg", column: "amount" }),
    ...Object.fromEntries(Object.entries(DASHBOARDS).map(([n, s]) => [`dashboards/${n}.yaml`, s])),
  });
  root = project.root;
  const built = await buildProject(root);
  expect(built.code, JSON.stringify(built.report).slice(0, 3000)).toBe(0);
  for (const name of Object.keys(DASHBOARDS)) {
    pages.set(name, await readFile(path.join(root, "dist", name, "index.html"), "utf8"));
  }
  oracle = await Oracle.open();
  await oracle.run(
    `CREATE TABLE orders AS SELECT * FROM read_csv('${path.join(root, "data/orders.csv")}', header = true, columns = {'ordered_at': 'TIMESTAMPTZ', 'state': 'VARCHAR', 'channel': 'VARCHAR', 'status': 'VARCHAR', 'amount': 'DECIMAL(18,2)', 'customer': 'VARCHAR'})`,
  );
});

afterAll(async () => {
  oracle?.close();
  await removeProjects();
});

const segmentsOf = (name: string) => {
  const m = (pages.get(name) ?? "").match(
    /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s,
  );
  if (!m) throw new Error(`no filter states in ${name}`);
  return readSegments(JSON.parse(m[1] ?? "null")) as SegmentData;
};

const combine = (data: SegmentData, id: string, set: string[], segments = "") => {
  const options = data.selects?.find((s) => s.id === id)?.options ?? [];
  const keys = options.filter((o) => set.includes(o.key)).map((o) => o.key);
  const state = combinedState(
    data.combine as NonNullable<SegmentData["combine"]>,
    stateKey([[]], segments),
    { [id]: keys },
    { [id]: options.filter((o) => set.includes(o.key)).map((o) => o.value) },
  );
  if (state === undefined) throw new Error(`no combined state for ${set}`);
  return state;
};

const kpi = (data: DashboardData, m: string) =>
  data.blocks.find((b): b is KpiData => b.type === "kpi" && b.metric === m);

async function sqlKpis(where: string, span: { start: string; end: string } | undefined) {
  const within = span
    ? `(${where}) AND CAST(ordered_at AS DATE) >= DATE '${span.start}' AND CAST(ordered_at AS DATE) < DATE '${span.end}'`
    : `(${where}) AND CAST(ordered_at AS DATE) <= DATE '${AS_OF}'`;
  const [row] = await oracle.rows(
    `SELECT ${Object.entries(SQL)
      .map(([k, v]) => `${v} AS ${k}`)
      .join(", ")} FROM orders WHERE ${within}`,
  );
  return row ?? {};
}

const close = (a: unknown, b: unknown) =>
  (a === null && b === null) ||
  (typeof a === "number" &&
    typeof b === "number" &&
    Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b)));

async function kpiProblems(
  label: string,
  data: DashboardData,
  where: string,
  range: Range,
  custom = false,
) {
  const problems: string[] = [];
  if (JSON.stringify(data.period.range) !== JSON.stringify(range))
    problems.push(
      `${label}: range ${JSON.stringify(data.period.range)} != ${JSON.stringify(range)}`,
    );
  for (const m of custom ? COMBINABLE : [...COMBINABLE, "customers"]) {
    const block = kpi(data, m);
    if (block === undefined) continue;
    if (block.presetOnly === true) problems.push(`${label} ${m}: "—" for a combinable metric`);
    const span = windowOf(range, await newestOrder(path.join(root, "data/orders.csv")));
    if (JSON.stringify(block.current) !== JSON.stringify(span))
      problems.push(
        `${label} ${m}: window ${JSON.stringify(block.current)} != ${JSON.stringify(span)}`,
      );
    const want = (await sqlKpis(where, span))[m] ?? null;
    if (!close(block.value, Number.isNaN(Number(want)) || want === null ? null : Number(want)))
      problems.push(`${label} ${m}: ${block.value} != ${want}`);
  }
  const customers = kpi(data, "customers");
  if (
    custom &&
    customers &&
    (customers.presetOnly !== true ||
      customers.singleOnly !== undefined ||
      customers.value !== null)
  )
    problems.push(`${label} customers: not "—" (${customers.value})`);
  return problems;
}

const strip = (blocks: BlockData[]) =>
  blocks.map((b) =>
    b.type === "kpi" && b.metric === "customers"
      ? { id: b.id }
      : b.type === "kpi"
        ? { ...b, presetOnly: undefined, singleOnly: undefined }
        : b,
  );

describe("multiple select sets combined in the browser", () => {
  it("builds All and each value only, and embeds day cubes for the rest", () => {
    const data = segmentsOf("c");
    expect(Object.keys(data.states)).toHaveLength(CUSTOMERS + 1);
    expect(data.combine?.selects).toEqual(["customer"]);
    expect(Object.keys(data.combine?.bases ?? {})).toEqual([stateKey([[]], "")]);
  });

  it("keeps All and every single value exactly as a single select builds them", () => {
    const multi = segmentsOf("c");
    const single = segmentsOf("single");
    expect(Object.keys(multi.states).sort()).toEqual(Object.keys(single.states).sort());
    for (const [key, state] of Object.entries(single.states)) {
      const other = multi.states[key];
      expect(other?.data.blocks, key).toEqual(state.data.blocks);
      for (const [preset, d] of Object.entries(state.periods?.presets ?? {}))
        expect(other?.periods?.presets[preset]?.blocks, `${key} ${preset}`).toEqual(d.blocks);
    }
  });

  it("matches SQL for every combinable KPI of each set, in every preset, and a custom range", async () => {
    const data = segmentsOf("c");
    const problems: string[] = [];
    for (const set of CUSTOMER_SETS) {
      const where = `customer IN (${set.map((k) => `'${k}'`).join(", ")})`;
      const state = combine(data, "customer", set);
      problems.push(
        ...(await kpiProblems(`${set.length} values`, state.data, where, PRESETS.default)),
      );
      for (const [preset, d] of Object.entries(state.periods?.presets ?? {}))
        problems.push(
          ...(await kpiProblems(`${set.length} values ${preset}`, d, where, preset as Range)),
        );
      const custom = state.periods?.custom;
      expect(custom).toBeDefined();
      if (custom) {
        const range = { start: "2026-02-03", end: "2026-05-17" };
        const ranged = customRangeDashboard(custom, "period", range);
        problems.push(
          ...(await kpiProblems(`${set.length} values custom`, ranged, where, range, true)),
        );
      }
    }
    expect(problems).toEqual([]);
  });

  it("draws the same charts and tables, top rows and Other included, as a build with the set as default", () => {
    const data = segmentsOf("c");
    CUSTOMER_SETS.forEach((set, i) => {
      const exact = segmentsOf(`c_set${i}`);
      const shown = Object.values(exact.states).find(
        (s) => (s.select?.customer ?? []).length === set.length,
      );
      expect(shown, `set ${i}`).toBeDefined();
      const state = combine(data, "customer", set);
      expect(strip(state.data.blocks), `set ${i}`).toEqual(strip(shown?.data.blocks ?? []));
      for (const [preset, d] of Object.entries(shown?.periods?.presets ?? {}))
        expect(strip(state.periods?.presets[preset]?.blocks ?? []), `set ${i} ${preset}`).toEqual(
          strip(d.blocks),
        );
    });
  });

  it("combines on a dashboard without a period filter", () => {
    const data = segmentsOf("nop");
    const set = CUSTOMER_SETS[2] ?? [];
    const exact = Object.values(segmentsOf("nop_set").states).find(
      (s) => (s.select?.customer ?? []).length === set.length,
    );
    const state = combine(data, "customer", set);
    expect(state.periods).toBeUndefined();
    expect(strip(state.data.blocks)).toEqual(strip(exact?.data.blocks ?? []));
  });

  it("folds map region spellings and combines next to a segment", () => {
    const data = segmentsOf("m");
    expect(Object.keys(data.combine?.bases ?? {}).sort()).toEqual(
      [stateKey([[]], ""), stateKey([[]], "big")].sort(),
    );
    STATE_SETS.forEach((set, i) => {
      const exact = segmentsOf(`m_set${i}`);
      const shown = Object.values(exact.states).find(
        (s) => (s.select?.state ?? []).length === set.length && s.selected.includes("big"),
      );
      expect(shown, `set ${i}`).toBeDefined();
      const state = combine(data, "state", set, "big");
      expect(strip(state.data.blocks), `set ${i}`).toEqual(strip(shown?.data.blocks ?? []));
    });
  });
});
