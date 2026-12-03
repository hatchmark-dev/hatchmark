/// <reference lib="dom" />
import path from "node:path";
import { type Browser, type BrowserType, chromium, type Page, webkit } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildProject, removeProjects, writeExample } from "../node/fixture.js";

const PERIOD = { asOf: "latest_data", range: "last_12_months", compare: "previous_period" };
const BLOCKS = [
  { type: "kpi", id: "revenue", metric: "revenue" },
  { type: "bar_list", id: "list", metric: "revenue", by: "country", limit: 8, span: 4 },
  { type: "bar", id: "channels", metrics: ["revenue"], by: "channel", span: 8 },
];
const WIDTHS = [1440, 1280, 1024, 900, 768, 600, 390];

let root: string;

beforeAll(async () => {
  root = await writeExample(
    {},
    {
      plain: { title: "Plain", period: PERIOD, blocks: BLOCKS },
      filtered: {
        title: "Filtered",
        period: PERIOD,
        filters: [
          {
            type: "period",
            id: "period",
            options: ["last_30_days", "last_12_months"],
            default: "last_12_months",
            custom: false,
          },
          { type: "select", id: "region", label: "Region", column: "region" },
        ],
        blocks: BLOCKS,
      },
    },
  );
  expect((await buildProject(root)).code).toBe(0);
});

afterAll(async () => {
  await removeProjects();
});

const settled = (page: Page) =>
  page.waitForFunction(() => !document.querySelector("main.hm-grid")?.hasAttribute("aria-busy"));

const layout = (page: Page) =>
  page.evaluate(() =>
    [".hm-titles", "main.hm-grid", ".hm-header-side > :not(.hm-picks)"].flatMap((selector) =>
      [...document.querySelectorAll(selector)].map((e) => {
        const r = e.getBoundingClientRect();
        return [selector, r.left, r.top, r.width, r.height].join(" ");
      }),
    ),
  );

describe.each([chromium, webkit].map((engine) => [engine.name(), engine] as const))(
  "the pick chip in the page header in %s",
  (_, engine: BrowserType) => {
    let browser: Browser;
    beforeAll(async () => {
      browser = await engine.launch();
    });
    afterAll(async () => {
      await browser?.close();
    });

    for (const name of ["plain", "filtered"]) {
      it(`never moves the page when a pick is made or cleared: ${name}`, async () => {
        for (const width of WIDTHS) {
          for (const touch of [false, true]) {
            const context = await browser.newContext({
              viewport: { width, height: 900 },
              hasTouch: touch,
            });
            const page = await context.newPage();
            await page.goto(`file://${path.join(root, "dist", name, "index.html")}`);
            await settled(page);
            const at = `${width} px${touch ? ", touch" : ""}`;
            const before = await layout(page);
            await page.locator(".hm-bar-list li").nth(1).locator(".hm-pick-b").click();
            await settled(page);
            const chip = page.locator("[data-hm-picks]");
            await expect.poll(() => chip.isVisible(), { message: at }).toBe(true);
            expect(await layout(page), `picked at ${at}`).toEqual(before);
            await chip.locator(".hm-picks-clear").click();
            await settled(page);
            await expect.poll(() => chip.isVisible(), { message: at }).toBe(false);
            expect(await layout(page), `cleared at ${at}`).toEqual(before);
            await context.close();
          }
        }
      });
    }

    for (const name of ["plain", "filtered"]) {
      it(`keeps the header inside the page: ${name}`, async () => {
        for (const width of WIDTHS) {
          const page = await browser.newPage({ viewport: { width, height: 900 } });
          await page.goto(`file://${path.join(root, "dist", name, "index.html")}`);
          await settled(page);
          const overflow = await page.evaluate(() => {
            const side = document.querySelector(".hm-header-side")?.getBoundingClientRect();
            const header = document.querySelector(".hm-header")?.getBoundingClientRect();
            return {
              page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
              side: side && header ? Math.max(0, side.right - header.right) : 0,
            };
          });
          expect(overflow, `${width} px`).toEqual({ page: 0, side: 0 });
          await page.close();
        }
      });
    }

    it("keeps the empty slot out of reach until a pick", async () => {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await page.goto(`file://${path.join(root, "dist", "filtered", "index.html")}`);
      await settled(page);
      const slot = page.locator("[data-hm-picks]");
      expect(await slot.evaluate((e) => getComputedStyle(e).visibility)).toBe("hidden");
      expect(await slot.locator("button").count()).toBe(0);
      await page.close();
    });
  },
);
