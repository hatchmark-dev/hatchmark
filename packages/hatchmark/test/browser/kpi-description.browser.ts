import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DashboardData } from "../../src/compiler/dashboard-data.js";
import { FONT_FILES, renderDashboardPage } from "../../src/render/index.js";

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
const mark = (page: Page) => page.getByRole("button", { name: "About Refund rate" });

describe("a KPI card with a metric description", () => {
  it("describes its info button with the description and hides it until asked", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(url);
    expect(await mark(page).getAttribute("aria-describedby")).toBe("hm-refund_rate-about");
    expect(await tip(page).textContent()).toBe(text);
    expect(await tip(page).isVisible()).toBe(false);
    await mark(page).hover();
    expect(await tip(page).isVisible()).toBe(true);
    const strip = await page.locator(".hm-strip").first().boundingBox();
    const box = await tip(page).boundingBox();
    expect(box && strip && box.y >= strip.y && box.x + box.width <= 1280).toBe(true);
    await page.mouse.move(0, 0);
    expect(await tip(page).isVisible()).toBe(false);
    await mark(page).focus();
    expect(await tip(page).isVisible()).toBe(true);
    await page.keyboard.press("Escape");
    expect(await tip(page).isVisible()).toBe(false);
    await page.close();
  });

  it("opens on tap on a phone, stays on screen, and closes on a tap elsewhere", async () => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 800 },
      hasTouch: true,
    });
    const page = await context.newPage();
    await page.goto(url);
    await mark(page).tap();
    expect(await tip(page).isVisible()).toBe(true);
    const box = await tip(page).boundingBox();
    expect(box && box.x >= 0 && box.x + box.width <= 390).toBe(true);
    await page.locator("h1").tap();
    expect(await tip(page).isVisible()).toBe(false);
    await context.close();
  });
});
