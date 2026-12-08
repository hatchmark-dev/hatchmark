import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { afterAll, expect, it } from "vitest";
import type { KpiData } from "../../src/compiler/index.js";
import { createHatchmarkServer } from "../../src/mcp/index.js";
import { nodeMcpHost } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

afterAll(removeProjects);
async function fixture() {
  return writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Test",
      timezone: "UTC",
      sources: { ledger: { type: "csv", path: "ledger.csv" } },
    },
    "ledger.csv": "date,amount\n2026-03-01,1000000000000.25\n",
    "metrics/a.yaml": metric({
      type: "aggregate",
      table: "ledger",
      time: "date",
      aggregate: "sum",
      column: "amount",
    }),
    "metrics/delta.yaml": metric({ type: "formula", expr: "(a + 0.00001) - a" }),
    "metrics/flat.yaml": metric({ type: "formula", expr: "1000" }),
    "dashboards/d.yaml": {
      title: "D",
      period: { asOf: "2026-03-02", range: "all_time", compare: "none" },
      blocks: [
        { type: "kpi", id: "delta", metric: "delta" },
        { type: "kpi", id: "flat", metric: "flat" },
      ],
    },
  });
}

it.each([{}, { dashboard: "d" }])(
  "returns a literal-only formula via query_metric with context %j",
  async (context) => {
    const { root, project } = await fixture();
    const result = await run(root, project, "d");
    expect((result.data?.blocks.find((b) => b.id === "flat") as KpiData | undefined)?.value).toBe(
      1000,
    );
    const sql = await Oracle.open();
    const want = (await sql.rows("SELECT 1000 AS want"))[0]?.want;
    sql.close();
    const [client, server] = InMemoryTransport.createLinkedPair();
    const handle = serveStdio(() => createHatchmarkServer(nodeMcpHost(root, {})), {
      transport: server,
    });
    const c = new Client(
      { name: "test", version: "1" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    try {
      await c.connect(client);
      const answer = await c.callTool({
        name: "query_metric",
        arguments: {
          metrics: ["flat"],
          as_of: "2026-03-02",
          compare: "none",
          range: "all_time",
          ...context,
        },
      });
      expect(answer.isError, JSON.stringify(answer)).toBeFalsy();
      const values = (answer.structuredContent as { values?: { value: unknown }[] } | undefined)
        ?.values;
      expect(values?.[0]?.value).toBe(want);
    } finally {
      await c.close();
      await handle.close();
    }
  },
);

it("keeps an exact DECIMAL delta across two arithmetic nodes", async () => {
  const { root, project } = await fixture();
  const sql = await Oracle.open();
  const [row] = await sql.rows(
    "WITH ledger(amount) AS (VALUES (1000000000000.25::DECIMAL(20,2))) SELECT ((sum(amount) + 0.00001) - sum(amount))::DOUBLE AS want FROM ledger",
  );
  sql.close();
  const want = row?.want;
  expect(want).toBe(0.00001);
  const result = await run(root, project, "d");
  expect(
    (result.data?.blocks.find((b) => b.id === "delta") as KpiData | undefined)?.value,
    JSON.stringify(result.diagnostics),
  ).toBe(want);
});
