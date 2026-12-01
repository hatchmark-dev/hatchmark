import { afterAll, expect, it } from "vitest";
import { runPeriodData } from "../../src/compiler/period-build.js";
import { customRangeDashboard } from "../../src/compiler/period-data.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

afterAll(removeProjects);

it("keeps Other empty when its matching rows are all NULL, though a folded category has no matching rows", async () => {
  const { root, project } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Other",
      timezone: "UTC",
      telemetry: false,
      sources: { sales: { type: "csv", path: "data/sales.csv" } },
    },
    "data/sales.csv":
      "day,channel,status,amount\n2026-06-01,a,paid,10\n2026-06-02,b,paid,\n2026-06-03,c,refund,9\n",
    "metrics/net.yaml": metric({
      type: "sql",
      sql: "sum(amount)",
      additive: true,
      table: "sales",
      time: "day",
      filters: [{ column: "status", op: "eq", value: "paid" }],
    }),
    "dashboards/other.yaml": {
      title: "Other",
      period: { asOf: "2026-06-03", range: "month_to_date", compare: "none" },
      filters: [
        { type: "period", id: "period", options: ["month_to_date"], default: "month_to_date" },
      ],
      blocks: [
        { type: "table", id: "table", by: ["channel"], metrics: ["net"], limit: 1, other: true },
      ],
    },
  });
  const oracle = await Oracle.open();
  const expected = await oracle.rows(
    `SELECT sum(amount) AS value
     FROM read_csv_auto('${root}/data/sales.csv')
     WHERE status = 'paid' AND channel <> 'a'`,
  );
  oracle.close();
  const result = await run(root, project, "other", { threads: 1 });
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  if (result.data === undefined || project.config.spec === undefined)
    throw new Error("no dashboard");
  const executor = await createDuckDbExecutor({ root, config: project.config.spec, threads: 1 });
  try {
    const { data } = await runPeriodData(project, "other", executor, result.data);
    if (data?.custom === undefined) throw new Error("no period payload");
    const custom = customRangeDashboard(JSON.parse(JSON.stringify(data.custom)), "period", {
      start: "2026-06-01",
      end: "2026-06-04",
    });
    const vals = [result.data, data.presets.month_to_date, custom].map((d) => {
      const table = d?.blocks.find((b) => b.type === "table");
      const other = table?.rows.find((r) => r.kind === "other");
      return [other?.count, other?.values.net];
    });
    expect(vals.map((r) => r[1])).toEqual(Array(3).fill(expected[0]?.value));
  } finally {
    await executor.close();
  }
});
