import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { answerQuery, parseMetricQuery } from "../../src/query/index.js";
import type { Project } from "../../src/spec/index.js";
import { Oracle, removeProjects, run, writeProject } from "./fixture.js";

const range = { start: "2026-03-01", end: "2026-04-01" };
const metric = (table: string, time: string, body: Record<string, unknown>) => ({
  type: "aggregate",
  table,
  time,
  label: "Metric",
  better: "up",
  format: { type: "number" },
  ...body,
});
const kpi = (name: string) => ({ type: "kpi", id: name, metric: name });
const page = (blocks: unknown[], extra: Record<string, unknown> = {}) => ({
  title: "Page",
  period: { asOf: "latest_common_data", range, compare: "none" },
  blocks,
  ...extra,
});

const ORDERS = [
  "d,state,channel,amount",
  "2026-03-02,CA,Direct,10",
  "2026-03-03,California,Direct,20",
  "2026-03-04,06,Retail,30",
  "2026-03-05,NV,Direct,40",
  "2026-03-12,CA,Direct,1000",
];

const FILES = {
  "hatchmark.yaml": {
    version: 1,
    name: "Page filters",
    dataDir: "data",
    metricsDir: "metrics",
    dashboardsDir: "dashboards",
    outDir: "dist",
    locale: "en-US",
    currency: "USD",
    timezone: "UTC",
    theme: "west-coast",
    telemetry: false,
    sources: {
      orders: { type: "csv", path: "data/orders.csv" },
      signups: { type: "csv", path: "data/signups.csv" },
      signed: { type: "csv", path: "data/signed.csv" },
    },
  },
  "data/orders.csv": ORDERS.join("\n"),
  "data/signups.csv": ["d,state", "2026-03-02,CA", "2026-03-04,NV", "2026-03-05,CA"].join("\n"),
  "data/signed.csv": [
    "d,state,channel,amount,net",
    "2026-03-02,CA,Direct,10,A",
    "2026-03-03,CA,Direct,-9,M",
    "2026-03-04,CA,Direct,100,Z",
  ].join("\n"),
  "metrics/net.yaml": metric("signed", "d", { aggregate: "sum", column: "amount" }),
  "metrics/net_normal.yaml": metric("signed", "d", { aggregate: "sum", column: "amount" }),
  "dashboards/ratio_map.yaml": page(
    [
      kpi("revenue"),
      kpi("signups"),
      { type: "map", id: "map", geo: "us-states", region: "state", value: "per_signup" },
    ],
    { filters: [{ type: "select", id: "state", column: "state", default: "California" }] },
  ),
  "dashboards/signed.yaml": page(
    [{ type: "table", id: "signed", by: ["net"], metrics: ["net", "net_normal"] }],
    {
      period: { asOf: "2026-03-05", range, compare: "none" },
    },
  ),
  "metrics/revenue.yaml": metric("orders", "d", { aggregate: "sum", column: "amount" }),
  "metrics/signups.yaml": metric("signups", "d", { aggregate: "count" }),
  "metrics/per_signup.yaml": {
    label: "Revenue per signup",
    format: { type: "number" },
    better: "up",
    type: "ratio",
    numerator: "revenue",
    denominator: "signups",
  },
  "segments/direct.yaml": {
    label: "Direct",
    filters: [{ column: "channel", op: "eq", value: "Direct" }],
  },
  "dashboards/mixed.yaml": page([kpi("revenue"), kpi("per_signup")]),
  "dashboards/geo.yaml": page(
    [
      kpi("revenue"),
      kpi("signups"),
      { type: "map", id: "map", geo: "us-states", region: "state", value: "revenue" },
    ],
    { filters: [{ type: "select", id: "state", column: "state", default: "California" }] },
  ),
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
  await oracle.run(
    `CREATE TABLE orders AS SELECT * FROM (VALUES ${ORDERS.slice(1)
      .map((l) => {
        const [d, state, channel, amount] = l.split(",");
        return `(DATE '${d}', '${state}', '${channel}', ${amount})`;
      })
      .join(", ")}) AS t(d, state, channel, amount)`,
  );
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
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  return result.answer;
}

async function sum(where: string): Promise<number> {
  const [row] = await oracle.rows(
    `SELECT coalesce(sum(amount), 0)::DOUBLE AS v FROM orders WHERE ${where}`,
  );
  return Number(row?.v);
}

describe("a filtered question on a page applies its filter only to its own blocks", () => {
  it("answers Direct revenue on a page that also divides by a source without channel", async () => {
    const answer = await ask({
      dashboard: "mixed",
      filters: [{ column: "channel", op: "eq", value: "Direct" }],
    });
    const shown = await run(root, project, "mixed");
    expect(answer?.provenance.as_of).toBe(shown.data?.asOf);
    expect(answer?.values?.[0]?.value).toBe(
      await sum(`channel = 'Direct' AND d <= DATE '${shown.data?.asOf}'`),
    );
    expect(answer?.matches).toEqual([]);
    const segment = await ask({ dashboard: "mixed", segments: ["direct"] });
    expect(segment?.values?.[0]?.value).toBe(answer?.values?.[0]?.value);
  });

  it("keeps the as-of the page's sources decide when the page's blocks are left out", async () => {
    const shown = await run(root, project, "geo");
    expect(shown.data?.asOf).toBe("2026-03-05");
    const answer = await ask({
      dashboard: "geo",
      filters: [{ column: "channel", op: "eq", value: "Direct" }],
    });
    expect(answer?.provenance.as_of).toBe("2026-03-05");
  });

  it("keeps a region select's aliases from the page's map under the question's filter", async () => {
    const answer = await ask({
      dashboard: "geo",
      filters: [{ column: "channel", op: "eq", value: "Direct" }],
    });
    expect(answer?.values?.[0]?.value).toBe(
      await sum(
        "state IN ('CA', 'California', '06') AND channel = 'Direct' AND d <= DATE '2026-03-05'",
      ),
    );
    expect(answer?.values?.[0]?.value).toBe(30);
  });

  it("keeps the page's region aliases without running its ratio map under the question's filter", async () => {
    const expected = await sum(
      "state IN ('CA', 'California', '06') AND channel = 'Direct' AND d <= DATE '2026-03-05'",
    );
    expect(expected).toBe(30);
    const inline = await ask({
      dashboard: "ratio_map",
      filters: [{ column: "channel", op: "eq", value: "Direct" }],
    });
    expect(inline?.values?.[0]?.value).toBe(expected);
    expect(inline?.provenance.as_of).toBe("2026-03-05");
    const segment = await ask({ dashboard: "ratio_map", segments: ["direct"] });
    expect(segment?.values?.[0]?.value).toBe(expected);
  });
});

describe("shares when a by column has a metric's name", () => {
  it("withholds the shares it cannot check against the groups folded into Other", async () => {
    const groups = "(VALUES ('A', 10), ('M', -9), ('Z', 100)) AS t(net, v)";
    const [sql] = await oracle.rows(
      `SELECT min(v)::DOUBLE AS minimum, sum(v)::DOUBLE AS total, (sum(v) FILTER (WHERE net <> 'Z'))::DOUBLE AS other FROM ${groups}`,
    );
    expect(sql).toEqual({ minimum: -9, total: 101, other: 1 });
    const answer = await ask({
      metrics: ["net", "net_normal"],
      dashboard: "signed",
      by: ["net"],
      sort: { by: "net", order: "desc" },
      limit: 1,
    });
    const rows = answer?.rows;
    expect(rows?.total?.values.net?.value).toBe(101);
    expect(rows?.other?.values.net?.value).toBe(1);
    expect(rows?.other?.values.net?.share).toBeUndefined();
    expect(rows?.other?.values.net_normal?.share).toBeUndefined();
    expect(Object.keys(rows?.shares_omitted ?? {}).sort()).toEqual(["net", "net_normal"]);
  });
});
