import path from "node:path";
import { afterAll, expect, it } from "vitest";
import type { TableData } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

afterAll(removeProjects);

it.each([
  ["BIGINT", "90071992547409940", "9007199254740993", "-9007199254740992", 0.5],
  ["DECIMAL(18,2)", "10.00", "0.10", "0.20", 0.15],
])(
  "folds Other ratio operands as exact %s against DuckDB",
  async (type, top, plus, minus, want) => {
    const sum = (column: string) =>
      metric({ type: "aggregate", table: "book", aggregate: "sum", column });
    const { root, project } = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Ratio Other",
        timezone: "UTC",
        sources: { book: { type: "parquet", path: "book.parquet" } },
      },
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
            by: ["region"],
            metrics: ["r"],
            sort: { by: "r", order: "desc" },
            limit: 1,
            other: true,
          },
        ],
      },
    });
    const sql = await Oracle.open();
    const data = `SELECT * FROM (VALUES ('Top', ${top}::${type}, 1), ('Plus', ${plus}::${type}, 1), ('Minus', ${minus}::${type}, 1)) AS book(region, a, b)`;
    try {
      const file = path.join(root, "book.parquet").replaceAll("'", "''");
      await sql.run(`COPY (${data}) TO '${file}' (FORMAT PARQUET)`);
      const [row] = await sql.rows(
        `SELECT sum(a) / sum(b) AS ratio FROM (${data}) WHERE region <> 'Top'`,
      );
      expect(row?.ratio).toBe(want);
      const result = await run(root, project, "d");
      const table = result.data?.blocks[0] as TableData | undefined;
      expect(table?.rows[0]?.keys, JSON.stringify(result.diagnostics)).toEqual(["Top"]);
      expect(table?.rows.find((row) => row.kind === "other")?.values.r).toBe(row?.ratio);
    } finally {
      sql.close();
    }
  },
);
