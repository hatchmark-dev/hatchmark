import { afterAll, describe, expect, it } from "vitest";
import type { KpiData } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, removeProjects, run, writeProject } from "./fixture.js";

afterAll(removeProjects);

async function build(options: { orders: string; asOf: string }) {
  const fixture = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Empty",
      timezone: "UTC",
      sources: {
        orders: { type: "csv", path: "orders.csv" },
        sessions: { type: "csv", path: "sessions.csv" },
      },
    },
    "orders.csv": options.orders,
    "sessions.csv": "day\n2026-04-30\n2026-05-02\n",
    "metrics/revenue.yaml": metric({
      type: "aggregate",
      table: "orders",
      aggregate: "sum",
      column: "amount",
      time: "ordered_at",
    }),
    "metrics/largest.yaml": metric({
      type: "aggregate",
      table: "orders",
      aggregate: "max",
      column: "amount",
      time: "ordered_at",
    }),
    "metrics/orders.yaml": metric({
      type: "aggregate",
      table: "orders",
      aggregate: "count",
      time: "ordered_at",
    }),
    "metrics/sessions.yaml": metric({
      type: "aggregate",
      table: "sessions",
      aggregate: "count",
      time: "day",
    }),
    "dashboards/d.yaml": {
      title: "D",
      period: { asOf: options.asOf, range: "last_12_months", compare: "previous_period" },
      blocks: [
        { type: "kpi", id: "revenue", metric: "revenue" },
        { type: "kpi", id: "largest", metric: "largest" },
        { type: "kpi", id: "orders", metric: "orders" },
        { type: "kpi", id: "sessions", metric: "sessions" },
        { type: "line", id: "trend", metrics: ["revenue", "orders"], grain: "month" },
      ],
    },
  });
  const result = await run(fixture.root, fixture.project, "d");
  return {
    ...result,
    errors: result.diagnostics.filter((d) => d.severity === "error").map((d) => d.message),
    value: (id: string) => (result.data?.blocks.find((b) => b.id === id) as KpiData)?.value,
  };
}

describe("a source with a header and no rows", () => {
  it("builds with empty values when another source sets the as-of", async () => {
    const built = await build({ orders: "ordered_at,amount\n", asOf: "latest_data" });
    expect(built.errors).toEqual([]);
    expect(built.data?.asOf).toBe("2026-05-02");
    expect(built.value("revenue")).toBe(0);
    expect(built.value("largest")).toBeNull();
    expect(built.value("orders")).toBe(0);
    expect(built.value("sessions")).toBe(2);
    expect(built.data?.blocks.find((b) => b.id === "trend")).toBeDefined();
  });

  it("builds with a fixed as-of", async () => {
    const built = await build({ orders: "ordered_at,amount\n", asOf: "2026-05-02" });
    expect(built.errors).toEqual([]);
    expect(built.value("revenue")).toBe(0);
    expect(built.value("orders")).toBe(0);
  });

  it("still refuses a time column whose values are not dates", async () => {
    const built = await build({ orders: "ordered_at,amount\nsoon,10\n", asOf: "2026-05-02" });
    expect(built.data).toBeUndefined();
    expect(built.errors.join("\n")).toContain(
      'time column "ordered_at" of source "orders" has type VARCHAR; it needs DATE or TIMESTAMP',
    );
  });
});
