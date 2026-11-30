import { chromium } from "playwright";
import { expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";
import { renderDashboardPage } from "../../src/render/page.js";

const FULL = process.env.HM_SWEEP === "full";
const WIDTHS = FULL
  ? [
      ...new Set([
        ...Array.from({ length: 79 }, (_, i) => 360 + i * 16),
        ...Array.from({ length: 121 }, (_, i) => 1190 + i),
        1023,
        1024,
        1025,
        1279,
        1280,
        1281,
        1439,
        1440,
        1441,
      ]),
    ].sort((a, b) => a - b)
  : [360, 390, 768, 1023, 1024, 1207, 1208, 1255, 1256, 1279, 1280, 1440];
const NAV = {
  grouped: false,
  current: "sales",
  groups: [
    {
      links: [
        { name: "sales", label: "Sales" },
        { name: "trends", label: "Trends" },
      ],
    },
  ],
};

it("keeps one plot size and value domain per facet at every page width, with and without the sidebar", async () => {
  const facets = GALLERY.filter((v) => String(v.variant).startsWith("facet"));
  const browser = await chromium.launch();
  const problems: string[] = [];
  let seen = 0;
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    for (const variant of facets) {
      for (const nav of [false, true]) {
        const html = renderDashboardPage(variant.data, {
          assets: { runtime: "data:text/javascript,", fonts: {} },
          ...(nav ? { nav: NAV } : {}),
        } as never);
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.setContent(html);
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: 900 });
          const grids = await page.evaluate(() =>
            [...document.querySelectorAll(".hm-facets")].map((grid) => ({
              columns: getComputedStyle(grid).gridTemplateColumns.split(" ").length,
              tiers: [...grid.classList].flatMap((c) => {
                const m = /^hm-fg(\d+)-(\d+)$/.exec(c);
                return m ? [[Number(m[1]), Number(m[2])]] : [];
              }),
              panels: [...grid.children].map((figure) => {
                const shown = [...figure.querySelectorAll(".hm-v")].filter(
                  (v) => v.getBoundingClientRect().width > 0,
                );
                const svg = shown[0]?.querySelector("svg");
                const plot = (svg?.getAttribute("data-hm-plot") ?? "").split(",").map(Number);
                return {
                  shown: shown.length,
                  layouts: shown.flatMap((v) =>
                    [...v.className.matchAll(/hm-l(\d+)/g)].map((m) => Number(m[1])),
                  ),
                  width: svg?.getBoundingClientRect().width ?? -1,
                  viewBox: svg?.viewBox.baseVal.width ?? -1,
                  plotWidth: (plot[2] ?? 0) - (plot[0] ?? 0),
                  plotHeight: (plot[3] ?? 0) - (plot[1] ?? 0),
                  domain: (svg?.getAttribute("data-hm-y") ?? "").split(",").slice(0, 2).join(","),
                };
              }),
            })),
          );
          seen += grids.length;
          grids.forEach((grid, g) => {
            const tag = `${variant.variant}${nav ? " nav" : ""} @${width} grid ${g}`;
            if (grid.panels.some((p) => p.shown !== 1)) {
              problems.push(`${tag}: visible variants ${grid.panels.map((p) => p.shown)}`);
              return;
            }
            const common = (grid.panels[0]?.layouts ?? []).filter((l) =>
              grid.panels.every((p) => p.layouts.includes(l)),
            );
            const columns = grid.tiers.find(([l]) => l !== undefined && common.includes(l))?.[1];
            if (columns === undefined) problems.push(`${tag}: no layout shared by every panel`);
            else if (Math.min(columns, grid.panels.length) !== grid.columns)
              problems.push(`${tag}: ${grid.columns} grid columns for a ${columns}-column tier`);
            const spread = (values: number[]) => Math.max(...values) - Math.min(...values);
            if (new Set(grid.panels.map((p) => p.domain)).size > 1)
              problems.push(`${tag}: value domains differ`);
            if (
              spread(grid.panels.map((p) => p.plotWidth)) > 0.06 ||
              spread(grid.panels.map((p) => p.plotHeight)) > 0.06 ||
              spread(grid.panels.map((p) => p.viewBox)) > 0.06
            )
              problems.push(`${tag}: plot sizes differ`);
            if (grid.panels.some((p) => Math.abs(p.width - p.viewBox) > 0.6))
              problems.push(`${tag}: a panel is drawn scaled`);
          });
        }
      }
    }
  } finally {
    await browser.close();
  }
  expect(facets.length).toBeGreaterThan(5);
  expect(seen).toBe(facets.length * 2 * WIDTHS.length);
  expect(problems).toEqual([]);
}, 600_000);
