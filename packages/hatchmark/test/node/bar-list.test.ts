import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BarListData, DashboardData } from "../../src/compiler/index.js";
import { checkReferences, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const NY = "America/New_York";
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
  "",
];

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function orders(): string {
  const rand = random(2026);
  const lines = ["order_id,ordered_at,country,channel,status,amount,refund,customer_id"];
  for (let i = 0; i < 900; i++) {
    const day = 1 + Math.floor(rand() * 30);
    const at = `2026-06-${String(day).padStart(2, "0")}T${String(Math.floor(rand() * 24)).padStart(2, "0")}:00:00Z`;
    const country = COUNTRIES[Math.floor(rand() ** 2 * COUNTRIES.length)] as string;
    const channel = rand() < 0.6 ? "Online store" : rand() < 0.7 ? "Marketplace" : "Wholesale";
    const status = rand() < 0.1 ? "refunded" : "paid";
    const amount = (15 + rand() * 200).toFixed(2);
    const refund = channel === "Wholesale" ? (300 + rand() * 100).toFixed(2) : "0";
    lines.push(
      `${i},${at},${country},${channel},${status},${amount},${refund},c${Math.floor(rand() * 150)}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

const usd = { type: "currency", currency: "USD" };
const METRICS = {
  revenue: metric(
    {
      label: "Revenue",
      type: "aggregate",
      table: "orders",
      time: "ordered_at",
      aggregate: "sum",
      column: "amount",
      filters: [{ column: "status", op: "eq", value: "paid" }],
    },
    usd,
  ),
  net: metric(
    {
      label: "Net revenue",
      type: "sql",
      table: "orders",
      time: "ordered_at",
      sql: "sum(amount) - sum(refund)",
      additive: true,
    },
    usd,
  ),
  orders: metric({
    label: "Orders",
    type: "aggregate",
    table: "orders",
    time: "ordered_at",
    aggregate: "count",
  }),
  customers: metric({
    label: "Customers",
    type: "aggregate",
    table: "orders",
    time: "ordered_at",
    aggregate: "count_distinct",
    column: "customer_id",
  }),
  refunds: metric({
    label: "Refunds",
    type: "aggregate",
    table: "orders",
    time: "ordered_at",
    aggregate: "count",
    filters: [{ column: "status", op: "eq", value: "refunded" }],
  }),
  refund_rate: metric(
    { label: "Refund rate", type: "ratio", numerator: "refunds", denominator: "orders" },
    { type: "percent", decimals: 1 },
  ),
};

const PERIOD = { asOf: "2026-06-30", range: "month_to_date", compare: "none" };
const DASHBOARDS = {
  lists: {
    title: "Lists",
    period: PERIOD,
    blocks: [
      { type: "bar_list", id: "top", metric: "revenue", by: "country" },
      { type: "bar_list", id: "five", metric: "revenue", by: "country", limit: 5 },
      { type: "bar_list", id: "lowest", metric: "revenue", by: "country", order: "asc", limit: 3 },
      { type: "bar_list", id: "all", metric: "orders", by: "country", limit: 50 },
      { type: "bar_list", id: "customers", metric: "customers", by: "country", limit: 50 },
      { type: "bar_list", id: "rate", metric: "refund_rate", by: "channel" },
      { type: "bar_list", id: "net", metric: "net", by: "channel" },
    ],
  },
  filtered: {
    title: "Filtered",
    period: PERIOD,
    filters: [{ type: "select", id: "channel", column: "channel", default: "Marketplace" }],
    blocks: [{ type: "bar_list", id: "marketplace", metric: "revenue", by: "country", limit: 50 }],
  },
  empty: {
    title: "Empty",
    period: { asOf: "2027-03-15", range: "month_to_date", compare: "none" },
    blocks: [{ type: "bar_list", id: "nothing", metric: "revenue", by: "country" }],
  },
};

const CONFIG = {
  ...PROJECT_DEFAULTS,
  name: "Lists",
  timezone: NY,
  sources: { orders: { type: "csv", path: "data/orders.csv" } },
};

let oracle: Oracle;
let project: Awaited<ReturnType<typeof writeProject>>;
let lists: Awaited<ReturnType<typeof run>>;
let csv: string;
const LOCAL = `(ordered_at AT TIME ZONE '${NY}')`;
let WINDOW: string;

function block(data: DashboardData | undefined, id: string): BarListData {
  const found = data?.blocks.find((b) => b.id === id);
  if (found?.type !== "bar_list") throw new Error(`no bar list ${id}`);
  return found;
}

function close(actual: number | null | undefined, expected: number | null | undefined): void {
  if (expected === null || expected === undefined) {
    expect(actual ?? null).toBe(null);
    return;
  }
  expect(Math.abs((actual ?? Number.NaN) - expected)).toBeLessThanOrEqual(
    1e-9 * Math.max(1, Math.abs(expected)),
  );
}

interface Ranked {
  key: string | null;
  v: number | null;
  rank: number | null;
}

async function ranked(column: string, value: string, order: "DESC" | "ASC", where = "TRUE") {
  const rows = await oracle.rows(
    `SELECT ${column} AS k, CAST(${value} AS DOUBLE) AS v,
       CASE WHEN ${value} IS NULL THEN NULL ELSE rank() OVER (PARTITION BY ${value} IS NULL ORDER BY ${value} ${order}) END AS r
     FROM read_csv('${csv}') WHERE ${WINDOW} AND ${where} GROUP BY ${column}
     ORDER BY v IS NULL, v ${order}, k NULLS LAST`,
  );
  return rows.map(
    (r): Ranked => ({
      key: (r.k as string | null) ?? null,
      v: (r.v as number | null) ?? null,
      rank: r.r === null ? null : Number(r.r),
    }),
  );
}

function matches(b: BarListData, expected: Ranked[], limit: number): void {
  const shown = expected.slice(0, limit);
  expect(b.rows.map((r) => r.key)).toEqual(shown.map((r) => r.key));
  b.rows.forEach((r, i) => {
    close(r.value, shown[i]?.v);
    expect(r.rank ?? null).toBe(shown[i]?.rank ?? null);
    expect(r.label).toBe(r.key === null ? "(empty)" : String(r.key));
  });
  expect(b.more).toBe(expected.length - shown.length);
}

beforeAll(async () => {
  oracle = await Oracle.open();
  project = await writeProject({
    "hatchmark.yaml": CONFIG,
    "data/orders.csv": orders(),
    ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => [`metrics/${n}.yaml`, m])),
    ...Object.fromEntries(Object.entries(DASHBOARDS).map(([n, d]) => [`dashboards/${n}.yaml`, d])),
  });
  csv = path.join(project.root, "data/orders.csv");
  const [end] = await oracle.rows(
    `SELECT strftime(least(max(${LOCAL}) + INTERVAL 1 MICROSECOND, TIMESTAMP '2026-07-01'), '%Y-%m-%d %H:%M:%S.%f') AS d FROM read_csv('${csv}')`,
  );
  WINDOW = `${LOCAL} >= TIMESTAMP '2026-06-01' AND ${LOCAL} < TIMESTAMP '${end?.d}'`;
  lists = await run(project.root, project.project, "lists");
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

const PAID_REVENUE = "sum(amount) FILTER (WHERE status = 'paid')";

describe("bar_list blocks against a SQL oracle", () => {
  it("checks and builds without diagnostics", () => {
    expect(project.diagnostics).toEqual([]);
    expect(checkReferences(project.project)).toEqual([]);
    expect(lists.diagnostics).toEqual([]);
  });

  it("lists the 10 highest countries by default and counts the rest", async () => {
    matches(block(lists.data, "top"), await ranked("country", PAID_REVENUE, "DESC"), 10);
  });

  it("respects limit and order: asc lists the lowest first", async () => {
    matches(block(lists.data, "five"), await ranked("country", PAID_REVENUE, "DESC"), 5);
    const lowest = block(lists.data, "lowest");
    expect(lowest.order).toBe("asc");
    matches(lowest, await ranked("country", PAID_REVENUE, "ASC"), 3);
  });

  it('keeps the null country as a real "(empty)" category, ties sharing a rank', async () => {
    const all = block(lists.data, "all");
    matches(all, await ranked("country", "count(*)", "DESC"), 50);
    expect(all.rows.some((r) => r.key === null)).toBe(true);
  });

  it("recomputes non-additive metrics per category: distinct counts and ratios", async () => {
    matches(
      block(lists.data, "customers"),
      await ranked("country", "count(DISTINCT customer_id)", "DESC"),
      50,
    );
    matches(
      block(lists.data, "rate"),
      await ranked("channel", "count(*) FILTER (WHERE status = 'refunded') / count(*)", "DESC"),
      10,
    );
  });

  it("keeps negative values in the list, ranked by value", async () => {
    const net = block(lists.data, "net");
    matches(net, await ranked("channel", "sum(amount) - sum(refund)", "DESC"), 10);
    expect(net.rows.at(-1)?.value).toBeLessThan(0);
  });

  it("applies a select filter's default", async () => {
    const filtered = await run(project.root, project.project, "filtered");
    matches(
      block(filtered.data, "marketplace"),
      await ranked("country", PAID_REVENUE, "DESC", "channel = 'Marketplace'"),
      50,
    );
  });

  it("draws nothing for an empty window and says why", async () => {
    const empty = await run(project.root, project.project, "empty");
    const b = block(empty.data, "nothing");
    expect(b.rows).toEqual([]);
    expect(b.more).toBe(0);
    expect(b.empty).toBe("no_data");
  });
});
