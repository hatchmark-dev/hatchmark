import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { answerQuery, parseMetricQuery, type QueryAnswer } from "../../src/query/index.js";
import type { Project } from "../../src/spec/index.js";
import { loadAt, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const period = {
  range: { start: "2026-03-07", end: "2026-03-11" },
  asOf: "2026-03-10",
  compare: "none",
};
const metric = {
  type: "aggregate",
  table: "orders",
  time: "ts",
  label: "Metric",
  better: "up",
  format: { type: "number", decimals: 2 },
};
const kpi = { type: "kpi", id: "kpi", metric: "rev" };
const table = (id: string, order: "asc" | "desc", limit: number) => ({
  type: "table",
  id,
  by: ["state"],
  metrics: ["rev"],
  sort: { by: "rev", order },
  limit,
  other: true,
  percentOfTotal: ["rev"],
});
const page = (title: string, blocks: unknown[], extra: Record<string, unknown> = {}) => ({
  title,
  period,
  blocks,
  ...extra,
});

const FILES = {
  "hatchmark.yaml": {
    version: 1,
    name: "Dashboard context",
    dataDir: "data",
    metricsDir: "metrics",
    dashboardsDir: "dashboards",
    outDir: "dist",
    locale: "en-US",
    currency: "USD",
    theme: "west-coast",
    telemetry: false,
    timezone: "America/Los_Angeles",
    sources: {
      orders: { type: "parquet", path: "data/rows.parquet" },
      slow: { type: "parquet", path: "data/slow.parquet" },
    },
  },
  "data/.keep": "",
  "metrics/rev.yaml": { ...metric, aggregate: "sum", column: "amount" },
  "metrics/slow_count.yaml": { ...metric, table: "slow", aggregate: "count" },
  "dashboards/geo.yaml": page(
    "Geography",
    [kpi, { type: "map", id: "map", geo: "us-states", region: "state", value: "rev" }],
    { filters: [{ type: "select", id: "state", column: "state", default: "California" }] },
  ),
  "dashboards/plain.yaml": page("Plain", [
    kpi,
    { type: "line", id: "line", grain: "day", metrics: ["rev"], split: "state" },
    table("top", "desc", 1),
    table("bottom", "asc", 2),
  ]),
  "dashboards/dynamic.yaml": page(
    "Dynamic",
    [kpi, { type: "kpi", id: "slow", metric: "slow_count" }],
    {
      period: { ...period, asOf: "latest_common_data" },
    },
  ),
  "dashboards/early.yaml": page("Early", [kpi], { period: { ...period, asOf: "2026-03-08" } }),
};

const IN_RANGE =
  "ts >= TIMESTAMPTZ '2026-03-07 08:00:00+00' AND ts < TIMESTAMPTZ '2026-03-11 07:00:00+00'";

let oracle: Oracle;
let project: Project;
let root: string;
let executor: Awaited<ReturnType<typeof createDuckDbExecutor>>;

beforeAll(async () => {
  oracle = await Oracle.open();
  root = (await writeProject(FILES)).root;
  await oracle.run("CREATE TABLE orders(ts TIMESTAMPTZ, state VARCHAR, amount DECIMAL(27,2))");
  await oracle.run(`INSERT INTO orders VALUES
    ('2026-03-08 07:59:59+00', 'CA', 10.11),
    ('2026-03-08 08:00:00+00', 'California', 20.22),
    ('2026-03-09 06:59:59+00', '06', 30.33),
    ('2026-03-09 07:00:00+00', NULL, 40.44),
    ('2026-03-10 08:01:00+00', 'NV', NULL),
    ('2026-03-11 07:00:00+00', 'NV', 9000.00)`);
  await oracle.run(`COPY orders TO '${path.join(root, "data/rows.parquet")}' (FORMAT parquet)`);
  await oracle.run(
    `COPY (SELECT DATE '2026-03-08' AS ts) TO '${path.join(root, "data/slow.parquet")}' (FORMAT parquet)`,
  );
  const loaded = await loadAt(root);
  expect(loaded.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  project = loaded.project;
  const config = project.config.spec;
  if (config === undefined) throw new Error("invalid hatchmark.yaml");
  executor = await createDuckDbExecutor({ root, config });
}, 120_000);
afterAll(async () => {
  await executor.close();
  oracle.close();
  await removeProjects();
});

async function ask(input: Record<string, unknown>): Promise<QueryAnswer> {
  const { query, diagnostics } = parseMetricQuery({ metrics: ["rev"], ...input });
  expect(diagnostics).toEqual([]);
  if (query === undefined) throw new Error("invalid query");
  const result = await answerQuery(project, query, executor);
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  if (result.answer === undefined) throw new Error("no answer");
  return result.answer;
}

async function sum(where: string): Promise<number> {
  const [row] = await oracle.rows(
    `SELECT coalesce(sum(amount), 0)::DOUBLE AS v FROM orders WHERE ${IN_RANGE} AND ${where}`,
  );
  return Number(row?.v);
}

async function pageValue(name: string, block: string) {
  const page = await run(root, project, name);
  const found = page.data?.blocks.find((b) => b.id === block);
  return { value: found?.type === "kpi" ? found.value : undefined, asOf: page.data?.asOf };
}

describe("a query read through a dashboard keeps that page's context", () => {
  it("matches a region select default by every alias the page's map accepts", async () => {
    const answer = await ask({ dashboard: "geo" });
    const expected = await sum("state IN ('CA', 'California', '06')");
    expect(expected).toBeCloseTo(60.66, 9);
    expect(answer.values?.[0]?.value).toBe((await pageValue("geo", "kpi")).value);
    expect(answer.values?.[0]?.value).toBeCloseTo(expected, 9);
    expect(answer.matches).toEqual([{ dashboard: "geo", block: "kpi", metrics: ["rev"] }]);
  });

  it("resolves latest_common_data with every source the page reads, not only the asked metric's", async () => {
    const answer = await ask({ dashboard: "dynamic" });
    const shown = await pageValue("dynamic", "kpi");
    expect(answer.provenance.as_of).toBe(shown.asOf);
    expect(answer.values?.[0]?.value).toBe(shown.value);
    expect(answer.values?.[0]?.value).toBeCloseTo(
      await sum("ts < TIMESTAMPTZ '2026-03-09 07:00:00+00'"),
      9,
    );
  });
});

describe("matches cite only blocks that show the same answer", () => {
  it("cites the table with the same order and limit, and not one with another top-N", async () => {
    const top = await ask({
      dashboard: "plain",
      by: ["state"],
      sort: { by: "rev", order: "desc" },
      limit: 1,
    });
    expect(top.matches).toEqual([{ dashboard: "plain", block: "top", metrics: ["rev"] }]);
    const bottom = await ask({
      dashboard: "plain",
      by: ["state"],
      sort: { by: "rev", order: "asc" },
      limit: 2,
    });
    expect(bottom.matches).toEqual([{ dashboard: "plain", block: "bottom", metrics: ["rev"] }]);
    const three = await ask({
      dashboard: "plain",
      by: ["state"],
      sort: { by: "rev", order: "asc" },
      limit: 3,
    });
    expect(three.matches).toEqual([]);
  });

  it("cites a split series bucket for bucket", async () => {
    const answer = await ask({ dashboard: "plain", grain: "day", by: ["state"] });
    expect(answer.matches).toEqual([{ dashboard: "plain", block: "line", metrics: ["rev"] }]);
  });

  it("cites no block of another as-of, and none once the query leaves the page's defaults", async () => {
    const early = await ask({ dashboard: "early" });
    expect(early.values?.[0]?.value).toBe((await pageValue("early", "kpi")).value);
    expect(early.values?.[0]?.value).not.toBe((await pageValue("plain", "kpi")).value);
    expect(early.matches).toEqual([{ dashboard: "early", block: "kpi", metrics: ["rev"] }]);
    for (const narrowed of [
      { as_of: "2026-03-10" },
      { range: period.range },
      { filters: [{ column: "state", op: "eq", value: "NV" }] },
    ]) {
      expect((await ask({ dashboard: "early", ...narrowed })).matches).toEqual([]);
    }
    expect((await ask({})).matches).toEqual([]);
  });
});
