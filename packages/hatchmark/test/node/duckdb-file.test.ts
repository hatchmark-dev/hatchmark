import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, describe, expect, it, vi } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import type { LineData, TableData } from "../../src/compiler/dashboard-data.js";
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
});
