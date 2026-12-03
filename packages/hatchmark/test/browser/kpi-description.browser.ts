import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import { FONT_FILES, renderDashboardPage } from "@hatchmark/render/index.js";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let browser: Browser;
let dir: string;
let url: string;

beforeAll(async () => {
  browser = await chromium.launch();
  dir = await mkdtemp(path.join(tmpdir(), "hatchmark-kpi-description-"));
  const assets = new URL("../../assets/", import.meta.url);
  await cp(new URL("runtime/hatchmark.js", assets), path.join(dir, "hatchmark.js"));
  const fonts: Record<string, string> = {};
  for (const font of FONT_FILES) {
    await cp(new URL(`fonts/${font.file}`, assets), path.join(dir, font.file));
    fonts[font.file] = font.file;
  }
  const data = JSON.parse(
    await readFile(new URL("../fixtures/global-sales/sales.data.json", import.meta.url), "utf8"),
  ) as DashboardData;
  await writeFile(
    path.join(dir, "sales.html"),
    renderDashboardPage(data, { assets: { runtime: "hatchmark.js", fonts } }),
  );
  url = `file://${path.join(dir, "sales.html")}`;
});

afterAll(async () => {
  await browser?.close();
  await rm(dir, { recursive: true, force: true });
});

const text = "Refunded orders as a share of placed orders.";
const tip = (page: Page) => page.locator("#hm-refund_rate-about");
const about = (page: Page, name = "Refund rate") =>
  page.locator(".hm-kpi-label").getByRole("button", { name, exact: true });

async function overlapsFigures(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const desc = [...document.querySelectorAll<HTMLElement>(".hm-kpi-desc")].find(
      (d) => getComputedStyle(d).display !== "none",
    );
    if (!desc) return ["no open description"];
    const a = desc.getBoundingClientRect();
    return [...document.querySelectorAll(".hm-strip .hm-kpi-figure > *")]
      .filter((figure) => {
        const b = figure.getBoundingClientRect();
        return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      })
      .map((figure) => figure.textContent ?? "");
  });
}

describe("a KPI card with a metric description", () => {
  it("makes the label the trigger and opens the description above it on hover", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(url);
    expect(await about(page).getAttribute("aria-describedby")).toBe("hm-refund_rate-about");
    expect(await tip(page).textContent()).toBe(text);
    expect(await tip(page).isVisible()).toBe(false);
    await about(page).hover();
    expect(await tip(page).isVisible()).toBe(true);
    const label = await about(page).boundingBox();
    const box = await tip(page).boundingBox();
    expect(box && label && box.y + box.height <= label.y && box.x + box.width <= 1280).toBe(true);
    expect(await overlapsFigures(page)).toEqual([]);
    await page.mouse.move(0, 0);
    expect(await tip(page).isVisible()).toBe(false);
    await page.close();
  });

  it("stays open while the pointer moves slowly from the label into the description", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(url);
    for (const scrolled of [false, true]) {
      if (scrolled) {
        await page.evaluate(() => {
          const strip = document.querySelector(".hm-strip") as HTMLElement;
          window.scrollTo(0, strip.getBoundingClientRect().top + window.scrollY - 2);
        });
        await page.evaluate(
          () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
        );
      }
      const label = await about(page).boundingBox();
      if (!label) throw new Error("no label");
      const x = label.x + label.width / 2;
      await page.mouse.move(x, label.y + label.height / 2);
      const box = await tip(page).boundingBox();
      if (!box) throw new Error(`no description, scrolled ${scrolled}`);
      const below = box.y > label.y;
      expect(below, "placed below only without room above").toBe(scrolled);
      const end = below ? box.y + 4 : box.y + box.height - 4;
      const from = label.y + label.height / 2;
      const steps = Math.ceil(Math.abs(end - from));
      for (let i = 1; i <= steps; i++) {
        await page.mouse.move(x, from + ((end - from) * i) / steps);
        expect(await tip(page).isVisible(), `step ${i} of ${steps}`).toBe(true);
      }
      await page.mouse.move(0, 0);
      expect(await tip(page).isVisible()).toBe(false);
    }
    await about(page, "Revenue").hover();
    const revenue = page.locator("#hm-revenue-about");
    const spark = await page
      .locator(".hm-kpi", { has: about(page, "Revenue") })
      .locator(".hm-spark")
      .boundingBox();
    const under = await revenue.boundingBox();
    expect(spark && under && under.y >= spark.y + spark.height).toBe(true);
    await page.mouse.move(0, 0);
    await about(page).hover();
    expect(await tip(page).isVisible()).toBe(true);
    const value = page.locator(".hm-kpi", { has: about(page) }).locator(".hm-kpi-value");
    const spot = await value.boundingBox();
    if (!spot) throw new Error("no value");
    await page.mouse.move(spot.x + 4, spot.y + spot.height / 2, { steps: 12 });
    expect(await tip(page).isVisible()).toBe(true);
    await page.mouse.dblclick(spot.x + 4, spot.y + spot.height / 2);
    expect(
      await value.evaluate((node) => {
        const selection = window.getSelection();
        return (
          selection !== null && selection.toString() !== "" && node.contains(selection.anchorNode)
        );
      }),
    ).toBe(true);
    expect(await tip(page).isVisible()).toBe(false);
    await page.close();
  });

  it("opens inline on the first tap of a wide touch screen, without hover emulation", async () => {
    const context = await browser.newContext({
      viewport: { width: 844, height: 390 },
      hasTouch: true,
    });
    const page = await context.newPage();
    await page.goto(url);
    await about(page).tap();
    expect(await tip(page).isVisible()).toBe(true);
    expect(await tip(page).evaluate((d) => getComputedStyle(d).position)).toBe("static");
    expect(await overlapsFigures(page)).toEqual([]);
    await about(page).tap();
    expect(await tip(page).isVisible()).toBe(false);
    await about(page).tap();
    expect(await tip(page).isVisible()).toBe(true);
    await page.locator("h1").tap();
    expect(await tip(page).isVisible()).toBe(false);
    await context.close();
  });

  it("opens on keyboard focus, closes on Escape and when the page scrolls", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 600 } });
    await page.goto(url);
    await about(page).focus();
    expect(await tip(page).isVisible()).toBe(true);
    await page.keyboard.press("Escape");
    expect(await tip(page).isVisible()).toBe(false);
    await about(page).blur();
    await about(page).focus();
    expect(await tip(page).isVisible()).toBe(true);
    await page.mouse.wheel(0, 120);
    await expect.poll(() => tip(page).isVisible()).toBe(false);
    await page.close();
  });

  it("expands inline on a phone tap without covering any figure", async () => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 800 },
      hasTouch: true,
    });
    const page = await context.newPage();
    await page.goto(url);
    for (const name of ["Revenue", "Orders", "Refund rate", "Average order value"]) {
      await about(page, name).tap();
      expect(await about(page, name).getAttribute("aria-expanded"), name).toBe("true");
      expect(await overlapsFigures(page), name).toEqual([]);
    }
    expect(await page.locator(".hm-about-open").count()).toBe(1);
    await about(page).tap();
    expect(await tip(page).isVisible()).toBe(true);
    expect(await tip(page).evaluate((d) => getComputedStyle(d).position)).toBe("static");
    await about(page).tap();
    expect(await tip(page).isVisible()).toBe(false);
    expect(await about(page).getAttribute("aria-expanded")).toBe("false");
    await about(page).tap();
    await page.locator("h1").tap();
    expect(await tip(page).isVisible()).toBe(false);
    await context.close();
  });

  it("keeps one tap working after part of the page is mounted again", async () => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 800 },
      hasTouch: true,
    });
    const page = await context.newPage();
    await page.goto(url);
    await about(page).tap();
    await page.locator("h1").tap();
    await page.evaluate(() => {
      const first = document.querySelector(".hm-kpi") as HTMLElement;
      const next = first.cloneNode(true) as HTMLElement;
      first.replaceWith(next);
      (window as unknown as { hatchmark: { mount(root: ParentNode): void } }).hatchmark.mount(next);
      (window as unknown as { hatchmark: { mount(root: ParentNode): void } }).hatchmark.mount(
        document,
      );
    });
    await about(page).tap();
    expect(await tip(page).isVisible()).toBe(true);
    await about(page, "Revenue").tap();
    expect(await page.locator("#hm-revenue-about").isVisible()).toBe(true);
    await context.close();
  });
});
