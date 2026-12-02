import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { BarListData, DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, describe, expect, it } from "vitest";
import { runPeriodData } from "../../src/compiler/period-build.js";
import { customRangeDashboard } from "../../src/compiler/period-data.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

afterAll(removeProjects);

const FULL = process.env.HM_SWEEP === "full";
const CASES: [number, number, string][] = [
  [18, 2, "1234567.89"],
  [18, 2, "98765432109.87"],
  [20, 4, "123456789012.1233"],
  [38, 9, "12345678.12"],
  [38, 6, "9876543210.98"],
  [38, 18, "1234.56"],
  ...(FULL
    ? ([
        [38, 9, "98765432.10"],
        [38, 9, "1234567890.55"],
        [38, 9, "9007199.25"],
        [38, 6, "123456789.12"],
        [38, 18, "12.34"],
        [18, 4, "1234567890123.45"],
      ] as [number, number, string][])
    : []),
];

async function ranked(p: number, s: number, total: string) {
  const written = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Wide decimals",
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
  const type = "DECIMAL(" + p + "," + s + ")";
  const t = "CAST('" + total + "' AS " + type + ")";
  const part = (f: string) => "CAST(" + t + " * " + f + " AS " + type + ")";
  const row = (city: string, amount: string, day: string) =>
    "SELECT '" + city + "' AS city, " + amount + " AS amount, TIMESTAMP '" + day + "' AS sold_at";
  const oracle = await Oracle.open();
  await oracle.run(
    "COPY (" +
      [
        row("Austin", part("0.3"), "2026-11-03 10:00:00"),
        row("Austin", part("0.45"), "2026-11-04 10:00:00"),
        row("Austin", t + " - " + part("0.3") + " - " + part("0.45"), "2026-11-05 10:00:00"),
        row("Boston", t, "2026-11-03 11:00:00"),
        row("Gamma", "CAST(5 AS " + type + ")", "2026-10-30 10:00:00"),
        row("Gamma", "CAST(5 AS " + type + ")", "2026-12-14 10:00:00"),
      ].join(" UNION ALL ") +
      ") TO '" +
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
  return { preset: rows(preset), custom: rows(custom) };
}

describe("money in wide DECIMAL columns added up over days", () => {
  for (const [p, s, total] of CASES) {
    it(
      "DECIMAL(" + p + "," + s + ") " + total + " ties on a preset and on a custom range",
      async () => {
        const { preset, custom } = await ranked(p, s, total);
        expect(preset.map((r) => r[2])).toEqual([1, 1]);
        expect(custom).toEqual(preset);
      },
    );
  }
});
