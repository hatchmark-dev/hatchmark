import { afterAll, expect, it } from "vitest";
import type { KpiData, TableData } from "../../src/compiler/index.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { answerQuery } from "../../src/query/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

afterAll(removeProjects);
const asOf = "2026-04-12";
const period = { asOf, range: "all_time", compare: "none" };
const kpi = (metric: string) => ({ type: "kpi", id: metric, metric });
const project = () => ({
  ...PROJECT_DEFAULTS,
  name: "D",
  timezone: "UTC",
  sources: { book: { type: "csv", path: "a.csv" } },
});

it("returns a literal formula on a dashboard that contains only that formula", async () => {
  const { root, project: proj } = await writeProject({
    "hatchmark.yaml": project(),
    "a.csv": "group,n\nA,1\n",
    "metrics/flat.yaml": metric({ type: "formula", expr: "1000" }),
    "dashboards/d.yaml": { title: "D", period, blocks: [kpi("flat")] },
  });
  const executor = await createDuckDbExecutor({ root, config: proj.config.spec! });
  try {
    const result = await answerQuery(
      proj,
      { metrics: ["flat"], dashboard: "d", as_of: asOf, compare: "none", range: "all_time" },
      executor,
    );
    expect(result.answer?.values?.[0]?.value, JSON.stringify(result.diagnostics)).toBe(1000);
  } finally {
    await executor.close();
  }
});

it("does not round written decimal literals before subtraction", async () => {
  const { root, project: proj } = await writeProject({
    "hatchmark.yaml": project(),
    "a.csv": "group,n\nA,1\n",
    "metrics/delta.yaml": metric({ type: "formula", expr: "9007199254740993 - 9007199254740992" }),
    "dashboards/d.yaml": { title: "D", period, blocks: [kpi("delta")] },
  });
  const result = await run(root, proj, "d");
  const oracle = await Oracle.open();
  const want = (
    await oracle.rows("SELECT (9007199254740993::DECIMAL(20,0) - 9007199254740992)::DOUBLE AS want")
  )[0]?.want;
  oracle.close();
  expect(want).toBe(1);
  expect(
    (result.data?.blocks[0] as KpiData | undefined)?.value,
    JSON.stringify(result.diagnostics),
  ).toBe(want);
});

it("keeps integer cancellation exact in Other against DuckDB SQL", async () => {
  const sum = (column: string) =>
    metric({ type: "aggregate", table: "book", aggregate: "sum", column });
  const { root, project } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "D",
      timezone: "UTC",
      sources: { book: { type: "csv", path: "book.csv" } },
    },
    "book.csv":
      "group,a,b\nTop,10,0\nPlus,9007199254740993,9007199254740992\nMinus,-9007199254740992,-9007199254740992\n",
    "metrics/a.yaml": sum("a"),
    "metrics/b.yaml": sum("b"),
    "metrics/delta.yaml": metric({ type: "formula", expr: "a - b" }),
    "dashboards/d.yaml": {
      title: "D",
      period: { asOf: "2026-04-12", range: "all_time", compare: "none" },
      blocks: [
        {
          type: "table",
          id: "table",
          by: ["group"],
          metrics: ["delta"],
          sort: { by: "delta", order: "desc" },
          limit: 1,
          other: true,
        },
      ],
    },
  });
  const r = await run(root, project, "d");
  const table = r.data?.blocks[0] as TableData | undefined;
  const sql = await Oracle.open();
  const [w] = await sql.rows(
    "WITH book(a,b) AS (VALUES (9007199254740993::BIGINT,9007199254740992::BIGINT),(-9007199254740992,-9007199254740992)) SELECT (sum(a)-sum(b))::DOUBLE delta FROM book",
  );
  sql.close();
  expect(w?.delta).toBe(1);
  const other = table?.rows.find((row) => row.kind === "other");
  expect(table?.rows[0]?.keys, JSON.stringify(r.diagnostics)).toEqual(["Top"]);
  expect(other?.values.delta, JSON.stringify(table)).toBe(w?.delta);
});
