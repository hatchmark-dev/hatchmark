import type { BarData, DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import { renderChartSvg } from "@hatchmark/render/page.js";
import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";
import { golden } from "./golden-file.js";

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

const metros = [
  "New York–Newark–Jersey City Metropolitan Statistical Area",
  "Los Angeles–Long Beach–Anaheim Metropolitan Statistical Area",
];
const longNames: BarData = {
  ...grouped,
  axis: { ...grouped.axis, categories: metros } as BarData["axis"],
  series: grouped.series.slice(0, 2).map((s, k) => ({ ...s, values: [409 + k * 9, -404 - k * 9] })),
};

const metroColumns: BarData = {
  ...longNames,
  orientation: "vertical",
  axis: {
    ...longNames.axis,
    categories: [
      ...metros,
      "Chicago–Naperville–Elgin Metropolitan Statistical Area",
      "Dallas–Fort Worth–Arlington Metropolitan Statistical Area",
    ],
  } as BarData["axis"],
  series: longNames.series.map((s, k) => ({
    ...s,
    values: [...s.values, 300 + k * 7, 250 + k * 7],
  })),
};
const columns = GALLERY.find((g) => g.variant === "bar-grouped")?.data as DashboardData;

const valueRows = (svg: string) =>
  [
    ...svg.matchAll(/<text x="[^"]+" y="([^"]+)" font-size="(\d+)"[^>]*>([^<]*\d[^<]*)<\/text>/g),
  ].map((m) => ({ y: Number(m[1]), size: Number(m[2]) }));

describe("grouped horizontal bar labels", () => {
  for (const [name, block, devices] of [
    ["gallery", grouped, ["desktop", "phone"]],
    ["27 rows", crowded, ["desktop", "phone"]],
    ["names above the bars, negative values", longNames, ["desktop", "phone"]],
    ["vertical spec drawn as bars with names above", metroColumns, ["phone"]],
  ] as const) {
    for (const device of devices) {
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
        const bars = [...svg.matchAll(/<rect x="[^"]+" y="([^"]+)" width="[^"]+" height="12" rx=/g)]
          .map((m) => Number(m[1]))
          .sort((a, b) => a - b);
        expect(bars.length).toBe(labels.length);
        expect((bars[1] as number) - (bars[0] as number)).toBe(16);
      });
    }
  }

  it("leaves grouped columns that stay vertical unchanged", () => {
    const block = columns.blocks.find((b) => b.type === "bar") as BarData;
    for (const device of ["desktop", "phone"] as const) {
      const width = device === "phone" ? 358 : 1200;
      const svg = renderChartSvg(block, columns, { width, device });
      expect(svg).toContain('data-hm-o="v"');
      golden(`grouped-labels/columns.${device}.svg`, svg);
    }
    const metros = renderChartSvg(metroColumns, data, { width: 1200, device: "desktop" });
    expect(metros).toContain('data-hm-o="v"');
    golden("grouped-labels/metro-columns.desktop.svg", metros);
  });

  it("keeps the height of percent bars drawn without stack", () => {
    const percentData = GALLERY.find((g) => g.variant === "bar-horizontal-percent")
      ?.data as DashboardData;
    const block = percentData.blocks.find((b) => b.type === "bar") as BarData;
    const height = (b: BarData, device: "desktop" | "phone") =>
      renderChartSvg(b, percentData, { width: device === "phone" ? 324 : 1160, device }).match(
        /^<svg[^>]*?\bheight="([^"]+)"/,
      )?.[1];
    for (const device of ["desktop", "phone"] as const) {
      expect(height({ ...block, stack: false, percent: true }, device)).toBe("444");
    }
  });
});
