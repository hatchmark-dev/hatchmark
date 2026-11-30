import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { answerQuery, parseMetricQuery, queryDashboard } from "../../src/query/index.js";
import { leafBlocks, type Project } from "../../src/spec/index.js";
import { loadAt, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const metric = (body: Record<string, unknown>) => ({
  type: "aggregate",
  table: "ledger",
  time: "d",
  label: "Metric",
  better: "up",
  format: { type: "number" },
  ...body,
});
const period = {
  asOf: "2026-03-05",
  range: { start: "2026-03-01", end: "2026-04-01" },
  compare: "none",
};

let oracle: Oracle;
let project: Project;
let root: string;
let executor: Awaited<ReturnType<typeof createDuckDbExecutor>>;

beforeAll(async () => {
  oracle = await Oracle.open();
  root = (
    await writeProject({
      "hatchmark.yaml": {
        version: 1,
        name: "Geography",
        dataDir: "data",
        metricsDir: "metrics",
        dashboardsDir: "dashboards",
        outDir: "dist",
        locale: "en-US",
        currency: "USD",
        timezone: "UTC",
        theme: "west-coast",
        telemetry: false,
        query: { columns: { ledger: ["channel"] } },
        sources: { ledger: { type: "parquet", path: "data/ledger.parquet" } },
      },
      "data/.keep": "",
      "metrics/ledger_net.yaml": metric({ aggregate: "sum", column: "amount" }),
      "metrics/ledger_count.yaml": metric({ aggregate: "count" }),
      "dashboards/ledger_page.yaml": {
        title: "Ledger",
        period,
        filters: [
          {
            type: "select",
            id: "regions",
            column: "state",
            multiple: true,
            default: ["California", "New York"],
          },
        ],
        blocks: [
          { type: "kpi", id: "ledger_net", metric: "ledger_net" },
          { type: "map", id: "geo", geo: "us-states", region: "state", value: "ledger_count" },
        ],
      },
    })
  ).root;
  await oracle.run(
    "CREATE TABLE ledger(d DATE, state VARCHAR, channel VARCHAR, amount DECIMAL(38,0))",
  );
  await oracle.run(`INSERT INTO ledger VALUES
    ('2026-03-02', 'CA', 'Direct', 60000000000000000000000000000000000000),
    ('2026-03-03', 'NY', 'Direct', -60000000000000000000000000000000000000),
    ('2026-03-04', 'California', 'Direct', 60000000000000000000000000000000000000),
    ('2026-03-05', 'New York', 'Direct', -60000000000000000000000000000000000000),
    ('2026-03-05', 'CA', 'Direct', 7),
    ('2026-03-05', 'TX', 'Direct', 5)`);
  await oracle.run(`COPY ledger TO '${join(root, "data/ledger.parquet")}' (FORMAT parquet)`);
  project = (await loadAt(root)).project;
  const config = project.config.spec;
  if (config === undefined) throw new Error("invalid hatchmark.yaml");
  executor = await createDuckDbExecutor({ root, config });
}, 60_000);
afterAll(async () => {
  await executor.close();
  oracle.close();
  await removeProjects();
});

describe("a filtered question takes the page's geography without reading through its map", () => {
  const input = {
    metrics: ["ledger_net"],
    dashboard: "ledger_page",
    filters: [{ column: "channel", op: "eq", value: "Direct" }],
  };

  it("answers with the page's region aliases and runs no grouped read for them", async () => {
    const [sql] = await oracle.rows(
      "SELECT sum(amount)::VARCHAR AS v FROM ledger WHERE channel = 'Direct' AND state IN ('CA', 'California', 'NY', 'New York')",
    );
    expect(sql?.v).toBe("7");
    const page = await run(root, project, "ledger_page");
    expect(page.data?.blocks.find((b) => b.id === "ledger_net")).toMatchObject({ value: 7 });
    const parsed = parseMetricQuery(input);
    if (parsed.query === undefined) throw new Error(JSON.stringify(parsed.diagnostics));
    const result = await answerQuery(project, parsed.query, executor);
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(result.answer?.values?.[0]?.value).toBe(7);
    const built = queryDashboard(project, parsed.query);
    const blocks = leafBlocks(built.project?.dashboards.get("query")?.spec?.blocks ?? []);
    expect(blocks.map((p) => p.block.type)).toEqual(["kpi"]);
  });
});
