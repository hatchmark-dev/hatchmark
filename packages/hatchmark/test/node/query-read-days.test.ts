import { fileURLToPath } from "node:url";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDuckDbExecutor } from "../../src/node/index.js";
import {
  answerQuery,
  answerText,
  type MetricQuery,
  parseMetricQuery,
  type QueryAnswer,
} from "../../src/query/index.js";
import { loadAt } from "./fixture.js";

const LEDGER = fileURLToPath(new URL("../../../../examples/the-ledger/", import.meta.url));

let ledger: Awaited<ReturnType<typeof loadAt>>;
let executor: Awaited<ReturnType<typeof createDuckDbExecutor>>;

beforeAll(async () => {
  ledger = await loadAt(LEDGER);
  const config = ledger.project.config.spec;
  if (config === undefined) throw new Error("invalid hatchmark.yaml");
  executor = await createDuckDbExecutor({ root: ledger.root, config });
}, 120_000);
afterAll(() => executor.close());

async function ask(input: unknown): Promise<QueryAnswer> {
  const { query, diagnostics } = parseMetricQuery(input);
  expect(diagnostics).toEqual([]);
  const result = await answerQuery(ledger.project, query as MetricQuery, executor);
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  if (result.answer === undefined) throw new Error("no answer");
  return result.answer;
}

async function lastMonthBefore(end: string): Promise<string> {
  const instance = await DuckDBInstance.create(":memory:");
  const connection = await instance.connect();
  try {
    const reader = await connection.runAndReadAll(
      `SELECT strftime(max(date), '%Y-%m-%d') FROM read_csv('${LEDGER}data/unemployment.csv') WHERE date < DATE '${end}'`,
    );
    return String(reader.getRows()[0]?.[0]);
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

describe("point-in-time query answers", { timeout: 60_000 }, () => {
  it("name the month a point-in-time value is read in, not the window", async () => {
    const answer = await ask({
      metrics: ["unemployment_rate_latest"],
      range: "last_12_months",
      as_of: "2026-10-31",
      compare: "previous_period",
    });
    const [value] = answer.values ?? [];
    expect(value?.current_at).toBe(await lastMonthBefore(value?.current?.end ?? ""));
    expect(value?.previous_at).toBe(await lastMonthBefore(value?.previous_window?.end ?? ""));
    const [line] = answerText(answer).split("\n");
    expect(line).toMatch(/^Unemployment rate: \d+\.\d% (in|on) .+ vs \d+\.\d% (in|on) .+\.$/);
    expect(line).not.toContain(" for ");
    expect(line).not.toContain("\u2013");
  });

  it("keep the window for a metric that averages the window", async () => {
    const answer = await ask({
      metrics: ["unemployment_rate"],
      range: "last_12_months",
      as_of: "2026-10-31",
      compare: "previous_period",
    });
    const [value] = answer.values ?? [];
    expect(value?.current_at).toBeUndefined();
    expect(value?.previous_at).toBeUndefined();
    expect(answerText(answer).split("\n")[0]).toMatch(
      /^Unemployment rate: .+ for .+ vs .+ for .+\.$/,
    );
  });
});
