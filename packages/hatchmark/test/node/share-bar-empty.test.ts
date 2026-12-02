import path from "node:path";
import { renderChartSvg } from "@hatchmark/render/index.js";
import { afterAll, expect, it } from "vitest";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

afterAll(removeProjects);

it("keeps the SQL grand total and a legible empty state when no split groups match", async () => {
  const { project, root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Payments",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "data/orders.csv": "placed_at,method,amount\n2025-12-31,Card,7\n",
    "metrics/orders.yaml": metric({
      label: "Orders",
      type: "aggregate",
      table: "orders",
      time: "placed_at",
      aggregate: "count",
    }),
    "metrics/amount.yaml": metric({
      label: "Amount",
      type: "sql",
      table: "orders",
      time: "placed_at",
      sql: "coalesce(sum(amount), 99)",
      additive: true,
    }),
    "dashboards/d.yaml": {
      title: "Payment mix",
      period: { asOf: "2026-03-31", range: "year_to_date", compare: "none" },
      blocks: ["orders", "amount"].map((id) => ({
        type: "bar",
        id,
        metrics: [id],
        split: "method",
      })),
    },
  });
  const sql = await Oracle.open();
  try {
    const csv = path.join(root, "data/orders.csv");
    const [expected] = await sql.rows(
      `SELECT count(*) AS orders, coalesce(sum(amount), 99) AS amount FROM read_csv('${csv}')
       WHERE placed_at >= DATE '2026-01-01' AND placed_at < DATE '2026-04-01'`,
    );
    const { data, diagnostics } = await run(root, project, "d");
    if (!data) throw new Error(JSON.stringify(diagnostics));
    for (const bar of data.blocks) {
      if (bar.type !== "bar") throw new Error(bar.id);
      expect(bar.series).toEqual([]);
      expect.soft(bar.totals, bar.id).toEqual([expected?.[bar.id]]);
      const svg = renderChartSvg(bar, data, { width: 390 });
      const h = Number(svg.match(/viewBox="0 0 390 ([\d.]+)"/)?.[1]);
      const baseline = Number(
        svg.match(/<text [^>]*y="([\d.]+)"[^>]*>No [^<]+ in this period/)?.[1],
      );
      expect.soft(baseline, "empty-state baseline").toBeLessThan(h);
    }
  } finally {
    sql.close();
  }
});
