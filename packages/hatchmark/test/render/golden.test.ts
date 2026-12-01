import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { GALLERY, SALES } from "../../gallery/variants.js";
import type {
  BarData,
  DashboardData,
  LineData,
  PieData,
} from "../../src/compiler/dashboard-data.js";
import { usedGeographies } from "../../src/geo/index.js";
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
  themeFor,
} from "../../src/render/index.js";
import GLOBAL_SALES from "../fixtures/global-sales/sales.data.json" with { type: "json" };

type Chart = LineData | BarData | PieData;

const DIR = new URL("./goldens/", import.meta.url);
const UPDATE = process.env.HATCHMARK_UPDATE_GOLDENS === "1";

function golden(name: string, actual: string): void {
  const file = new URL(name, DIR);
  if (UPDATE || !existsSync(file)) {
    if (!UPDATE) throw new Error(`missing golden ${name}; run pnpm test:update-goldens`);
    mkdirSync(new URL(".", file), { recursive: true });
    writeFileSync(file, actual);
    return;
  }
  const expected = readFileSync(file, "utf8");
  if (actual === expected) return;
  let at = 0;
  while (actual[at] === expected[at]) at++;
  const around = (text: string) => text.slice(Math.max(0, at - 120), at + 120);
  expect(around(actual), `${name} differs from its golden at offset ${at}`).toBe(around(expected));
}

const ASSETS = {
  runtime: "../_hatchmark/hatchmark.js",
  fonts: { "IBMPlexSans-Regular-Latin1.woff2": "../_hatchmark/IBMPlexSans-Regular-Latin1.woff2" },
};

const THEMES: [string, Theme][] = [
  ["", DEFAULT_THEME],
  ["east-coast/", themeFor("east-coast")],
];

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
          const inset = theme.frame ? 0 : 34;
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
      if (
        ["kpi", "table", "map", "text", "card-title", "bar-list", "cohort", "funnel"].includes(
          entry.component,
        )
      ) {
        golden(`${dir}${entry.variant}.html`, `${renderBlocks(entry.data.blocks, ctx)}\n`);
        return;
      }
      charts(entry.data.blocks.slice(0, 1), () => entry.variant);
    });
  }

  it("the gallery's sample dashboard page", () => {
    golden(
      `${dir}sales.html`,
      renderDashboardPage(SALES, { assets: ASSETS, theme, sources: ["orders.csv"] }),
    );
  });
});

describe("golden example pages", () => {
  it("the global-sales example page, from the engine's DashboardData", () => {
    const data = GLOBAL_SALES as DashboardData;
    golden(
      "global-sales.html",
      renderDashboardPage(data, { assets: ASSETS, sources: ["orders.csv"] }),
    );
  });

  for (const locale of ["de-DE", "ja-JP"]) {
    it(`the global-sales example page in ${locale}`, () => {
      const data = { ...(GLOBAL_SALES as DashboardData), locale };
      golden(
        `global-sales.${locale}.html`,
        renderDashboardPage(data, { assets: ASSETS, sources: ["orders.csv"] }),
      );
    });
  }
});
