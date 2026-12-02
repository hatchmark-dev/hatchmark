import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { BarListData, DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, expect, it } from "vitest";
import { runPeriodData } from "../../src/compiler/period-build.js";
import { customRangeDashboard } from "../../src/compiler/period-data.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

afterAll(removeProjects);

const ROWS = [
  ["Austin", "10.10", "2026-11-03 10:00:00"],
  ["Austin", "20.20", "2026-11-04 10:00:00"],
  ["Boston", "30.30", "2026-11-03 11:00:00"],
  ["Chicago", "0.10", "2026-11-05 10:00:00"],
  ["Chicago", "0.20", "2026-11-06 10:00:00"],
  ["Denver", "0.30", "2026-11-05 10:00:00"],
  ["Gamma", "5", "2026-10-30 10:00:00"],
  ["Gamma", "5", "2026-12-14 10:00:00"],
];

it("ranks DECIMAL money added up over days the same on a custom range as on a preset", async () => {
  const written = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Decimal day sums",
      timezone: "UTC",
      sources: { sales: { type: "parquet", path: "data/sales.parquet" } },
    },
    "metrics/money.yaml": metric({
      type: "aggregate",
      table: "sales",
      time: "sold_at",
      aggregate: "sum",
      column: "amount",
    }),
    "dashboards/d.yaml": {
      title: "Money by city",
      period: { asOf: "2026-12-15", range: "last_complete_month", compare: "none" },
      filters: [
        {
          type: "period",
          id: "period",
          options: [{ last_complete: "month" }, "all_time"],
          default: { last_complete: "month" },
        },
      ],
      blocks: [{ type: "bar_list", id: "money", metric: "money", by: "city" }],
    },
  });
  await mkdir(path.join(written.root, "data"), { recursive: true });
  const file = path.join(written.root, "data", "sales.parquet");
  const values = ROWS.map(([c, a, t]) => "('" + c + "', '" + a + "', '" + t + "')").join(", ");
  const oracle = await Oracle.open();
  await oracle.run(
    "COPY (SELECT city, CAST(amount AS DECIMAL(12,2)) AS amount, CAST(ts AS TIMESTAMP) AS sold_at FROM (VALUES " +
      values +
      ") t(city, amount, ts)) TO '" +
      file +
      "' (FORMAT parquet)",
  );
  oracle.close();
  const config = written.project.config.spec;
  const preset = (await run(written.root, written.project, "d")).data;
  if (config === undefined || preset === undefined) throw new Error("no data");
  const executor = await createDuckDbExecutor({ root: written.root, config });
  let custom: DashboardData;
  try {
    const periods = (await runPeriodData(written.project, "d", executor, preset)).data;
    if (periods?.custom === undefined) throw new Error("no custom range data");
    custom = customRangeDashboard(periods.custom, periods.filter, {
      start: "2026-11-01",
      end: "2026-12-01",
    });
  } finally {
    await executor.close();
  }
  const rows = (d: DashboardData) =>
    (d.blocks[0] as BarListData).rows.map((r) => [r.key, r.value, r.rank ?? null]);
  expect(rows(preset)).toEqual([
    ["Austin", 30.3, 1],
    ["Boston", 30.3, 1],
    ["Chicago", 0.3, 3],
    ["Denver", 0.3, 3],
  ]);
  expect(rows(custom)).toEqual(rows(preset));
});
