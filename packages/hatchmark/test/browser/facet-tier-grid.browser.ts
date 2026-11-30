import { chromium } from "playwright";
import { expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";
import { renderDashboardPage } from "../../src/render/page.js";

it("uses the same navigation tier for the facet grid and its SVG variants", async () => {
  const data = GALLERY.find((variant) => variant.variant === "facet-bar-category")?.data;
  if (!data) throw new Error("missing category-bar gallery variant");
  const html = renderDashboardPage(data, {
    assets: { runtime: "data:text/javascript,", fonts: {} },
    nav: {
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
    },
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1255, height: 900 } });
    await page.setContent(html);
    const layout = await page.locator(".hm-facets").evaluate((grid) => {
      const active = [...grid.querySelectorAll("figure .hm-v")].find(
        (variant) => variant.getBoundingClientRect().width > 0,
      );
      const expected = [...grid.classList]
        .map((name) => /^hm-fg(\d+)-(\d+)$/.exec(name))
        .find((parts) => parts !== null && active?.classList.contains(`hm-l${parts[1]}`));
      return {
        expected: Number(expected?.[2]),
        actual: getComputedStyle(grid).gridTemplateColumns.split(" ").length,
      };
    });
    expect(layout.expected).toBe(2);
    expect(layout.actual).toBe(layout.expected);
  } finally {
    await browser.close();
  }
});
