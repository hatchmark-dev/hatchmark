/// <reference lib="dom" />
import { readFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { type Browser, chromium, type Page, webkit } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildProject, removeProjects, writeExample } from "../node/fixture.js";

const KPIS = [
  { type: "kpi", id: "revenue", metric: "revenue" },
  { type: "kpi", id: "orders", metric: "orders" },
];
const PERIOD = { asOf: "latest_data", range: "last_12_months", compare: "previous_period" };
const PRESETS = {
  type: "period",
  id: "period",
  options: ["last_30_days", "last_12_months"],
  default: "last_12_months",
  custom: false,
};
const REGION = { type: "select", id: "region", label: "Region", column: "region" };
const LINKS = {
  type: "text",
  id: "links",
  markdown:
    "Open [Orders](../orders/), [Regions](../regions/#top), [Countries](../countries/index.html), [EMEA orders](../orders/?region=EMEA), [all dashboards](../) or [the docs](https://example.com/docs/).",
};

const BASE = "/reports/q4/";
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".woff2": "font/woff2",
};

let browser: Browser;
let server: Server;
let origin: string;
let requests: { url: string; headers: IncomingHttpHeaders }[] = [];

beforeAll(async () => {
  const root = await writeExample(
    {},
    {
      orders: {
        title: "Orders",
        period: PERIOD,
        filters: [PRESETS, REGION],
        blocks: [LINKS, ...KPIS],
      },
      regions: {
        title: "Regions",
        period: PERIOD,
        filters: [REGION, PRESETS],
        blocks: [LINKS, ...KPIS],
      },
      countries: {
        title: "Countries",
        period: PERIOD,
        filters: [{ ...REGION, column: "country" }],
        blocks: [LINKS, ...KPIS],
      },
    },
  );
  expect((await buildProject(root)).code).toBe(0);
  const dist = path.join(root, "dist");
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    requests.push({ url: url.pathname + url.search, headers: req.headers });
    if (!url.pathname.startsWith(BASE)) {
      res.writeHead(404).end();
      return;
    }
    const rest = url.pathname.slice(BASE.length);
    const file = path.join(dist, rest.endsWith("/") || rest === "" ? `${rest}index.html` : rest);
    readFile(file).then(
      (body) => {
        res.writeHead(200, {
          "content-type": TYPES[path.extname(file)] ?? "application/octet-stream",
        });
        res.end(body);
      },
      () => res.writeHead(404).end(),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  await new Promise((resolve) => server?.close(resolve));
  await removeProjects();
});

beforeEach(() => {
  requests = [];
});

async function open(
  name: string,
  query = "",
  options: { reducedMotion?: "reduce" | "no-preference"; init?: string; width?: number } = {},
): Promise<{ page: Page; errors: string[] }> {
  const page = await browser.newPage({
    viewport: { width: options.width ?? 1280, height: 900 },
    reducedMotion: options.reducedMotion ?? "no-preference",
  });
  await page.addInitScript(
    `addEventListener("pagereveal", (e) => { window.hmTransition = e.viewTransition !== null; });${options.init ?? ""}`,
  );
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(`${origin}${BASE}${name}${query}`);
  await page.waitForFunction(() => "hatchmark" in window);
  return { page, errors };
}

const link = (page: Page, name: string) =>
  page.locator(".hm-root").getByRole("link", { name, exact: true });
const href = (page: Page, name: string) => link(page, name).getAttribute("href");
const NO_IDLE = "window.requestIdleCallback = undefined;";
const warmed = (page: Page) =>
  page.evaluate(
    (base) =>
      [...document.querySelectorAll('script[type="speculationrules"]')]
        .flatMap((s) => JSON.parse(s.textContent ?? "{}").prefetch ?? [])
        .flatMap((rule: { urls?: string[] }) => rule.urls ?? [])
        .map((url: string) => new URL(url).pathname.slice(base.length) + new URL(url).search)
        .sort(),
    BASE,
  );

declare global {
  interface Window {
    hmTransition?: boolean;
  }
}

describe("links between pages", () => {
  it("carries the filters the target shares, and the theme, under a sub-path", async () => {
    const { page, errors } = await open("orders/", "?period=last_30_days&region=EMEA&theme=dark");
    expect(await href(page, "Regions")).toBe(
      "../regions/?region=EMEA&period=last_30_days&theme=dark#top",
    );
    expect(await href(page, "Countries")).toBe("../countries/index.html?theme=dark");
    expect(await href(page, "all dashboards")).toBe("../?theme=dark");
    expect(await href(page, "Orders")).toBe("../orders/");
    expect(await href(page, "the docs")).toBe("https://example.com/docs/");
    expect(await link(page, "the docs").getAttribute("data-hm-page")).toBeNull();

    await link(page, "Regions").click();
    await page.waitForURL(/\/regions\//);
    const url = new URL(page.url());
    expect(url.pathname).toBe(`${BASE}regions/`);
    expect(url.searchParams.get("period")).toBe("last_30_days");
    expect(url.searchParams.getAll("region")).toEqual(["EMEA"]);
    await page.waitForFunction(() => "hatchmark" in window);
    expect(
      await page.locator('[data-hm-select="region"] [data-hm-select-value]').textContent(),
    ).toBe("EMEA");
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("dark");
    expect(errors).toEqual([]);
  });

  it("keeps a value the author wrote into the link", async () => {
    const { page } = await open("regions/", "?region=APAC");
    expect(await href(page, "EMEA orders")).toBe("../orders/?region=EMEA");
  });

  it("follows a choice made on the page", async () => {
    const { page } = await open("orders/");
    expect(await href(page, "Regions")).toBe("../regions/#top");
    await page.locator('[data-hm-select="region"] .hm-select-button').click();
    await page.locator('[data-hm-select="region"] [data-hm-option="APAC"]').click();
    await expect.poll(() => new URL(page.url()).searchParams.get("region")).toBe("APAC");
    expect(await href(page, "Regions")).toBe("../regions/?region=APAC#top");
    await page.locator('[data-hm-select="region"] .hm-select-button').click();
    await page.locator('[data-hm-select="region"] [data-hm-all]').click();
    await expect.poll(() => href(page, "Regions")).toBe("../regions/#top");
  });

  it("prefetches the page a reader points at", async () => {
    const { page } = await open("orders/", "?region=EMEA");
    requests = [];
    await link(page, "Regions").hover();
    await expect
      .poll(
        () => requests.find((r) => r.url === `${BASE}regions/?region=EMEA`)?.headers["sec-purpose"],
      )
      .toMatch(/prefetch/);
  });

  it("prefetches with a link hint where the browser has no speculation rules", async () => {
    const { page } = await open("orders/", "", {
      init: "HTMLScriptElement.supports = () => false;",
    });
    await link(page, "Countries").hover();
    await expect
      .poll(() =>
        page
          .locator('link[rel="prefetch"]')
          .evaluateAll((l) => l.map((e) => e.getAttribute("href"))),
      )
      .toEqual([`${origin}${BASE}countries/index.html`]);
  });

  it("lets go of a link pointed elsewhere or turned into a download", async () => {
    const { page } = await open("orders/", "?region=EMEA", {
      init: "HTMLScriptElement.supports = () => false;",
    });
    expect(await link(page, "Regions").getAttribute("data-hm-page")).toBe("");
    const state = await page.evaluate(async () => {
      const find = (text: string) =>
        [...document.querySelectorAll(".hm-root a")].find(
          (a) => a.textContent === text,
        ) as HTMLAnchorElement;
      const regions = find("Regions");
      regions.setAttribute("href", "https://example.com/docs/");
      regions.dispatchEvent(new Event("focusin", { bubbles: true }));
      const countries = find("Countries");
      countries.setAttribute("download", "");
      countries.dispatchEvent(new Event("focusin", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      return {
        regions: [regions.getAttribute("href"), regions.hasAttribute("data-hm-page")],
        countries: [countries.getAttribute("href"), countries.hasAttribute("data-hm-page")],
        hints: [...document.querySelectorAll('link[rel="prefetch"]')].length,
      };
    });
    expect(state).toEqual({
      regions: ["https://example.com/docs/", false],
      countries: ["../countries/index.html", false],
      hints: 0,
    });
  });

  it("skips a link it cannot decode and keeps going", async () => {
    const { page, errors } = await open("orders/", "?region=EMEA");
    const state = await page.evaluate(async () => {
      const regions = [...document.querySelectorAll("a")].find(
        (a) => a.textContent === "Regions",
      ) as HTMLAnchorElement;
      regions.setAttribute("href", "../%ZZ/");
      const added = document.createElement("a");
      added.href = "../regions/";
      document.body.append(added);
      added.dispatchEvent(new Event("focusin", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      return {
        bad: [regions.getAttribute("href"), regions.hasAttribute("data-hm-page")],
        added: [added.getAttribute("href"), added.hasAttribute("data-hm-page")],
      };
    });
    expect(state).toEqual({ bad: ["../%ZZ/", false], added: ["../regions/?region=EMEA", true] });
    expect(errors).toEqual([]);
  });

  it("keeps at most one fallback prefetch hint", async () => {
    const { page } = await open("orders/", "", {
      init: "HTMLScriptElement.supports = () => false;",
    });
    const hints = await page.evaluate(async () => {
      for (let i = 0; i < 20; i++) {
        const a = document.createElement("a");
        a.href = `../regions/?n=${i}`;
        a.textContent = `Regions ${i}`;
        document.body.append(a);
        a.dispatchEvent(new Event("focusin", { bubbles: true }));
        a.remove();
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      return [...document.querySelectorAll('link[rel="prefetch"]')].map((l) =>
        l.getAttribute("href"),
      );
    });
    expect(hints).toHaveLength(1);
    expect(hints[0]).toMatch(/\/regions\/\?n=19$/);
  });

  it("keeps the theme a link carries through the project root's redirect", async () => {
    const { page } = await open("orders/", "?theme=dark");
    await link(page, "all dashboards").click();
    await page.waitForURL(`${origin}${BASE}countries/?theme=dark`);
    await page.waitForFunction(() => "hatchmark" in window);
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("dark");
  });

  it("prefetches and transitions from the sidebar too", async () => {
    const { page } = await open("orders/", "", { init: NO_IDLE });
    requests = [];
    const sidebar = page.locator('nav.hm-nav a[href^="../regions/"]');
    await sidebar.hover();
    await expect
      .poll(() => requests.find((r) => r.url === `${BASE}regions/`)?.headers["sec-purpose"])
      .toMatch(/prefetch/);
    await sidebar.click();
    await page.waitForURL(/\/regions\//);
    await page.waitForFunction(() => window.hmTransition !== undefined);
    expect(await page.evaluate(() => window.hmTransition)).toBe(true);
  });

  it("asks for a prerender of the sidebar page a reader points at", async () => {
    const { page } = await open("orders/", "", { init: NO_IDLE });
    const cdp = await page.context().newCDPSession(page);
    const prerenders: string[] = [];
    cdp.on("Preload.prerenderStatusUpdated", (event) => prerenders.push(event.key.url));
    await cdp.send("Preload.enable");
    await page.locator('.hm-nav-list a[href^="../countries/"]').hover();
    await expect.poll(() => prerenders).toContain(`${origin}${BASE}countries/`);
  });

  it("warms the sidebar's visible pages once the page is idle", async () => {
    const { page } = await open("orders/", "?region=EMEA");
    await expect.poll(() => warmed(page)).toEqual(["countries/", "regions/?region=EMEA"]);
    await expect
      .poll(
        () => requests.find((r) => r.url === `${BASE}regions/?region=EMEA`)?.headers["sec-purpose"],
      )
      .toMatch(/prefetch/);
  });

  it("warms the menu's pages only once a phone reader opens it", async () => {
    const { page } = await open("orders/", "", { width: 390 });
    await page.waitForTimeout(1000);
    expect(await warmed(page)).toEqual([]);
    await page.locator("[data-hm-sheet-open]").click();
    await expect.poll(() => warmed(page)).toEqual(["countries/", "regions/"]);
  });

  it("does not warm the page the reader is on when opened by its file name", async () => {
    const { page } = await open("orders/index.html", "?region=EMEA");
    await expect.poll(() => warmed(page)).toEqual(["countries/", "regions/?region=EMEA"]);
    expect(
      await page.locator('nav.hm-nav a[aria-current="page"]').getAttribute("data-hm-page"),
    ).toBeNull();
  });

  it("warms nothing on a page that carries no speculation rules", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.route("**/orders/", async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replace(
        /<script type="speculationrules">.*?<\/script>/,
        "",
      );
      await route.fulfill({ response, body });
    });
    await page.goto(`${origin}${BASE}orders/`);
    await page.waitForFunction(() => "hatchmark" in window);
    await page.waitForTimeout(1000);
    expect(await warmed(page)).toEqual([]);
  });

  it("loads without errors in WebKit, which accepts speculation rules but has no idle callback", async () => {
    const engine = await webkit.launch();
    const page = await engine.newPage({ viewport: { width: 1280, height: 900 } });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(`${origin}${BASE}orders/`);
    await page.waitForFunction(() => "hatchmark" in window);
    await page.waitForTimeout(1000);
    expect(errors).toEqual([]);
    await engine.close();
  });

  it("warms nothing when the reader saves data", async () => {
    const { page } = await open("orders/", "", {
      init: 'Object.defineProperty(navigator, "connection", { value: { saveData: true } });',
    });
    await page.waitForTimeout(1000);
    expect(await warmed(page)).toEqual([]);
  });

  it("animates the change with a view transition unless the reader asks for less motion", async () => {
    for (const [motion, expected] of [
      ["no-preference", true],
      ["reduce", false],
    ] as const) {
      const { page } = await open("orders/", "", { reducedMotion: motion });
      await link(page, "Countries").click();
      await page.waitForURL(/\/countries\//);
      await page.waitForFunction(() => window.hmTransition !== undefined);
      expect(await page.evaluate(() => window.hmTransition), motion).toBe(expected);
    }
  });
});
