import { afterAll, describe, expect, it } from "vitest";
import { planDashboard } from "../../src/compiler/index.js";
import { textUse } from "../../src/node/duckdb.js";
import { checkReferences, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, removeProjects, writeProject } from "./fixture.js";

afterAll(removeProjects);
const base = { type: "aggregate", table: "events", time: "at" };
const METRICS: Record<string, unknown> = {
  sum_m: metric({ ...base, aggregate: "sum", column: "amount" }),
  sum_overtime: metric({ ...base, aggregate: "sum", column: "amount", over_time: "sum" }),
  count_m: metric({ ...base, aggregate: "count" }),
  cd_m: metric({ ...base, aggregate: "count_distinct", column: "customer_id" }),
  cd_static: metric({
    type: "aggregate",
    table: "events",
    aggregate: "count_distinct",
    column: "customer_id",
  }),
  avg_m: metric({ ...base, aggregate: "avg", column: "amount" }),
  min_m: metric({ ...base, aggregate: "min", column: "amount" }),
  max_m: metric({ ...base, aggregate: "max", column: "amount" }),
  med_m: metric({ ...base, aggregate: "median", column: "amount" }),
  trail_m: metric({
    ...base,
    aggregate: "count_distinct",
    column: "customer_id",
    trailing: { days: 30 },
  }),
  last_m: metric({
    ...base,
    aggregate: "sum",
    column: "amount",
    over_time: "last",
    entity: "customer_id",
  }),
  ratio_m: metric({ type: "ratio", numerator: "sum_m", denominator: "cd_m" }),
  formula_m: metric({ type: "formula", expr: "sum_m * 2" }),
  sql_m: metric({ type: "sql", table: "events", sql: "sum(amount)", additive: true, time: "at" }),
};
const BLOCKS = [
  ["sum_m", undefined, ["HM2071"]],
  ["sum_m", "customer_id", []],
  ["sum_overtime", "customer_id", []],
  ["count_m", undefined, ["HM2071"]],
  ["count_m", "customer_id", []],
  ["cd_m", undefined, []],
  ["cd_m", "region", []],
  ["cd_static", undefined, ["HM2005", "HM2070"]],
  ["avg_m", "customer_id", ["HM2070"]],
  ["min_m", "customer_id", ["HM2070"]],
  ["max_m", "customer_id", ["HM2070"]],
  ["med_m", "customer_id", ["HM2070"]],
  ["trail_m", undefined, ["HM2070"]],
  ["last_m", "customer_id", ["HM2070"]],
  ["ratio_m", "customer_id", ["HM2070"]],
  ["formula_m", "customer_id", ["HM2070"]],
  ["sql_m", "customer_id", ["HM2070"]],
  ["cd_m", "nope", ["HM2018"]],
  ["missing_metric", "customer_id", ["OTHER"]],
] as const;

describe("cohort diagnostics fire exactly when they should", () => {
  it("matrix", async () => {
    const p = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Checks",
        timezone: "UTC",
        sources: { events: { type: "csv", path: "data/events.csv" } },
      },
      "data/events.csv": "at,customer_id,region,amount\n2026-01-01T00:00:00Z,c1,US,5\n",
      ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => [`metrics/${n}.yaml`, m])),
      "dashboards/d.yaml": {
        title: "D",
        blocks: BLOCKS.map(([m, e]) => ({
          type: "cohort",
          metric: m,
          ...(e ? { entity: e } : {}),
        })),
      },
    });
    console.log("load diags", JSON.stringify(p.diagnostics.map((d) => `${d.code} ${d.pointer}`)));
    const found = checkReferences(p.project);
    const got = BLOCKS.map((_, i) =>
      found
        .filter(
          (d) => (d.pointer ?? "").startsWith(`/blocks/${i}/`) || d.pointer === `/blocks/${i}`,
        )
        .map((d) => d.code),
    );
    const rows = BLOCKS.map(
      ([m, e, want], i) =>
        `${m}/${e ?? "-"} want ${JSON.stringify(want)} got ${JSON.stringify(got[i])}`,
    );
    console.log(rows.join("\n"));
    console.log(
      "labels",
      JSON.stringify(
        found
          .filter((d) => d.code === "HM2070")
          .map((d) => (d as unknown as { label?: string }).label ?? d.message),
      ),
    );
    BLOCKS.forEach(([, , want], i) => {
      if (want[0] === "OTHER")
        expect((got[i] ?? []).filter((c) => c.startsWith("HM207"))).toEqual([]);
      else
        expect(
          (got[i] ?? []).filter((c) => (want.length === 0 ? c.startsWith("HM20") : true)),
        ).toEqual(want);
    });
  });

  it("textUse sees the entity a cohort partitions by", async () => {
    const p = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "T",
        timezone: "UTC",
        sources: { events: { type: "csv", path: "data/events.csv" } },
      },
      "data/events.csv": "at,customer_id,region,amount\n2026-01-01T00:00:00Z,c1,US,5\n",
      "metrics/sum_m.yaml": METRICS.sum_m,
      "dashboards/d.yaml": {
        title: "D",
        blocks: [{ type: "cohort", metric: "sum_m", entity: "customer_id" }],
      },
    });
    const plan = planDashboard(p.project, "d").plan;
    const q = plan?.queries.find((x) => x.dimensions.some((d) => d.kind === "cohort"));
    const use = q && textUse(q);
    console.log("textUse", JSON.stringify(use));
    expect(use?.grouped).toContain("customer_id");
  });
});
