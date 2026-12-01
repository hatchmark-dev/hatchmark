/// <reference lib="dom" />
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { type Browser, chromium, type Page, webkit } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildProject, EXAMPLE, removeProjects, writeExample } from "../node/fixture.js";
import { fromYaml } from "../yaml.js";

let browser: Browser;
let root: string;
let automatic: string;
let single: string;
let many: string;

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
  const names = Array.from({ length: 24 }, (_, i) => `p${String(i + 1).padStart(2, "0")}`);
  const labels: Record<string, string> = { p01: "Café", p02: "가게", p03: "고객" };
  many = await writeExample(
    { nav: names.map((page) => (labels[page] ? { page, label: labels[page] } : page)) },
    Object.fromEntries(
      names.map((name) => [
        name,
        { title: `Page ${name.slice(1)}`, blocks: [{ type: "kpi", metric: "revenue" }] },
      ]),
    ),
  );
  const built = await buildProject(many);
  expect(built.code, JSON.stringify(built.report)).toBe(0);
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
    const menu = page.getByRole("button", { name: "Pages" });
    expect(await menu.isVisible()).toBe(false);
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
    expect(await menu.isVisible()).toBe(true);
    expect((await sidebar.boundingBox())?.height).toBe(56);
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
    await page.keyboard.press("Shift+Tab");
    expect(await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))).toBe(
      "Find a page",
    );
    await page.keyboard.press("Shift+Tab");
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("October review");
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))).toBe(
      "Find a page",
    );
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

  it.each([768, 390])("keeps the menu in place while it closes at %i px", async (width) => {
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    await page.goto(url("p01", many));
    const [fades, rule] = await page.evaluate(
      () =>
        new Promise<[number[], string]>((done) => {
          document.querySelector<HTMLButtonElement>("[data-hm-sheet-open]")?.click();
          const svgs = [...document.querySelectorAll(".hm-sheet-head svg")];
          const counts = svgs.map((svg) => svg.getAnimations().length);
          requestAnimationFrame(() =>
            done([counts, document.elementFromPoint(innerWidth / 2, 55)?.className ?? ""]),
          );
        }),
    );
    expect(fades).toEqual([0, 1]);
    expect(rule).toBe("hm-sheet-head");
    const list = page.locator(".hm-sheet-list");
    await list.evaluate((l) => Promise.all(l.getAnimations().map((a) => a.finished)));
    const opened = await list.evaluate((l) => l.getBoundingClientRect().toJSON());
    const closing = await page.evaluate(
      () =>
        new Promise<DOMRect>((done) => {
          document.querySelector<HTMLButtonElement>("[data-hm-sheet-close]")?.click();
          requestAnimationFrame(() =>
            done(
              document.querySelector(".hm-sheet-list")?.getBoundingClientRect().toJSON() as DOMRect,
            ),
          );
        }),
    );
    expect([closing.x, closing.width]).toEqual([opened.x, opened.width]);
    expect(closing.y).toBeGreaterThanOrEqual(opened.y - 8);
    expect(closing.y).toBeLessThanOrEqual(opened.y);
    await expect.poll(() => page.locator(".hm-sheet").isVisible()).toBe(false);
    await page.getByRole("button", { name: "Pages" }).click();
    const swapped = await page.evaluate(
      () =>
        new Promise<string>((done) => {
          document.querySelector<HTMLButtonElement>(".hm-sheet-head [data-hm-find]")?.click();
          requestAnimationFrame(() =>
            done(getComputedStyle(document.querySelector(".hm-sheet") as Element).display),
          );
        }),
    );
    expect(swapped).toBe("none");
    await page.close();
  });

  it("never changes the page width when the menu or the finder opens and closes", async () => {
    const engines = [
      ["chromium", browser],
      [
        "chromium with classic scrollbars",
        await chromium.launch({ ignoreDefaultArgs: ["--hide-scrollbars"] }),
      ],
      ["webkit", await webkit.launch()],
    ] as const;
    for (const [engine, other] of engines) {
      for (const width of [360, 390, 768, 1280]) {
        for (const [name, project, height, long] of [
          ["p01", many, 3000, false],
          ["trends", root, 400, true],
        ] as const) {
          const page = await other.newPage({
            viewport: { width, height },
            reducedMotion: "reduce",
          });
          await page.goto(url(name, project));
          const where = `${engine} ${width}px ${long ? "long" : "short"}`;
          expect(
            await page.evaluate(() => [
              document.documentElement.scrollHeight > innerHeight,
              innerWidth > document.documentElement.clientWidth,
            ]),
            where,
          ).toEqual([long, long && engine === "chromium with classic scrollbars"]);
          const box = () =>
            page.locator(".hm-page").evaluate((p) => p.getBoundingClientRect().toJSON());
          const closed = await box();
          if (width < 1256) {
            await page.getByRole("button", { name: "Pages" }).click();
            expect(await box(), `${where} menu open`).toEqual(closed);
            await page.keyboard.press("Escape");
            expect(await box(), `${where} menu closed`).toEqual(closed);
            await page.getByRole("button", { name: "Pages" }).click();
            await page
              .getByRole("dialog", { name: "Pages" })
              .getByRole("button", { name: "Find a page" })
              .click();
            expect(await box(), `${where} finder from the menu`).toEqual(closed);
            await page.keyboard.press("Escape");
            expect(await box(), `${where} finder from the menu closed`).toEqual(closed);
            expect(
              await page.evaluate(() => document.activeElement?.getAttribute("aria-label")),
              where,
            ).toBe("Find a page");
          }
          await page.keyboard.press("Control+k");
          expect(await page.locator(".hm-find-dialog").isVisible()).toBe(true);
          expect(await box(), `${where} finder open`).toEqual(closed);
          await page.keyboard.press("Escape");
          expect(await box(), `${where} finder closed`).toEqual(closed);
          await page.close();
        }
      }
      if (other !== browser) await other.close();
    }
  });

  it("puts only reports under a heading without nav", async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(url("sales", automatic));
    await page.getByRole("button", { name: "Pages" }).click();
    const sheet = page.locator("dialog.hm-sheet");
    expect(await sheet.locator(".hm-nav-group").allTextContents()).toEqual(["Reports"]);
    await sheet.evaluate((d) =>
      Promise.all(d.getAnimations({ subtree: true }).map((a) => a.finished)),
    );
    expect((await sheet.locator("a[aria-current=page]").boundingBox())?.height).toBe(44);
    await page.close();
  });

  it("keeps a top bar with the menu on a phone and drops the page list from the top", async () => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    await page.goto(url("2026-10"));
    const bar = page.locator("nav.hm-nav");
    expect(await bar.boundingBox()).toEqual({ x: 0, y: 0, width: 390, height: 56 });
    expect(await page.evaluate(() => getComputedStyle(document.body).paddingBottom)).toBe("0px");
    await page.goto(url("trends"));
    const heading = page.locator(".hm-page h1");
    while (
      ((await heading.boundingBox())?.y ?? 0) + ((await heading.boundingBox())?.height ?? 0) >
      50
    ) {
      await page.mouse.wheel(0, 8);
      await page.waitForTimeout(30);
    }
    await expect.poll(() => bar.getAttribute("data-hm-scrolled")).toBe("");
    await page.evaluate(() => scrollTo(0, 600));
    expect((await bar.boundingBox())?.y).toBe(0);
    await expect.poll(() => bar.getAttribute("data-hm-scrolled")).toBe("");
    expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
    expect(await bar.locator(".hm-nav-here").textContent()).toBe("Sales trends");
    expect(await bar.locator(".hm-nav-here").isVisible()).toBe(true);
    expect(await bar.locator(".hm-nav-here").getAttribute("aria-hidden")).toBe("true");
    await page.evaluate(() => scrollTo(0, 0));
    await expect.poll(() => bar.getAttribute("data-hm-scrolled")).toBeNull();
    expect(await bar.locator(".hm-nav-here").isVisible()).toBe(false);
    const edge = await heading.evaluate((h) => h.getBoundingClientRect().bottom - 56);
    for (const y of [edge + 15, edge, edge - 10, 0]) {
      await page.evaluate((y) => scrollTo(0, y), y);
      await page.evaluate(
        () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
      );
    }
    await expect.poll(() => bar.getAttribute("data-hm-scrolled")).toBeNull();
    await page.goto(url("2026-10"));
    const open = page.getByRole("button", { name: "Pages" });
    expect(await open.boundingBox()).toMatchObject({ width: 44, height: 44 });
    await open.tap();
    const sheet = page.getByRole("dialog", { name: "Pages" });
    expect(await sheet.isVisible()).toBe(true);
    expect(await open.getAttribute("aria-expanded")).toBe("true");
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("October review");
    const box = await sheet.boundingBox();
    expect([box?.x, box?.y, box?.width]).toEqual([0, 0, 390]);
    const close = page.getByRole("button", { name: "Close" });
    expect(await close.boundingBox()).toEqual(await open.boundingBox());
    expect(await sheet.locator(".hm-nav-group").allTextContents()).toEqual(["Finance"]);
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).overflow)).toBe(
      "hidden",
    );
    await page.keyboard.press("Escape");
    await expect.poll(() => open.getAttribute("aria-expanded")).toBe("false");
    expect(await sheet.isVisible()).toBe(false);
    expect(await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))).toBe(
      "Pages",
    );
    await open.tap();
    await close.tap();
    expect(await sheet.isVisible()).toBe(false);
    await open.tap();
    await page.mouse.click(195, 800);
    expect(await sheet.isVisible()).toBe(false);
    await page.setViewportSize({ width: 390, height: 300 });
    await open.tap();
    expect((await sheet.locator(".hm-sheet-head").boundingBox())?.height).toBe(56);
    const panel = await sheet.locator(".hm-sheet-list").boundingBox();
    expect((panel?.y ?? 0) + (panel?.height ?? 0)).toBeLessThanOrEqual(300 - 56);
    await page.setViewportSize({ width: 390, height: 844 });
    await sheet.getByRole("link", { name: "Sales trends" }).tap();
    await page.waitForURL(/\/trends\/index\.html$/);
    await page.goBack();
    await page.waitForURL(/\/2026-10\/index\.html$/);
    expect(await sheet.isVisible()).toBe(false);
    await context.close();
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
    expect(await finder.getByText('No pages match "zzz"').isVisible()).toBe(true);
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
    expect(await page.locator(".hm-find-dialog").count()).toBe(0);
    await button.click();
    expect(await finder.isVisible()).toBe(true);
    await page.keyboard.press("Escape");
    await expect.poll(() => finder.isVisible()).toBe(false);
    expect(await button.evaluate((e) => e === document.activeElement)).toBe(true);
    await page.evaluate(() => {
      const field = document.createElement("input");
      document.body.prepend(field);
      field.focus();
    });
    await page.keyboard.press("Control+k");
    expect(await finder.isVisible()).toBe(false);
    await button.click();
    const focused = await page.evaluate(async () => {
      const field = document.querySelector("input");
      const dialog = document.querySelector(".hm-find-dialog");
      const closed = new Promise((resolve) =>
        dialog?.addEventListener("close", resolve, { once: true }),
      );
      dialog?.querySelector<HTMLButtonElement>(".hm-find-close")?.click();
      field?.focus();
      await closed;
      return document.activeElement === field;
    });
    expect(focused).toBe(true);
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
    expect(await finder.locator(".hm-find-field").boundingBox()).toEqual({
      x: 0,
      y: 0,
      width: 390,
      height: 56,
    });
    const input = finder.getByRole("combobox");
    expect(await input.evaluate((e) => getComputedStyle(e).fontSize)).toBe("16px");
    expect(await finder.locator(".hm-find-field svg:visible").boundingBox()).toMatchObject({
      x: 16,
      width: 20,
    });
    await finder.getByRole("button", { name: "Cancel" }).tap();
    expect(await finder.isVisible()).toBe(false);
    expect(await button.evaluate((e) => e === document.activeElement)).toBe(true);
    const pages = page.getByRole("button", { name: "Pages" });
    const sheet = page.getByRole("dialog", { name: "Pages" });
    const focused = () => page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
    await pages.tap();
    await sheet.getByRole("button", { name: "Find a page" }).tap();
    await finder.getByRole("button", { name: "Cancel" }).tap();
    await expect.poll(focused).toBe("Find a page");
    await pages.tap();
    await expect.poll(() => sheet.isVisible()).toBe(true);
    await page.keyboard.press("Control+k");
    await finder.getByRole("button", { name: "Cancel" }).tap();
    await expect.poll(focused).toBe("Find a page");
    await pages.tap();
    await sheet.getByRole("button", { name: "Find a page" }).tap();
    await expect.poll(() => sheet.isVisible()).toBe(false);
    expect(await finder.isVisible()).toBe(true);
    expect(await input.evaluate((e) => e === document.activeElement)).toBe(true);
    await input.fill("sal");
    const weight = (e: Element) => getComputedStyle(e).fontWeight;
    expect(await finder.locator("[aria-current=page] .hm-find-label").evaluate(weight)).toBe("600");
    expect(await finder.locator("[aria-current=page]").evaluate(weight)).toBe("400");
    expect(
      await finder.locator("[role=option]:not([aria-current]) mark").first().evaluate(weight),
    ).toBe("400");
    await input.fill("oct");
    await finder.getByRole("option", { name: /October review/ }).tap();
    await page.waitForURL(/\/2026-10\/index\.html$/);
    expect(await page.locator("nav.hm-nav .hm-nav-here").textContent()).toBe("October review");
    await context.close();
  });

  it("keeps Tab inside the finder and returns focus to the button that opened it", async () => {
    for (const engine of [chromium, webkit]) {
      const other = engine === chromium ? browser : await engine.launch();
      const page = await other.newPage({ viewport: { width: 1440, height: 900 } });
      await page.goto(url("sales"));
      const button = page.locator("nav.hm-nav").getByRole("button", { name: "Find a page" });
      await button.click();
      const finder = page.getByRole("dialog", { name: "Find a page" });
      const focused = () =>
        page.evaluate(() => [
          document.activeElement?.getAttribute("aria-label"),
          document.hasFocus(),
        ]);
      for (const key of ["Tab", "Tab", "Shift+Tab", "Shift+Tab"]) await page.keyboard.press(key);
      expect(await focused()).toEqual(["Find a page", true]);
      await page.keyboard.press("Tab");
      expect(await focused()).toEqual(["Close", true]);
      await page.keyboard.press("Enter");
      expect(await finder.isVisible()).toBe(false);
      expect(await button.evaluate((e) => e === document.activeElement)).toBe(true);
      await page.close();
      if (other !== browser) await other.close();
    }
    const phone = await webkit.launch();
    const context = await phone.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();
    await page.goto(url("sales"));
    await page.locator("[data-hm-find]:visible").tap();
    await page.keyboard.press("Escape");
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute("aria-label")))
      .toBe("Find a page");
    await phone.close();
  });

  it("opens only for K, not for dead keys, composition or a field inside a shadow root", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(url("sales"));
    type Press = { key: string; code: string; isComposing?: boolean };
    const press = (init: Press, inShadow = false) =>
      page.evaluate(
        ({ init, inShadow }: { init: Press; inShadow: boolean }) => {
          let target: HTMLElement = document.body;
          if (inShadow) {
            const host = document.createElement("div");
            document.body.append(host);
            target = host
              .attachShadow({ mode: "open" })
              .appendChild(document.createElement("input"));
            target.focus();
          }
          const event = new KeyboardEvent("keydown", {
            ctrlKey: true,
            bubbles: true,
            cancelable: true,
            composed: true,
            ...init,
          });
          target.dispatchEvent(event);
          const dialog = document.querySelector<HTMLDialogElement>(".hm-find-dialog");
          const open = dialog?.open ?? false;
          dialog?.close();
          return [event.defaultPrevented, open];
        },
        { init, inShadow },
      );
    expect(await press({ key: "Dead", code: "KeyK" })).toEqual([false, false]);
    expect(await press({ key: "k", code: "KeyK", isComposing: true })).toEqual([false, false]);
    expect(await press({ key: "k", code: "KeyK" }, true)).toEqual([false, false]);
    expect(await press({ key: "t", code: "KeyK" })).toEqual([false, false]);
    expect(await press({ key: "k", code: "KeyV" })).toEqual([true, true]);
    expect(await press({ key: "ㅏ", code: "KeyK" })).toEqual([true, true]);
    await page.evaluate(() => {
      const editor = document.createElement("div");
      editor.contentEditable = "true";
      editor.innerHTML = '<svg tabindex="0" width="10" height="10"></svg>';
      document.body.prepend(editor);
      editor.querySelector("svg")?.focus();
    });
    await page.keyboard.press("Control+k");
    expect(
      await page.locator(".hm-find-dialog").evaluate((d) => (d as HTMLDialogElement).open),
    ).toBe(false);
    await page.close();
  });

  it("matches composed and decomposed accents and keeps Hangul syllables apart", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(url("p10", many));
    await page.keyboard.press("Control+k");
    const finder = page.getByRole("dialog", { name: "Find a page" });
    const input = finder.getByRole("combobox");
    const options = finder.getByRole("option");
    for (const [query, found] of [
      ["cafe\u0301", ["Café"]],
      ["café", ["Café"]],
      ["CAFE", ["Café"]],
      ["가", ["가게"]],
      ["고", ["고객"]],
    ] as const) {
      await input.fill(query);
      expect(await options.allTextContents()).toEqual(found);
    }
    expect(await options.first().locator("mark").allTextContents()).toEqual(["고"]);
    await page.close();
  });

  it("shows the current page when it opens far down the list, and stays on it with Enter", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const start = `${url("p24", many)}?theme=dark`;
    await page.goto(start);
    await page.keyboard.press("Control+k");
    const finder = page.getByRole("dialog", { name: "Find a page" });
    const selected = finder.locator("[aria-selected=true]");
    expect(await selected.textContent()).toBe("Page 24");
    const list = await finder.locator(".hm-find-list").boundingBox();
    const row = await selected.boundingBox();
    expect(row && list && row.y >= list.y && row.y + row.height <= list.y + list.height).toBe(true);
    expect(await selected.getAttribute("href")).toBe(start);
    await page.keyboard.press("Enter");
    expect(await finder.isVisible()).toBe(false);
    expect(page.url()).toBe(start);
    await page.close();
  });

  it.each([
    [390, 844],
    [844, 390],
  ])("fits the finder to the visible part of a %i × %i phone screen", async (width, height) => {
    const context = await browser.newContext({
      viewport: { width, height },
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();
    await page.goto(url("p01", many));
    await page.locator("[data-hm-find]:visible").tap();
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1.7 });
    await page.waitForTimeout(200);
    const gap = await page.evaluate(() => {
      const list = document.querySelector<HTMLElement>(".hm-find-list");
      if (!list || !visualViewport) return Number.NaN;
      list.scrollTop = list.scrollHeight;
      const last = list.lastElementChild?.getBoundingClientRect();
      return (
        visualViewport.offsetTop +
        visualViewport.height -
        (last?.bottom ?? Number.POSITIVE_INFINITY)
      );
    });
    expect(gap).toBeGreaterThanOrEqual(0);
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
    for (const part of [".hm-nav", ".hm-skip"]) {
      expect(await page.locator(part).isVisible()).toBe(false);
    }
    expect(await page.locator(".hm-page > .hm-header .hm-brand").isVisible()).toBe(true);
    await page.close();
  });
});
