import type {
  BarData,
  DashboardData,
  LineData,
  PieData,
} from "@hatchmark/render/compiler/dashboard-data.js";
import {
  cardWidth,
  cssPaint,
  DEFAULT_THEME,
  LAYOUTS,
  type RenderContext,
  renderBlocks,
  renderChartSvg,
  renderDashboardPage,
  type Theme,
} from "@hatchmark/render/index.js";
import { describe, expect, it } from "vitest";
import { GALLERY, GALLERY_COMPONENTS, SALES } from "../../gallery/variants.js";
import { usedGeographies } from "../../src/geo/index.js";
import GLOBAL_SALES from "../fixtures/global-sales/sales.data.json" with { type: "json" };
import { golden, goldenPage } from "./golden-file.js";

type Chart = LineData | BarData | PieData;

const ASSETS = {
  runtime: "../_hatchmark/hatchmark.js",
  fonts: { "IBMPlexSans-Regular-Latin1.woff2": "../_hatchmark/IBMPlexSans-Regular-Latin1.woff2" },
};

const THEMES: [string, Theme][] = [["", DEFAULT_THEME]];

describe.each(THEMES)("golden renders %s", (dir, theme) => {
  for (const entry of GALLERY) {
    it(`${entry.component}/${entry.variant}`, () => {
      const ctx: RenderContext = {
        data: entry.data,
        theme,
        paint: cssPaint,
        geographies: usedGeographies(entry.data.blocks),
      };
      const charts = (blocks: DashboardData["blocks"], name: (b: Chart) => string) => {
        for (const chart of blocks as Chart[]) {
          const inset = 34;
          const desktop = cardWidth(LAYOUTS[0], chart.span, theme) - inset;
          golden(
            `${dir}${name(chart)}.desktop.svg`,
            `${renderChartSvg(chart, entry.data, { width: desktop, theme })}\n`,
          );
          golden(
            `${dir}${name(chart)}.mobile-dark.svg`,
            `${renderChartSvg(chart, entry.data, { width: 358 - inset, device: "phone", mode: "dark", theme })}\n`,
          );
        }
      };
      if (entry.component === "height") {
        golden(`${dir}${entry.variant}.html`, `${renderBlocks(entry.data.blocks, ctx)}\n`);
        const each = entry.data.blocks.filter((b) => b.type !== "kpi" && b.type !== "table");
        if (each.length === entry.data.blocks.length)
          charts(each, (b) => `${entry.variant}.${b.id}`);
        return;
      }
      if (GALLERY_COMPONENTS[entry.component] === "html") {
        golden(`${dir}${entry.variant}.html`, `${renderBlocks(entry.data.blocks, ctx)}\n`);
        return;
      }
      charts(entry.data.blocks.slice(0, 1), () => entry.variant);
    });
  }

  it("the gallery's sample dashboard page", () => {
    goldenPage(
      `${dir}pages/sales.jsonl`,
      renderDashboardPage(SALES, { assets: ASSETS, theme, sources: ["orders.csv"] }),
    );
  });
});

describe("golden example pages", () => {
  it("the global-sales example page, from the engine's DashboardData", () => {
    const data = GLOBAL_SALES as DashboardData;
    goldenPage(
      "pages/global-sales.jsonl",
      renderDashboardPage(data, { assets: ASSETS, sources: ["orders.csv"] }),
    );
  });

  it("the sample dashboard page with page navigation", () => {
    goldenPage(
      "pages/sales.nav.jsonl",
      renderDashboardPage(SALES, {
        assets: ASSETS,
        sources: ["orders.csv"],
        nav: {
          current: "sales",
          groups: [
            {
              links: [
                { name: "sales", label: "Sales overview" },
                { name: "trends", label: "Trends" },
              ],
            },
          ],
        },
      }),
    );
  });

  for (const locale of ["de-DE", "ja-JP"]) {
    it(`the global-sales example page in ${locale}`, () => {
      const data = { ...(GLOBAL_SALES as DashboardData), locale };
      goldenPage(
        `pages/global-sales.${locale}.jsonl`,
        renderDashboardPage(data, { assets: ASSETS, sources: ["orders.csv"] }),
      );
    });
  }
});
