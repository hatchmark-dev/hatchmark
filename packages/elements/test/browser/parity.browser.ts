/// <reference lib="dom" />
import { createServer, type Server } from "node:http";
import {
  type Browser,
  type BrowserType,
  chromium,
  type Locator,
  type Page,
  webkit,
} from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApi } from "../../../hatchmark/src/serve/api.js";
import { createHandler } from "../../../hatchmark/src/serve/http.js";
import { removeProjects, writeExample } from "../../../hatchmark/test/node/fixture.js";
import { serveBuild } from "../../../hatchmark/test/serve/built.js";

const PERIOD = { asOf: "latest_data", range: "last_12_months", compare: "previous_period" };
const KPIS = ["revenue", "orders", "customers", "avg_order_value"];

const APP = `<!doctype html><html><head><style>.grid{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:16px}.kpi{grid-column:span 3}.half{grid-column:span 6}@media (width<600px){.grid>*{grid-column:span 12}}</style></head><body style="margin:0">
<div style="max-width:1232px;margin:0 auto;padding:24px">
<hatchmark-scope endpoint="/api/v1" theme="light">
<div class="grid">
${KPIS.map((id) => `<hatchmark-chart block="sales.${id}" class="kpi"></hatchmark-chart>`).join("")}
<hatchmark-chart block="sales.countries" class="half"></hatchmark-chart>
<hatchmark-chart block="sales.channels" class="half"></hatchmark-chart>
</div></hatchmark-scope></div>
<script type="module" src="/_hatchmark/static/elements.js"></script>
</body></html>`;

let server: Server;
let origin = "";

beforeAll(async () => {
  const root = await writeExample(
    {},
    {
      sales: {
        title: "Sales",
        period: PERIOD,
        blocks: [
          ...KPIS.map((id) => ({ type: "kpi", id, metric: id, span: 3 })),
          { type: "bar_list", id: "countries", metric: "revenue", by: "country", span: 6 },
          {
            type: "table",
            id: "channels",
            by: ["channel"],
            metrics: ["revenue", "orders"],
            span: 6,
          },
        ],
      },
    },
  );
  const out = await serveBuild(root);
  const view = {
    current: () => out,
    assets: () => out,
    status: () => ({}),
    publicStatus: () => ({}),
    build: () => "build-1",
    freshness: () => ({ updatedAt: "2026-11-30T12:00:00.000Z", late: false }),
  };
  const api = createApi(view, { tokens: [], allowedOrigins: [] });
  const files = createHandler(view);
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/app") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(APP);
      return;
    }
    if (!(await api(req, res, url))) await files(req, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
}, 180_000);

afterAll(async () => {
  if (server) await new Promise((r) => server.close(r));
  await removeProjects();
});

const kpiIn = (page: Page, id: string, embedded: boolean): Locator =>
  (embedded ? page.locator(`hatchmark-chart[block="sales.${id}"]`) : page)
    .locator(`.hm-kpi:has(#hm-${id}-about)`)
    .first();

async function settle(page: Page, url: string): Promise<void> {
  await page.goto(url, { waitUntil: "networkidle" });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
}

async function kpiLook(page: Page, kpi: Locator) {
  await kpi.scrollIntoViewIfNeeded();
  const look = await kpi.evaluate((el) => ({
    value: getComputedStyle(el.querySelector(".hm-kpi-value") as Element).fontSize,
    padding: getComputedStyle(el).padding,
    note: getComputedStyle(el.querySelector(".hm-kpi-note") as Element).display,
  }));
  await kpi.locator(".hm-kpi-about").hover();
  await page.waitForTimeout(200);
  const about = await kpi.evaluate((el) => {
    const desc = el.querySelector(".hm-kpi-desc") as HTMLElement;
    return { shown: desc.getClientRects().length > 0, position: getComputedStyle(desc).position };
  });
  await page.mouse.move(0, 0);
  return { ...look, about };
}

describe.each([
  ["Chromium", chromium],
  ["WebKit", webkit],
] as [string, BrowserType][])(
  "an embedded block beside the same block on its dashboard, in %s",
  (_, type) => {
    let browser: Browser;
    beforeAll(async () => {
      browser = await type.launch();
    });
    afterAll(async () => {
      await browser?.close();
    });

    for (const [screen, width] of [
      ["a desktop", 1280],
      ["a phone", 390],
    ] as const)
      it(`draws a KPI and opens its description alike on ${screen}`, async () => {
        const page = await browser.newPage({
          viewport: { width, height: 900 },
          colorScheme: "light",
        });
        await settle(page, `${origin}/sales/`);
        const dashboard = [];
        for (const id of KPIS) dashboard.push(await kpiLook(page, kpiIn(page, id, false)));
        await settle(page, `${origin}/app`);
        await expect.poll(() => page.locator("hatchmark-chart .hm-kpi-value").count()).toBe(4);
        const embedded = [];
        for (const id of KPIS) embedded.push(await kpiLook(page, kpiIn(page, id, true)));
        expect(embedded).toEqual(dashboard);
        expect(dashboard[0]?.about).toEqual(
          width < 600 ? { shown: false, position: "static" } : { shown: true, position: "fixed" },
        );
        await page.close();
      });

    it("fills each element with its card, so a row the host page stretches lines up", async () => {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await page.goto(`${origin}/app`);
      await expect
        .poll(() => page.locator("hatchmark-chart tr[data-hm-k]").count())
        .toBeGreaterThan(0);
      const heights = await page.locator("hatchmark-chart").evaluateAll((charts) =>
        charts.map((chart) => {
          const card = chart.shadowRoot?.querySelector(".hm-root > *") as Element;
          return [
            Math.round(chart.getBoundingClientRect().height),
            Math.round(card.getBoundingClientRect().height),
          ];
        }),
      );
      for (const [host, card] of heights) expect(card).toBe(host);
      expect(new Set(heights.slice(0, 4).map(([h]) => h)).size).toBe(1);
      expect(heights[4]?.[0]).toBe(heights[5]?.[0]);
      await page.close();
    });

    for (const [screen, width] of [
      ["a desktop", 1280],
      ["a phone", 390],
    ] as const)
      it(`names a pick in a chip that clears it, as the dashboard header does, on ${screen}`, async () => {
        const page = await browser.newPage({ viewport: { width, height: 900 } });
        await page.goto(`${origin}/app`);
        const value = page.locator('hatchmark-chart[block="sales.revenue"] .hm-kpi-value').first();
        await expect.poll(() => value.count()).toBe(1);
        const before = await value.textContent();
        const chip = page.locator("hatchmark-scope .hm-picks");
        expect(await chip.count()).toBe(0);
        const button = page
          .locator('hatchmark-chart[block="sales.countries"] .hm-pick-b:visible')
          .first();
        const key = await button.evaluate((el) =>
          el.closest("[data-hm-k]")?.getAttribute("data-hm-k"),
        );
        await button.click();
        await expect.poll(() => chip.textContent()).toBe(`Country: ${key}`);
        await expect.poll(() => value.textContent()).not.toBe(before);
        expect(await chip.evaluate((el) => getComputedStyle(el).position)).toBe(
          width < 600 ? "fixed" : "static",
        );
        await chip.getByRole("button", { name: `Clear Country: ${key}` }).click();
        await expect.poll(() => value.textContent()).toBe(before);
        expect(await chip.count()).toBe(0);
        await page.close();
      });
  },
);
