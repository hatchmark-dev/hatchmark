import { describe, expect, it } from "vitest";
import { checkReferences } from "../../src/spec/index.js";
import { METRICS, projectFrom } from "./helpers.js";

const PERIOD = { asOf: "latest_data", range: "last_12_months", compare: "previous_period" };

function labels(blocks: unknown[], metrics: Record<string, unknown> = METRICS) {
  const project = projectFrom({
    metrics,
    dashboards: { sales: { title: "Sales", period: PERIOD, blocks } },
  });
  return checkReferences(project).filter(
    (d) => d.file === "dashboards/sales.yaml" && d.code === "HM5081",
  );
}

const LONG = "Net revenue after refunds, chargebacks, partner fees and regional sales tax";

describe("KPI labels that wrap past two lines on phones (HM5081)", () => {
  it("accepts a label that fits two lines of a phone tile", () => {
    expect(labels([{ type: "kpi", metric: "revenue", title: "Revenue, no target named" }])).toEqual(
      [],
    );
  });

  it("warns on a title that needs a third line", () => {
    const [found, ...rest] = labels([{ type: "kpi", metric: "revenue", title: LONG }]);
    expect(rest).toEqual([]);
    expect(found).toMatchObject({
      severity: "warning",
      message: "KPI label wraps past two lines on phones",
      pointer: "/blocks/0/title",
    });
  });

  it("measures the metric's label when the KPI has no title", () => {
    const metrics = { ...METRICS, revenue: { ...(METRICS.revenue as object), label: LONG } };
    const [found] = labels([{ type: "kpi", metric: "revenue" }], metrics);
    expect(found).toMatchObject({ pointer: "/blocks/0/metric" });
  });
});
