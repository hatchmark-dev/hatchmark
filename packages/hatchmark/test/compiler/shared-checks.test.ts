import { describe, expect, it } from "vitest";
import { blockingErrors, checkedOnce } from "../../src/compiler/index.js";
import { checkReferences } from "../../src/spec/index.js";
import { projectFrom } from "../spec/helpers.js";

const page = (rows: number, metric = "revenue") => ({
  title: "Page",
  period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
  blocks: Array.from({ length: rows }, () => [
    { type: "kpi", metric, span: 3 },
    { type: "line", metrics: [metric], grain: "month", span: 9 },
  ]).flat(),
});

const time = (f: () => void) => {
  const t0 = performance.now();
  f();
  return performance.now() - t0;
};

describe("one check of the project shared by every page", () => {
  it("gives each page the same blocking errors as checking the project for that page", () => {
    const project = projectFrom({
      dashboards: {
        clean: page(3),
        broken: page(2, "no_such_metric"),
        other: page(1),
      },
    });
    const shared = checkedOnce(project);
    for (const name of ["clean", "broken", "other", "broken"]) {
      expect(blockingErrors(shared, name)).toEqual(blockingErrors(project, name));
    }
    expect(blockingErrors(shared, "broken").length).toBeGreaterThan(0);
    expect(blockingErrors(shared, "clean")).toEqual([]);
  });

  it("checks a project of many pages once, not once per page", () => {
    const project = projectFrom({
      dashboards: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`p${i}`, page(100)])),
    });
    checkReferences(project);
    const once = time(() => checkReferences(project));
    const shared = checkedOnce(project);
    const all = time(() => {
      for (const name of project.dashboards.keys()) blockingErrors(shared, name);
    });
    expect(all).toBeLessThan(once * 4 + 50);
  });
});
