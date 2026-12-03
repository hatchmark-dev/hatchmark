import { placeNotes } from "@hatchmark/render/annotations.js";
import type { LineData } from "@hatchmark/render/compiler/dashboard-data.js";
import { renderDashboardBlocks } from "@hatchmark/render/page.js";
import { afterAll, describe, expect, it } from "vitest";
import { runPeriodData } from "../../src/compiler/period-build.js";
import { customRangeDashboard } from "../../src/compiler/period-data.js";
import { runDashboard } from "../../src/compiler/run.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { loadAt, removeProjects, writeExample } from "./fixture.js";

afterAll(removeProjects);

const ANNOTATIONS = [
  { date: "2026-03-15", label: "Spring sale", description: "Twenty percent off sitewide." },
  { from: "2025-11-27", to: "2025-12-31", label: "Holidays" },
];
const EXPECTED = [
  {
    label: "Spring sale",
    description: "Twenty percent off sitewide.",
    from: "2026-03-15",
    to: "2026-03-15",
  },
  { label: "Holidays", from: "2025-11-27", to: "2025-12-31" },
];

describe("annotations through the compiler", () => {
  it("reach every preset, grain, panel and custom range, and draw only inside each window", async () => {
    const root = await writeExample(
      {},
      {
        notes: {
          title: "Notes",
          period: { asOf: "latest_data", range: "last_12_months", compare: "none" },
          filters: [
            {
              type: "period",
              id: "period",
              options: ["last_12_months", "last_30_days"],
              default: "last_12_months",
              custom: true,
            },
          ],
          blocks: [
            {
              type: "line",
              id: "revenue",
              metrics: ["revenue"],
              grain: "month",
              grains: ["week", "month"],
              annotations: ANNOTATIONS,
            },
            {
              type: "bar",
              id: "by_region",
              metrics: ["revenue"],
              grain: "month",
              facet: "region",
              annotations: ANNOTATIONS,
            },
          ],
        },
      },
    );
    const { project, diagnostics } = await loadAt(root);
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const config = project.config.spec;
    if (config === undefined) throw new Error("no config");
    const executor = await createDuckDbExecutor({ root, config });
    try {
      const base = await runDashboard(project, "notes", executor);
      if (base.data === undefined) throw new Error(JSON.stringify(base.diagnostics));
      for (const block of base.data.blocks) {
        expect((block as LineData).annotations).toEqual(EXPECTED);
      }
      const line = base.data.blocks[0] as LineData;
      expect(
        line.grains?.options.map((o) => placeNotes(o.axis, line.annotations).map((p) => p.span)),
      ).toEqual([
        [false, true],
        [false, true],
      ]);
      const period = await runPeriodData(project, "notes", executor, base.data);
      const data = period.data;
      if (data === undefined) throw new Error(JSON.stringify(period.diagnostics));
      for (const preset of Object.values(data.presets)) {
        for (const block of preset.blocks)
          expect((block as LineData).annotations).toEqual(EXPECTED);
      }
      const custom = data.custom;
      if (custom === undefined) throw new Error("no custom range data");
      const inside = customRangeDashboard(custom, "period", {
        start: "2026-03-01",
        end: "2026-04-01",
      });
      for (const block of inside.blocks) expect((block as LineData).annotations).toEqual(EXPECTED);
      const html = renderDashboardBlocks(inside);
      expect(html).toContain(">Spring sale</text>");
      expect(html).not.toContain(">Holidays</text>");
      const outside = renderDashboardBlocks(
        customRangeDashboard(custom, "period", { start: "2026-05-01", end: "2026-06-01" }),
      );
      expect(outside).not.toContain("hm-note");
    } finally {
      await executor.close();
    }
  });
});
