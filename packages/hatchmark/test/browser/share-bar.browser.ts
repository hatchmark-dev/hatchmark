/// <reference lib="dom" />

import { renderDashboardPage } from "@hatchmark/render/index.js";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
});

function page(name: string): string {
  const data = GALLERY.find((g) => g.variant === name)?.data;
  if (data === undefined) throw new Error(`gallery variant ${name} missing`);
  return renderDashboardPage(data, { assets: { runtime: "", fonts: {} } });
}

describe("one bar of shares in a browser", () => {
  for (const name of ["bar-share", "bar-share-declines", "bar-share-empty", "bar-share-row"]) {
    it(`draws every text inside its chart: ${name}`, async () => {
      for (const width of [1440, 1024, 390]) {
        const tab = await browser.newPage({ viewport: { width, height: 1000 } });
        await tab.setContent(page(name));
        const outside = await tab.evaluate(() =>
          [...document.querySelectorAll("svg[data-hm-kind=bar]")].flatMap((svg) => {
            const edge = svg.getBoundingClientRect();
            return [...svg.querySelectorAll("text")].flatMap((text) => {
              const range = document.createRange();
              range.selectNodeContents(text);
              const box = range.getBoundingClientRect();
              const out =
                box.top < edge.top - 0.5 ||
                box.bottom > edge.bottom + 0.5 ||
                box.left < edge.left - 0.5 ||
                box.right > edge.right + 0.5;
              return out ? [text.textContent ?? ""] : [];
            });
          }),
        );
        expect(outside, `${width} px`).toEqual([]);
        await tab.close();
      }
    });
  }
});
