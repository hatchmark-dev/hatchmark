import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { columnValues, createDuckDbExecutor, openDataSession } from "../../src/node/index.js";
import {
  answerQuery,
  type ColumnValues,
  describeMetric,
  exposedColumns,
  isExposed,
  listDashboards,
  parseMetricQuery,
} from "../../src/query/index.js";
import type { Project, ProjectConfig } from "../../src/spec/index.js";
import { loadAt, Oracle, removeProjects, writeProject } from "./fixture.js";

const range = { start: "2026-03-01", end: "2026-04-01" };
const common = { label: "Example metric", better: "up", format: { type: "number" } };
const aggregate = (table: string, fields: Record<string, unknown>) => ({
  ...common,
  type: "aggregate",
  table,
  ...fields,
});
const sqlMetric = (sql: string) => ({
  ...common,
  type: "sql",
  table: "orders",
  time: "d",
  sql,
  additive: false,
});

let oracle: Oracle;
let project: Project;
let root: string;
let config: ProjectConfig;
let executor: Awaited<ReturnType<typeof createDuckDbExecutor>>;

beforeAll(async () => {
  oracle = await Oracle.open();
  root = (
    await writeProject({
      "hatchmark.yaml": {
        version: 1,
        name: "Catalog exposure",
        dataDir: "data",
        metricsDir: "metrics",
        dashboardsDir: "dashboards",
        outDir: "dist",
        locale: "en-US",
        currency: "USD",
        timezone: "UTC",
        theme: "default",
        telemetry: false,
        query: {
          columns: { orders: ["region", "shared_code"], signups: ["region"], ledger: ["precise"] },
        },
        sources: {
          orders: { type: "csv", path: "data/orders.csv", freshness: { through: "2026-03-02" } },
          signups: { type: "csv", path: "data/signups.csv" },
          ledger: { type: "parquet", path: "data/ledger.parquet" },
        },
      },
      "data/orders.csv": [
        "d,region,shared_code,internal_amount,internal_payload,private_choice",
        "2026-03-01,West,A,10,hidden-payload-row,Alpha",
        "2026-03-02,West,B,20,2,Alpha",
        "2026-03-04,AfterCutoff,C,30,3,Beta",
      ].join("\n"),
      "data/signups.csv": "d,region,shared_code\n2026-03-02,West,SignupOnly\n",
      "metrics/aggregate_read.yaml": aggregate("orders", {
        aggregate: "sum",
        column: "internal_amount",
        time: "d",
      }),
      "metrics/static_count.yaml": aggregate("orders", { aggregate: "count" }),
      "metrics/signup_count.yaml": aggregate("signups", { aggregate: "count", time: "d" }),
      "metrics/ledger_count.yaml": aggregate("ledger", { aggregate: "count", time: "d" }),
      "metrics/ratio_view.yaml": {
        ...common,
        type: "ratio",
        numerator: "aggregate_read",
        denominator: "signup_count",
      },
      "metrics/sql_read.yaml": sqlMetric("sum(internal_amount)"),
      "metrics/parse_number.yaml": sqlMetric("sum(cast(internal_payload as bigint))"),
      "dashboards/note.yaml": {
        title: "Note",
        period: { range, asOf: "2026-03-02", compare: "none" },
        filters: [{ type: "select", id: "selection", column: "private_choice", default: "Alpha" }],
        blocks: [{ type: "text", id: "summary", markdown: "Project total: {{aggregate_read}}" }],
      },
    })
  ).root;
  await oracle.run("CREATE TABLE ledger(d DATE, precise DECIMAL(20,2))");
  await oracle.run(
    "INSERT INTO ledger VALUES ('2026-03-01', 10000000000000000.01), ('2026-03-02', 10000000000000000.02)",
  );
  await oracle.run(`COPY ledger TO '${join(root, "data/ledger.parquet")}' (FORMAT parquet)`);
  project = (await loadAt(root)).project;
  const spec = project.config.spec;
  if (spec === undefined) throw new Error("invalid hatchmark.yaml");
  config = spec;
  executor = await createDuckDbExecutor({ root, config });
}, 60_000);
afterAll(async () => {
  await executor.close();
  oracle.close();
  await removeProjects();
});

const values: ColumnValues = (source, columns, limit) =>
  columnValues(() => openDataSession({ root, config }))(source, columns, limit);

async function ask(input: Record<string, unknown>) {
  const parsed = parseMetricQuery(input);
  if (parsed.query === undefined) throw new Error(JSON.stringify(parsed.diagnostics));
  return answerQuery(project, parsed.query, executor);
}

describe("the catalog shows only what the query gate accepts", () => {
  it("names a metric's own measure and time columns but never quotes SQL", async () => {
    const aggregateRead = await describeMetric(project, "aggregate_read");
    expect(aggregateRead.description?.definition).toEqual({
      file: "metrics/aggregate_read.yaml",
      summary: "Sum of internal_amount over orders, placed in time by d.",
    });
    const sqlRead = await describeMetric(project, "sql_read");
    expect(JSON.stringify(sqlRead)).not.toContain("internal_amount");
    expect(sqlRead.description?.definition.summary).toBe(
      "A SQL expression over orders, placed in time by d.",
    );
  });

  it("passes no engine text from a failed read, in the catalog or a query", async () => {
    const described = await describeMetric(project, "parse_number", values);
    const answered = await ask({ metrics: ["parse_number"], range, as_of: "2026-03-02" });
    expect(answered.diagnostics.map((d) => d.code)).toContain("HM2015");
    for (const shown of [JSON.stringify(described), JSON.stringify(answered)]) {
      expect(shown).not.toContain("hidden-payload-row");
      expect(shown).not.toContain("internal_payload");
    }
  });

  it("advertises for a ratio only the columns every source opens, each one a query accepts", async () => {
    const set = exposedColumns(project);
    expect(isExposed(set, "signups", "shared_code")).toBe(false);
    const ratio = await describeMetric(project, "ratio_view", values);
    const columns = ratio.description?.columns.map((c) => c.name) ?? [];
    expect(columns).toEqual(["private_choice", "region"]);
    for (const column of columns) {
      const result = await ask({
        metrics: ["ratio_view"],
        by: [column],
        range,
        as_of: "2026-03-02",
      });
      expect(result.diagnostics.filter((d) => d.code === "HM2052")).toEqual([]);
    }
  });

  it("samples every row's distinct values, for static metrics too, keeping exact decimals apart", async () => {
    const regions = (
      await oracle.rows(
        "SELECT DISTINCT v FROM (VALUES ('West'), ('AfterCutoff')) AS t(v) ORDER BY v",
      )
    ).map((r) => String(r.v));
    const column = (d: Awaited<ReturnType<typeof describeMetric>>, name: string) =>
      d.description?.columns.find((c) => c.name === name)?.values;
    const timed = await describeMetric(project, "aggregate_read", values);
    expect(column(timed, "region")).toEqual(regions);
    const staticCount = await describeMetric(project, "static_count", values);
    expect(staticCount.diagnostics).toEqual([]);
    expect(column(staticCount, "region")).toEqual(regions);
    const ledger = await describeMetric(project, "ledger_count", values);
    const precise = (
      await oracle.rows("SELECT DISTINCT precise::VARCHAR AS v FROM ledger ORDER BY precise")
    ).map((r) => String(r.v));
    expect(precise).toHaveLength(2);
    expect(column(ledger, "precise")).toEqual(precise);
  });

  it("opens a text-only dashboard's select column, as the page binds it", async () => {
    expect(isExposed(exposedColumns(project), "orders", "private_choice")).toBe(true);
    const note = listDashboards(project).dashboards.find((d) => d.name === "note");
    expect(note?.filters).toEqual([
      { type: "select", id: "selection", column: "private_choice", default: "Alpha" },
    ]);
    const result = await ask({
      metrics: ["aggregate_read"],
      by: ["private_choice"],
      range,
      as_of: "2026-03-02",
    });
    expect(result.diagnostics.filter((d) => d.code === "HM2052")).toEqual([]);
  });
});
