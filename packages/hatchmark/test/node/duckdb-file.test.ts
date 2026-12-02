import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import type { LineData, TableData } from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, describe, expect, it, vi } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { runDashboard } from "../../src/compiler/index.js";
import { createDuckDbExecutor, nodeProjectHost } from "../../src/node/index.js";
import { loadProject, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";

vi.setConfig({ testTimeout: 60_000 });

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const SEED = [
  "CREATE TABLE sales AS SELECT i AS id,",
  "  CASE WHEN i % 13 = 0 THEN NULL ELSE ['West', 'East', 'North'][1 + (i * 7) % 3] END AS region,",
  "  CAST(((i * 7919) % 1000003) * 0.01 AS DECIMAL(38,10)) AS amount,",
  "  CASE WHEN i <= 3 THEN CAST('170141183460469231731687303715884105' AS HUGEINT) ELSE CAST(i AS HUGEINT) END AS qty,",
  "  'c' || (i % 97) AS customer,",
  "  CAST(TIMESTAMP '2025-01-01 00:00:00' + to_microseconds(i * 9876543210) AS TIMESTAMP_NS) + to_microseconds(0) AS at",
  "FROM range(1, 3001) t(i)",
].join(" ");

async function database(file: string, statements: string[]): Promise<void> {
  const instance = await DuckDBInstance.create(file);
  const connection = await instance.connect();
  try {
    for (const sql of statements) await connection.run(sql);
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

async function oracle(file: string, sql: string): Promise<unknown[][]> {
  const instance = await DuckDBInstance.create(file, { access_mode: "READ_ONLY" });
  const connection = await instance.connect();
  try {
    await connection.run("SET TimeZone = 'UTC'");
    return (await connection.runAndReadAll(sql)).getRows();
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

const metric = (body: Record<string, unknown>) => ({
  label: "Metric",
  format: { type: "number" },
  better: "up",
  type: "aggregate",
  table: "sales",
  time: "at",
  ...body,
});

const METRICS = {
  revenue: metric({ aggregate: "sum", column: "amount" }),
  orders: metric({ aggregate: "count" }),
  avg_amount: metric({ aggregate: "avg", column: "amount" }),
  customers: metric({ aggregate: "count_distinct", column: "customer" }),
  units: metric({ aggregate: "sum", column: "qty" }),
};

const PERIOD = { asOf: "2026-11-01", range: "all_time", compare: "none" };

const DASHBOARD = {
  title: "Totals",
  period: PERIOD,
  blocks: [
    { type: "table", id: "by_region", by: ["region"], metrics: Object.keys(METRICS) },
    { type: "line", id: "monthly", metrics: ["orders"], grain: "month" },
  ],
};

async function project(
  source: Record<string, unknown>,
  metrics: Record<string, unknown> = METRICS,
) {
  const root = await mkdtemp(path.join(tmpdir(), "hatchmark-duckdb-file-"));
  roots.push(root);
  await mkdir(path.join(root, "data"));
  await database(path.join(root, "data", "shop.duckdb"), [
    SEED,
    "CREATE VIEW west AS SELECT * FROM sales WHERE region = 'West'",
    "CREATE SCHEMA archive",
    "CREATE TABLE archive.sales AS SELECT * FROM sales WHERE id <= 100",
  ]);
  const files: Record<string, unknown> = {
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Shop",
      timezone: "America/Los_Angeles",
      sources: {
        sales: {
          type: "duckdb",
          path: "data/shop.duckdb",
          freshness: { through: "as_of" },
          ...source,
        },
      },
    },
    "dashboards/totals.yaml": DASHBOARD,
    ...Object.fromEntries(Object.entries(metrics).map(([n, m]) => ["metrics/" + n + ".yaml", m])),
  };
  for (const [file, value] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), toYaml(value));
  }
  return root;
}

async function dashboard(root: string) {
  const { project: loaded } = await loadProject(nodeProjectHost(root, {}));
  const config = loaded?.config.spec;
  if (loaded === undefined || config === undefined) throw new Error("invalid project");
  const executor = await createDuckDbExecutor({ root, config });
  try {
    return await runDashboard(loaded, "totals", executor);
  } finally {
    await executor.close();
  }
}

async function cliJson(root: string, args: string[]) {
  let stdout = "";
  const code = await cli([...args, "--json", "--cwd", root], {
    stdout: (t) => {
      stdout += t;
    },
    stderr: () => {},
    cwd: root,
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, report: JSON.parse(stdout) };
}

const ROLLUP =
  "SELECT region, CAST(sum(amount) AS VARCHAR), count(*), count(DISTINCT customer), CAST(sum(qty) AS VARCHAR), GROUPING(region) FROM ";

describe("duckdb file sources", () => {
  for (const [label, table, from] of [
    ["a table", "sales", "sales"],
    ["a view", "west", "west"],
    ["a table in another schema", "archive.sales", "archive.sales"],
  ] as const) {
    it("match GROUP BY ROLLUP on the file itself, reading " + label, async () => {
      const root = await project({ table });
      const { data, diagnostics } = await dashboard(root);
      expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      const expected = await oracle(
        path.join(root, "data", "shop.duckdb"),
        ROLLUP + from + " GROUP BY ROLLUP (region)",
      );
      const block = data?.blocks.find((b) => b.id === "by_region") as TableData;
      const same = (values: Record<string, number | null>, o: unknown[]) => {
        expect(values.revenue).toBe(Number(o[1]));
        expect(values.orders).toBe(Number(o[2]));
        expect(values.avg_amount).toBeCloseTo(Number(o[1]) / Number(o[2]), 9);
        expect(values.customers).toBe(Number(o[3]));
        expect(values.units).toBe(Number(o[4]));
      };
      const groups = expected.filter((o) => Number(o[5]) === 0);
      expect(block.rows.filter((r) => r.kind === undefined)).toHaveLength(groups.length);
      for (const o of groups) {
        const row = block.rows.find((r) => r.kind === undefined && r.keys[0] === (o[0] ?? null));
        same(row?.values as Record<string, number | null>, o);
      }
      same(
        block.total?.values as Record<string, number | null>,
        expected.find((o) => Number(o[5]) === 1) as unknown[],
      );
    });
  }

  it("buckets nanosecond timestamps by the project time zone", async () => {
    const root = await project({ table: "sales" });
    const { data } = await dashboard(root);
    const expected = await oracle(
      path.join(root, "data", "shop.duckdb"),
      "SELECT strftime(date_trunc('month', timezone('America/Los_Angeles', CAST(\"at\" AS TIMESTAMP) AT TIME ZONE 'UTC')), '%Y-%m-%d'), count(*) FROM sales GROUP BY 1 ORDER BY 1",
    );
    const line = data?.blocks.find((b) => b.id === "monthly") as LineData;
    const got = Object.fromEntries(
      line.axis.buckets.flatMap((bucket, i) => {
        const value = line.series[0]?.values[i];
        return typeof value === "number" && value !== 0 ? [[bucket, value]] : [];
      }),
    );
    expect(got).toEqual(Object.fromEntries(expected.map((o) => [String(o[0]), Number(o[1])])));
  });

  it("reports a missing table and a missing column in check, and a missing table in build", async () => {
    const missing = await project({ table: "nope" });
    const checked = await cliJson(missing, ["check"]);
    expect(checked.report.diagnostics).toContainEqual(
      expect.objectContaining({ code: "HM2042", pointer: "/sources/sales/table" }),
    );
    expect(
      (await cliJson(missing, ["build"])).report.diagnostics.map((d: { code: string }) => d.code),
    ).toContain("HM2042");
    const typo = await project(
      { table: "sales" },
      { ...METRICS, typo: metric({ aggregate: "sum", column: "amout" }) },
    );
    expect((await cliJson(typo, ["check"])).report.diagnostics).toContainEqual(
      expect.objectContaining({ code: "HM2018", file: "metrics/typo.yaml" }),
    );
  });

  it("reports a coded source error in its own words, with its help, whichever step reads it first", async () => {
    for (const step of ["horizon", "query"]) {
      const root = await project({ table: "outside", freshness: undefined });
      await writeFile(path.join(root, "data", "rows.csv"), "amount,at\n1,2025-01-10T12:00:00\n");
      await database(path.join(root, "data", "shop.duckdb"), [
        `CREATE VIEW outside AS SELECT * FROM read_csv('${path.join(root, "data", "rows.csv")}')`,
      ]);
      if (step === "query") {
        await writeFile(
          path.join(root, "metrics", "rows.yaml"),
          toYaml({
            label: "Rows",
            format: { type: "number" },
            better: "up",
            type: "aggregate",
            table: "sales",
            aggregate: "count",
          }),
        );
        await writeFile(
          path.join(root, "dashboards", "totals.yaml"),
          toYaml({
            title: "Rows",
            period: PERIOD,
            blocks: [{ type: "kpi", id: "n", metric: "rows" }],
          }),
        );
      }
      const { diagnostics } = await dashboard(root);
      expect(diagnostics, step).toEqual([
        expect.objectContaining({
          code: "HM2015",
          message:
            '"outside" of DuckDB source "sales" reads a file or URL outside data/shop.duckdb, which Hatchmark does not open',
          help: expect.stringContaining("declare that file as its own source"),
        }),
      ]);
    }
  });

  it("reuses the cache until the file changes, and matches --no-cache", async () => {
    const root = await project({ table: "sales" });
    expect((await cliJson(root, ["build"])).code).toBe(0);
    const html = () => readFile(path.join(root, "dist", "totals", "index.html"), "utf8");
    const cold = await html();
    const warm = await cliJson(root, ["build"]);
    expect(warm.report.cache.misses).toBe(0);
    expect(await html()).toBe(cold);
    await database(path.join(root, "data", "shop.duckdb"), [
      "INSERT INTO sales VALUES (9999, 'West', 1.5, 1, 'c1', TIMESTAMP_NS '2025-06-01 12:00:00.123456789')",
    ]);
    const changed = await cliJson(root, ["build"]);
    expect(changed.report.cache.misses).toBeGreaterThan(0);
    const cached = await html();
    expect(cached).not.toBe(cold);
    expect((await cliJson(root, ["build", "--no-cache"])).code).toBe(0);
    expect(await html()).toBe(cached);
    const { data } = await dashboard(root);
    expect(
      (data?.blocks.find((b) => b.id === "by_region") as TableData | undefined)?.total?.values
        .orders,
    ).toBe(3001);
  });
  it("computes the same blocks as the table exported to Parquet, with filters, a partial period and a comparison", async () => {
    const root = await project({ table: "sales" });
    const file = path.join(root, "data", "shop.duckdb");
    await database(file, [
      'COPY (SELECT id, region, amount, CAST(qty AS DECIMAL(38,0)) AS qty, customer, "at" FROM sales) TO \'' +
        path.join(root, "data", "sales.parquet").replaceAll("'", "''") +
        "' (FORMAT parquet)",
    ]);
    const filtered = {
      ...METRICS,
      west_big: metric({
        aggregate: "sum",
        column: "amount",
        filters: [
          { column: "region", op: "eq", value: "West" },
          { column: "amount", op: "gt", value: 1000 },
        ],
      }),
    };
    const page = {
      title: "Totals",
      period: { asOf: "2025-08-17", range: "last_12_months", compare: "previous_period" },
      blocks: [
        { type: "table", id: "by_region", by: ["region"], metrics: Object.keys(filtered) },
        { type: "kpi", id: "k", metric: "west_big" },
        { type: "line", id: "monthly", metrics: ["west_big", "customers"], grain: "week" },
      ],
    };
    const blocks: unknown[] = [];
    for (const source of [
      { type: "duckdb", path: "data/shop.duckdb", table: "sales" },
      { type: "parquet", path: "data/sales.parquet" },
    ]) {
      const config = toYaml({
        ...PROJECT_DEFAULTS,
        name: "Shop",
        timezone: "America/Los_Angeles",
        sources: { sales: { ...source, freshness: { through: "as_of" } } },
      });
      await writeFile(path.join(root, "hatchmark.yaml"), config);
      await writeFile(path.join(root, "dashboards", "totals.yaml"), toYaml(page));
      for (const [n, m] of Object.entries(filtered))
        await writeFile(path.join(root, "metrics", n + ".yaml"), toYaml(m));
      const { data, diagnostics } = await dashboard(root);
      expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      blocks.push(JSON.parse(JSON.stringify(data?.blocks)));
    }
    expect(blocks[0]).toEqual(blocks[1]);
    const [row] = await oracle(
      file,
      "SELECT CAST(sum(amount) AS DOUBLE) FROM sales WHERE region = 'West' AND amount > 1000 AND timezone('America/Los_Angeles', CAST(\"at\" AS TIMESTAMP) AT TIME ZONE 'UTC') >= TIMESTAMP '2024-08-18' AND timezone('America/Los_Angeles', CAST(\"at\" AS TIMESTAMP) AT TIME ZONE 'UTC') < TIMESTAMP '2025-08-18'",
    );
    const kpi = (blocks[0] as { id: string; value: number }[]).find((b) => b.id === "k");
    expect(kpi?.value).toBeCloseTo(Number(row?.[0]), 6);
  });

  it("runs a metric test against a CSV fixture in place of the DuckDB file", async () => {
    const root = await project({ table: "sales" });
    await mkdir(path.join(root, "tests"), { recursive: true });
    await writeFile(
      path.join(root, "tests", "sales.csv"),
      "id,region,amount,qty,customer,at\n1,West,2.5,1,c1,2025-03-01 10:00:00\n2,East,4,2,c2,2025-03-02 10:00:00\n",
    );
    const write = (expected: number) =>
      writeFile(
        path.join(root, "metrics", "revenue.yaml"),
        toYaml({
          ...METRICS.revenue,
          tests: [
            {
              window: ["2025-01-01", "2025-12-31"],
              expect: expected,
              data: { sales: "tests/sales.csv" },
            },
          ],
        }),
      );
    await write(6.5);
    const passed = await cliJson(root, ["test"]);
    expect(passed.code, JSON.stringify(passed.report)).toBe(0);
    await write(7);
    const failed = await cliJson(root, ["test"]);
    expect(failed.code).not.toBe(0);
    expect(JSON.stringify(failed.report)).toContain("HM4030");
  });
});
