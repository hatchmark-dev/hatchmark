import { afterAll, describe, expect, it } from "vitest";
import { blockingErrors, checkedOnce, type TableData } from "../../src/compiler/index.js";
import { checkProject, metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const GROUPS = process.env.HM_SWEEP === "full" ? 3000 : 400;

type Mode = "clustered" | "shuffled";
type Row = Record<string, unknown>;

function orders(groups: number, mode: Mode): string {
  let seed = 97;
  const rnd = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed / 2 ** 32;
  };
  const rows: string[] = [];
  for (let g = 0; g <= groups + 1; g++) {
    const customer = g === groups ? "" : g === groups + 1 ? '""' : `c${String(g).padStart(6, "0")}`;
    const region = g % 7 === 0 ? "" : ["us", "eu", "apac", "latam"][g % 4];
    for (let n = 1 + Math.floor(rnd() * 3); n > 0; n--) {
      const amount = rnd() < 0.03 ? "" : String(100 * (1 + Math.floor(rnd() * 3)));
      const product = rnd() < 0.05 ? "" : `p${Math.floor(rnd() * 6)}`;
      const date = new Date(Date.UTC(2026, 0, 1 + Math.floor(rnd() * 330)))
        .toISOString()
        .slice(0, 10);
      rows.push(`${customer},${region},${amount},${rnd() < 0.1},${product},${date}`);
    }
  }
  if (mode === "shuffled") {
    for (let i = rows.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [rows[i], rows[j]] = [rows[j] as string, rows[i] as string];
    }
  }
  return `customer,region,amount,refunded,product,ordered_at\n${rows.join("\n")}\n`;
}

const base = { table: "orders", time: "ordered_at" };
const METRICS: Record<string, unknown> = {
  "metrics/revenue.yaml": metric({
    ...base,
    type: "aggregate",
    aggregate: "sum",
    column: "amount",
  }),
  "metrics/orders.yaml": metric({ ...base, type: "aggregate", aggregate: "count" }),
  "metrics/refunds.yaml": metric({
    ...base,
    type: "aggregate",
    aggregate: "count",
    filters: [{ column: "refunded", op: "eq", value: true }],
  }),
  "metrics/products.yaml": metric({
    ...base,
    type: "aggregate",
    aggregate: "count_distinct",
    column: "product",
  }),
  "metrics/median_amount.yaml": metric({
    ...base,
    type: "aggregate",
    aggregate: "median",
    column: "amount",
  }),
  "metrics/refund_rate.yaml": metric({
    type: "ratio",
    numerator: "refunds",
    denominator: "orders",
  }),
  "metrics/line.yaml": metric({ ...base, type: "sql", additive: true, sql: "sum(amount)" }),
  "metrics/spread.yaml": metric({
    ...base,
    type: "sql",
    additive: false,
    sql: "max(amount) - min(amount)",
  }),
};

const BLOCKS = [
  {
    type: "table",
    id: "top",
    by: ["customer"],
    metrics: ["revenue", "products", "median_amount", "refund_rate", "line", "spread", "orders"],
    limit: 10,
    other: true,
    percentOfTotal: ["revenue", "line"],
  },
  {
    type: "table",
    id: "ties_orders",
    by: ["customer"],
    metrics: ["orders", "products", "median_amount"],
    limit: 25,
    other: true,
  },
  {
    type: "table",
    id: "ties_asc",
    by: ["customer"],
    metrics: ["median_amount", "revenue", "products"],
    limit: 7,
    other: true,
    sort: { by: "median_amount", order: "asc" },
  },
  {
    type: "table",
    id: "by_ratio",
    by: ["customer"],
    metrics: ["refund_rate", "orders", "line"],
    limit: 12,
    other: true,
    sort: { by: "refund_rate", order: "desc" },
  },
  {
    type: "table",
    id: "by_key_desc",
    by: ["customer"],
    metrics: ["products", "orders"],
    limit: 9,
    other: true,
    sort: { by: "customer", order: "desc" },
  },
  {
    type: "table",
    id: "nested",
    by: ["region", "customer"],
    metrics: ["revenue", "products", "median_amount", "line", "spread"],
    limit: 3,
    other: true,
    subtotals: true,
  },
];

const FILTERS = [
  {
    type: "period",
    id: "period",
    options: [{ last_complete: "month" }, "all_time", "last_12_months"],
    default: "all_time",
  },
  { type: "select", id: "region", column: "region" },
];

const CONFIG = {
  version: 1,
  name: "attack",
  dataDir: "data",
  metricsDir: "metrics",
  dashboardsDir: "dashboards",
  outDir: "dist",
  locale: "en-US",
  currency: "USD",
  timezone: "UTC",
  telemetry: false,
  sources: { orders: { type: "csv", path: "data/orders.csv" } },
};

const UNFOLDABLE = new Set(["products", "median_amount", "spread"]);
const PERIOD = { asOf: "2026-11-30", range: "all_time", compare: "none" };
const collator = new Intl.Collator("en-US", { numeric: true });
const keyOrder = (a: unknown, b: unknown) =>
  a === b
    ? 0
    : a === null
      ? 1
      : b === null
        ? -1
        : collator.compare(String(a), String(b)) || (String(a) < String(b) ? -1 : 1);
const AGGREGATES = `COALESCE(SUM(amount), 0)::DOUBLE AS revenue, COUNT(*)::DOUBLE AS orders,
  COUNT(DISTINCT product)::DOUBLE AS products, MEDIAN(amount)::DOUBLE AS median_amount,
  (COUNT(*) FILTER (WHERE refunded))::DOUBLE / COUNT(*) AS refund_rate,
  COALESCE(SUM(amount), 0)::DOUBLE AS line, (MAX(amount) - MIN(amount))::DOUBLE AS spread`;

afterAll(removeProjects);

describe.each(["clustered", "shuffled"] as Mode[])("limited tables over %s groups", (mode) => {
  it("match DuckDB on the shown rows, ties at the cut, Other and subtotals", async () => {
    const fx = await writeProject({
      "hatchmark.yaml": CONFIG,
      "data/orders.csv": orders(GROUPS, mode),
      ...METRICS,
      "dashboards/tables.yaml": {
        title: "Tables",
        period: PERIOD,
        filters: FILTERS,
        blocks: BLOCKS,
      },
    });
    const result = await run(fx.root, fx.project, "tables", {
      now: new Date("2026-12-01T00:00:00Z"),
    });
    const table = (id: string) =>
      result.data?.blocks.find((b): b is TableData => b.id === id && b.type === "table");
    const oracle = await Oracle.open();
    try {
      await oracle.run(
        `CREATE TABLE o AS SELECT * FROM read_csv('${fx.root}/data/orders.csv', header = true,
          columns = {'customer': 'VARCHAR', 'region': 'VARCHAR', 'amount': 'BIGINT',
          'refunded': 'BOOLEAN', 'product': 'VARCHAR', 'ordered_at': 'DATE'})`,
      );
      const groups = await oracle.rows(`SELECT customer AS k, ${AGGREGATES} FROM o GROUP BY ALL`);
      const folded = async (keys: unknown[]) => {
        const named = keys
          .filter((k) => k !== null)
          .map((k) => `'${String(k).replaceAll("'", "''")}'`);
        const where = [
          named.length > 0 ? `customer IN (${named.join(", ")})` : "false",
          ...(keys.includes(null) ? ["customer IS NULL"] : []),
        ].join(" OR ");
        const [row] = await oracle.rows(`SELECT ${AGGREGATES} FROM o WHERE ${where}`);
        return row as Row;
      };
      const ranked = (order: (a: Row, b: Row) => number) =>
        [...groups].sort((a, b) => order(a, b) || keyOrder(a.k, b.k));
      const byValue = (m: string, dir: "asc" | "desc") => (a: Row, b: Row) => {
        const x = a[m] as number | null;
        const y = b[m] as number | null;
        if (x === y) return 0;
        if (x === null) return 1;
        if (y === null) return -1;
        return dir === "desc" ? y - x : x - y;
      };
      const expectTable = async (
        id: string,
        order: (a: Row, b: Row) => number,
        limit: number,
        metrics: string[],
      ) => {
        const got = table(id);
        const sorted = ranked(order);
        const shown = sorted.slice(0, limit);
        const rest = sorted.slice(limit);
        const leaves = got?.rows.filter((r) => r.kind === undefined) ?? [];
        expect(got?.rowCount, `${id} rowCount`).toBe(groups.length);
        expect(
          leaves.map((r) => r.keys[0]),
          `${id} keys`,
        ).toEqual(shown.map((g) => g.k));
        shown.forEach((g, i) => {
          for (const m of metrics)
            expect(leaves[i]?.values[m], `${id} ${String(g.k)} ${m}`).toBeCloseTo(
              g[m] as number,
              9,
            );
        });
        const other = got?.rows.find((r) => r.kind === "other");
        expect(other?.count, `${id} Other count`).toBe(rest.length);
        const want = await folded(rest.map((g) => g.k));
        for (const m of metrics) {
          if (UNFOLDABLE.has(m)) expect(other?.values[m], `${id} Other ${m}`).toBeNull();
          else expect(other?.values[m], `${id} Other ${m}`).toBeCloseTo(want[m] as number, 9);
        }
      };
      const ALL = [
        "revenue",
        "products",
        "median_amount",
        "refund_rate",
        "line",
        "spread",
        "orders",
      ];
      await expectTable("top", byValue("revenue", "desc"), 10, ALL);
      await expectTable("ties_orders", byValue("orders", "desc"), 25, [
        "orders",
        "products",
        "median_amount",
      ]);
      await expectTable("ties_asc", byValue("median_amount", "asc"), 7, [
        "median_amount",
        "revenue",
        "products",
      ]);
      await expectTable("by_ratio", byValue("refund_rate", "desc"), 12, [
        "refund_rate",
        "orders",
        "line",
      ]);
      await expectTable(
        "by_key_desc",
        (a, b) => (a.k === null || b.k === null ? keyOrder(a.k, b.k) : -keyOrder(a.k, b.k)),
        9,
        ["products", "orders"],
      );

      const nested = table("nested")?.rows ?? [];
      const regions = await oracle.rows(`SELECT region AS k, ${AGGREGATES} FROM o GROUP BY ALL`);
      const subtotals = nested.filter((r) => r.kind === "subtotal");
      expect(subtotals).toHaveLength(regions.length);
      for (const s of subtotals) {
        const want = regions.find((r) => r.k === s.keys[0]) as Row;
        for (const m of ["revenue", "products", "median_amount", "line", "spread"])
          expect(s.values[m], `nested ${String(s.keys[0])} ${m}`).toBeCloseTo(want[m] as number, 9);
        const start = nested.indexOf(s) + 1;
        const end = nested.findIndex((r, i) => i >= start && r.kind === "subtotal");
        const members = nested.slice(start, end < 0 ? undefined : end);
        expect(members.filter((r) => r.kind === undefined).length).toBeLessThanOrEqual(3);
        const sum = members.reduce((t, r) => t + (r.values.revenue ?? 0), 0);
        expect(sum, `nested ${String(s.keys[0])} rows plus Other`).toBeCloseTo(
          s.values.revenue ?? 0,
          9,
        );
      }
    } finally {
      oracle.close();
    }
  }, 600_000);
});

describe("pages with errors next to pages without", () => {
  it("block each page only on its own and the project's errors, shared or not", async () => {
    const fx = await writeProject({
      "hatchmark.yaml": CONFIG,
      "data/orders.csv": orders(200, "shuffled"),
      ...METRICS,
      "dashboards/good.yaml": { title: "Good", period: PERIOD, blocks: BLOCKS.slice(0, 2) },
      "dashboards/bad_metric.yaml": {
        title: "Bad",
        period: PERIOD,
        blocks: [{ type: "table", by: ["customer"], metrics: ["no_such"] }],
      },
      "dashboards/bad_column.yaml": {
        title: "BadCol",
        period: PERIOD,
        blocks: [{ type: "table", by: ["nope_col"], metrics: ["revenue"] }],
      },
      "dashboards/sub/nested.yaml": {
        title: "Nested",
        period: PERIOD,
        blocks: [
          { type: "kpi", metric: "revenue" },
          { type: "line", metrics: ["revenue"], grain: "month" },
        ],
      },
      "dashboards/unshown.yaml": {
        title: "Unshown",
        period: PERIOD,
        blocks: [
          {
            type: "table",
            id: "unshown_sort",
            by: ["customer"],
            metrics: ["orders", "products"],
            limit: 8,
            other: true,
            sort: { by: "revenue", order: "desc" },
          },
        ],
      },
    });
    const shared = checkedOnce(fx.project);
    const pages = [...fx.project.dashboards.keys()].sort();
    for (const name of [...pages, ...pages]) {
      expect(blockingErrors(shared, name), name).toEqual(blockingErrors(fx.project, name));
    }
    expect(blockingErrors(shared, "good")).toEqual([]);
    expect(blockingErrors(shared, "bad_metric").length).toBeGreaterThan(0);
    const { report } = (await checkProject(fx.root)) as {
      report: { diagnostics: { severity: string; file?: string }[] };
    };
    const files = new Set(
      report.diagnostics.filter((d) => d.severity === "error").map((d) => d.file),
    );
    expect(files).toContain("dashboards/bad_metric.yaml");
    expect(files).not.toContain("dashboards/good.yaml");
  }, 600_000);
});
