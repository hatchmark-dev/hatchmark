import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { BarListData, DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cellUnscaled } from "../../src/compiler/decimal.js";
import { runPeriodData } from "../../src/compiler/period-build.js";
import { type CustomRangeData, customRangeDashboard } from "../../src/compiler/period-data.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const CONFIG = {
  ...PROJECT_DEFAULTS,
  name: "Custom range sums",
  timezone: "UTC",
  sources: { sales: { type: "parquet", path: "data/sales.parquet" } },
};
const on = (column: string) =>
  metric({ type: "aggregate", table: "sales", time: "sold_at", aggregate: "sum", column });
const PERIOD = { asOf: "2026-12-15", range: "last_complete_month", compare: "none" };
const DASHBOARD = {
  title: "Sums",
  period: PERIOD,
  filters: [
    {
      type: "period",
      id: "period",
      options: [{ last_complete: "month" }, "all_time"],
      default: { last_complete: "month" },
    },
  ],
  blocks: [
    { type: "bar_list", id: "exact", metric: "exact", by: "product" },
    { type: "bar_list", id: "float", metric: "float", by: "product" },
    { type: "bar_list", id: "swing", metric: "swing", by: "product" },
    { type: "bar_list", id: "big", metric: "big", by: "product" },
  ],
};

let oracle: Oracle;
let preset: DashboardData;
let custom: DashboardData;
let data: CustomRangeData;
let file: string;

function ranks(d: DashboardData, id: string): [unknown, number | undefined, unknown][] {
  const b = d.blocks.find((x) => x.id === id) as BarListData;
  return b.rows.map((r) => [r.key, r.rank, r.value]);
}

beforeAll(async () => {
  oracle = await Oracle.open();
  const written = await writeProject({
    "hatchmark.yaml": CONFIG,
    "metrics/exact.yaml": on("amount"),
    "metrics/float.yaml": on("price"),
    "metrics/swing.yaml": on("swing"),
    "metrics/big.yaml": on("big"),
    "dashboards/sums.yaml": DASHBOARD,
  });
  await mkdir(path.join(written.root, "data"), { recursive: true });
  file = path.join(written.root, "data", "sales.parquet");
  await oracle.run(`COPY (SELECT * FROM (VALUES
    ('Alpha', CAST('61728394506.0616' AS DECIMAL(20,4)), CAST(10.10 AS DOUBLE), CAST('400000000000.0004' AS DECIMAL(20,4)), CAST('617283945061.7283' AS DECIMAL(20,4)), TIMESTAMP '2026-11-03 10:00:00'),
    ('Beta', CAST('123456789012.1234' AS DECIMAL(20,4)), CAST(30.30 AS DOUBLE), CAST('0.0001' AS DECIMAL(20,4)), CAST('1234567890123.4567' AS DECIMAL(20,4)), TIMESTAMP '2026-11-03 11:00:00'),
    ('Alpha', CAST('61728394506.0617' AS DECIMAL(20,4)), CAST(20.20 AS DOUBLE), CAST('-400000000000.0003' AS DECIMAL(20,4)), CAST('617283945061.7284' AS DECIMAL(20,4)), TIMESTAMP '2026-11-04 10:00:00'),
    ('Gamma', CAST('5' AS DECIMAL(20,4)), CAST(1 AS DOUBLE), CAST('5' AS DECIMAL(20,4)), CAST('5' AS DECIMAL(20,4)), TIMESTAMP '2026-10-30 10:00:00'),
    ('Gamma', CAST('5' AS DECIMAL(20,4)), CAST(1 AS DOUBLE), CAST('5' AS DECIMAL(20,4)), CAST('5' AS DECIMAL(20,4)), TIMESTAMP '2026-12-14 10:00:00')
  ) t(product, amount, price, swing, big, sold_at)) TO '${file}' (FORMAT parquet)`);
  const built = await run(written.root, written.project, "sums");
  const base = built.data;
  const config = written.project.config.spec;
  if (base === undefined || config === undefined) throw new Error("no period data");
  const executor = await createDuckDbExecutor({ root: written.root, config });
  try {
    const periods = await runPeriodData(written.project, "sums", executor, base);
    if (periods.data?.custom === undefined) throw new Error("no custom range data");
    data = periods.data.custom;
    custom = customRangeDashboard(periods.data.custom, periods.data.filter, {
      start: "2026-11-01",
      end: "2026-12-01",
    });
  } finally {
    await executor.close();
  }
  preset = base;
}, 60_000);
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

describe("custom ranges add day sums like the executor", () => {
  it("keeps DECIMAL sums exact, so a one-unit difference still ranks", () => {
    expect(ranks(preset, "exact").map(([k, rank]) => [k, rank])).toEqual([
      ["Beta", 1],
      ["Alpha", 2],
    ]);
    expect(ranks(preset, "exact").map(([, , v]) => v)).toEqual([
      123456789012.1234, 123456789012.1233,
    ]);
    expect(ranks(custom, "exact")).toEqual(ranks(preset, "exact"));
  });

  it("adds DECIMAL day values that cancel out exactly", () => {
    expect(ranks(preset, "swing")).toEqual([
      ["Alpha", 1, 0.0001],
      ["Beta", 1, 0.0001],
    ]);
    expect(ranks(custom, "swing")).toEqual(ranks(preset, "swing"));
  });

  it("ties DECIMAL sums whose unscaled value passes 2^53", () => {
    expect(ranks(preset, "big")).toEqual([
      ["Alpha", 1, Number("1234567890123.4567")],
      ["Beta", 1, Number("1234567890123.4567")],
    ]);
    expect(ranks(custom, "big")).toEqual(ranks(preset, "big"));
  });

  it("sends exact text only for day sums whose number does not spell them", async () => {
    const cells = Object.values(data.cubes).flatMap((cube) =>
      Object.entries(cube.decimals ?? {}).flatMap(([id, scale]) =>
        (cube.values[id] ?? []).map((v, i) => ({
          unscaled: String(cellUnscaled(v, cube.scaled?.[id]?.[i], scale)),
          text: cube.scaled?.[id]?.[i] ?? null,
        })),
      ),
    );
    const sums = await oracle.rows(
      ["amount", "swing", "big"]
        .map(
          (c) =>
            `SELECT CAST(sum(${c}) * 10000 AS HUGEINT)::VARCHAR AS u FROM read_parquet('${file}') GROUP BY product, CAST(sold_at AS DATE)`,
        )
        .join(" UNION ALL "),
    );
    expect(cells.map((c) => c.unscaled).sort()).toEqual(sums.map((r) => String(r.u)).sort());
    const significant = (t: string) => t.replace("-", "").replace(/^0+/, "").replace(/0+$/, "");
    const sent = cells.flatMap((c) => (c.text === null ? [] : [c.text]));
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((t) => significant(t).length > 15)).toBe(true);
  });

  it("cuts DOUBLE sums to the executor's digits, so equal totals tie", () => {
    expect(ranks(preset, "float").map(([k, rank]) => [k, rank])).toEqual([
      ["Alpha", 1],
      ["Beta", 1],
    ]);
    expect(ranks(custom, "float")).toEqual(ranks(preset, "float"));
  });
});
