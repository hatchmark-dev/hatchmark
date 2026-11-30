import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { answerQuery, parseMetricQuery } from "../../src/query/index.js";
import type { Project } from "../../src/spec/index.js";
import { loadAt, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const range = { start: "2026-03-07", end: "2026-03-11" };
const period = { asOf: "latest_common_data", range, compare: "none" };
const metric = {
  type: "aggregate",
  time: "d",
  label: "Metric",
  better: "up",
  format: { type: "number" },
};
const kpi = (name: string) => ({ type: "kpi", id: name, metric: name });

const FILES = {
  "hatchmark.yaml": {
    version: 1,
    name: "Freshness",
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
      ledger: {
        type: "parquet",
        path: "data/ledger.parquet",
        freshness: { column: "snapshot_through" },
      },
      plain: { type: "parquet", path: "data/plain.parquet" },
      empty: { type: "parquet", path: "data/empty.parquet" },
    },
  },
  "data/.keep": "",
  "metrics/revenue.yaml": { ...metric, table: "ledger", aggregate: "sum", column: "amount" },
  "metrics/plain_revenue.yaml": { ...metric, table: "plain", aggregate: "sum", column: "amount" },
  "metrics/no_events.yaml": { ...metric, table: "empty", aggregate: "count" },
  "dashboards/custom_freshness.yaml": {
    title: "Custom freshness",
    period,
    blocks: [kpi("revenue")],
  },
  "dashboards/plain.yaml": { title: "Plain", period, blocks: [kpi("plain_revenue")] },
  "dashboards/empty_baseline.yaml": {
    title: "Empty baseline",
    period,
    blocks: [kpi("plain_revenue"), kpi("no_events")],
  },
};

let oracle: Oracle;
let project: Project;
let root: string;
let executor: Awaited<ReturnType<typeof createDuckDbExecutor>>;

beforeAll(async () => {
  oracle = await Oracle.open();
  root = (await writeProject(FILES)).root;
  await oracle.run("CREATE TABLE ledger(d DATE, amount DECIMAL(10,2), snapshot_through DATE)");
  await oracle.run(
    "INSERT INTO ledger VALUES ('2026-03-07', 20.11, '2026-03-08'), ('2026-03-08', 40.55, '2026-03-08'), ('2026-03-09', 70.21, '2026-03-08')",
  );
  await oracle.run(`COPY ledger TO '${path.join(root, "data/ledger.parquet")}' (FORMAT parquet)`);
  await oracle.run(
    `COPY (SELECT d, amount FROM ledger) TO '${path.join(root, "data/plain.parquet")}' (FORMAT parquet)`,
  );
  await oracle.run(
    `COPY (SELECT d FROM ledger WHERE FALSE) TO '${path.join(root, "data/empty.parquet")}' (FORMAT parquet)`,
  );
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

async function ask(input: Record<string, unknown>) {
  const parsed = parseMetricQuery(input);
  if (parsed.query === undefined) throw new Error(JSON.stringify(parsed.diagnostics));
  return answerQuery(project, parsed.query, executor);
}

describe("the page's sources vote with the horizon each has on the page", () => {
  it("votes with a source's freshness column, not its time column", async () => {
    const shown = await run(root, project, "custom_freshness");
    const [row] = await oracle.rows(
      "SELECT sum(amount)::DOUBLE AS v FROM ledger WHERE d <= (SELECT max(snapshot_through) FROM ledger)",
    );
    const card = shown.data?.blocks[0];
    expect(shown.data?.asOf).toBe("2026-03-08");
    expect(card?.type === "kpi" ? card.value : undefined).toBe(row?.v);
    const result = await ask({ dashboard: "custom_freshness", metrics: ["revenue"] });
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(result.answer?.provenance.as_of).toBe("2026-03-08");
    expect(result.answer?.values?.[0]?.value).toBe(row?.v);
  });

  it("leaves an empty off-page source without a horizon, as on a page or alone", async () => {
    const shown = await run(root, project, "empty_baseline");
    expect(shown.data?.horizons.some((h) => h.source === "empty")).toBe(false);
    const alone = await ask({
      as_of: "2026-03-09",
      range,
      compare: "none",
      metrics: ["no_events"],
    });
    expect(
      alone.answer?.provenance.sources.find((s) => s.name === "empty")?.data_through,
    ).toBeUndefined();
    const result = await ask({ dashboard: "plain", metrics: ["plain_revenue", "no_events"] });
    const empty = result.answer?.provenance.sources.find((s) => s.name === "empty");
    expect(empty).toBeDefined();
    expect(empty?.data_through).toBeUndefined();
  });
});
