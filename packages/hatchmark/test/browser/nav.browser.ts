/// <reference lib="dom" />
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildProject, EXAMPLE, removeProjects, writeExample } from "../node/fixture.js";
import { fromYaml } from "../yaml.js";

let browser: Browser;
let root: string;
let automatic: string;
let single: string;

beforeAll(async () => {
  const dashboard = async (name: string) =>
    fromYaml(await readFile(path.join(EXAMPLE, "dashboards", `${name}.yaml`), "utf8"));
  const trends = (await dashboard("trends")) as { blocks: unknown[] };
  trends.blocks.push({ type: "text", markdown: "[Raw exports](../../exports/)", span: 12 });
  const dashboards = { sales: await dashboard("sales"), trends };
  root = await writeExample(
    { nav: ["sales", { group: "Finance", pages: ["trends", "2026-10"] }] },
    dashboards,
  );
  automatic = await writeExample({}, dashboards);
  single = await writeExample({}, { sales: dashboards.sales });
  expect((await buildProject(single)).code).toBe(0);
  for (const dir of [root, automatic]) await writeReport(dir);
  for (const dir of [root, automatic]) expect((await buildProject(dir)).code).toBe(0);
  expect((await buildProject(root, ["--out", "published/nested"])).code).toBe(0);
  browser = await chromium.launch();
});

async function writeReport(dir: string) {
  await mkdir(path.join(dir, "reports"));
  await writeFile(
    path.join(dir, "reports", "2026-10.md"),
    [
      "---",
      "title: October review",
      "period:",
      "  asOf: latest_data",
      "  range: last_complete_month",
      "  compare: previous_year",
      "---",
      "",
      "Revenue was {{revenue}}.",
      "",
    ].join("\n"),
  );
}

afterAll(async () => {
  await browser?.close();
  await removeProjects();
});

const url = (page: string, dir = root) => `file://${path.join(dir, "dist", page, "index.html")}`;
const width = (page: Page) => page.locator(".hm-page").evaluate((e) => getComputedStyle(e).width);

describe("navigation", () => {
  it("is a sidebar from 1256 px, with the page beside it on the 1160 tier at 1440", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(url("trends"));
    const sidebar = page.locator("nav.hm-nav");
    expect((await sidebar.boundingBox())?.width).toBe(232);
    expect(await page.locator(".hm-page").evaluate((e) => getComputedStyle(e).width)).toBe(
      "1160px",
    );
    expect(await page.locator(".hm-navbar").isVisible()).toBe(false);
    expect(await page.locator(".hm-page > .hm-header .hm-brand").isVisible()).toBe(false);
    const current = sidebar.locator("a[aria-current=page]");
    expect(await current.textContent()).toBe("Sales trends");
    const heading = page.locator("#hm-nav-g1");
    expect(await heading.textContent()).toBe("Finance");
    expect(await heading.evaluate((e) => getComputedStyle(e).color)).toBe(
      await current.evaluate((e) => getComputedStyle(e).color),
    );
    expect(await heading.evaluate((e) => getComputedStyle(e, "::before").height)).toBe("1px");
    await page.setViewportSize({ width: 1256, height: 900 });
    expect(await width(page)).toBe("976px");
    await page.setViewportSize({ width: 1255, height: 900 });
    expect(await sidebar.locator(".hm-nav-list").isVisible()).toBe(false);
    expect(await page.locator(".hm-navbar").isVisible()).toBe(true);
    expect(await width(page)).toBe("976px");
    await page.setViewportSize({ width: 1208, height: 900 });
    expect(await width(page)).toBe("976px");
    await page.close();
  });

  it("keeps the sheet's focus inside it, and closes it when the sidebar appears", async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(url("2026-10"));
    const open = page.getByRole("button", { name: "Pages" });
    await open.click();
    const sheet = page.locator("dialog.hm-sheet");
    await page.getByRole("button", { name: "Close" }).focus();
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("Global sales");
    await page.keyboard.press("Shift+Tab");
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("Close");
    await page.emulateMedia({ media: "print" });
    expect(await sheet.isVisible()).toBe(false);
    await page.emulateMedia({ media: "screen" });
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect.poll(() => sheet.evaluate((d) => (d as HTMLDialogElement).open)).toBe(false);
    await page
      .locator("nav.hm-nav")
      .getByRole("link", { name: "Global sales", exact: true })
      .click();
    await expect.poll(() => page.url()).toContain("/sales/");
    await page.close();
  });

  it("opens the first page and follows sidebar links from a build opened straight from disk", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const site = path.join(root, "published", "nested");
    await page.goto(`file://${path.join(site, "index.html")}`);
    await page.waitForURL(`file://${path.join(site, "sales", "index.html")}`);
    expect(await page.locator(".hm-page h1").textContent()).toBe("Global sales");
    await page.locator("nav.hm-nav").getByRole("link", { name: "Sales trends" }).click();
    await page.waitForURL(`file://${path.join(site, "trends", "index.html")}`);
    expect(await page.locator(".hm-page h1").textContent()).toBe("Sales trends");
    expect(await page.getByRole("link", { name: "Raw exports" }).getAttribute("href")).toBe(
      "../../exports/",
    );
    await page.close();
    const context = await browser.newContext({ javaScriptEnabled: false });
    const plain = await context.newPage();
    await plain.goto(`file://${path.join(site, "index.html")}`);
    await plain.waitForURL(`file://${path.join(site, "sales", "index.html")}`);
    expect(await plain.locator(".hm-page h1").textContent()).toBe("Global sales");
    await context.close();
  });

  it("opens the only page of a single-page build from the root, from disk", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(`file://${path.join(single, "dist", "index.html")}`);
    await page.waitForURL(`file://${path.join(single, "dist", "sales", "index.html")}`);
    expect(await page.locator(".hm-page h1").textContent()).toBe("Global sales");
    expect(await page.locator("nav.hm-nav").count()).toBe(0);
    await page.close();
  });

  it("puts only reports under a heading without nav, with the title alone in the bar", async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(url("sales", automatic));
    expect(await page.locator(".hm-navbar-group").count()).toBe(0);
    await page.getByRole("button", { name: "Pages" }).click();
    const sheet = page.locator("dialog.hm-sheet");
    expect(await sheet.locator(".hm-nav-group").allTextContents()).toEqual(["Reports"]);
    expect((await sheet.locator("a[aria-current=page]").boundingBox())?.height).toBe(44);
    await page.close();
  });

  it("opens the Pages sheet as a modal, focuses the current page, and closes on Escape", async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(url("2026-10"));
    expect(await page.locator(".hm-navbar-group").textContent()).toBe("Finance");
    expect(await page.locator(".hm-navbar-page").textContent()).toBe("October review");
    const open = page.getByRole("button", { name: "Pages" });
    await open.click();
    const sheet = page.getByRole("dialog", { name: "Pages" });
    expect(await sheet.isVisible()).toBe(true);
    expect(await open.getAttribute("aria-expanded")).toBe("true");
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("October review");
    expect((await sheet.boundingBox())?.width).toBe(390);
    await page.keyboard.press("Escape");
    await expect.poll(() => open.getAttribute("aria-expanded")).toBe("false");
    expect(await sheet.isVisible()).toBe(false);
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("Pages");
    await open.click();
    await page.getByRole("button", { name: "Close" }).click();
    expect(await sheet.isVisible()).toBe(false);
    await page.close();
  });

  it("finds a page from Ctrl+K or Cmd+K by title or group, and opens it with Enter", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(`${url("trends")}?theme=dark`);
    const finder = page.getByRole("dialog", { name: "Find a page" });
    const input = finder.getByRole("combobox", { name: "Find a page" });
    const options = finder.getByRole("option");
    expect(await finder.isVisible()).toBe(false);
    await page.keyboard.press("Control+k");
    expect(await finder.isVisible()).toBe(true);
    expect(await input.evaluate((e) => e === document.activeElement)).toBe(true);
    expect(await options.allTextContents()).toEqual([
      "Global sales",
      "Sales trendsFinance",
      "October reviewFinance",
    ]);
    const selected = finder.locator("[aria-selected=true]");
    expect(await selected.textContent()).toBe("Sales trendsFinance");
    expect(await selected.getAttribute("aria-current")).toBe("page");
    expect(await input.getAttribute("aria-activedescendant")).toBe(
      await selected.getAttribute("id"),
    );
    await page.keyboard.press("Meta+k");
    expect(await finder.isVisible()).toBe(false);
    await page.keyboard.press("Meta+k");
    expect(await input.inputValue()).toBe("");
    await input.fill("octrev");
    expect(await options.allTextContents()).toEqual(["October reviewFinance"]);
    expect(await options.first().getAttribute("href")).toBe("../2026-10/index.html?theme=dark");
    await input.fill("fin");
    expect(await options.allTextContents()).toEqual([
      "Sales trendsFinance",
      "October reviewFinance",
    ]);
    expect(await options.first().locator("mark").allTextContents()).toEqual(["Fin"]);
    await input.fill("zzz");
    expect(await options.count()).toBe(0);
    expect(await finder.getByText("No matching pages").isVisible()).toBe(true);
    await input.fill("sal");
    expect(await options.allTextContents()).toEqual(["Sales trendsFinance", "Global sales"]);
    await page.keyboard.press("ArrowUp");
    expect(await selected.textContent()).toBe("Global sales");
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/sales\/index\.html\?theme=dark$/);
    await page.close();
  });

  it("opens from the sidebar button, returns focus on Escape, and leaves Ctrl+K to a focused field", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(url("sales"));
    const button = page.locator("nav.hm-nav").getByRole("button", { name: "Find a page" });
    expect(await button.locator("kbd").textContent()).toBe(
      process.platform === "darwin" ? "\u2318K" : "Ctrl K",
    );
    const finder = page.getByRole("dialog", { name: "Find a page" });
    await button.click();
    expect(await finder.isVisible()).toBe(true);
    await page.keyboard.press("Escape");
    expect(await finder.isVisible()).toBe(false);
    expect(await button.evaluate((e) => e === document.activeElement)).toBe(true);
    await page.evaluate(() => {
      const field = document.createElement("input");
      document.body.prepend(field);
      field.focus();
    });
    await page.keyboard.press("Control+k");
    expect(await finder.isVisible()).toBe(false);
    await page.emulateMedia({ media: "print" });
    expect(await button.isVisible()).toBe(false);
    await page.close();
  });

  it("opens from the bar's search button on a phone and follows a tapped page", async () => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();
    await page.goto(url("sales"));
    const button = page.getByRole("button", { name: "Find a page" });
    expect(await button.count()).toBe(1);
    expect((await button.boundingBox())?.height).toBe(44);
    await button.tap();
    const finder = page.getByRole("dialog", { name: "Find a page" });
    expect((await finder.boundingBox())?.width).toBe(374);
    await finder.getByRole("combobox").fill("oct");
    await finder.getByRole("option", { name: /October review/ }).tap();
    await page.waitForURL(/\/2026-10\/index\.html$/);
    expect(await page.locator(".hm-navbar-page").textContent()).toBe("October review");
    await context.close();
  });

  it("hides every part of the navigation in print and keeps the header brand", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(url("2026-10"));
    expect(
      await page
        .locator("nav.hm-nav")
        .getByRole("link", { name: "Global sales", exact: true })
        .getAttribute("href"),
    ).toBe("../sales/index.html");
    await page.emulateMedia({ media: "print" });
    for (const part of [".hm-nav", ".hm-navbar", ".hm-skip"]) {
      expect(await page.locator(part).isVisible()).toBe(false);
    }
    expect(await page.locator(".hm-page > .hm-header .hm-brand").isVisible()).toBe(true);
    await page.close();
  });
});
