/// <reference lib="dom" />
import { fileURLToPath } from "node:url";
import { DEFAULT_THEME, pageStyles, renderFragment } from "@hatchmark/render/index.js";
import { type Browser, chromium, webkit } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";
import { usedGeographies } from "../../src/geo/index.js";

const RUNTIME = fileURLToPath(new URL("../../assets/runtime/hatchmark.js", import.meta.url));
const CASES = [
  ["map-southeast-asia", "SGP"],
  ["map-europe", "MLT"],
  ["map-world-rate", "VAT"],
  ["map-latin-america", "BVT"],
  ["map-oceania", "TON"],
] as const;

let browser: Browser;
let safari: Browser;
beforeAll(async () => {
  [browser, safari] = await Promise.all([chromium.launch(), webkit.launch()]);
});
afterAll(async () => {
  await Promise.all([browser.close(), safari.close()]);
});

describe("keyboard on country dots", () => {
  it.each(["chromium", "webkit"] as const)(
    "moves to the dot's bar row and shows its tooltip at every card width in %s",
    async (engine) => {
      const styles = pageStyles({ runtime: "", fonts: {} }, DEFAULT_THEME, {
        maps: true,
        tiles: true,
        symbols: true,
        focus: true,
        countryDots: true,
      });
      for (const [name, target] of CASES) {
        const data = GALLERY.find((g) => g.variant === name)?.data;
        expect(data, name).toBeDefined();
        if (data === undefined) continue;
        for (const width of [1440, 390]) {
          const page = await (engine === "chromium" ? browser : safari).newPage({
            viewport: { width, height: 1000 },
          });
          await page.setContent(
            `<!doctype html><html><head><style>${styles}</style></head><body>${renderFragment(data, DEFAULT_THEME, usedGeographies(data.blocks))}</body></html>`,
          );
          await page.addScriptTag({ path: RUNTIME });
          const order = await page
            .locator(".hm-map-list li")
            .evaluateAll((ls) => ls.map((l) => l.getAttribute("data-hm-r") ?? ""));
          const index = order.indexOf(target);
          expect(index, `${name} ${target}`).toBeGreaterThanOrEqual(0);
          await page.locator("svg[data-hm-kind=map]").first().focus();
          for (let i = 0; i <= index; i++) await page.keyboard.press("ArrowDown");
          const on = await page.locator(".hm-map-list li.hm-on").first().getAttribute("data-hm-r");
          const shown = await page.evaluate(() => {
            const tip = document.querySelector(".hm-tip") as HTMLElement | null;
            return tip !== null && tip.checkVisibility() && tip.getBoundingClientRect().width > 0;
          });
          expect([name, width, on, shown]).toEqual([name, width, target, true]);
          await page.close();
        }
      }
    },
    300_000,
  );
});
