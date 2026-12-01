/// <reference lib="dom" />
import { createServer, type Server } from "node:http";
import { build } from "esbuild";
import { type Browser, type BrowserType, chromium, type Page, webkit } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApi } from "../../../hatchmark/src/serve/api.js";
import { removeProjects, writeExample } from "../../../hatchmark/test/node/fixture.js";
import { serveBuild } from "../../../hatchmark/test/serve/built.js";
import { renderChartHtml } from "../../src/server.js";

const PERIOD = { asOf: "latest_data", range: "last_12_months", compare: "previous_period" };

const PAGE = `<!doctype html><html><body style="margin:0">
<hatchmark-scope id="a" endpoint="/api/v1" theme="light">
  <hatchmark-chart block="sales.revenue"></hatchmark-chart>
  <hatchmark-chart block="sales.countries" style="width:640px"></hatchmark-chart>
</hatchmark-scope>
<hatchmark-scope id="b" endpoint="/api/v1" theme="dark">
  <hatchmark-chart block="sales.revenue" style="width:300px"></hatchmark-chart>
  <hatchmark-chart block="sales.countries"></hatchmark-chart>
</hatchmark-scope>
<script type="module" src="/elements.js"></script>
</body></html>`;

let server: Server;
let origin = "";
let rendered = "";
let pickedRendered = "";
let picked: { state: { picks?: Record<string, string> }; block: unknown } | undefined;
const BARE =
  '<!doctype html><html><body><script type="module" src="/elements.js"></script></body></html>';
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
  const script = (
    await build({
      entryPoints: [new URL("../../src/index.ts", import.meta.url).pathname],
      bundle: true,
      format: "esm",
      write: false,
    })
  ).outputFiles[0]?.text;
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
    const [type, body] =
      url.pathname === "/elements.js"
        ? ["text/javascript", script]
        : [
            "text/html",
            (
              { "/rendered": rendered, "/picked": pickedRendered, "/bare": BARE } as Record<
                string,
                string
              >
            )[url.pathname] ?? PAGE,
          ];
    res.writeHead(200, { "content-type": type });
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  const payload = await (await fetch(`${origin}/api/v1/dashboards/sales/blocks/revenue`)).json();
  rendered = `<!doctype html><html><body><hatchmark-scope endpoint="/api/v1">${renderChartHtml(payload, { theme: "dark" })}</hatchmark-scope><script type="module" src="/elements.js"></script></body></html>`;
  const blocks = `${origin}/api/v1/dashboards/sales/blocks`;
  const listed = await (await fetch(`${blocks}/countries`)).json();
  const country = listed.block.pick.keys.find((k: string | null) => k !== null);
  picked = await (await fetch(`${blocks}/revenue?country=${encodeURIComponent(country)}`)).json();
  if (picked?.state.picks?.country !== country) throw new Error("no picked payload");
  const picks = JSON.stringify({ sales: { country } }).replaceAll('"', "&quot;");
  pickedRendered = `<!doctype html><html><body><hatchmark-scope endpoint="/api/v1" picks="${picks}">${renderChartHtml(picked as never)}</hatchmark-scope><script type="module" src="/elements.js"></script></body></html>`;
}, 180_000);

afterAll(async () => {
  await new Promise((r) => server?.close(r));
  await removeProjects();
});

const chart = (page: Page, scope: string, block: string) =>
  page.locator(`#${scope} hatchmark-chart[block="sales.${block}"]`);
const headline = (page: Page, scope: string) =>
  chart(page, scope, "revenue").locator(".hm-kpi-value").first().textContent();

describe.each([
  ["Chromium", chromium],
  ["WebKit", webkit],
] as [string, BrowserType][])("<hatchmark-chart> in %s", (_, type) => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await type.launch();
  });
  afterAll(async () => {
    await browser?.close();
  });

  it("draws each scope's blocks in its own theme and filters only its own scope on a pick", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1600 } });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(origin);
    await expect.poll(() => page.locator("hatchmark-chart .hm-kpi-value").count()).toBe(2);
    expect(await chart(page, "a", "revenue").getAttribute("data-theme")).toBe("light");
    expect(await chart(page, "b", "revenue").getAttribute("data-theme")).toBe("dark");
    const before = await headline(page, "a");
    expect(await headline(page, "b")).toBe(before);

    const picked = page.evaluate(
      () =>
        new Promise<unknown>((resolve) =>
          document
            .querySelector("#a")
            ?.addEventListener("hatchmark-pick", (e) => resolve((e as CustomEvent).detail), {
              once: true,
            }),
        ),
    );
    const row = chart(page, "a", "countries").locator("tr[data-hm-k]:visible").first();
    const key = (await row.getAttribute("data-hm-k")) ?? "";
    await row.locator(".hm-pick-b").click();
    expect(await picked).toEqual({
      dashboard: "sales",
      picks: { sales: { country: key } },
      source: { block: "sales.countries" },
    });
    await expect.poll(() => headline(page, "a")).not.toBe(before);
    expect(await headline(page, "b")).toBe(before);
    expect(requests).toContain(
      `/api/v1/dashboards/sales/blocks/revenue?${new URLSearchParams({ country: key })}`,
    );
    await expect
      .poll(() =>
        chart(page, "a", "countries")
          .locator(`tr[data-hm-k="${key}"]:visible .hm-pick-b`)
          .getAttribute("aria-pressed"),
      )
      .toBe("true");
    expect(
      await chart(page, "b", "countries").locator('.hm-pick-b[aria-pressed="true"]').count(),
    ).toBe(0);

    await chart(page, "a", "countries")
      .locator(`tr[data-hm-k="${key}"]:visible .hm-pick-b`)
      .click();
    await expect.poll(() => headline(page, "a")).toBe(before);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("wires a chart once after it is moved, as a framework reattaching it does", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1600 } });
    await page.goto(origin);
    const table = chart(page, "a", "countries");
    await expect.poll(() => table.locator("button.hm-sort").count()).toBeGreaterThan(0);
    const found = await table.evaluate((element) => {
      const parent = element.parentElement as HTMLElement;
      element.remove();
      parent.append(element);
      const root = element.shadowRoot as ShadowRoot;
      const button = root.querySelector<HTMLButtonElement>("button.hm-sort");
      const th = button?.closest("th");
      const before = th?.getAttribute("aria-sort");
      button?.click();
      return {
        live: root.querySelectorAll("section.hm-table [aria-live]").length,
        flipped: before !== th?.getAttribute("aria-sort"),
      };
    });
    expect(found).toEqual({ live: 1, flipped: true });
    await page.close();
  });

  it("shows a chart drawn on the server before any script runs", async () => {
    const context = await browser.newContext({ javaScriptEnabled: false });
    const page = await context.newPage();
    await page.goto(`${origin}/rendered`);
    expect(await page.locator("hatchmark-chart .hm-kpi-value:visible").count()).toBe(1);
    await context.close();
  });

  it("takes over a chart drawn on the server without fetching it again", async () => {
    const page = await browser.newPage({ viewport: { width: 500, height: 800 } });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    const fetched: string[] = [];
    page.on("request", (r) => {
      if (r.url().includes("/api/")) fetched.push(r.url());
    });
    await page.goto(`${origin}/rendered`);
    const chart = page.locator("hatchmark-chart");
    await expect
      .poll(() => chart.evaluate((el) => el.shadowRoot?.querySelectorAll(".hm-kpi-value").length))
      .toBe(1);
    expect(await chart.getAttribute("data-theme")).toBe("dark");
    expect(await chart.locator(".hm-kpi-value:visible").count()).toBe(1);
    expect(fetched).toEqual([]);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("takes over a picked chart in a scope whose picks attribute names that pick, without a request", async () => {
    const page = await browser.newPage();
    requests.length = 0;
    await page.goto(`${origin}/picked`, { waitUntil: "networkidle" });
    const chart = page.locator("hatchmark-chart");
    await expect
      .poll(() =>
        chart.evaluate((el) =>
          JSON.stringify((el as { payload?: { block: unknown } }).payload?.block),
        ),
      )
      .toBe(JSON.stringify(picked?.block));
    await page.evaluate(() => new Promise((r) => setTimeout(r, 300)));
    expect(requests).toEqual([]);
    await page.close();
  });

  it("draws a picked payload given to a chart outside any scope", async () => {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(`${origin}/bare`, { waitUntil: "networkidle" });
    await page.evaluate(async (payload) => {
      await customElements.whenDefined("hatchmark-chart");
      const chart = document.createElement("hatchmark-chart") as HTMLElement & {
        block: string;
        payload: unknown;
      };
      chart.block = "sales.revenue";
      chart.payload = payload;
      document.body.append(chart);
    }, picked);
    await expect
      .poll(() =>
        page
          .locator("hatchmark-chart")
          .evaluate((el) => el.shadowRoot?.querySelectorAll(".hm-kpi-value").length),
      )
      .toBe(1);
    expect(errors).toEqual([]);
    await page.close();
  });
});
