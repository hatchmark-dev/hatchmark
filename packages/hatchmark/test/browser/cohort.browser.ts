/// <reference lib="dom" />
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";
import { renderDashboardPage } from "../../src/render/index.js";

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
});

async function open(variant: string, width: number, mode: "light" | "dark"): Promise<Page> {
  const data = GALLERY.find((g) => g.component === "cohort" && g.variant === variant)?.data;
  if (data === undefined) throw new Error(`gallery variant ${variant} missing`);
  const tab = await browser.newPage({ viewport: { width, height: 1000 }, colorScheme: mode });
  await tab.setContent(renderDashboardPage(data, { assets: { runtime: "", fonts: {} } }));
  return tab;
}

interface Cell {
  shade: string | undefined;
  background: string;
  image: string;
  partial: boolean;
}

const cells = (tab: Page): Promise<Cell[]> =>
  tab.$$eval("td.hm-co-c", (tds) =>
    tds.map((td) => {
      const style = getComputedStyle(td);
      return {
        shade: [...td.classList].find((c) => /^hm-co-seq/.test(c)),
        background: style.backgroundColor,
        image: style.backgroundImage,
        partial: td.classList.contains("hm-co-p"),
      };
    }),
  );

describe("cohort grid", () => {
  for (const mode of ["light", "dark"] as const) {
    it(`paints each shade step its own colour and keeps the hatch on partial cells (${mode})`, async () => {
      const tab = await open("cohort-monthly", 1440, mode);
      const all = await cells(tab);
      const byShade = new Map<string, Set<string>>();
      for (const c of all) {
        if (c.shade === undefined) continue;
        byShade.set(c.shade, (byShade.get(c.shade) ?? new Set()).add(c.background));
      }
      expect(byShade.size).toBeGreaterThan(3);
      for (const colours of byShade.values()) expect(colours.size).toBe(1);
      const colours = [...byShade.values()].map((s) => [...s][0]);
      expect(new Set(colours).size).toBe(colours.length);
      const partial = all.filter((c) => c.partial);
      expect(partial.length).toBeGreaterThan(0);
      for (const c of partial) expect(c.image).toContain("repeating-linear-gradient");
      await tab.close();
    });
  }

  it("scrolls inside its card on a phone with the cohort column pinned", async () => {
    const tab = await open("cohort-monthly", 390, "light");
    const page = await tab.evaluate(() => document.documentElement.scrollWidth);
    expect(page).toBeLessThanOrEqual(390);
    const wrap = tab.locator(".hm-co-wrap").first();
    expect(await wrap.evaluate((w) => w.scrollWidth > w.clientWidth)).toBe(true);
    const before = await tab.locator("tbody th.hm-co-k").first().boundingBox();
    await wrap.evaluate((w) => {
      w.scrollLeft = 200;
    });
    const after = await tab.locator("tbody th.hm-co-k").first().boundingBox();
    const edge = (await wrap.boundingBox())?.x ?? 0;
    expect(after?.x).toBeGreaterThanOrEqual(edge);
    expect(after?.x).toBeLessThanOrEqual(before?.x ?? 0);
    await tab.close();
  });
});
