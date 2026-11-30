import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { answerQuery, exposedColumns, isExposed, parseMetricQuery } from "../../src/query/index.js";
import type { Project } from "../../src/spec/index.js";
import { Oracle, removeProjects, run, writeProject } from "./fixture.js";

const range = { start: "2026-03-07", end: "2026-03-11" };
const period = { asOf: "2026-03-10", range, compare: "none" };
const kpi = (metric: string) => ({ type: "kpi", id: metric, metric });
const page = (title: string, blocks: unknown[], changes: Record<string, unknown> = {}) => ({
  title,
  blocks,
  period: { ...period, ...changes },
});
const metric = {
  type: "aggregate",
  table: "orders",
  time: "d",
  label: "Metric",
  better: "up",
  format: { type: "number" },
};
const counts = (table: string) => ({ ...metric, table, aggregate: "count" });

const FILES = {
  "hatchmark.yaml": {
    version: 1,
    name: "As-of and exposure",
    dataDir: "data",
    metricsDir: "metrics",
    dashboardsDir: "dashboards",
    outDir: "dist",
    locale: "en-US",
    currency: "USD",
    timezone: "UTC",
    theme: "west-coast",
    telemetry: false,
    query: { columns: { orders: ["É"] } },
    sources: Object.fromEntries(
      ["orders", "slow", "slower"].map((n) => [n, { type: "csv", path: `data/${n}.csv` }]),
    ),
  },
  "data/orders.csv": [
    "d,bucket,postal,amount,net,É,é",
    "2026-03-04,Before,NV,4,0,shared,other",
    "2026-03-07,Head,CA,10,100,shared,other",
    "2026-03-08,TailPlus,NY,50,10,shared,other",
    "2026-03-09,TailMinus,WA,40,-9,shared,other",
  ].join("\n"),
  "data/slow.csv": "d\n2026-03-08\n",
  "data/slower.csv": "d\n2026-03-07\n",
  "metrics/revenue.yaml": { ...metric, aggregate: "sum", column: "amount" },
  "metrics/slow_count.yaml": counts("slow"),
  "metrics/net.yaml": { ...metric, aggregate: "sum", column: "net" },
  "metrics/slower_count.yaml": counts("slower"),
  "dashboards/dynamic.yaml": page("Dynamic", [kpi("revenue"), kpi("slow_count")], {
    asOf: "latest_common_data",
  }),
  "dashboards/compare.yaml": page("Compared", [kpi("revenue")], { compare: "previous_period" }),
  "dashboards/groups.yaml": page("Groups", [
    { type: "table", id: "groups", by: ["bucket"], metrics: ["revenue", "net"] },
  ]),
  "dashboards/map_only.yaml": page("Map", [
    {
      type: "map",
      id: "map",
      geo: "us-states",
      region: "postal",
      values: ["revenue", "net"],
    },
  ]),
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
  return answerQuery(project, parsed.query, executor);
}

async function value(sql: string): Promise<number> {
  const [row] = await oracle.rows(sql);
  return Number(row?.v);
}

const AMOUNTS =
  "(VALUES (DATE '2026-03-07', 10), (DATE '2026-03-08', 50), (DATE '2026-03-09', 40)) AS t(d, v)";

describe("a query read through a dashboard takes the page's as-of and comparison", () => {
  it("lets only the page's own sources decide latest_common_data", async () => {
    const shown = await run(root, project, "dynamic");
    const result = await ask({ dashboard: "dynamic", metrics: ["revenue", "slower_count"] });
    const expected = await value(`SELECT sum(v) AS v FROM ${AMOUNTS} WHERE d <= DATE '2026-03-08'`);
    const card = shown.data?.blocks[0];
    expect(card?.type === "kpi" ? card.value : undefined).toBe(expected);
    expect(result.answer?.provenance.as_of).toBe(shown.data?.asOf);
    expect(result.answer?.values?.[0]?.value).toBe(expected);
    expect(result.answer?.matches).toEqual([
      { dashboard: "dynamic", block: "revenue", metrics: ["revenue"] },
    ]);
  });

  it("cites no block once the query overrides the comparison", async () => {
    const shown = await run(root, project, "compare");
    const card = shown.data?.blocks[0];
    expect(card?.type === "kpi" ? card.previousValue : undefined).toBe(4);
    const result = await ask({ dashboard: "compare", compare: "none" });
    expect(result.answer?.values?.[0]?.previous).toBeUndefined();
    expect(result.answer?.matches).toEqual([]);
    const same = await ask({ dashboard: "compare" });
    expect(same.answer?.values?.[0]?.previous).toBe(4);
    expect(same.answer?.matches).toEqual([
      { dashboard: "compare", block: "revenue", metrics: ["revenue"] },
    ]);
  });
});

describe("exposure follows the planner's column rules", () => {
  it("folds only ASCII letters, so a declared column opens no other column", async () => {
    const exposed = exposedColumns(project);
    expect(isExposed(exposed, "orders", "É")).toBe(true);
    expect(isExposed(exposed, "orders", "é")).toBe(false);
    const closed = await ask({ by: ["é"], range, as_of: period.asOf });
    expect(closed.diagnostics.filter((d) => d.severity === "error").map((d) => d.code)).toEqual([
      "HM2052",
    ]);
    const open = await ask({ by: ["É"], range, as_of: period.asOf });
    expect(open.answer?.rows?.items.map((i) => i.key["É"])).toEqual(["shared"]);
  });

  it("opens the region column of a map that switches between metrics", async () => {
    const result = await ask({ dashboard: "map_only", by: ["postal"] });
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const sums = Object.fromEntries(
      (result.answer?.rows?.items ?? []).map((i) => [i.key.postal, i.values.revenue?.value]),
    );
    expect(sums).toEqual({ CA: 10, NY: 50, WA: 40 });
  });
});

describe("shares in a rows answer", () => {
  it("withholds shares when a negative group is folded into Other", async () => {
    const groups =
      "(VALUES ('Head', 100, 10), ('TailPlus', 10, 50), ('TailMinus', -9, 40)) AS t(bucket, net, amount)";
    const result = await ask({
      dashboard: "groups",
      metrics: ["net", "revenue"],
      by: ["bucket"],
      limit: 1,
    });
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const rows = result.answer?.rows;
    expect(await value(`SELECT min(net) AS v FROM ${groups}`)).toBe(-9);
    expect(rows?.total?.values.net?.value).toBe(await value(`SELECT sum(net) AS v FROM ${groups}`));
    expect(rows?.other?.values.net?.value).toBe(
      await value(`SELECT sum(net) AS v FROM ${groups} WHERE bucket <> 'Head'`),
    );
    expect(rows?.other?.values.net?.share).toBeUndefined();
    expect(rows?.items.map((i) => i.values.net?.share)).toEqual([undefined]);
    expect(Object.keys(rows?.shares_omitted ?? {})).toEqual(["net"]);
    const revenue = await value(`SELECT sum(amount) AS v FROM ${groups}`);
    expect(rows?.other?.values.revenue?.share).toBeCloseTo(
      (await value(`SELECT sum(amount) AS v FROM ${groups} WHERE bucket <> 'Head'`)) / revenue,
      12,
    );
  });
});
