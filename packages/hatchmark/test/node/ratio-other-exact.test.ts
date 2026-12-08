import { afterAll, expect, it } from "vitest";
import type { TableData } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

afterAll(removeProjects);

it("sums integer ratio operands in Other exactly, as SQL does past 2^53", async () => {
  const sum = (column: string) =>
    metric({ type: "aggregate", table: "book", aggregate: "sum", column });
  const { root, project } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Exact Other",
      timezone: "UTC",
      sources: { book: { type: "csv", path: "book.csv" } },
    },
    "book.csv":
      "group,a,b\nTop,90071992547409940,1\nPlus,9007199254740993,1\nMinus,-9007199254740992,1\n",
    "metrics/a.yaml": sum("a"),
    "metrics/b.yaml": sum("b"),
    "metrics/r.yaml": metric({ type: "ratio", numerator: "a", denominator: "b" }),
    "dashboards/d.yaml": {
      title: "D",
      period: { asOf: "2026-04-12", range: "all_time", compare: "none" },
      blocks: [
        {
          type: "table",
          id: "table",
          by: ["group"],
          metrics: ["a", "r"],
          sort: { by: "r", order: "desc" },
          limit: 1,
          other: true,
        },
      ],
    },
  });
  const result = await run(root, project, "d");
  const table = result.data?.blocks[0] as TableData | undefined;
  expect(table?.rows[0]?.keys, JSON.stringify(result.diagnostics)).toEqual(["Top"]);
  const oracle = await Oracle.open();
  const [want] = await oracle.rows(
    "WITH book(a, b) AS (VALUES (9007199254740993::BIGINT, 1), (-9007199254740992::BIGINT, 1)) SELECT sum(a)::DOUBLE AS a, sum(a) / sum(b) AS r FROM book",
  );
  oracle.close();
  const other = table?.rows.find((row) => row.kind === "other")?.values;
  expect(other).toEqual({ a: want?.a, r: want?.r });
  expect(other?.r).toBe(0.5);
});
