import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, writeProject } from "./fixture.js";

const SALES = [
  "id,sold,region,amount",
  "a1,2026-03-06T09:00:00Z,West,1000",
  "a2,2026-03-07T10:00:00Z,West,100",
  "a3,2026-03-07T23:30:00Z,East,50",
  "a4,2026-03-08T01:00:00Z,East,7",
  "a5,2026-03-08T12:00:00Z,West,3",
].join("\n");

const CONFIG = {
  ...PROJECT_DEFAULTS,
  name: "horizon",
  timezone: "UTC",
  sources: { sales: { type: "csv", path: "data/sales.csv" } },
};

const revenue = (tests: unknown[]) =>
  metric({
    type: "aggregate",
    table: "sales",
    aggregate: "sum",
    column: "amount",
    time: "sold",
    tests,
  });

let oracle: Oracle;
let root: string;
beforeAll(async () => {
  oracle = await Oracle.open();
  ({ root } = await writeProject({ "data/sales.csv": `${SALES}\n`, "hatchmark.yaml": CONFIG }));
  await oracle.run(
    `CREATE TABLE sales AS SELECT * FROM read_csv('${root}/data/sales.csv', sample_size = -1)`,
  );
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

async function sum(where: string): Promise<number> {
  const [row] = await oracle.rows(
    `SELECT sum(amount) AS v FROM sales WHERE sold <= (SELECT max(sold) FROM sales) AND ${where}`,
  );
  return Number(row?.v);
}

async function sumBy(where: string): Promise<Record<string, number>> {
  const rows = await oracle.rows(
    `SELECT region, sum(amount) AS v FROM sales WHERE ${where} GROUP BY region`,
  );
  return Object.fromEntries(rows.map((r) => [String(r.region), Number(r.v)]));
}

async function hm(tests: unknown[], config: Record<string, unknown> = CONFIG, extra = {}) {
  const { root } = await writeProject({
    "data/sales.csv": `${SALES}\n`,
    "hatchmark.yaml": config,
    "metrics/revenue.yaml": revenue(tests),
    ...extra,
  });
  let stdout = "";
  const code = await cli(["test", "--json"], {
    stdout: (t) => {
      stdout += t;
    },
    stderr: () => {},
    cwd: root,
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, out: JSON.parse(stdout) };
}

describe("hatchmark test: a window past the newest data", () => {
  it("reads the partial last day up to the data's horizon", async () => {
    const today = await sum("sold >= TIMESTAMP '2026-03-08'");
    const span = await sum("sold >= TIMESTAMP '2026-03-07'");
    const { out } = await hm([
      { window: ["2026-03-08", "2026-03-08"], expect: today },
      { window: ["2026-03-07", "2026-03-10"], expect: span },
    ]);
    expect(today).toBe(10);
    expect(span).toBe(160);
    expect(
      out.results.map((r: { status: string; actual: unknown }) => [r.status, r.actual]),
    ).toEqual([
      ["pass", today],
      ["pass", span],
    ]);
    expect(out.diagnostics.map((d: { code: string }) => d.code)).toEqual(["HM4031", "HM4031"]);
  });

  it("reads the partial last day by group", async () => {
    const today = await sumBy("sold >= TIMESTAMP '2026-03-08'");
    const { out } = await hm([
      { window: ["2026-03-08", "2026-03-09"], by: "region", expect: today },
    ]);
    expect(out.results[0]).toMatchObject({ status: "pass", actual: today });
  });

  it("reads the partial local day in the project time zone, for a ratio too", async () => {
    const local = "(sold AT TIME ZONE 'America/Denver')::DATE";
    const [row] = await oracle.rows(
      `SELECT sum(amount) AS total, sum(amount) / count(*) AS avg FROM sales WHERE ${local} = DATE '2026-03-08'`,
    );
    const total = Number(row?.total);
    const avg = Number(row?.avg);
    expect(total).toBe(3);
    const { out } = await hm(
      [{ window: ["2026-03-08", "2026-03-08"], expect: total }],
      { ...CONFIG, timezone: "America/Denver" },
      {
        "metrics/orders.yaml": metric({
          type: "aggregate",
          table: "sales",
          aggregate: "count",
          time: "sold",
        }),
        "metrics/avg_order.yaml": metric({
          type: "ratio",
          numerator: "revenue",
          denominator: "orders",
          tests: [{ window: ["2026-03-08", "2026-03-08"], expect: avg }],
        }),
      },
    );
    expect(
      out.results.map((r: { status: string; actual: unknown }) => [r.status, r.actual]),
    ).toEqual([
      ["pass", avg],
      ["pass", total],
    ]);
  });

  it("keeps whole days that the data covers unchanged", async () => {
    const whole = await sum("sold >= TIMESTAMP '2026-03-06' AND sold < TIMESTAMP '2026-03-08'");
    const { out } = await hm([{ window: ["2026-03-06", "2026-03-07"], expect: whole }]);
    expect(out.results[0]).toMatchObject({ status: "pass", actual: whole });
    expect(out.diagnostics).toEqual([]);
  });

  it("reads a window longer than a dashboard's rolling range may be written", async () => {
    const whole = await sum("sold >= TIMESTAMP '2015-01-01' AND sold < TIMESTAMP '2026-03-08'");
    const through = await sum("sold >= TIMESTAMP '2015-01-01'");
    const { code, out } = await hm([
      { window: ["2015-01-01", "2026-03-07"], expect: whole },
      { window: ["2015-01-01", "2026-03-31"], expect: through },
      { window: ["0001-01-01", "2026-03-31"], expect: through },
    ]);
    expect(code).toBe(0);
    expect(
      out.results.map((r: { status: string; actual: unknown }) => [r.status, r.actual]),
    ).toEqual([
      ["pass", whole],
      ["pass", through],
      ["pass", through],
    ]);
  });

  it("still has no value for a window that starts after the data ends", async () => {
    const { out } = await hm([{ window: ["2026-03-09", "2026-03-10"], expect: 0 }]);
    expect(out.results[0]).toMatchObject({ status: "fail", actual: null });
  });
});
