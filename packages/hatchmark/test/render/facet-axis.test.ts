import { renderDashboardPage } from "@hatchmark/render/page.js";
import { expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";

const ASSETS = { runtime: "data:text/javascript,", fonts: {} };

it.each(["facet-line", "facet-area-percent", "facet-bar-time"])(
  "labels the time axis under every panel of %s, not only the bottom row",
  (variant) => {
    const data = GALLERY.find((v) => v.variant === variant)?.data;
    if (!data) throw new Error(`missing gallery variant ${variant}`);
    const html = renderDashboardPage(structuredClone(data), { assets: ASSETS });
    const grid = html.slice(html.indexOf('<div class="hm-facets'));
    const figures = grid.split('<figure class="hm-chart"').slice(1);
    expect(figures.length).toBeGreaterThan(3);
    for (const figure of figures) {
      const svgs = figure.split("<svg ").slice(1);
      expect(svgs.length).toBeGreaterThan(0);
      for (const svg of svgs) expect(svg).toContain(">Jan 2026<");
    }
  },
);

it("names the categories beside every panel of a horizontal faceted bar", () => {
  const data = GALLERY.find((v) => v.variant === "facet-bar-category")?.data;
  if (!data) throw new Error("missing gallery variant facet-bar-category");
  const html = renderDashboardPage(structuredClone(data), { assets: ASSETS });
  const grid = html.slice(html.indexOf('<div class="hm-facets'));
  const figures = grid.split('<figure class="hm-chart"').slice(1);
  expect(figures.length).toBeGreaterThan(1);
  for (const figure of figures) {
    for (const svg of figure.split("<svg ").slice(1)) expect(svg).toContain(">Marketplace<");
  }
});
