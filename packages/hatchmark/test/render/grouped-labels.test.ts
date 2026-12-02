import type { BarData, DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import { renderChartSvg } from "@hatchmark/render/page.js";
import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";

const data = GALLERY.find((g) => g.variant === "bar-horizontal-grouped")?.data as DashboardData;
const grouped = data.blocks.find((b) => b.type === "bar") as BarData;

const countries = [
  "Luxembourg",
  "Latvia",
  "Lithuania",
  "Estonia",
  "Malta",
  "Greece",
  "Croatia",
  "Romania",
  "Czechia",
  "Slovakia",
  "Belgium",
  "Ireland",
  "Hungary",
  "Slovenia",
  "Cyprus",
  "Poland",
  "Denmark",
  "Portugal",
  "Bulgaria",
  "Finland",
  "France",
  "Spain",
  "Austria",
  "Italy",
  "Sweden",
  "Netherlands",
  "Germany",
];
const crowded: BarData = {
  ...grouped,
  axis: { ...grouped.axis, categories: countries } as BarData["axis"],
  series: grouped.series.slice(0, 2).map((s, k) => ({
    ...s,
    values: countries.map((_, i) => 1300 - i * 40 + (k === 0 ? 0 : (i % 3) * 25 - 30)),
  })),
};

const valueRows = (svg: string) =>
  [
    ...svg.matchAll(/<text x="[^"]+" y="([^"]+)" font-size="(\d+)"[^>]*>([^<]*\d[^<]*)<\/text>/g),
  ].map((m) => ({ y: Number(m[1]), size: Number(m[2]) }));

describe("grouped horizontal bar labels", () => {
  for (const [name, block] of [
    ["gallery", grouped],
    ["27 rows", crowded],
  ] as const) {
    for (const device of ["desktop", "phone"] as const) {
      it(`keeps value labels 16 px apart at 12 px or more (${name}, ${device})`, () => {
        const svg = renderChartSvg(block, data, { width: device === "phone" ? 358 : 1200, device });
        const labels = valueRows(svg).sort((a, b) => a.y - b.y);
        expect(labels.length).toBe(
          block.series.length * (block.axis.kind === "category" ? block.axis.categories.length : 0),
        );
        for (const label of labels) expect(label.size).toBeGreaterThanOrEqual(12);
        const ys = labels.map((l) => l.y);
        const gaps = ys.slice(1).map((y, i) => y - (ys[i] as number));
        expect(Math.min(...gaps)).toBeGreaterThanOrEqual(16);
      });
    }
  }
});
