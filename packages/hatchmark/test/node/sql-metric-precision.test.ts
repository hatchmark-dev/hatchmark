import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DashboardData } from "../../src/compiler/index.js";
import type { Diagnostic } from "../../src/diagnostics/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const CSV = [
  "order_id,ordered_at,channel,amount,small",
  "1,2026-06-02T10:00:00Z,Wholesale,6000000000000.37,1.25",
  "2,2026-06-03T10:00:00Z,Wholesale,6000000000000.37,2.50",
  "3,2026-06-04T10:00:00Z,Online store,12.10,3.75",
].join("\n");

const time = { table: "orders", time: "ordered_at" };
const sql = (text: string) => metric({ type: "sql", sql: text, additive: false, ...time });

const METRICS = {
  native_sum: metric({ type: "aggregate", aggregate: "sum", column: "amount", ...time }),
  sql_sum: sql("sum(amount)"),
  sql_max: sql("max(amount) * 2"),
  sql_decimal: sql("sum(CAST(amount AS DECIMAL(18, 2)))"),
  sql_small: sql("sum(small)"),
};

let oracle: Oracle;
let diagnostics: Diagnostic[] = [];
let data: DashboardData | undefined;

beforeAll(async () => {
  oracle = await Oracle.open();
  const { root, project } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "SQL metric precision",
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "data/orders.csv": `${CSV}\n`,
    ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => [`metrics/${n}.yaml`, m])),
    "dashboards/d.yaml": {
      title: "Precision",
      period: { asOf: "2026-06-30", range: "month_to_date", compare: "none" },
      blocks: Object.keys(METRICS).flatMap((m) => [
        { type: "kpi", id: `kpi_${m}`, metric: m },
        { type: "table", id: `table_${m}`, by: ["channel"], metrics: [m] },
      ]),
    },
  });
  const out = await run(root, project, "d");
  diagnostics = out.diagnostics;
  data = out.data;
  await oracle.run(`CREATE TABLE orders AS SELECT * FROM read_csv_auto('${root}/data/orders.csv')`);
});

afterAll(async () => {
  oracle.close();
  await removeProjects();
});

const warned = (m: string) =>
  diagnostics
    .filter((d) => d.code === "HM4004" && d.message.startsWith(`metric "${m}" `))
    .map((d) => d.message.match(/in block "([^"]+)"/)?.[1])
    .sort();

const kpi = (m: string) => {
  const found = data?.blocks.find((b) => b.id === `kpi_${m}`);
  if (found?.type !== "kpi") throw new Error(`no kpi for ${m}`);
  return found.value;
};

describe("large floating results of sql metrics", () => {
  it("warn with HM4004 for a sql SUM of a float column, as the native sum does", () => {
    expect(warned("native_sum")).toEqual(["kpi_native_sum", "table_native_sum"]);
    expect(warned("sql_sum")).toEqual(["kpi_sql_sum", "table_sql_sum"]);
  });

  it("warn with HM4004 for a sql MAX of a float column", () => {
    expect(warned("sql_max")).toEqual(["kpi_sql_max", "table_sql_max"]);
  });

  it("do not warn for small float results or for DECIMAL results, which stay exact", async () => {
    expect(warned("sql_small")).toEqual([]);
    expect(warned("sql_decimal")).toEqual([]);
    const [row] = await oracle.rows(
      "SELECT CAST(sum(CAST(amount AS DECIMAL(18, 2))) AS VARCHAR) AS v FROM orders",
    );
    expect(String(kpi("sql_decimal"))).toBe(row?.v);
  });
});
