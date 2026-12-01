/// <reference lib="dom" />
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Browser, chromium, type Frame, type Page, webkit } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { renderSite } from "../../src/page.js";

const tall = (component: string, variant = "plain") => ({
  component,
  variant,
  title: `${component} ${variant}`,
  html: `<div style="height: 1600px">${component} ${variant}</div>`,
});
let browser: Browser;
let dir: string;
let server: Server;
let origin: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "hatchmark-preview-shell-"));
  const entries = [
    tall("alpha"),
    tall("pie"),
    tall("pie", "donut"),
    { component: "pie", variant: "empty", title: "pie empty", html: "<p>No data</p>" },
    tall("omega"),
    ...Array.from({ length: 40 }, (_, i) => ({
      component: "sized",
      variant: `v${i}`,
      title: `sized ${i}`,
      html: '<svg viewBox="0 0 100 50" width="100%"></svg>',
    })),
    {
      component: "tiered",
      variant: "plain",
      title: "tiered plain",
      html: '<style>.hm-page{width:358px;max-width:calc(100% - 32px);margin:0 auto}</style><div class="hm-root"><div class="hm-page">Block</div></div>',
    },
  ];
  const site = renderSite({
    entries,
    head: "",
    build: { pr: 12, sha: "1a5224b64c0ffee0000000000000000000000000" },
  });
  for (const [file, html] of site) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), html);
  }
  server = createServer(async (req, res) => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    try {
      const body = await readFile(
        path.join(dir, pathname.endsWith("/") ? `${pathname}index.html` : pathname),
      );
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  await new Promise((resolve) => server?.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

function hash(page: Page): Record<string, string> {
  const raw = new URL(page.url()).hash;
  const cut = raw.indexOf("?");
  return {
    route: raw.slice(2, cut < 0 ? undefined : cut),
    ...Object.fromEntries(new URLSearchParams(cut < 0 ? "" : raw.slice(cut + 1))),
  };
}
const gallery = (page: Page) => page.frameLocator("#frame");
const shown = (page: Page) =>
  page.locator("#frame").evaluate((frame: HTMLIFrameElement) => {
    const at = frame.contentWindow?.location;
    return at ? at.pathname + at.search + at.hash : "";
  });

async function top(page: Page, id: string): Promise<number> {
  const frame = page.frame({ url: /\/components\// }) as Frame;
  return frame.evaluate((target) => {
    const el = document.getElementById(target);
    return el ? Math.round(el.getBoundingClientRect().top) : Number.NaN;
  }, id);
}

function countNavigations(page: Page): () => number {
  let count = 0;
  page.on("request", (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) count++;
  });
  return () => count;
}

describe("preview shell links", () => {
  it("opens an entry from its link and keeps it when the toolbar changes", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(`${origin}/#/pie/donut?theme=dark&width=mobile`);
    await expect.poll(() => shown(page)).toBe("/components/pie/#pie--donut");
    await expect.poll(() => top(page, "pie--donut")).toBe(16);
    expect(await page.locator("body").getAttribute("data-width")).toBe("mobile");
    expect(await gallery(page).locator("html").getAttribute("data-theme")).toBe("dark");
    expect(await gallery(page).locator(".entry[data-current]").getAttribute("id")).toBe(
      "pie--donut",
    );
    expect(await page.locator("#crumb").textContent()).toBe("pie › pie donut");
    expect(await page.getByRole("link", { name: "pie donut" }).getAttribute("aria-current")).toBe(
      "page",
    );

    await page.getByRole("button", { name: "Dark theme" }).click();
    await page.getByRole("button", { name: "Desktop" }).click();
    expect(hash(page)).toEqual({ route: "pie/donut", theme: "light", width: "desktop" });
    expect(await gallery(page).locator("html").getAttribute("data-theme")).toBe("light");
    expect(await top(page, "pie--donut")).toBe(16);

    await page.getByRole("link", { name: "pie plain" }).click();
    await expect.poll(() => shown(page)).toBe("/components/pie/#pie--plain");
    await expect.poll(() => top(page, "pie--plain")).toBe(16);

    await page.getByRole("link", { name: "omega", exact: true }).click();
    await expect.poll(() => shown(page)).toBe("/components/omega/");
    expect(hash(page)).toEqual({ route: "omega", theme: "light", width: "desktop" });
    expect(await gallery(page).locator("html").getAttribute("data-theme")).toBe("light");
    await page.close();
  });

  for (const scrollbars of ["overlay", "classic"] as const) {
    it(`gives a block the full 390 CSS px in the phone frame and keeps the desktop tile with ${scrollbars} scrollbars`, async () => {
      const own =
        scrollbars === "classic"
          ? await chromium.launch({
              ignoreDefaultArgs: ["--hide-scrollbars"],
              args: ["--disable-features=OverlayScrollbar"],
            })
          : undefined;
      const page = await (own ?? browser).newPage({ viewport: { width: 1280, height: 800 } });
      const widths = () =>
        gallery(page)
          .locator("#pie--donut .tile")
          .evaluate((tile) => ({
            viewport: document.documentElement.clientWidth,
            content: (tile.firstElementChild as HTMLElement).getBoundingClientRect().width,
            padding: getComputedStyle(tile).paddingLeft,
          }));
      await page.goto(`${origin}/#/pie/donut?theme=light&width=mobile`);
      await expect.poll(() => shown(page)).toBe("/components/pie/#pie--donut");
      expect(await widths()).toEqual({ viewport: 390, content: 390, padding: "0px" });

      await page.getByRole("button", { name: "Desktop" }).click();
      const desktop = await widths();
      expect(desktop.padding).toBe("16px");
      expect(desktop.content).toBe(Math.min(desktop.viewport, 1120) - 2 * 16 - 2 * 17);
      await page.close();
      await own?.close();
    });
  }

  it("keeps the desktop gutters when a phone-width link opens on a narrow screen, and the link", async () => {
    const page = await browser.newPage({ viewport: { width: 500, height: 800 } });
    await page.goto(`${origin}/#/pie/donut?theme=light&width=mobile`);
    await expect.poll(() => shown(page)).toBe("/components/pie/#pie--donut");
    const tile = gallery(page).locator("#pie--donut .tile");
    await expect
      .poll(() =>
        tile.evaluate((el) => [el.getBoundingClientRect().left, getComputedStyle(el).paddingLeft]),
      )
      .toEqual([16, "16px"]);
    expect(hash(page).width).toBe("mobile");
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect
      .poll(() => tile.evaluate((el) => [el.getBoundingClientRect().left, window.innerWidth]))
      .toEqual([0, 390]);
    await page.close();
  });

  for (const engine of ["chromium", "webkit"] as const) {
    it(`opens a phone-width deep link with its entry at the top in ${engine}`, async () => {
      const instance = engine === "chromium" ? browser : await webkit.launch();
      const page = await instance.newPage({ viewport: { width: 1280, height: 690 } });
      await page.goto(`${origin}/#/sized/v30?theme=light&width=mobile`);
      await expect.poll(() => shown(page)).toBe("/components/sized/#sized--v30");
      await expect.poll(() => top(page, "sized--v30")).toBe(16);
      await page.close();
      if (instance !== browser) await instance.close();
    });
  }

  it("keeps the phone frame at 390 CSS px and the desktop tile just above the drawer width", async () => {
    for (const outer of [641, 647, 800]) {
      const page = await browser.newPage({ viewport: { width: outer, height: 800 } });
      for (const [width, viewport, padding] of [
        ["mobile", 390, "0px"],
        ["desktop", outer - 256, "16px"],
      ] as const) {
        await page.goto(`${origin}/#/pie/donut?theme=light&width=${width}`);
        await expect.poll(() => shown(page)).toBe("/components/pie/#pie--donut");
        const tile = gallery(page).locator("#pie--donut .tile");
        await expect
          .poll(() => tile.evaluate((el) => [window.innerWidth, getComputedStyle(el).paddingLeft]))
          .toEqual([viewport, padding]);
      }
      await page.close();
    }
  });

  it("copies links that reopen the entry in the same theme and width", async () => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      permissions: ["clipboard-read", "clipboard-write"],
    });
    const page = await context.newPage();
    await page.goto(`${origin}/#/pie?theme=dark&width=mobile`);
    await expect.poll(() => shown(page)).toBe("/components/pie/");
    await gallery(page).locator("#pie--plain").hover();
    await gallery(page).getByRole("button", { name: "Copy link to pie plain" }).click();
    const copied = `${origin}/#/pie/plain?theme=dark&width=mobile`;
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(copied);
    expect(page.url()).toBe(copied);

    await page.getByRole("button", { name: "Dark theme" }).click();
    await page.getByRole("button", { name: "Copy link", exact: true }).click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(`${origin}/#/pie/plain?theme=light&width=mobile`);
    const reopened = await context.newPage();
    await reopened.goto(await page.evaluate(() => navigator.clipboard.readText()));
    await expect.poll(() => shown(reopened)).toBe("/components/pie/#pie--plain");
    expect(await reopened.locator("html").getAttribute("data-theme")).toBe("light");
    await context.close();
  });

  it("follows the entry the reader scrolls to", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(`${origin}/#/pie/plain?theme=light`);
    await expect.poll(() => top(page, "pie--plain")).toBe(16);
    expect(await gallery(page).locator(".entry[data-current]").getAttribute("id")).toBe(
      "pie--plain",
    );
    await page.mouse.move(800, 400);
    await page.mouse.wheel(0, 1900);
    await expect.poll(() => hash(page).route).toBe("pie/donut");
    expect(await page.locator("#crumb").textContent()).toBe("pie › pie donut");
    expect(await gallery(page).locator(".entry[data-current]").count()).toBe(0);
    await page.getByRole("button", { name: "Dark theme" }).click();
    expect(hash(page).route).toBe("pie/donut");
    expect(await top(page, "pie--donut")).toBeLessThan(80);

    await page.mouse.move(800, 400);
    await page.mouse.wheel(0, 5000);
    await expect.poll(() => hash(page).route).toBe("pie/empty");
    expect(await page.getByRole("link", { name: "pie empty" }).getAttribute("aria-current")).toBe(
      "page",
    );
    await page.close();
  });

  it("narrows the navigation to matching entries and opens the first on Enter", async () => {
    const page = await browser.newPage();
    await page.goto(`${origin}/#/?theme=light`);
    await page.keyboard.press("/");
    await page.keyboard.type("donut");
    expect(await page.locator("nav li:visible a").allTextContents()).toEqual(["pie donut"]);
    await page.keyboard.press("Enter");
    await expect.poll(() => hash(page).route).toBe("pie/donut");
    await page.locator("#search").fill("nothing like this");
    expect(await page.locator("#none").isVisible()).toBe(true);
    await page.locator("#search").press("Escape");
    await expect
      .poll(() => page.locator("nav li:visible a").allTextContents())
      .toEqual([
        "All components",
        "pie plain",
        "pie donut",
        "pie empty",
        "Example dashboard",
        "Date range picker",
        "Picker variants",
        "Segment filter",
        "Select filter",
        "Numbers in titles",
        "Pick a category",
        "Category map: US states",
        "Category map: Europe",
        "Category map: Other",
        "Linked pages",
        "Navigation",
        "Embedded charts",
        "KPI rail",
        "Headline card",
        "Group variants",
        "Store funnel",
        "Pipeline funnel",
        "Heatmap by hour",
        "Category heatmap",
        "Membership quilt",
        "Stale data banner",
        "Failed refresh banner",
        "Newer data banner",
      ]);
    await page.close();
  });

  it("switches the example dashboard's locale and shows the locale only there", async () => {
    const page = await browser.newPage();
    await page.goto(`${origin}/#/dashboard?locale=de-DE`);
    await expect.poll(() => shown(page)).toBe("/dashboard-de-DE/sales/");
    await page.getByLabel("Dashboard locale").selectOption("ja-JP");
    await expect.poll(() => shown(page)).toBe("/dashboard-ja-JP/sales/");
    await page.getByRole("link", { name: "Date range picker" }).click();
    await expect.poll(() => shown(page)).toBe("/dashboard-ja-JP/explorer/");
    await page.getByRole("link", { name: "Picker variants" }).click();
    await expect.poll(() => shown(page)).toBe("/periods/");
    expect(await page.getByLabel("Dashboard locale").isVisible()).toBe(false);
    await page.getByRole("link", { name: "Example dashboard" }).click();
    await expect.poll(() => shown(page)).toBe("/dashboard-ja-JP/sales/");
    await page.getByLabel("Dashboard locale").selectOption("en-US");
    await expect.poll(() => shown(page)).toBe("/dashboard/sales/");
    expect(hash(page)).not.toHaveProperty("locale");
    await page.close();
  });

  it("goes back to the previous page and its locale in one step", async () => {
    const page = await browser.newPage();
    await page.goto(`${origin}/#/dashboard?locale=de-DE`);
    await expect.poll(() => shown(page)).toBe("/dashboard-de-DE/sales/");
    await page.getByRole("link", { name: "Date range picker" }).click();
    await expect.poll(() => shown(page)).toBe("/dashboard-de-DE/explorer/");
    await page.getByLabel("Dashboard locale").selectOption("ja-JP");
    await expect.poll(() => shown(page)).toBe("/dashboard-ja-JP/explorer/");
    await page.evaluate(() => history.back());
    await expect.poll(() => shown(page)).toBe("/dashboard-de-DE/sales/");
    expect(hash(page)).toMatchObject({ route: "dashboard", locale: "de-DE" });
    expect(await page.getByLabel("Dashboard locale").inputValue()).toBe("de-DE");
    expect(
      await page.getByRole("link", { name: "Example dashboard" }).getAttribute("aria-current"),
    ).toBe("page");
    await page.close();
  });

  it("reads every hash change and drops routes and locales it did not build", async () => {
    const page = await browser.newPage();
    await page.goto(`${origin}/#/dashboard?locale=de-DE`);
    await expect.poll(() => shown(page)).toBe("/dashboard-de-DE/sales/");
    await page.evaluate(() => {
      location.hash = "#/dashboard";
    });
    await expect.poll(() => shown(page)).toBe("/dashboard/sales/");
    expect(hash(page)).not.toHaveProperty("locale");

    await page.goto(`${origin}/#/dashboard?locale=fr-FR`);
    await expect.poll(() => "locale" in hash(page)).toBe(false);
    expect(await shown(page)).toBe("/dashboard/sales/");

    await page.goto(`${origin}/#/pie/nothing?theme=light`);
    await expect.poll(() => hash(page)).toEqual({ route: "", theme: "light", width: "desktop" });
    expect(await shown(page)).toBe("/components/");
    expect(await page.locator("#crumb").textContent()).toBe("All components");
    await page.close();
  });

  it("puts the navigation in a drawer on a phone", async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(`${origin}/#/alpha?theme=light`);
    expect(await page.locator("nav").isVisible()).toBe(false);
    expect(await page.getByRole("group", { name: "Width" }).isVisible()).toBe(false);
    await page.getByRole("button", { name: "Menu" }).click();
    expect(await page.locator("nav").isVisible()).toBe(true);
    await page.getByRole("link", { name: "omega", exact: true }).click();
    await expect.poll(() => shown(page)).toBe("/components/omega/");
    expect(await page.locator("nav").isVisible()).toBe(false);

    await page.getByRole("button", { name: "Menu" }).click();
    await page.getByRole("link", { name: "omega", exact: true }).focus();
    await page.keyboard.press("Enter");
    expect(await page.locator("nav").isVisible()).toBe(false);
    expect(await page.getByRole("button", { name: "Menu" }).getAttribute("aria-expanded")).toBe(
      "false",
    );
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("menu");
    await page.close();
  });
});

describe("gallery pages opened on their own", () => {
  it("sends a component page to the shell at the same entry", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const navigations = countNavigations(page);
    await page.goto(`${origin}/components/pie/#pie--donut`);
    await page.waitForURL((url) => url.pathname === "/" && url.hash.startsWith("#/"));
    await expect.poll(() => hash(page).route).toBe("pie/donut");
    await expect.poll(() => shown(page)).toBe("/components/pie/#pie--donut");
    await page.waitForTimeout(500);
    expect(navigations()).toBe(2);
    expect(new URL(page.url()).pathname).toBe("/");
    await page.close();
  });

  it("carries the gallery's query string through the redirect into the frame", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(`${origin}/components/pie/?scroll=thin`);
    await page.waitForURL((url) => url.search === "?scroll=thin" && url.hash.startsWith("#/"));
    await expect.poll(() => hash(page).route).toBe("pie");
    await expect.poll(() => shown(page)).toBe("/components/pie/?scroll=thin");
    await page.getByRole("button", { name: "Dark theme" }).click();
    expect(new URL(page.url()).search).toBe("?scroll=thin");
    expect(await shown(page)).toBe("/components/pie/?scroll=thin");
    await page.getByRole("link", { name: "Example dashboard" }).click();
    await expect.poll(() => shown(page)).toBe("/dashboard/sales/?scroll=thin");
    await page.close();
  });

  it("sends an embed link opened on its own to the shell at what it embeds", async () => {
    const page = await browser.newPage();
    await page.goto(`${origin}/components/pie/?embed&theme=dark&scroll=thin`);
    await page.waitForURL((url) => url.search === "?scroll=thin" && url.hash.startsWith("#/"));
    await expect.poll(() => hash(page).route).toBe("pie");
    await expect.poll(() => shown(page)).toBe("/components/pie/?scroll=thin");
    await page.goto(`${origin}/components/pie/?embed=donut&theme=dark`);
    await expect.poll(() => hash(page).route).toBe("pie/donut");
    await expect.poll(() => shown(page)).toBe("/components/pie/#pie--donut");
    await page.close();
  });

  it("routes the index's links through the shell, keeping the query string and history", async () => {
    const page = await browser.newPage();
    await page.goto(`${origin}/?scroll=thin#/?theme=light`);
    await expect.poll(() => shown(page)).toBe("/components/?scroll=thin");
    await gallery(page).getByRole("link", { name: "pie donut" }).click();
    await expect.poll(() => shown(page)).toBe("/components/pie/?scroll=thin#pie--donut");
    expect(hash(page)).toEqual({ route: "pie/donut", theme: "light", width: "desktop" });
    await page.getByRole("link", { name: "pie plain" }).click();
    await expect.poll(() => shown(page)).toBe("/components/pie/?scroll=thin#pie--plain");
    await page.evaluate(() => history.back());
    await expect.poll(() => hash(page).route).toBe("pie/donut");
    await expect.poll(() => shown(page)).toBe("/components/pie/?scroll=thin#pie--donut");
    await page.close();
  });

  for (const engine of ["chromium", "webkit"] as const) {
    it(`opens index links in a new tab at the current shell address in ${engine}`, async () => {
      const instance = engine === "chromium" ? browser : await webkit.launch();
      const context = await instance.newContext();
      const page = await context.newPage();
      await page.goto(`${origin}/?scroll=thin#/?theme=dark&width=mobile`);
      await expect.poll(() => shown(page)).toBe("/components/?scroll=thin");
      const link = gallery(page).getByRole("link", { name: "pie donut" });
      const opened = async (open: () => Promise<void>) => {
        const next = context.waitForEvent("page");
        await open();
        const tab = await next;
        if (tab.url() === "about:blank") await tab.waitForURL(/#/);
        const url = tab.url();
        await tab.close();
        return url;
      };

      const contextMenuKey = engine === "chromium" && process.platform === "darwin";
      const modifiers = contextMenuKey
        ? (["Meta", "Shift"] as const)
        : (["Meta", "Control", "Shift"] as const);
      for (const modifier of modifiers) {
        expect(await opened(() => link.click({ modifiers: [modifier] })), modifier).toBe(
          `${origin}/?scroll=thin#/pie/donut?theme=dark&width=mobile`,
        );
      }
      expect(await shown(page)).toBe("/components/?scroll=thin");
      expect(hash(page).route).toBe("");

      await page.getByRole("button", { name: "Dark theme" }).click();
      await page.getByRole("button", { name: "Desktop" }).click();
      expect(await opened(() => link.click({ button: "middle" }))).toBe(
        `${origin}/?scroll=thin#/pie/donut?theme=light&width=desktop`,
      );
      expect(context.pages()).toHaveLength(1);

      await link.click({ modifiers: ["Alt"] });
      await expect.poll(() => shown(page)).toBe("/components/pie/?scroll=thin#pie--donut");
      expect(hash(page).route).toBe("pie/donut");
      expect(context.pages()).toHaveLength(1);
      await context.close();
      if (instance !== browser) await instance.close();
    });
  }

  it("keeps the theme an embed link asks for when it is opened on its own", async () => {
    const page = await browser.newPage({ colorScheme: "light" });
    await page.goto(`${origin}/components/pie/?embed=donut&theme=dark&scroll=thin`);
    await expect.poll(() => hash(page).route).toBe("pie/donut");
    expect(hash(page).theme).toBe("dark");
    expect(new URL(page.url()).search).toBe("?scroll=thin");
    expect(await page.locator("html").getAttribute("data-theme")).toBe("dark");
    await page.close();
  });

  it("opens an entry from the index of all components", async () => {
    const page = await browser.newPage();
    await page.goto(`${origin}/#/?theme=light`);
    await expect.poll(() => shown(page)).toBe("/components/");
    await gallery(page).getByRole("link", { name: "pie donut" }).click();
    await expect.poll(() => shown(page)).toBe("/components/pie/#pie--donut");
    await expect.poll(() => hash(page).route).toBe("pie/donut");
    await page.close();
  });

  it("sends the bare gallery to the shell at all components", async () => {
    const page = await browser.newPage();
    const navigations = countNavigations(page);
    await page.goto(`${origin}/components/`);
    await page.waitForURL((url) => url.pathname === "/" && url.hash.startsWith("#/"));
    expect(hash(page).route).toBe("");
    expect(await shown(page)).toBe("/components/");
    await page.waitForTimeout(500);
    expect(navigations()).toBe(2);
    await page.close();
  });
});

describe("embedded gallery", () => {
  async function embedded(query: string) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.setContent(
      `<iframe src="${origin}/components/pie/?${query}&theme=dark" style="width: 800px; height: 600px"></iframe>`,
    );
    await expect.poll(() => page.frame({ url: /\/components\// }) !== null).toBe(true);
    const frame = page.frame({ url: /\/components\// }) as Frame;
    await frame.waitForLoadState();
    const state = await frame.evaluate(() => {
      const visible = (el: Element) => el.checkVisibility();
      return {
        theme: document.documentElement.dataset.theme,
        shown: [...document.querySelectorAll("main > *")].filter(visible).map((el) => el.id),
        figures: [...document.querySelectorAll(".entry")].filter(visible).map((el) => el.id),
        heading: getComputedStyle(document.querySelector("#pie > h2") as Element).display,
        copy: [...document.querySelectorAll(".copy")].filter(visible).length,
      };
    });
    await page.close();
    return state;
  }

  it("shows only the embedded component, in the theme the embedding page asks for", async () => {
    expect(await embedded("embed")).toEqual({
      theme: "dark",
      shown: ["pie"],
      figures: ["pie--plain", "pie--donut", "pie--empty"],
      heading: "none",
      copy: 0,
    });
  });

  it("fills the embed's width with the block instead of a fixed layout width", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.setContent(
      `<iframe src="${origin}/components/tiered/?embed&theme=light" style="width: 560px; height: 600px; border: 0"></iframe>`,
    );
    await expect.poll(() => page.frame({ url: /\/components\// }) !== null).toBe(true);
    const frame = page.frame({ url: /\/components\// }) as Frame;
    await frame.waitForLoadState();
    const widths = await frame.evaluate(() => ({
      tile: (document.querySelector(".tile") as Element).getBoundingClientRect().width,
      page: (document.querySelector(".hm-page") as Element).getBoundingClientRect().width,
    }));
    await page.close();
    expect(widths.tile).toBeGreaterThan(500);
    expect(widths.page).toBeCloseTo(widths.tile, 0);
  });

  it("shows a single entry when the embed names one", async () => {
    expect(await embedded("embed=donut")).toEqual({
      theme: "dark",
      shown: ["pie"],
      figures: ["pie--donut"],
      heading: "none",
      copy: 0,
    });
  });
});
