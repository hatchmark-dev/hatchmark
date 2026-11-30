import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { answerQuery, parseMetricQuery } from "../../src/query/index.js";
import type { Project } from "../../src/spec/index.js";
import { Oracle, removeProjects, writeProject } from "./fixture.js";

function data(): Record<string, string> {
  const orders = ["order_id,ordered_on,state,channel,amount"];
  const signups = ["signed_on,state"];
  const states = ["CA", "NY", "TX"];
  let n = 0;
  for (let d = Date.UTC(2025, 9, 1); d <= Date.UTC(2026, 2, 31); d += 86400e3) {
    const day = new Date(d).toISOString().slice(0, 10);
    for (const channel of ["Direct", "Retail"]) {
      n++;
      orders.push([n, day, states[n % 3], channel, 10 + (n % 7)].join(","));
    }
    if (d <= Date.UTC(2026, 1, 15)) signups.push(`${day},${states[n % 3]}`);
  }
  return { "data/orders.csv": orders.join("\n"), "data/signups.csv": signups.join("\n") };
}

const num = { type: "number" };
const FILES: Record<string, unknown> = {
  "hatchmark.yaml": {
    version: 1,
    name: "Map filter",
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
    sources: {
      orders: { type: "csv", path: "data/orders.csv" },
      signups: { type: "csv", path: "data/signups.csv" },
    },
    query: { columns: { orders: "all" } },
  },
  "metrics/revenue.yaml": {
    label: "Revenue",
    format: num,
    better: "up",
    type: "aggregate",
    table: "orders",
    time: "ordered_on",
    aggregate: "sum",
    column: "amount",
  },
  "metrics/signups.yaml": {
    label: "Signups",
    format: num,
    better: "up",
    type: "aggregate",
    table: "signups",
    time: "signed_on",
    aggregate: "count",
  },
  "dashboards/states.yaml": {
    title: "States",
    period: { asOf: "latest_common_data", range: "last_90_days", compare: "none" },
    blocks: [
      { type: "map", id: "m", geo: "us-states", region: "state", values: ["revenue", "signups"] },
      { type: "kpi", id: "rev", metric: "revenue" },
    ],
  },
};

let oracle: Oracle;
let project: Project;
let executor: Awaited<ReturnType<typeof createDuckDbExecutor>>;

beforeAll(async () => {
  oracle = await Oracle.open();
  const written = await writeProject({ ...FILES, ...data() });
  expect(written.diagnostics).toEqual([]);
  project = written.project;
  const config = project.config.spec;
  if (config === undefined) throw new Error("invalid hatchmark.yaml");
  executor = await createDuckDbExecutor({ root: written.root, config });
  await oracle.run(
    `CREATE TABLE orders AS SELECT * FROM read_csv('${path.join(written.root, "data/orders.csv")}', header = true)`,
  );
}, 120_000);
afterAll(async () => {
  await executor.close();
  oracle.close();
  await removeProjects();
});

it("answers a filtered question on a page whose switchable map reads a source without the filter column", async () => {
  const { query } = parseMetricQuery({
    metrics: ["revenue"],
    dashboard: "states",
    filters: [{ column: "channel", op: "eq", value: "Direct" }],
  });
  if (query === undefined) throw new Error("invalid query");
  const result = await answerQuery(project, query, executor);
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  const value = result.answer?.values?.[0];
  if (value?.current === undefined) throw new Error("no value");
  expect(result.answer?.provenance.as_of).toBe("2026-02-15");
  const last = new Date(Date.parse(`${value.current.end}T00:00:00Z`) - 86400e3)
    .toISOString()
    .slice(0, 10);
  const [row] = await oracle.rows(
    `SELECT sum(amount) AS v FROM orders WHERE channel = 'Direct' AND ordered_on BETWEEN DATE '${value.current.start}' AND DATE '${last}'`,
  );
  expect(value.value).toBe(Number(row?.v));
});
