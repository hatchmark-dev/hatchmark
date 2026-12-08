import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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

const ORDERS: DatabaseSource = { type: "postgres", env: "ORDERS_URL", table: "hm_mcp_orders" };
const VISITS: DatabaseSource = { type: "postgres", env: "VISITS_URL", table: "hm_mcp_visits" };

describe.skipIf(URL_ === undefined)("MCP server on database sources", () => {
  let orders: Proxy;
  let visits: Proxy;
  let root: string;
  let client: Client;
  const env = () => ({ ORDERS_URL: orders.url, VISITS_URL: visits.url });

  beforeAll(async () => {
    const instance = await DuckDBInstance.create(":memory:");
    const connection = await instance.connect();
    await connection.run("INSTALL postgres");
    await connection.run("LOAD postgres");
    await connection.run(`ATTACH '${URL_}' AS remote (TYPE postgres)`);
    for (const sql of [
      "DROP TABLE IF EXISTS hm_mcp_orders",
      "DROP TABLE IF EXISTS hm_mcp_visits",
      "CREATE TABLE hm_mcp_orders (id integer, region text, amount numeric(12,2), at timestamptz)",
      "CREATE TABLE hm_mcp_visits (id integer, region text, at timestamptz)",
      "INSERT INTO hm_mcp_orders VALUES (1, 'West', 10.50, '2025-03-01 00:00:00+00'), (2, 'East', 4.25, '2025-03-02 00:00:00+00'), (3, 'West', 1.00, '2025-03-03 00:00:00+00')",
      "INSERT INTO hm_mcp_visits VALUES (1, 'West', '2025-03-01 00:00:00+00'), (2, 'West', '2025-03-02 00:00:00+00')",
    ]) {
      await connection.run(`CALL postgres_execute('remote', ${`'${sql.replaceAll("'", "''")}'`})`);
    }
    connection.closeSync();
    instance.closeSync();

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
    const [side, server] = InMemoryTransport.createLinkedPair();
    const host = nodeMcpHost(root, env());
    const handle = serveStdio(() => createHatchmarkServer(host), { transport: server });
    closers.push(async () => {
      await handle.close();
      await host.close?.();
    });
    client = new Client(
      { name: "test", version: "1" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    await client.connect(side);
  });

  type Result = { isError?: boolean; structuredContent?: Record<string, unknown> };
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as Result;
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
