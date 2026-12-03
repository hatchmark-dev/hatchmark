import { mkdir } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { DashboardData, WaterfallData } from "../../src/compiler/index.js";
import { runPeriodData } from "../../src/compiler/period-build.js";
import { customRangeDashboard } from "../../src/compiler/period-data.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const SOURCES = [
  ["decimal", "DECIMAL(38,2)", "12345678901.23"],
  ["wide decimal", "DECIMAL(38,2)", "1234567890123.47"],
  ["double", "DOUBLE", "0.1"],
] as const;
const LATE = { start: "2024-12-01", end: "2025-04-01" };
const bridge = { type: "waterfall", id: "bridge", metric: "bal", steps: ["gain"] };

let oracle: Oracle;
afterAll(async () => {
  oracle?.close();
  await removeProjects();
});
beforeAll(async () => {
  oracle = await Oracle.open();
});

function block(data: DashboardData | undefined): WaterfallData {
  const found = data?.blocks.find((b) => b.id === "bridge");
  if (found?.type !== "waterfall") throw new Error("no waterfall");
  return found;
}

it.each(SOURCES)("adds late-opening steps exactly on a %s source", async (_, type, unit) => {
  const project = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Ledger",
      timezone: "UTC",
      sources: {
        changes: { type: "parquet", path: "data/changes.parquet" },
        balances: { type: "parquet", path: "data/balances.parquet" },
      },
    },
    "metrics/bal.yaml": metric({
      type: "aggregate",
      table: "balances",
      time: "day",
      aggregate: "sum",
      column: "bal",
      over_time: "last",
    }),
    "metrics/gain.yaml": metric({
      type: "aggregate",
      table: "changes",
      time: "day",
      aggregate: "sum",
      column: "amt",
    }),
    "dashboards/late.yaml": {
      title: "Ledger",
      period: { asOf: "2025-03-31", range: LATE, compare: "none" },
      blocks: [bridge],
    },
    "dashboards/picker.yaml": {
      title: "Ledger",
      period: { asOf: "2025-03-31", range: "year_to_date", compare: "none" },
      filters: [
        { type: "period", id: "period", options: ["year_to_date"], default: "year_to_date" },
      ],
      blocks: [bridge],
    },
  });
  await mkdir(path.join(project.root, "data"), { recursive: true });
  await oracle.run(`CREATE OR REPLACE TABLE changes AS
    SELECT DATE '2025-01-05' + CAST(i / 7 AS INTEGER) AS day, CAST('${unit}' AS ${type}) * (1 + i % 9) AS amt
    FROM range(0, 600) t(i)`);
  await oracle.run(`CREATE OR REPLACE TABLE balances AS
    SELECT d.day, (SELECT sum(amt) FROM changes WHERE changes.day <= d.day) AS bal
    FROM (SELECT DISTINCT day FROM changes) d`);
  await oracle.run(
    `COPY changes TO '${path.join(project.root, "data/changes.parquet")}' (FORMAT parquet)`,
  );
  await oracle.run(
    `COPY balances TO '${path.join(project.root, "data/balances.parquet")}' (FORMAT parquet)`,
  );
  const sql = async ({ start, end }: { start: string; end: string }) => {
    const [row] = await oracle.rows(`
      WITH f AS (SELECT min(day) d FROM balances WHERE day >= DATE '${start}' AND day < DATE '${end}'),
      l AS (SELECT max(day) d FROM balances WHERE day >= DATE '${start}' AND day < DATE '${end}')
      SELECT CAST((SELECT bal FROM balances WHERE day = (SELECT d FROM f)) AS VARCHAR) opening,
        CAST((SELECT sum(amt) FROM changes WHERE day > (SELECT d FROM f) AND day < DATE '${end}') AS VARCHAR) gain,
        CAST((SELECT bal FROM balances WHERE day = (SELECT d FROM l)) AS VARCHAR) closing`);
    const number = (v: unknown) =>
      type === "DOUBLE" ? Number(Number(v).toPrecision(15)) : Number(v);
    return [number(row?.opening), number(row?.gain), number(row?.closing)];
  };
  const values = (b: WaterfallData) => [b.opening, b.steps[0]?.value, b.closing];

  const late = await run(project.root, project.project, "late");
  const built = block(late.data);
  expect(values(built)).toEqual(await sql(LATE));
  expect(built.unexplained).toBeUndefined();
  expect(late.diagnostics.filter((d) => d.code === "HM4092")).toEqual([]);

  const config = project.project.config.spec;
  if (config === undefined) throw new Error("no config");
  const base = (await run(project.root, project.project, "picker")).data as DashboardData;
  const executor = await createDuckDbExecutor({ root: project.root, config });
  try {
    const periods = (await runPeriodData(project.project, "picker", executor, base)).data;
    if (periods?.custom === undefined) throw new Error("no custom range data");
    for (const range of [
      { start: periods.custom.span.start, end: "2025-03-01" },
      { start: "2025-01-10", end: "2025-03-01" },
    ]) {
      const custom = block(customRangeDashboard(periods.custom, periods.filter, range));
      expect(custom.unexplained, range.start).toBeUndefined();
      if (range.start === periods.custom.span.start) {
        expect(values(custom), range.start).toEqual(await sql(range));
      }
    }
  } finally {
    await executor.close();
  }
});
