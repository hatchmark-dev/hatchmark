import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { answerQuery, parseMetricQuery } from "../../src/query/index.js";
import type { Project } from "../../src/spec/index.js";
import { Oracle, removeProjects, run, writeProject } from "./fixture.js";

const range = { start: "2026-03-01", end: "2026-04-01" };
const ORDERS = [
  "d,state,amount",
  "2026-03-02,CA,10",
  "2026-03-03,NV,20",
  "2026-03-04,CA,30",
  "2026-03-05,TX,45",
];

const FILES = {
  "hatchmark.yaml": {
    version: 1,
    name: "Grouped page",
    dataDir: "data",
    metricsDir: "metrics",
    dashboardsDir: "dashboards",
    outDir: "dist",
    locale: "en-US",
    currency: "USD",
    timezone: "UTC",
    theme: "west-coast",
    telemetry: false,
    sources: { orders: { type: "csv", path: "data/orders.csv" } },
  },
  "data/orders.csv": ORDERS.join("\n"),
  "metrics/revenue.yaml": {
    type: "aggregate",
    table: "orders",
    time: "d",
    label: "Revenue",
    better: "up",
    format: { type: "number" },
    aggregate: "sum",
    column: "amount",
  },
  "dashboards/grouped.yaml": {
    title: "Grouped",
    period: { asOf: "latest_data", range, compare: "none" },
    blocks: [
      {
        type: "group",
        direction: "row",
        blocks: [
          { type: "kpi", metric: "revenue" },
          { type: "table", by: ["state"], metrics: ["revenue"] },
        ],
      },
    ],
  },
};

let oracle: Oracle;
let project: Project;
let root: string;
let executor: Awaited<ReturnType<typeof createDuckDbExecutor>>;

beforeAll(async () => {
  oracle = await Oracle.open();
  const written = await writeProject(FILES);
  project = written.project;
  root = written.root;
  const config = project.config.spec;
  if (config === undefined) throw new Error("invalid hatchmark.yaml");
  executor = await createDuckDbExecutor({ root, config });
}, 60_000);
afterAll(async () => {
  await executor.close();
  oracle.close();
  await removeProjects();
});

async function ask(input: Record<string, unknown>) {
  const parsed = parseMetricQuery({ metrics: ["revenue"], ...input });
  if (parsed.query === undefined) throw new Error(JSON.stringify(parsed.diagnostics));
  const result = await answerQuery(project, parsed.query, executor);
  expect(
    result.diagnostics.filter((d) => d.severity === "error").map((d) => [d.code, d.message]),
  ).toEqual([]);
  return result.answer;
}

const orders = `(VALUES ${ORDERS.slice(1)
  .map((l) => {
    const [d, state, amount] = l.split(",");
    return `(DATE '${d}', '${state}', ${amount})`;
  })
  .join(", ")}) AS t(d, state, amount)`;

describe("a page that lays out its blocks in groups", () => {
  it("opens the columns of blocks inside a group to queries", async () => {
    const answer = await ask({ by: ["state"], range, as_of: "2026-03-05" });
    const sums = await oracle.rows(
      `SELECT state, sum(amount)::DOUBLE AS v FROM ${orders} GROUP BY state`,
    );
    expect(
      Object.fromEntries(
        (answer?.rows?.items ?? []).map((i) => [i.key.state, i.values.revenue?.value]),
      ),
    ).toEqual(Object.fromEntries(sums.map((r) => [r.state, Number(r.v)])));
  });

  it("cites a grouped block by the id the page gives it", async () => {
    const shown = await run(root, project, "grouped");
    const kpi = shown.data?.blocks.find((b) => b.type === "kpi");
    const answer = await ask({ dashboard: "grouped" });
    const [row] = await oracle.rows(`SELECT sum(amount)::DOUBLE AS v FROM ${orders}`);
    expect(answer?.values?.[0]?.value).toBe(Number(row?.v));
    expect(answer?.matches).toEqual([
      { dashboard: "grouped", block: kpi?.id, metrics: ["revenue"] },
    ]);
  });

  it("answers a filtered question on a grouped page", async () => {
    const answer = await ask({
      dashboard: "grouped",
      filters: [{ column: "state", op: "eq", value: "CA" }],
    });
    const [row] = await oracle.rows(
      `SELECT sum(amount)::DOUBLE AS v FROM ${orders} WHERE state = 'CA'`,
    );
    expect(answer?.values?.[0]?.value).toBe(Number(row?.v));
    expect(answer?.matches).toEqual([]);
  });
});
