import { DuckDBInstance } from "@duckdb/node-api";
import { expect, it } from "vitest";
import {
  type BuiltQuery,
  type ExecutionContext,
  fanQuerySql,
  type PlannedQuery,
  printSql,
  querySql,
  type SqlSource,
} from "../../src/compiler/index.js";

const ROWS = [
  ["East", 1],
  ["East", 2],
  ["West", 4],
  ["North", 8],
  [null, 16],
] as const;

const context = {
  asOf: "2026-10-31",
  timezone: "UTC",
  anchors: { week: "monday", quarter: "01-01", year: "01-01" },
  bindings: {},
} as unknown as ExecutionContext;

const query = {
  id: "q",
  source: "t",
  input: { type: "csv", path: "data/t.csv" },
  window: { range: "all_time", shift: "none", column: "ordered_at" },
  dimensions: [],
  groupingSets: [[]],
  measures: [
    {
      metric: "amount",
      components: [{ id: "amount", aggregate: "sum", column: "amount", filters: [] }],
      combine: { op: "identity", component: "amount" },
    },
  ],
  params: [
    {
      id: "f",
      kind: "select",
      source: "t",
      column: "region",
      operator: "in",
      multiple: true,
      default: [],
      sources: ["t"],
    },
  ],
} as unknown as PlannedQuery;

it("fans a select filter over a source relation named like the query's own tables", async () => {
  const connection = await (await DuckDBInstance.create(":memory:")).connect();
  const choices = [["East", "West"], ["North"], ["East", "North", "West"]];
  for (const table of ["hm_keys", "hm_values", "__hm_keys", "__hm_values", "__hm_source_t"]) {
    await connection.run(
      `CREATE TABLE "${table}" (ordered_at TIMESTAMPTZ, region VARCHAR, amount DOUBLE, __hm_ord BIGINT)`,
    );
    await connection.run(
      `INSERT INTO "${table}" VALUES ${ROWS.map(([region, amount], i) => `(TIMESTAMPTZ '2026-03-01 00:00:00+00', ${region === null ? "NULL" : `'${region}'`}, ${amount}, ${i})`).join(", ")}`,
    );
  }
  const rows = async (built: BuiltQuery) =>
    (await connection.runAndReadAll(printSql(built))).getRows().map((row) => row.map(String));
  for (const table of ["hm_keys", "hm_values", "__hm_keys", "__hm_values"]) {
    const source: SqlSource = {
      name: "t",
      relation: `"${table}"`,
      columns: [
        { name: "ordered_at", type: "TIMESTAMP WITH TIME ZONE" },
        { name: "region", type: "VARCHAR" },
        { name: "amount", type: "DOUBLE" },
      ],
    };
    const contexts = choices.map((f) => ({ ...context, bindings: { f } }));
    const fanned = fanQuerySql(source, query, contexts);
    expect(fanned, table).toBeDefined();
    const all = await rows(fanned as BuiltQuery);
    for (const [i, f] of choices.entries()) {
      const one = await rows(querySql(source, query, contexts[i] as ExecutionContext));
      const [expected] = (
        await connection.runAndReadAll(
          `SELECT sum(amount) FROM "__hm_source_t" WHERE region IN (${f.map((v) => `'${v}'`).join(", ")})`,
        )
      ).getRows();
      expect(
        one.map((r) => r.at(-1)),
        `${table} ${f}`,
      ).toEqual([String(expected?.[0])]);
      expect(
        all.filter((r) => r[0] === String(i)).map((r) => r.slice(1)),
        `${table} ${f}`,
      ).toEqual(one);
    }
  }
  connection.closeSync();
});
