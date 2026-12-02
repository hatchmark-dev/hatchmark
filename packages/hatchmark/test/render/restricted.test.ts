import { cssPaint, DEFAULT_THEME, renderBlocks } from "@hatchmark/render/index.js";
import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";

const html = (variant: string) => {
  const found = GALLERY.find((v) => v.variant === variant);
  if (found === undefined) throw new Error(`gallery variant ${variant} missing`);
  return renderBlocks(found.data.blocks, {
    data: found.data,
    theme: DEFAULT_THEME,
    paint: cssPaint,
  });
};
const tile = (markup: string, id: string) => {
  const at = markup.indexOf(`data-hm-restricted="${id}"`);
  expect(at).toBeGreaterThan(-1);
  const start = markup.lastIndexOf("<", at);
  const close = markup.startsWith("<section", start) ? "</section>" : "</div></div>";
  return markup.slice(start, markup.indexOf(close, at) + close.length);
};
const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

describe("restricted tiles", () => {
  it("draws a KPI's tile inside its strip with the metric's label", () => {
    const markup = html("restricted-kpi");
    const strip = /<section class="hm-strip[^"]*"[\s\S]*?<\/section>/.exec(markup)?.[0] ?? "";
    expect(strip).toContain('data-hm-restricted="gross_margin"');
    expect(text(tile(markup, "gross_margin"))).toBe(
      "Gross margin Restricted You don't have access to this metric",
    );
  });

  it("names the metrics a chart uses, and keeps its title", () => {
    expect(text(tile(html("restricted-chart"), "margin_by_month"))).toBe(
      "Gross margin by month This chart uses Gross margin You don't have access to it.",
    );
    expect(text(tile(html("restricted-ratio"), "margin_share"))).toContain(
      "This chart uses Gross margin, Cost of goods and Revenue You don't have access to them.",
    );
  });

  it("calls each block type by its kind", () => {
    expect(text(tile(html("restricted-table"), "cost_by_country"))).toContain("This table uses");
    expect(text(tile(html("restricted-list-map"), "margin_list"))).toContain("This list uses");
    expect(text(tile(html("restricted-list-map"), "margin_map"))).toContain("This map uses");
    const summary = tile(html("restricted-text"), "summary");
    expect(text(summary)).toContain("This text uses Gross margin");
  });

  it("holds the chart height of its preset", () => {
    const min = (variant: string, id: string) =>
      Number(/min-height:(\d+)px/.exec(tile(html(variant), id))?.[1]);
    expect(min("restricted-tall", "cost_trend")).toBe(DEFAULT_THEME.height.tall.desktop.chart);
    expect(min("restricted-chart", "margin_by_month")).toBe(
      DEFAULT_THEME.height.default.desktop.chart,
    );
  });
});
