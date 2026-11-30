import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { columnValues, openDataSession } from "../../src/node/index.js";
import { type ColumnValues, describeMetric } from "../../src/query/index.js";
import type { Project, ProjectConfig } from "../../src/spec/index.js";
import { removeProjects, writeProject } from "./fixture.js";

const CHANNELS = Array.from({ length: 20 }, (_, i) => `ch${String(i).padStart(2, "0")}`);

function data(): Record<string, string> {
  const orders = ["order_id,ordered_on,region,channel,email,amount"];
  let n = 0;
  for (let d = Date.UTC(2026, 0, 1); d <= Date.UTC(2026, 2, 31); d += 86400e3) {
    const day = new Date(d).toISOString().slice(0, 10);
    for (let k = 0; k < 3; k++) {
      n++;
      const channel = n % 23 === 0 ? "" : CHANNELS[n % 20];
      orders.push(
        [
          n,
          day,
          ["West", "East"][n % 2],
          channel,
          `u${n % 40}@${n % 7 === 0 ? "vip" : "mail"}.example`,
          5 + (n % 90),
        ].join(","),
      );
    }
  }
  return { "data/orders.csv": orders.join("\n") };
}

const num = { type: "number" };
const sql = (label: string, expression: string) => ({
  label,
  format: num,
  better: "up",
  type: "sql",
  table: "orders",
  time: "ordered_on",
  sql: expression,
  additive: true,
});
const FILES: Record<string, unknown> = {
  "hatchmark.yaml": {
    version: 1,
    name: "Catalog leaks",
    dataDir: "data",
    metricsDir: "metrics",
    dashboardsDir: "dashboards",
    outDir: "dist",
    locale: "en-US",
    currency: "USD",
    timezone: "UTC",
    anchors: { week: "sunday" },
    theme: "west-coast",
    telemetry: false,
    sources: { orders: { type: "csv", path: "data/orders.csv" } },
  },
  "metrics/orders.yaml": {
    label: "Orders",
    format: num,
    better: "up",
    type: "aggregate",
    table: "orders",
    time: "ordered_on",
    aggregate: "count",
  },
  "metrics/vip_orders.yaml": sql(
    "VIP orders",
    "count(*) FILTER (WHERE email LIKE '%@vip.example')",
  ),
  "metrics/email_total.yaml": sql("Email total", "sum(CAST(email AS INTEGER))"),
  "dashboards/sales.yaml": {
    title: "Sales",
    period: { asOf: "latest_data", range: "last_90_days", compare: "none" },
    filters: [{ type: "select", id: "ch", column: "channel" }],
    blocks: [
      { type: "table", id: "t", by: ["region"], metrics: ["orders", "vip_orders", "email_total"] },
    ],
  },
};

let project: Project;
let root: string;
let config: ProjectConfig;

beforeAll(async () => {
  const written = await writeProject({ ...FILES, ...data() });
  expect(written.diagnostics).toEqual([]);
  project = written.project;
  const spec = project.config.spec;
  if (spec === undefined) throw new Error("invalid hatchmark.yaml");
  root = written.root;
  config = spec;
}, 120_000);
afterAll(async () => {
  await removeProjects();
});

const answer: ColumnValues = (source, columns, limit) =>
  columnValues(() => openDataSession({ root, config }))(source, columns, limit);

describe("the catalog names and samples only columns open to queries", () => {
  it("never shows a hidden column's value in a diagnostic", async () => {
    const result = await describeMetric(project, "email_total", answer);
    expect(JSON.stringify(result)).not.toMatch(/@mail\.example|@vip\.example/);
  });

  it("never names a hidden column or a literal through a sql metric's definition", async () => {
    const result = await describeMetric(project, "vip_orders", answer);
    const shown = JSON.stringify(result);
    expect(shown).not.toContain("email");
    expect(shown).not.toContain("@vip.example");
  });

  it("says more_values only when non-null values were left out", async () => {
    const result = await describeMetric(project, "orders", answer);
    const channel = result.description?.columns.find((c) => c.name === "channel");
    expect(channel?.values).toEqual(CHANNELS);
    expect(channel?.more_values).toBe(false);
  });
});
