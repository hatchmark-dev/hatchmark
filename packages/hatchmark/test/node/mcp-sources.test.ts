import {
  link,
  mkdir,
  mkdtemp,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHatchmarkServer } from "../../src/mcp/index.js";
import { createSchemaMemo } from "../../src/node/database.js";
import { createDatabaseStore, nodeMcpHost } from "../../src/node/index.js";
import type { DatabaseSource } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const URL_ = process.env.HM_TEST_POSTGRES_URL;

interface Proxy {
  url: string;
  connections: () => number;
  close: () => Promise<void>;
}

async function countingProxy(url: string): Promise<Proxy> {
  const target = new URL(url);
  let count = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    count++;
    const upstream = net.connect(Number(target.port || 5432), target.hostname);
    for (const s of [socket, upstream]) {
      sockets.add(s);
      s.on("error", () => {
        socket.destroy();
        upstream.destroy();
      });
      s.on("close", () => sockets.delete(s));
    }
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  const proxied = new URL(url);
  proxied.hostname = "127.0.0.1";
  proxied.port = String(port);
  return {
    url: proxied.toString(),
    connections: () => count,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const roots: string[] = [];
const closers: (() => Promise<void>)[] = [];

afterAll(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function write(root: string, files: Record<string, unknown>): Promise<void> {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), typeof content === "string" ? content : toYaml(content));
  }
}

async function execute(...statements: string[]): Promise<void> {
  const instance = await DuckDBInstance.create(":memory:");
  const connection = await instance.connect();
  try {
    await connection.run("INSTALL postgres");
    await connection.run("LOAD postgres");
    await connection.run(`ATTACH '${URL_}' AS remote (TYPE postgres)`);
    for (const sql of statements) {
      await connection.run(`CALL postgres_execute('remote', '${sql.replaceAll("'", "''")}')`);
    }
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

type Result = { isError?: boolean; structuredContent?: Record<string, unknown> };

async function serve(root: string, env: Record<string, string | undefined>) {
  const [side, server] = InMemoryTransport.createLinkedPair();
  const host = nodeMcpHost(root, env);
  const handle = serveStdio(() => createHatchmarkServer(host), { transport: server });
  const client = new Client(
    { name: "test", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(side);
  closers.push(async () => {
    await client.close();
    await handle.close();
    await host.close?.();
  });
  return async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as Result;
}

const ORDERS: DatabaseSource = { type: "postgres", env: "ORDERS_URL", table: "hm_mcp_orders" };
const VISITS: DatabaseSource = { type: "postgres", env: "VISITS_URL", table: "hm_mcp_visits" };

describe.skipIf(URL_ === undefined)("MCP server on database sources", () => {
  let orders: Proxy;
  let visits: Proxy;
  let root: string;
  let call: Awaited<ReturnType<typeof serve>>;
  const env = () => ({ ORDERS_URL: orders.url, VISITS_URL: visits.url });

  beforeAll(async () => {
    await execute(
      "DROP TABLE IF EXISTS hm_mcp_orders",
      "DROP TABLE IF EXISTS hm_mcp_visits",
      "CREATE TABLE hm_mcp_orders (id integer, region text, amount numeric(12,2), at timestamptz)",
      "CREATE TABLE hm_mcp_visits (id integer, region text, at timestamptz)",
      "INSERT INTO hm_mcp_orders VALUES (1, 'West', 10.50, '2025-03-01 00:00:00+00'), (2, 'East', 4.25, '2025-03-02 00:00:00+00'), (3, 'West', 1.00, '2025-03-03 00:00:00+00')",
      "INSERT INTO hm_mcp_visits VALUES (1, 'West', '2025-03-01 00:00:00+00'), (2, 'West', '2025-03-02 00:00:00+00')",
    );

    orders = await countingProxy(URL_ as string);
    visits = await countingProxy(URL_ as string);
    closers.push(orders.close, visits.close);
    root = await mkdtemp(path.join(tmpdir(), "hatchmark-mcp-sources-"));
    roots.push(root);
    await write(root, {
      "hatchmark.yaml": {
        version: 1,
        name: "Shop",
        dataDir: "data",
        metricsDir: "metrics",
        dashboardsDir: "dashboards",
        outDir: "dist",
        locale: "en-US",
        currency: "USD",
        timezone: "UTC",
        telemetry: false,
        sources: { orders: ORDERS, visits: VISITS },
      },
      "metrics/revenue.yaml": {
        label: "Revenue",
        type: "aggregate",
        table: "orders",
        aggregate: "sum",
        column: "amount",
        time: "at",
        format: { type: "currency" },
        better: "up",
      },
      "metrics/visits.yaml": {
        label: "Visits",
        type: "aggregate",
        table: "visits",
        aggregate: "count",
        time: "at",
        format: { type: "number" },
        better: "up",
      },
      "dashboards/sales.yaml": {
        title: "Sales",
        period: { asOf: "latest_data", range: "all_time", compare: "none" },
        blocks: [
          { type: "kpi", id: "revenue", metric: "revenue", compare: "none" },
          { type: "kpi", id: "visits", metric: "visits", compare: "none" },
        ],
      },
    });
    call = await serve(root, env());
  });

  const counts = () => [orders.connections(), visits.connections()];

  it("lists metrics and dashboards without connecting to a database", async () => {
    const listed = await call("list_dashboards");
    expect(listed.isError).not.toBe(true);
    expect(await call("list_metrics")).not.toMatchObject({ isError: true });
    expect(counts()).toEqual([0, 0]);
  });

  it("connects only to the source a query reads, and describes it once", async () => {
    const before = counts();
    const first = await call("query_metric", { metrics: ["revenue"] });
    expect(first.isError).not.toBe(true);
    expect(JSON.stringify(first.structuredContent)).toContain("15.75");
    const afterFirst = counts();
    expect(afterFirst[0]).toBeGreaterThan(before[0] as number);
    expect(afterFirst[1]).toBe(before[1]);

    const second = await call("query_metric", { metrics: ["revenue"] });
    expect(JSON.stringify(second.structuredContent)).toContain("15.75");
    const afterSecond = counts();
    expect((afterSecond[0] as number) - (afterFirst[0] as number)).toBeLessThan(
      (afterFirst[0] as number) - (before[0] as number),
    );
    expect(afterSecond[1]).toBe(before[1]);

    await call("list_dashboards");
    expect(counts()).toEqual(afterSecond);
  });

  it("reads only the sources of a dashboard block or a described metric", async () => {
    const before = counts();
    const block = await call("query_metric", {
      dashboard: "sales",
      block: "visits",
    });
    expect(block.isError).not.toBe(true);
    expect(counts()[1]).toBeGreaterThan(before[1] as number);
    const read = counts();
    const described = await call("describe_metric", { metric: "visits" });
    expect(described.isError).not.toBe(true);
    expect(counts()[0]).toBe(read[0]);
  });

  it("shows an edited file on the next call without connecting", async () => {
    const before = counts();
    await write(root, {
      "metrics/revenue.yaml": {
        label: "Gross revenue",
        type: "aggregate",
        table: "orders",
        aggregate: "sum",
        column: "amount",
        time: "at",
        format: { type: "currency" },
        better: "up",
      },
    });
    const listed = await call("list_metrics");
    expect(JSON.stringify(listed.structuredContent)).toContain("Gross revenue");
    expect(counts()).toEqual(before);
    const answered = await call("query_metric", { metrics: ["revenue"] });
    expect(JSON.stringify(answered.structuredContent)).toContain("Gross revenue");
  });

  it("describes a database once across stores that share a memo", async () => {
    const schemas = createSchemaMemo();
    const proxy = await countingProxy(URL_ as string);
    closers.push(proxy.close);
    const at = { root, env: { ORDERS_URL: proxy.url }, readOnly: true, schemas };
    const first = createDatabaseStore(at);
    const described = await first.describe("orders", ORDERS);
    await first.close();
    const opened = proxy.connections();
    expect(opened).toBeGreaterThan(0);
    const second = createDatabaseStore(at);
    expect(await second.describe("orders", ORDERS)).toEqual(described);
    await second.close();
    expect(proxy.connections()).toBe(opened);
    const unshared = createDatabaseStore({ ...at, schemas: createSchemaMemo() });
    await unshared.describe("orders", ORDERS);
    await unshared.close();
    expect(proxy.connections()).toBeGreaterThan(opened);
  });
});

const REVENUE = {
  label: "Revenue",
  type: "aggregate",
  table: "orders",
  aggregate: "sum",
  column: "amount",
  time: "at",
  format: { type: "number" },
  better: "up",
};

async function shop(sources: Record<string, unknown>, env: Record<string, string | undefined>) {
  const root = await mkdtemp(path.join(tmpdir(), "hatchmark-mcp-shop-"));
  roots.push(root);
  await write(root, {
    "hatchmark.yaml": {
      version: 1,
      name: "Shop",
      dataDir: "data",
      metricsDir: "metrics",
      dashboardsDir: "dashboards",
      outDir: "dist",
      locale: "en-US",
      currency: "USD",
      timezone: "UTC",
      telemetry: false,
      sources,
      query: { columns: { orders: "all" } },
    },
    "metrics/revenue.yaml": REVENUE,
  });
  return { root, call: await serve(root, env) };
}

const columnsOf = (r: Result) =>
  (r.structuredContent?.columns ?? []) as { name: string; values?: string[] }[];

describe.skipIf(URL_ === undefined)("MCP server after the database changes", () => {
  const TABLE: DatabaseSource = { type: "postgres", env: "DB", table: "hm_mcp_changing" };
  const reset = (...more: string[]) =>
    execute(
      "DROP TABLE IF EXISTS hm_mcp_changing",
      "CREATE TABLE hm_mcp_changing (amount integer, at date)",
      "INSERT INTO hm_mcp_changing VALUES (15, DATE '2026-01-01')",
      ...more,
    );
  const ADD_REGION = "ALTER TABLE hm_mcp_changing ADD COLUMN region text DEFAULT 'West'";

  it("groups by a column the database has on the first call", async () => {
    await reset(ADD_REGION);
    const { call } = await shop({ orders: TABLE }, { DB: URL_ });
    const grouped = await call("query_metric", { metrics: ["revenue"], by: ["region"] });
    expect(grouped.isError).not.toBe(true);
    expect(JSON.stringify(grouped.structuredContent)).toContain("West");
    const described = await call("describe_metric", { metric: "revenue" });
    expect(columnsOf(described)).toContainEqual(
      expect.objectContaining({ name: "region", values: ["West"] }),
    );
  });

  it("shows a column added after the first call on the next call", async () => {
    await reset();
    const { call } = await shop({ orders: TABLE }, { DB: URL_ });
    expect((await call("query_metric", { metrics: ["revenue"] })).isError).not.toBe(true);
    await execute(ADD_REGION);
    const described = await call("describe_metric", { metric: "revenue" });
    expect(described.isError).not.toBe(true);
    expect(columnsOf(described)).toContainEqual(
      expect.objectContaining({ name: "region", values: ["West"] }),
    );
    const grouped = await call("query_metric", { metrics: ["revenue"], by: ["region"] });
    expect(grouped.isError).not.toBe(true);
  });

  it("groups by a column added after the first call on the next call", async () => {
    await reset();
    const { call } = await shop({ orders: TABLE }, { DB: URL_ });
    expect((await call("query_metric", { metrics: ["revenue"] })).isError).not.toBe(true);
    await execute(ADD_REGION);
    const grouped = await call("query_metric", { metrics: ["revenue"], by: ["region"] });
    expect(grouped.isError).not.toBe(true);
    expect(JSON.stringify(grouped.structuredContent)).toContain("West");
  });

  it("does not connect to a source only another metric's in_table filter reads", async () => {
    await reset();
    const other = await countingProxy(URL_ as string);
    closers.push(other.close);
    const { root, call } = await shop(
      { orders: TABLE, other: { ...TABLE, env: "OTHER" } },
      { DB: URL_, OTHER: other.url },
    );
    await write(root, {
      "metrics/filtered.yaml": {
        ...REVENUE,
        label: "Filtered",
        filters: [{ column: "amount", op: "in_table", table: "other", key: "amount" }],
      },
    });
    const answered = await call("query_metric", { metrics: ["revenue"] });
    expect(answered.structuredContent).toMatchObject({ values: [{ value: 15 }] });
    expect(other.connections()).toBe(0);
    expect((await call("query_metric", { metrics: ["filtered"] })).isError).not.toBe(true);
    expect(other.connections()).toBeGreaterThan(0);
  });

  it("does not connect to another block's source that does not vote on the as-of date", async () => {
    await reset();
    const other = await countingProxy(URL_ as string);
    closers.push(other.close);
    const { root, call } = await shop(
      { orders: TABLE, other: { ...TABLE, env: "OTHER", freshness: { through: "as_of" } } },
      { DB: URL_, OTHER: other.url },
    );
    await write(root, {
      "metrics/side.yaml": { ...REVENUE, label: "Side", table: "other" },
      "dashboards/sales.yaml": {
        title: "Sales",
        period: { asOf: "latest_data", range: "all_time", compare: "none" },
        blocks: [
          { type: "kpi", id: "target", metric: "revenue", compare: "none" },
          { type: "kpi", id: "side", metric: "side", compare: "none" },
        ],
      },
    });
    const block = await call("query_metric", { dashboard: "sales", block: "target" });
    expect(block.structuredContent).toMatchObject({
      block: { id: "target" },
      values: [{ value: 15 }],
    });
    expect(other.connections()).toBe(0);
  });

  it("reads another block's voting source but not a page segment left off", async () => {
    await reset(
      "DROP TABLE IF EXISTS hm_mcp_voting",
      "DROP TABLE IF EXISTS hm_mcp_gate",
      "CREATE TABLE hm_mcp_voting (amount integer, at date)",
      "INSERT INTO hm_mcp_voting VALUES (100, DATE '2026-02-15')",
      "CREATE TABLE hm_mcp_gate (amount integer)",
      "INSERT INTO hm_mcp_gate VALUES (999)",
    );
    const voting = await countingProxy(URL_ as string);
    const gate = await countingProxy(URL_ as string);
    closers.push(voting.close, gate.close);
    const { root, call } = await shop(
      {
        orders: TABLE,
        voting: { ...TABLE, table: "hm_mcp_voting", env: "VOTING" },
        gate: { ...TABLE, table: "hm_mcp_gate", env: "GATE" },
      },
      { DB: URL_, VOTING: voting.url, GATE: gate.url },
    );
    await write(root, {
      "metrics/side.yaml": { ...REVENUE, label: "Voting", table: "voting" },
      "segments/vip.yaml": {
        label: "VIP",
        filters: [{ column: "amount", op: "in_table", table: "gate", key: "amount" }],
      },
      "dashboards/sales.yaml": {
        title: "Sales",
        period: { asOf: "latest_data", range: "all_time", compare: "none" },
        filters: [{ type: "segment", id: "segments", segments: ["vip"], default: [] }],
        blocks: [
          { type: "kpi", id: "target", metric: "revenue", compare: "none" },
          { type: "kpi", id: "side", metric: "side", compare: "none" },
        ],
      },
    });
    const block = await call("query_metric", { dashboard: "sales", block: "target" });
    expect(block.structuredContent).toMatchObject({
      provenance: { as_of: "2026-02-15" },
      values: [{ value: 15 }],
    });
    expect(voting.connections()).toBeGreaterThan(0);
    expect(gate.connections()).toBe(0);
    const applied = await call("query_metric", {
      dashboard: "sales",
      block: "target",
      segments: ["vip"],
    });
    expect(applied.structuredContent).toMatchObject({ values: [{ value: 0 }] });
    expect(gate.connections()).toBeGreaterThan(0);
  });

  it("answers an unchanged query on the first call after a column is added", async () => {
    await reset();
    const { call } = await shop({ orders: TABLE }, { DB: URL_ });
    expect((await call("query_metric", { metrics: ["revenue"] })).isError).not.toBe(true);
    await execute(ADD_REGION);
    const first = await call("query_metric", { metrics: ["revenue"] });
    expect(first.isError).not.toBe(true);
    expect(JSON.stringify(first.structuredContent)).not.toContain("HM2015");
  });

  it("keeps one description per source however often its definition changes", async () => {
    await reset();
    const schemas = createSchemaMemo();
    const root = await mkdtemp(path.join(tmpdir(), "hatchmark-mcp-memo-"));
    roots.push(root);
    for (let edit = 0; edit < 20; edit++) {
      const store = createDatabaseStore({ root, env: { DB: URL_ }, readOnly: true, schemas });
      try {
        await store.describe("orders", {
          type: "postgres",
          env: "DB",
          query: `SELECT * FROM hm_mcp_changing WHERE amount > ${edit}`,
        });
      } finally {
        await store.close();
      }
    }
    expect(schemas.entries.size).toBe(1);
  });
});

describe("MCP server on edited data files", () => {
  it("reports an environment variable set after the first call", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "hatchmark-mcp-env-"));
    roots.push(root);
    await write(root, {
      "hatchmark.yaml": {
        version: 1,
        name: "Shop",
        dataDir: "data",
        metricsDir: "metrics",
        dashboardsDir: "dashboards",
        outDir: "dist",
        locale: "en-US",
        currency: "USD",
        timezone: "UTC",
        telemetry: false,
        sources: {
          orders: {
            type: "csv",
            path: "s3://example-bucket/orders.csv",
            storage: { credentials: "ambient" },
          },
        },
      },
    });
    const env: Record<string, string | undefined> = {};
    const host = nodeMcpHost(root, env);
    closers.push(async () => host.close?.());
    const codes = () => host.session(async (s) => s.diagnostics.map((d) => d.code));
    expect(await codes()).not.toContain("HM2054");
    env.HATCHMARK_NO_AMBIENT_CREDENTIALS = "1";
    expect(await codes()).toContain("HM2054");
  });

  it("sees replaced, hard-linked and symlinked files even when sizes and mtimes match", async () => {
    const { root, call } = await shop({ orders: { type: "csv", path: "data/orders.csv" } }, {});
    const data = path.join(root, "data", "orders.csv");
    await write(root, { "data/orders.csv": "amount,at\n41,2026-01-01\n" });
    const value = async (n: number) =>
      expect(
        (await call("query_metric", { metrics: ["revenue"] })).structuredContent,
      ).toMatchObject({ values: [{ value: n }] });
    await value(41);
    const before = await stat(data);
    await write(root, { "data/swap.csv": "amount,at\n42,2026-01-01\n" });
    const swap = path.join(root, "data", "swap.csv");
    await utimes(swap, before.atime, before.mtime);
    await rename(swap, data);
    await value(42);
    const hard = path.join(root, "data", "hard.csv");
    await link(data, hard);
    await writeFile(hard, "amount,at\n43,2026-01-01\n");
    await utimes(hard, before.atime, before.mtime);
    await value(43);
    await rename(path.join(root, "metrics"), path.join(root, "actual-metrics"));
    await symlink("actual-metrics", path.join(root, "metrics"));
    const { aggregate: _aggregate, column: _column, ...sql } = REVENUE;
    await write(root, {
      "actual-metrics/revenue.yaml": {
        ...sql,
        type: "sql",
        sql: "sum(amount) + 1",
        additive: false,
      },
    });
    await value(44);
    await write(root, {
      "actual-metrics/revenue.yaml": {
        ...sql,
        type: "sql",
        sql: "sum(amount) + 2",
        additive: false,
      },
    });
    await value(45);
  });
});
