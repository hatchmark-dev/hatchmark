import { renderFragment } from "@hatchmark/render/index.js";
import { afterAll, expect, it } from "vitest";
import type { ScatterData } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, removeProjects, run, writeProject } from "./fixture.js";

afterAll(removeProjects);

it("keeps long colour values with the same start distinct in a narrow key", async () => {
  const prefix = "Independent merchants enrolled in the New England processing programme";
  const categories = [`${prefix} — East`, `${prefix} — West`];
  const p = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Labels",
      timezone: "UTC",
      sources: { a: { type: "csv", path: "data/a.csv" } },
    },
    "data/a.csv": `country,region,amount\nA,${categories[0]},10\nB,${categories[1]},20\n`,
    "metrics/revenue.yaml": metric({
      type: "aggregate",
      table: "a",
      aggregate: "sum",
      column: "amount",
    }),
    "metrics/orders.yaml": metric({
      type: "aggregate",
      table: "a",
      aggregate: "count",
      column: "amount",
    }),
    "dashboards/chart.yaml": {
      title: "Visible key",
      period: { asOf: "2026-01-02", range: "year_to_date", compare: "none" },
      blocks: [
        { type: "scatter", id: "key", by: "country", color: "region", x: "revenue", y: "orders" },
      ],
    },
  });
  const out = await run(p.root, p.project, "chart");
  expect(out.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  if (out.data === undefined) throw new Error("no dashboard data");
  const block = out.data.blocks[0] as ScatterData;
  expect(block.colors?.map((c) => c.label)).toEqual(categories);
  const html = renderFragment(out.data);
  const svgs = [...html.matchAll(/<svg[^>]+width="(\d+)"[^>]*>[\s\S]*?<\/svg>/g)];
  const narrow = svgs.filter((match) => Number(match[1]) < 390);
  expect(narrow.length).toBeGreaterThan(0);
  for (const [svg, width] of narrow) {
    const key = svg.match(/<g class="hm-key">([\s\S]*?)<\/g>/)?.[1] ?? "";
    const shown = [...key.matchAll(/<text[^>]*>(?:<title>[\s\S]*?<\/title>)?([^<]*)<\/text>/g)].map(
      (m) => m[1],
    );
    expect(shown).toHaveLength(2);
    expect(shown[0], `legend at ${width}px`).not.toBe(shown[1]);
  }
});
