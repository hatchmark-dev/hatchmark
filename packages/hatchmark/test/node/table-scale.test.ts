import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TableData, Value } from "../../src/compiler/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

type Key = string | null;
interface Group {
  key: Key;
  region: Key;
  revenue: number;
  orders: number;
  refunds: number;
}

const REGIONS = ["us", "eu", "apac", "latam"];

function orders(groups: number): string {
  let seed = 2040;
  const rnd = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed / 2 ** 32;
  };
  const lines = ["customer,region,amount,refunded"];
  for (let g = 0; g <= groups; g++) {
    const customer = g === groups ? "" : `c${g}`;
    for (let n = 1 + Math.floor(rnd() * 3); n > 0; n--) {
      const amount = rnd() < 0.03 ? "" : String(Math.floor(rnd() * 100_000));
      lines.push(`${customer},${REGIONS[g % 4]},${amount},${rnd() < 0.1}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

const METRICS = {
  "metrics/revenue.yaml": metric({
    table: "orders",
    type: "aggregate",
    aggregate: "sum",
    column: "amount",
  }),
  "metrics/orders.yaml": metric({ table: "orders", type: "aggregate", aggregate: "count" }),
  "metrics/refunds.yaml": metric({
    table: "orders",
    type: "aggregate",
    aggregate: "count",
    filters: [{ column: "refunded", op: "eq", value: true }],
  }),
  "metrics/refund_rate.yaml": metric({
    type: "ratio",
    numerator: "refunds",
    denominator: "orders",
  }),
  "metrics/line.yaml": metric({ table: "orders", type: "sql", additive: true, sql: "sum(amount)" }),
};

const BLOCKS = [
  {
    type: "table",
    id: "top",
    by: ["customer"],
    metrics: ["revenue", "orders", "refund_rate"],
    limit: 20,
    other: true,
    percentOfTotal: ["revenue"],
  },
  {
    type: "table",
    id: "by_key",
    by: ["customer"],
    metrics: ["orders", "line"],
    limit: 15,
    other: true,
    sort: { by: "customer", order: "asc" },
  },
  {
    type: "table",
    id: "nested",
    by: ["region", "customer"],
    metrics: ["revenue", "line"],
    limit: 5,
    other: true,
    subtotals: true,
  },
];

async function build(groups: number) {
  const fixture = await writeProject({
    "hatchmark.yaml": {
      version: 1,
      name: "table scale",
      dataDir: "data",
      metricsDir: "metrics",
      dashboardsDir: "dashboards",
      outDir: "dist",
      locale: "en-US",
      currency: "USD",
      timezone: "UTC",
      telemetry: false,
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "data/orders.csv": orders(groups),
    ...METRICS,
    "dashboards/main.yaml": {
      title: "Main",
      period: { asOf: "2026-11-01", range: "all_time", compare: "none" },
      blocks: BLOCKS,
    },
  });
  const t0 = performance.now();
  const result = await run(fixture.root, fixture.project, "main");
  const ms = performance.now() - t0;
  const table = (id: string) =>
    result.data?.blocks.find((b): b is TableData => b.id === id && b.type === "table");
  return { root: fixture.root, ms, table, diagnostics: result.diagnostics };
}

const collator = new Intl.Collator("en-US", { numeric: true });
const byKey = (a: Key, b: Key) =>
  a === b ? 0 : a === null ? 1 : b === null ? -1 : collator.compare(a, b) || (a < b ? -1 : 1);

describe("a table with a limit over many groups", () => {
  const SMALL = 10_000;
  const LARGE = 80_000;
  let oracle: Oracle;
  let small: Awaited<ReturnType<typeof build>>;
  let large: Awaited<ReturnType<typeof build>>;
  let groups: Group[];

  beforeAll(async () => {
    small = await build(SMALL);
    large = await build(LARGE);
    oracle = await Oracle.open();
    const rows = await oracle.rows(
      `SELECT NULLIF(customer, '') AS key, ANY_VALUE(region) AS region,
        COALESCE(SUM(amount), 0) AS revenue, COUNT(*) AS orders,
        COUNT(*) FILTER (WHERE refunded) AS refunds
      FROM read_csv('${large.root}/data/orders.csv', all_varchar = true,
        columns = {'customer': 'VARCHAR', 'region': 'VARCHAR', 'amount': 'BIGINT', 'refunded': 'BOOLEAN'},
        header = true)
      GROUP BY ALL`,
    );
    groups = rows.map((r) => ({
      key: (r.key ?? null) as Key,
      region: r.region as Key,
      revenue: Number(r.revenue),
      orders: Number(r.orders),
      refunds: Number(r.refunds),
    }));
  }, 300_000);

  afterAll(async () => {
    oracle?.close();
    await removeProjects();
  });

  it("assembles in about linear time in the number of groups", () => {
    expect(large.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(large.ms).toBeLessThan(small.ms * (LARGE / SMALL) * 2.5 + 1000);
  });

  it("shows the top rows, an exact Other row and exact totals", () => {
    const top = large.table("top");
    const sum = (gs: Group[], f: (g: Group) => number) => gs.reduce((s, g) => s + f(g), 0);
    const ranked = [...groups].sort((a, b) => b.revenue - a.revenue || byKey(a.key, b.key));
    const shown = ranked.slice(0, 20);
    const rest = ranked.slice(20);
    const revenue = sum(groups, (g) => g.revenue);
    const rate = (gs: Group[]): Value =>
      sum(gs, (g) => g.orders) === 0 ? null : sum(gs, (g) => g.refunds) / sum(gs, (g) => g.orders);
    expect(top?.rowCount).toBe(LARGE + 1);
    expect(top?.total?.values).toEqual({
      revenue,
      orders: sum(groups, (g) => g.orders),
      refund_rate: rate(groups),
    });
    expect(top?.rows).toEqual([
      ...shown.map((g) => ({
        keys: [g.key],
        values: { revenue: g.revenue, orders: g.orders, refund_rate: rate([g]) },
        share: { revenue: g.revenue / revenue },
      })),
      {
        keys: [null],
        kind: "other",
        count: rest.length,
        values: {
          revenue: sum(rest, (g) => g.revenue),
          orders: sum(rest, (g) => g.orders),
          refund_rate: rate(rest),
        },
        share: { revenue: sum(rest, (g) => g.revenue) / revenue },
      },
    ]);
  });

  it("orders by a key column and folds the rest", () => {
    const table = large.table("by_key");
    const sorted = [...groups].sort((a, b) => byKey(a.key, b.key));
    const rest = sorted.slice(15);
    expect(table?.rows.map((r) => [r.keys, r.kind, r.count, r.values])).toEqual([
      ...sorted
        .slice(0, 15)
        .map((g) => [[g.key], undefined, undefined, { orders: g.orders, line: g.revenue }]),
      [
        [null],
        "other",
        rest.length,
        {
          orders: rest.reduce((s, g) => s + g.orders, 0),
          line: rest.reduce((s, g) => s + g.revenue, 0),
        },
      ],
    ]);
  });

  it("keeps each subtotal equal to its shown rows plus Other", () => {
    const rows = large.table("nested")?.rows ?? [];
    expect(rows).toHaveLength(REGIONS.length * 7);
    for (let i = 0; i < rows.length; i += 7) {
      const [subtotal, ...members] = rows.slice(i, i + 7);
      const region = subtotal?.keys[0] ?? null;
      const inRegion = groups.filter((g) => g.region === region);
      expect(subtotal).toMatchObject({ kind: "subtotal", count: inRegion.length });
      expect(members.at(-1)).toMatchObject({ kind: "other", count: inRegion.length - 5 });
      const revenue = inRegion.reduce((s, g) => s + g.revenue, 0);
      expect(subtotal?.values).toEqual({ revenue, line: revenue });
      expect(members.reduce((s, r) => s + (r.values.revenue ?? 0), 0)).toBe(revenue);
    }
  });
});
