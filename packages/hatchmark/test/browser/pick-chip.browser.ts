/// <reference lib="dom" />
import { readFile, writeFile } from "node:fs/promises";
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

const LONG =
  " long category label created to test the reserved maximum width of a selection with a long name";

let root: string;
let long: string;

const write = () =>
  writeExample(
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

beforeAll(async () => {
  root = await write();
  long = await write();
  const orders = path.join(long, "data", "orders.csv");
  const [head = "", ...rows] = (await readFile(orders, "utf8")).trimEnd().split("\n");
  const country = head.split(",").indexOf("country");
  const renamed = rows.map((row) =>
    row
      .split(",")
      .map((cell, i) => (i === country ? cell + LONG : cell))
      .join(","),
  );
  await writeFile(orders, `${[head, ...renamed].join("\n")}\n`);
  for (const project of [root, long]) expect((await buildProject(project)).code).toBe(0);
});

afterAll(async () => {
  await removeProjects();
});

const settled = (page: Page) =>
  page.waitForFunction(() => !document.querySelector("main.hm-grid")?.hasAttribute("aria-busy"));

const layout = (page: Page, gridGrows: boolean) =>
  page.evaluate((gridGrows) => {
    const side = document.querySelector(".hm-header-side")?.getBoundingClientRect();
    const header = document.querySelector(".hm-header")?.getBoundingClientRect();
    return [
      ...[".hm-titles", "main.hm-grid", ".hm-header-side > :not(.hm-picks)"].flatMap((selector) =>
        [...document.querySelectorAll(selector)].map((e) => {
          const r = e.getBoundingClientRect();
          const height = gridGrows && selector === "main.hm-grid" ? "" : r.height;
          return [selector, r.left, r.top, r.width, height].join(" ");
        }),
      ),
      `scroll width ${document.documentElement.scrollWidth}`,
      `side past header ${side && header ? Math.max(0, side.right - header.right) : 0}`,
    ];
  }, gridGrows);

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

    for (const [name, labels] of [
      ["plain", "short"],
      ["filtered", "short"],
      ["plain", "long"],
      ["filtered", "long"],
    ] as const) {
      it(`never moves the page when a pick is made or cleared: ${name}, ${labels} labels`, async () => {
        const project = labels === "long" ? long : root;
        for (const width of WIDTHS) {
          for (const touch of [false, true]) {
            const context = await browser.newContext({
              viewport: { width, height: 900 },
              hasTouch: touch,
            });
            const page = await context.newPage();
            await page.goto(`file://${path.join(project, "dist", name, "index.html")}`);
            await settled(page);
            const at = `${width} px${touch ? ", touch" : ""}`;
            const before = await layout(page, labels === "long");
            await page.locator(".hm-bar-list li").nth(1).locator(".hm-pick-b").click();
            await settled(page);
            const chip = page.locator("[data-hm-picks]");
            await expect.poll(() => chip.isVisible(), { message: at }).toBe(true);
            expect(await layout(page, labels === "long"), `picked at ${at}`).toEqual(before);
            if (width > 390) {
              expect((await chip.boundingBox())?.width, at).toBeLessThanOrEqual(240);
            }
            await chip.locator(".hm-picks-clear").click();
            await settled(page);
            await expect.poll(() => chip.isVisible(), { message: at }).toBe(false);
            expect(await layout(page, labels === "long"), `cleared at ${at}`).toEqual(before);
            await context.close();
          }
        }
      });
    }

    for (const [name, labels] of [
      ["plain", "short"],
      ["filtered", "short"],
      ["plain", "long"],
      ["filtered", "long"],
    ] as const) {
      it(`keeps the header inside the page: ${name}, ${labels} labels`, async () => {
        const project = labels === "long" ? long : root;
        for (const width of WIDTHS) {
          const page = await browser.newPage({ viewport: { width, height: 900 } });
          await page.goto(`file://${path.join(project, "dist", name, "index.html")}`);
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
