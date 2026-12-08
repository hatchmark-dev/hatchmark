import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import type {
  BarListData,
  LineData,
  TableData,
} from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { runDashboard } from "../../src/compiler/index.js";
import { startDevServer } from "../../src/dev/server.js";
import {
  createDatabaseStore,
  createDuckDbExecutor,
  nodeProjectHost,
} from "../../src/node/index.js";
import { loadProject, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const URL = process.env.HM_TEST_POSTGRES_URL;
const roots: string[] = [];
afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";

const metric = (body: Record<string, unknown>) => ({
  label: "M",
  format: { type: "number" },
  better: "up",
  ...body,
});

const METRICS = {
  revenue: metric({
    type: "aggregate",
    table: "sales",
    aggregate: "sum",
    column: "amount",
    time: "at",
  }),
  orders: metric({ type: "aggregate", table: "sales", aggregate: "count", time: "at" }),
  customers: metric({
    type: "aggregate",
    table: "sales",
    aggregate: "count_distinct",
    column: "customer",
    time: "at",
  }),
  units: metric({
    type: "aggregate",
    table: "sales",
    aggregate: "sum",
    column: "qty",
    time: "day",
  }),
  average: metric({
    type: "aggregate",
    table: "sales",
    aggregate: "avg",
    column: "amount",
    time: "at",
  }),
  typical: metric({
    type: "aggregate",
    table: "sales",
    aggregate: "median",
    column: "amount",
    time: "at",
  }),
  west: metric({
    type: "aggregate",
    table: "sales",
    aggregate: "sum",
    column: "amount",
    time: "at",
    filters: [{ column: "region", op: "in", values: ["West", "East"] }],
  }),
};

const DASHBOARDS = {
  totals: {
    title: "Totals",
    period: { asOf: "2025-06-15", range: "all_time", compare: "none" },
    blocks: [
      {
        type: "table",
        id: "by_region",
        by: ["region"],
        metrics: ["revenue", "orders", "customers", "west", "average"],
      },
      { type: "line", id: "monthly", metrics: ["orders", "revenue"], grain: "month" },
      { type: "line", id: "weekly", metrics: ["units"], grain: "week" },
      { type: "bar_list", id: "west_by_region", metric: "west", by: "region" },
    ],
  },
  fallback: {
    title: "Fallback",
    period: { asOf: "2025-06-15", range: "all_time", compare: "none" },
    blocks: [
      { type: "kpi", id: "typical", metric: "typical" },
      { type: "kpi", id: "revenue", metric: "revenue" },
    ],
  },
  compared: {
    title: "Compared",
    period: { asOf: "2025-05-20", range: "last_30_days", compare: "previous_period" },
    blocks: [
      { type: "kpi", id: "revenue", metric: "revenue" },
      { type: "kpi", id: "customers", metric: "customers" },
      { type: "line", id: "daily", metrics: ["orders"], grain: "day" },
    ],
  },
};

async function project(
  table: string,
  read: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "hatchmark-push-"));
  roots.push(root);
  const files: Record<string, unknown> = {
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Shop",
      timezone: "America/New_York",
      sources: {
        sales: {
          type: "postgres",
          env: "HM_DB_URL",
          table,
          read,
          freshness: { through: "as_of" },
          ...extra,
        },
      },
    },
    ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => ["metrics/" + n + ".yaml", m])),
    ...Object.fromEntries(
      Object.entries(DASHBOARDS).map(([n, d]) => ["dashboards/" + n + ".yaml", d]),
    ),
  };
  for (const [file, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), toYaml(body));
  }
  return root;
}

async function dashboard(root: string, name: string) {
  const env = { HM_DB_URL: URL };
  const { project: loaded } = await loadProject(nodeProjectHost(root, env));
  const config = loaded?.config.spec;
  if (loaded === undefined || config === undefined) throw new Error("invalid project");
  const databases = createDatabaseStore({ root, env });
  const executor = await createDuckDbExecutor({ root, config, databases });
  try {
    return await runDashboard(loaded, name, executor);
  } finally {
    await executor.close();
    await databases.close();
  }
}

async function cliRun(root: string, args: string[]) {
  let out = "";
  const code = await cli([...args, "--cwd", root], {
    stdout: (t) => {
      out += t;
    },
    stderr: (t) => {
      out += t;
    },
    cwd: root,
    env: { HM_DB_URL: URL },
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, out };
}

const copies = async (root: string) =>
  (await files(path.join(root, ".hatchmark"))).filter((f) => f.endsWith(".parquet"));

async function files(dir: string): Promise<string[]> {
  return readdir(dir, { recursive: true }).catch(() => []);
}

describe.skipIf(URL === undefined)("read: aggregate on PostgreSQL", () => {
  const table = "hm_push_" + String(process.pid);
  let close = () => {};
  let execute = async (_sql: string) => {};
  let query = async (_sql: string): Promise<unknown[][]> => [];

  beforeAll(async () => {
    const instance = await DuckDBInstance.create(":memory:");
    const connection = await instance.connect();
    await connection.run("INSTALL postgres");
    await connection.run("LOAD postgres");
    await connection.run("ATTACH " + literal(URL as string) + " AS remote (TYPE postgres)");
    execute = async (sql) => {
      await connection.run("CALL postgres_execute('remote', " + literal(sql) + ")");
    };
    query = async (sql) =>
      (
        await connection.runAndReadAll(
          "SELECT * FROM postgres_query('remote', " + literal(sql) + ")",
        )
      ).getRows();
    close = () => connection.closeSync();
    await execute("DROP TABLE IF EXISTS " + table);
    await execute(
      "CREATE TABLE " +
        table +
        " (id integer, customer text, region text, amount numeric(12,2), qty bigint, at timestamptz, day date)",
    );
    await execute(
      "INSERT INTO " +
        table +
        " SELECT i, 'c' || (i * 7919 % 211), (ARRAY['West', 'East', 'North', NULL])[1 + i % 4], ((i * 104729) % 100000) / 100.0, i % 13, timestamptz '2025-01-01 00:00:00+00' + (i * 5381 % 14000000) * interval '1 second', date '2025-01-01' + (i * 31 % 160) FROM generate_series(1, 3000) AS i",
    );
  });

  afterAll(async () => {
    await execute("DROP TABLE IF EXISTS " + table);
    close();
  });

  for (const name of Object.keys(DASHBOARDS)) {
    it(
      "gives the " + name + " dashboard the numbers of the window copy, copying only for a median",
      async () => {
        const copied = await dashboard(await project(table, "window"), name);
        const root = await project(table, "aggregate");
        const pushed = await dashboard(root, name);
        expect(copied.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
        expect(pushed.diagnostics).toEqual(copied.diagnostics);
        expect(pushed.data).toEqual(copied.data);
        expect((await copies(root)).length).toBe(name === "fallback" ? 1 : 0);
      },
    );
  }

  it("builds without copying the source, and explain names the route of each query", async () => {
    const root = await project(table, "aggregate");
    await rm(path.join(root, "dashboards", "fallback.yaml"));
    const built = await cliRun(root, ["build"]);
    expect(built.code, built.out).toBe(0);
    expect(await copies(root)).toEqual([]);
    const pushed = await cliRun(root, ["explain", "--dashboard", "totals", "--block", "by_region"]);
    expect(pushed.code, pushed.out).toBe(0);
    expect(pushed.out).toContain("-- runs in PostgreSQL");
    await writeFile(path.join(root, "dashboards", "fallback.yaml"), toYaml(DASHBOARDS.fallback));
    const local = await cliRun(root, ["explain", "--dashboard", "fallback", "--block", "typical"]);
    expect(local.code, local.out).toBe(0);
    expect(local.out).toContain("-- runs on the local copy: median is computed on the local copy");
  });

  it("equals PostgreSQL's own sums, distinct counts and New York months", async () => {
    const root = await project(table, "aggregate");
    const { data } = await dashboard(root, "totals");
    const groups = await query(
      "SELECT region, CAST(sum(amount) AS text), count(*), count(DISTINCT customer) FROM " +
        table +
        " GROUP BY region",
    );
    const block = data?.blocks.find((b) => b.id === "by_region") as TableData;
    for (const [region, revenue, orders, customers] of groups) {
      const row = block.rows.find((r) => r.kind === undefined && r.keys[0] === (region ?? null));
      expect(row?.values, String(region)).toMatchObject({
        revenue: Number(revenue),
        orders: Number(orders),
        customers: Number(customers),
      });
    }
    const months = await query(
      "SELECT to_char(date_trunc('month', at AT TIME ZONE 'America/New_York'), 'YYYY-MM-DD'), count(*) FROM " +
        table +
        " GROUP BY 1",
    );
    const line = data?.blocks.find((b) => b.id === "monthly") as LineData;
    const got: Record<string, number> = {};
    line.axis.buckets.forEach((bucket, i) => {
      const value = line.series[0]?.values[i];
      if (typeof value === "number" && value !== 0) got[bucket] = value;
    });
    expect(got).toEqual(Object.fromEntries(months.map(([m, n]) => [String(m), Number(n)])));
    const kept = await query(
      "SELECT region, CAST(sum(amount) AS text) FROM " +
        table +
        " WHERE region IN ('West', 'East') GROUP BY region",
    );
    const list = data?.blocks.find((b) => b.id === "west_by_region") as BarListData;
    expect(new Map(list.rows.map((r) => [r.key, r.value]))).toEqual(
      new Map(kept.map(([region, sum]) => [region, Number(sum)])),
    );
  });

  it("fetches the copy a query falls back to on every command, whatever max_age says", async () => {
    const root = await project(table, "aggregate", { max_age: { hours: 1 } });
    const before = await dashboard(root, "fallback");
    await execute("UPDATE " + table + " SET amount = amount + 1000 WHERE id % 2 = 0");
    try {
      const after = await dashboard(root, "fallback");
      const fresh = await dashboard(await project(table, "window"), "fallback");
      expect(after.data).toEqual(fresh.data);
      expect(after.data).not.toEqual(before.data);
    } finally {
      await execute("UPDATE " + table + " SET amount = amount - 1000 WHERE id % 2 = 0");
    }
  });

  it('stops a sql metric on a "char" column only when its SQL reads the column', async () => {
    const chars = table + "_char";
    await execute("DROP TABLE IF EXISTS " + chars);
    await execute(
      "CREATE TABLE " +
        chars +
        " AS SELECT *, (ARRAY['a', 'B', ' '])[1 + id % 3]::\"char\" AS code FROM " +
        table,
    );
    const raw = async (read: string, sql: string) => {
      const root = await project(chars, read);
      await writeFile(
        path.join(root, "metrics", "raw.yaml"),
        toYaml(metric({ type: "sql", table: "sales", sql, time: "at", additive: true })),
      );
      await writeFile(
        path.join(root, "dashboards", "raw.yaml"),
        toYaml({
          title: "Raw",
          period: { asOf: "2025-06-15", range: "all_time", compare: "none" },
          blocks: [{ type: "kpi", id: "raw", metric: "raw" }],
        }),
      );
      const result = await dashboard(root, "raw");
      return {
        errors: result.diagnostics.filter((d) => d.severity === "error").map((d) => d.code),
        value: (result.data?.blocks[0] as { value?: unknown } | undefined)?.value,
      };
    };
    try {
      const [[total]] = (await query("SELECT CAST(sum(amount) AS text) FROM " + chars)) as [
        [string],
      ];
      for (const read of ["window", "aggregate"]) {
        expect(await raw(read, "sum(amount)"), read).toEqual({
          errors: [],
          value: Number(total),
        });
        for (const sql of [
          "count(DISTINCT code)",
          "sum(amount) FILTER (WHERE code = ' ')",
          "count(DISTINCT hm_rows)",
        ]) {
          expect((await raw(read, sql)).errors, read + " " + sql).toEqual(["HM2043"]);
        }
      }
    } finally {
      await execute("DROP TABLE IF EXISTS " + chars);
    }
  });

  it("dev holds no transaction open between rebuilds", async () => {
    const app = "hm_dev_" + String(process.pid);
    const root = await project(table, "aggregate");
    await rm(path.join(root, "dashboards", "fallback.yaml"));
    const open = async () =>
      (
        await query(
          "SELECT count(*)::int FROM pg_stat_activity WHERE application_name = " +
            literal(app) +
            " AND (xact_start IS NOT NULL OR backend_xmin IS NOT NULL)",
        )
      )[0]?.[0];
    const url =
      (URL as string) + ((URL as string).includes("?") ? "&" : "?") + "application_name=" + app;
    const built: { data?: unknown }[] = [];
    const started = await startDevServer({
      root,
      port: 0,
      open: false,
      log: () => {},
      env: { HM_DB_URL: url },
      deps: {
        createExecutor: createDuckDbExecutor,
        runDashboard: async (...args: Parameters<typeof runDashboard>) => {
          const result = await runDashboard(...args);
          built.push(result);
          return result;
        },
      },
    });
    if (!("server" in started)) throw new Error(JSON.stringify(started.report));
    const server = started.server;
    try {
      await server.idle();
      expect(built.length).toBeGreaterThan(0);
      expect(await open()).toBe(0);
      const before = built.length;
      await writeFile(
        path.join(root, "dashboards", "totals.yaml"),
        toYaml({ ...DASHBOARDS.totals, title: "Totals again" }),
      );
      const end = Date.now() + 30_000;
      while (built.length === before && Date.now() < end) {
        await new Promise((r) => setTimeout(r, 200));
      }
      await server.idle();
      expect(built.length).toBeGreaterThan(before);
      expect(await open()).toBe(0);
    } finally {
      await server.close();
    }
  });
});
