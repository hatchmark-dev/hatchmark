/// <reference lib="dom" />
import { createServer, type Server } from "node:http";
import { build } from "esbuild";
import { type Browser, type BrowserType, chromium, webkit } from "playwright";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApi } from "../../../hatchmark/src/serve/api.js";
import { removeProjects, writeExample } from "../../../hatchmark/test/node/fixture.js";
import { serveBuild } from "../../../hatchmark/test/serve/built.js";
import { HatchmarkChart, HatchmarkProvider } from "../../src/index.js";
import { fetchBlock } from "../../src/server.js";
import { App } from "./app.js";

const PERIOD = { asOf: "latest_data", range: "last_12_months", compare: "previous_period" };

let server: Server;
let origin = "";
let page = "";
let dark = "";
let swap = "";
let picked = "";
let pickedValue = "";
const requests: string[] = [];

beforeAll(async () => {
  const root = await writeExample(
    {},
    {
      sales: {
        title: "Sales",
        period: PERIOD,
        blocks: [
          { type: "kpi", id: "revenue", metric: "revenue" },
          { type: "table", id: "countries", by: ["country"], metrics: ["revenue"], limit: 6 },
        ],
      },
    },
  );
  const out = await serveBuild(root);
  const bundle = async (entry: string) =>
    (
      await build({
        entryPoints: [new URL(entry, import.meta.url).pathname],
        bundle: true,
        format: "esm",
        jsx: "automatic",
        define: { "process.env.NODE_ENV": '"development"' },
        write: false,
      })
    ).outputFiles[0]?.text;
  const scripts: Record<string, string | undefined> = {
    "/client.js": await bundle("./client.tsx"),
    "/swap.js": await bundle("./swap.tsx"),
  };
  const api = createApi(
    {
      current: () => out,
      build: () => "build-1",
      freshness: () => ({ updatedAt: "2026-11-30T12:00:00.000Z", late: false }),
    },
    { tokens: [], allowedOrigins: [] },
  );
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname.startsWith("/api/")) requests.push(url.pathname + url.search);
    if (await api(req, res, url)) return;
    const script = scripts[url.pathname];
    const html = { "/dark": dark, "/swap": swap, "/picked": picked }[url.pathname] ?? page;
    const [type, body] = script === undefined ? ["text/html", html] : ["text/javascript", script];
    res.writeHead(200, { "content-type": type });
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  const props = {
    endpoint: `${origin}/api/v1`,
    revenue: await fetchBlock("sales.revenue", { endpoint: `${origin}/api/v1` }),
  };
  const json = JSON.stringify(props).replaceAll("<", "\\u003c");
  dark = `<!doctype html><html><body>${renderToString(
    createElement(
      HatchmarkProvider,
      { endpoint: props.endpoint, theme: "dark" },
      createElement(HatchmarkChart, { block: "sales.revenue", payload: props.revenue }),
    ),
  )}</body></html>`;
  swap = `<!doctype html><html><body><div id="root"></div><script type="application/json" id="props">${json}</script><script type="module" src="/swap.js"></script></body></html>`;
  const endpoint = props.endpoint;
  const listed = await fetchBlock("sales.countries", { endpoint });
  const country = listed.block.pick?.keys.find((k) => k !== null) ?? "";
  const pickedProps = {
    endpoint,
    initial: { sales: { country } },
    revenue: await fetchBlock("sales.revenue", { endpoint, picks: { country } }),
    countries: await fetchBlock("sales.countries", { endpoint, picks: { country } }),
  };
  expect(pickedProps.revenue.state.picks).toEqual({ country });
  pickedValue = JSON.stringify(pickedProps.revenue.block);
  picked = `<!doctype html><html><body><div id="root">${renderToString(createElement(App, pickedProps))}</div><script type="application/json" id="props">${JSON.stringify(pickedProps).replaceAll("<", "\\u003c")}</script><script type="module" src="/client.js"></script></body></html>`;
  page = `<!doctype html><html><body><div id="root">${renderToString(createElement(App, props))}</div><script type="application/json" id="props">${JSON.stringify(props).replaceAll("<", "\\u003c")}</script><script type="module" src="/client.js"></script></body></html>`;
}, 180_000);

afterAll(async () => {
  if (server) await new Promise((r) => server.close(r));
  await removeProjects();
});

describe.each([
  ["Chromium", chromium],
  ["WebKit", webkit],
] as [string, BrowserType][])("@hatchmark/react in %s", (_, type) => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await type.launch();
  });
  afterAll(async () => {
    await browser?.close();
  });

  it("shows a server-drawn chart before any script runs", async () => {
    const context = await browser.newContext({ javaScriptEnabled: false });
    const tab = await context.newPage();
    await tab.goto(origin);
    expect(
      await tab.locator('hatchmark-chart[block="sales.revenue"] .hm-kpi-value:visible').count(),
    ).toBe(1);
    await context.close();
  });

  it("draws a dark provider's chart dark before any script runs", async () => {
    const context = await browser.newContext({ javaScriptEnabled: false, colorScheme: "light" });
    const tab = await context.newPage();
    const card = async (path: string) => {
      await tab.goto(origin + path);
      const chart = tab.locator('hatchmark-chart[block="sales.revenue"]');
      return {
        theme: await chart.getAttribute("data-theme"),
        color: await chart.evaluate(
          (el) => getComputedStyle(el.shadowRoot?.lastElementChild ?? el).color,
        ),
      };
    };
    const [darkCard, lightCard] = [await card("/dark"), await card("/")];
    expect(darkCard.theme).toBe("dark");
    expect(darkCard.color).not.toBe(lightCard.color);
    await context.close();
  });

  it("fetches a chart's new block once its payload prop is withdrawn", async () => {
    requests.length = 0;
    const tab = await browser.newPage();
    await tab.goto(`${origin}/swap`);
    const chart = tab.locator("hatchmark-chart");
    await expect.poll(() => chart.locator(".hm-kpi-value").count()).toBe(1);
    expect(requests).toEqual([]);
    await tab.evaluate(() => (globalThis as unknown as { swap(): void }).swap());
    await expect.poll(() => chart.locator("tr[data-hm-k]").count()).toBeGreaterThan(0);
    expect(requests.some((r) => r.includes("/blocks/countries"))).toBe(true);
    expect(
      await chart.evaluate(
        (el) => (el as { payload?: { block: { id: string } } }).payload?.block.id,
      ),
    ).toBe("countries");
    expect(await chart.locator(".hm-kpi-value").count()).toBe(0);
    await tab.close();
  });

  it("hydrates without refetching the server's block and reports picks to a controlled provider", async () => {
    requests.length = 0;
    const tab = await browser.newPage({ viewport: { width: 1280, height: 1400 } });
    const errors: string[] = [];
    tab.on("pageerror", (e) => errors.push(String(e)));
    tab.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text());
    });
    await tab.goto(origin);
    const revenue = tab.locator('hatchmark-chart[block="sales.revenue"]');
    await expect
      .poll(() => revenue.evaluate((el) => el.shadowRoot?.querySelectorAll(".hm-kpi-value").length))
      .toBe(1);
    const before = await revenue.locator(".hm-kpi-value").textContent();
    const row = tab
      .locator('hatchmark-chart[block="sales.countries"] tr[data-hm-k]:visible')
      .first();
    await expect.poll(() => row.count()).toBe(1);
    const key = (await row.getAttribute("data-hm-k")) ?? "";
    expect(requests.filter((r) => r.includes("/blocks/revenue"))).toEqual([]);
    await row.locator(".hm-pick-b").click();
    await expect
      .poll(() => tab.locator("#picks").textContent())
      .toBe(JSON.stringify({ sales: { country: key } }));
    await expect.poll(() => revenue.locator(".hm-kpi-value").textContent()).not.toBe(before);
    expect(errors).toEqual([]);
    await tab.close();
  });

  it("reports a second click on a controlled provider's pick as a clear, and draws every block unfiltered again", async () => {
    const tab = await browser.newPage({ viewport: { width: 1280, height: 1400 } });
    await tab.goto(origin);
    const revenue = tab.locator('hatchmark-chart[block="sales.revenue"]');
    await expect
      .poll(() => revenue.evaluate((el) => el.shadowRoot?.querySelectorAll(".hm-kpi-value").length))
      .toBe(1);
    const before = await revenue.locator(".hm-kpi-value").textContent();
    const row = tab
      .locator('hatchmark-chart[block="sales.countries"] tr[data-hm-k]:visible')
      .first();
    await expect.poll(() => row.count()).toBe(1);
    const key = (await row.getAttribute("data-hm-k")) ?? "";
    const picked = await fetchBlock("sales.revenue", {
      endpoint: `${origin}/api/v1`,
      picks: { country: key },
    });
    const button = tab.locator(
      `hatchmark-chart[block="sales.countries"] tr[data-hm-k="${key}"]:visible .hm-pick-b`,
    );
    await button.click();
    await expect
      .poll(() => tab.locator("#picks").textContent())
      .toBe(JSON.stringify({ sales: { country: key } }));
    await expect
      .poll(() =>
        revenue.evaluate((el) =>
          JSON.stringify((el as { payload?: { block: unknown } }).payload?.block),
        ),
      )
      .toBe(JSON.stringify(picked.block));
    await expect.poll(() => button.getAttribute("aria-pressed")).toBe("true");
    await button.click();
    await expect.poll(() => tab.locator("#picks").textContent()).toBe(JSON.stringify({}));
    await expect.poll(() => revenue.locator(".hm-kpi-value").textContent()).toBe(before);
    await expect.poll(() => button.getAttribute("aria-pressed")).toBe("false");
    await tab.close();
  });

  it("hydrates a controlled provider that starts with a pick without a request to serve", async () => {
    const tab = await browser.newPage({ viewport: { width: 1280, height: 1400 } });
    const errors: string[] = [];
    tab.on("pageerror", (e) => errors.push(String(e)));
    tab.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text());
    });
    requests.length = 0;
    await tab.goto(`${origin}/picked`, { waitUntil: "networkidle" });
    await tab.evaluate(
      () =>
        new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 300))),
        ),
    );
    const revenue = tab.locator('hatchmark-chart[block="sales.revenue"]');
    expect(
      await revenue.evaluate((el) =>
        JSON.stringify((el as { payload?: { block: unknown } }).payload?.block),
      ),
    ).toBe(pickedValue);
    expect(
      await tab.locator("hatchmark-chart[block='sales.countries'] tr[data-hm-k]").count(),
    ).toBeGreaterThan(0);
    expect(requests).toEqual([]);
    expect(errors).toEqual([]);
    await tab.close();
  });
});
