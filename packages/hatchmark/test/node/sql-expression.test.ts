import { DuckDBInstance } from "@duckdb/node-api";
import { describe, expect, it } from "vitest";
import { sqlExpressionProblem } from "../../src/spec/sql-expression.js";

const PIECES = [
  "x",
  "1",
  " ",
  "(",
  ")",
  ";",
  "'",
  "''",
  '"',
  '""',
  "E'",
  "e'",
  "xE'",
  "\\",
  "\\'",
  "$$",
  "$t$",
  "$é$",
  "é$$",
  "a$$",
  "é",
  "--",
  "\n",
  "\r",
  "/*",
  "*/",
  "+",
  ",",
  "count(*)",
  "SELECT 1",
  "U&'",
  "\u000b",
  "\f",
];

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("the sql metric expression check", () => {
  it("passes no text that DuckDB parses as more than one statement once inlined", {
    timeout: 120_000,
  }, async () => {
    const instance = await DuckDBInstance.create(":memory:");
    const connection = await instance.connect();
    const next = random(2199);
    const count = process.env.HM_SWEEP === "full" ? 200_000 : 5_000;
    const escaped: string[] = [];
    try {
      const pieces = (most: number) => {
        let out = "";
        const length = Math.floor(next() * (most + 1));
        for (let k = 0; k < length; k++) out += PIECES[Math.floor(next() * PIECES.length)];
        return out;
      };
      for (let n = 0; n < count; n++) {
        const before = pieces(4);
        const after = next() < 0.5 ? before : pieces(4);
        const text = `count(*) ${before}); SELECT 42; SELECT (count(*) ${after}${next() < 0.5 ? "\n" : ""}`;
        if (sqlExpressionProblem(text) !== undefined) continue;
        const statements = await connection
          .extractStatements(`SELECT (${text}) AS m FROM t WHERE x = $1`)
          .then((s) => s.count)
          .catch(() => 1);
        if (statements !== 1) escaped.push(text);
      }
    } finally {
      connection.closeSync();
      instance.closeSync();
    }
    expect(escaped.slice(0, 5)).toEqual([]);
  });
});
