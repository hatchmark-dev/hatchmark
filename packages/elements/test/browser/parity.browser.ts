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

const TWO = `<!doctype html><html><body style="margin:0;padding:16px"><div style="height:600px"></div>${[
  "a",
  "b",
]
  .map(
    (id) =>
      `<hatchmark-scope id="${id}" endpoint="/api/v1"><hatchmark-chart block="sales.revenue"></hatchmark-chart><hatchmark-chart block="sales.countries"></hatchmark-chart></hatchmark-scope>`,
  )
  .join("")}<script type="module" src="/_hatchmark/static/elements.js"></script></body></html>`;

const PAIR = `<!doctype html><html><body style="margin:0;padding:16px"><hatchmark-scope endpoint="/api/v1"><hatchmark-chart block="sales.countries"></hatchmark-chart><hatchmark-chart block="ops.channels"></hatchmark-chart></hatchmark-scope><script type="module" src="/_hatchmark/static/elements.js"></script></body></html>`;

const picked = (picks: string): string =>
  APP.replace(
    '<hatchmark-scope endpoint="/api/v1"',
    `<hatchmark-scope endpoint="/api/v1" picks="${picks.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"`,
  ).replace(
    "</body>",
    '<script>document.querySelector("hatchmark-scope").addEventListener("hatchmark-pick",(e)=>{e.currentTarget.picks=e.detail.picks})</script></body>',
  );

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
      ops: {
        title: "Operations",
        period: PERIOD,
        blocks: [
          { type: "kpi", id: "orders", metric: "orders" },
          { type: "bar_list", id: "channels", metric: "orders", by: "channel" },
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
    const pages: Record<string, () => string> = {
      "/app": () => APP,
      "/two": () => TWO,
      "/pair": () => PAIR,
      "/picked": () => picked(url.searchParams.get("picks") ?? "{}"),
    };
    const html = pages[url.pathname];
    if (html) {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html());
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
        const bar = page.locator("hatchmark-scope .hm-chips");
        expect(await bar.evaluate((el) => getComputedStyle(el).position)).toBe(
          width < 600 ? "fixed" : "static",
        );
        await chip.getByRole("button", { name: `Clear Country: ${key}` }).click();
        await expect.poll(() => value.textContent()).toBe(before);
        expect(await chip.count()).toBe(0);
        await page.close();
      });

    it("gives focus back to the chart a pick came from when its chip clears it from the keyboard", async () => {
      const page = await browser.newPage({ viewport: { width: 390, height: 850 } });
      await settle(page, `${origin}/app`);
      const value = page.locator('hatchmark-chart[block="sales.revenue"] .hm-kpi-value').first();
      const before = await value.textContent();
      const button = page
        .locator('hatchmark-chart[block="sales.countries"] .hm-pick-b:visible')
        .first();
      await button.focus();
      await page.keyboard.press("Enter");
      await expect.poll(() => value.textContent()).not.toBe(before);
      await page.locator("hatchmark-scope .hm-picks-clear").focus();
      await page.keyboard.press("Enter");
      await expect.poll(() => value.textContent()).toBe(before);
      await expect
        .poll(() =>
          page.evaluate(() => {
            const host = document.activeElement;
            return `${host?.getAttribute("block")} ${host?.shadowRoot?.activeElement?.id}`;
          }),
        )
        .toBe("sales.countries hm-countries-t");
      await page.close();
    });

    it("gives focus back to the chart that offers a saved pick when its chip clears it from the keyboard", async () => {
      const first = await browser.newPage({ viewport: { width: 390, height: 850 } });
      await settle(first, `${origin}/app`);
      await first
        .locator('hatchmark-chart[block="sales.countries"] .hm-pick-b:visible')
        .first()
        .click();
      await expect.poll(() => first.locator("hatchmark-scope .hm-picks").count()).toBe(1);
      const picks = await first.evaluate(() =>
        JSON.stringify((document.querySelector("hatchmark-scope") as { picks?: unknown }).picks),
      );
      await first.close();
      const page = await browser.newPage({ viewport: { width: 390, height: 850 } });
      await settle(page, `${origin}/picked?picks=${encodeURIComponent(picks)}`);
      await expect.poll(() => page.locator("hatchmark-scope .hm-picks").count()).toBe(1);
      await page.locator("hatchmark-scope .hm-picks-clear").focus();
      await page.keyboard.press("Enter");
      await expect.poll(() => page.locator("hatchmark-scope .hm-picks").count()).toBe(0);
      await expect
        .poll(() =>
          page.evaluate(() => {
            const host = document.activeElement;
            return `${host?.getAttribute("block")} ${host?.shadowRoot?.activeElement?.id}`;
          }),
        )
        .toBe("sales.countries hm-countries-t");
      await page.close();
    });

    it("gives focus back to the chart that offered a saved pick when the server drops it while its chip has focus", async () => {
      const first = await browser.newPage({ viewport: { width: 390, height: 850 } });
      await settle(first, `${origin}/app`);
      await first
        .locator('hatchmark-chart[block="sales.countries"] .hm-pick-b:visible')
        .first()
        .click();
      await expect.poll(() => first.locator("hatchmark-scope .hm-picks").count()).toBe(1);
      const picks = await first.evaluate(() =>
        JSON.stringify((document.querySelector("hatchmark-scope") as { picks?: unknown }).picks),
      );
      await first.close();
      const id = Object.keys((JSON.parse(picks) as { sales: object }).sales)[0];
      const page = await browser.newPage({ viewport: { width: 390, height: 850 } });
      let last: { state: Record<string, unknown>; block: Record<string, unknown> } | undefined;
      page.on("response", async (response) => {
        if (response.url().includes("/dashboards/sales/blocks/countries") && response.ok())
          last = (await response.json().catch(() => undefined)) ?? last;
      });
      await settle(page, `${origin}/picked?picks=${encodeURIComponent(picks)}`);
      await expect.poll(() => page.locator("hatchmark-scope .hm-picks").count()).toBe(1);
      expect(last?.block.pick).toBeDefined();
      let armed = true;
      await page.route(/\/dashboards\/sales\/blocks\/countries/, async (route) => {
        if (!armed || last === undefined) return route.continue();
        armed = false;
        const { pick: _, ...block } = last.block;
        await route.fulfill({ json: { ...last, block, state: { ...last.state, cleared: id } } });
      });
      await page.locator("hatchmark-scope .hm-picks-clear").focus();
      await page.evaluate(() => {
        const list = document.querySelector('hatchmark-chart[block="sales.countries"]');
        (list as unknown as { load(): void }).load();
      });
      await expect.poll(() => page.locator("hatchmark-scope .hm-picks").count()).toBe(0);
      expect(armed).toBe(false);
      await expect
        .poll(() =>
          page.evaluate(() => {
            const host = document.activeElement;
            return `${host?.getAttribute("block")} ${host?.shadowRoot?.activeElement?.id}`;
          }),
        )
        .toBe("sales.countries hm-countries-t");
      await page.close();
    });

    it("keeps focus off the page body when a pointer clears a pick from its chip", async () => {
      const page = await browser.newPage({ viewport: { width: 390, height: 850 } });
      await settle(page, `${origin}/app`);
      await page
        .locator('hatchmark-chart[block="sales.countries"] .hm-pick-b:visible')
        .first()
        .click();
      await expect.poll(() => page.locator("hatchmark-scope .hm-picks").count()).toBe(1);
      await page.locator("hatchmark-scope .hm-picks-clear").click();
      await expect.poll(() => page.locator("hatchmark-scope .hm-picks").count()).toBe(0);
      await expect
        .poll(() =>
          page.evaluate(() => {
            const host = document.activeElement;
            return `${host?.getAttribute("block")} ${host?.shadowRoot?.activeElement?.id}`;
          }),
        )
        .toBe("sales.countries hm-countries-t");
      await page.close();
    });

    it("floats every pick of one scope in a single bar on a phone, each clear button pressable", async () => {
      const page = await browser.newPage({ viewport: { width: 390, height: 850 } });
      await settle(page, `${origin}/pair`);
      for (const [n, block] of [
        [1, "sales.countries"],
        [2, "ops.channels"],
      ] as const) {
        await page.locator(`hatchmark-chart[block="${block}"] .hm-pick-b:visible`).first().click();
        await expect.poll(() => page.locator("hatchmark-scope .hm-picks").count()).toBe(n);
      }
      const layout = await page.evaluate(() => {
        const root = document.querySelector("hatchmark-scope")?.shadowRoot as ShadowRoot;
        const bar = root.querySelector(".hm-chips") as Element;
        const clears = [...root.querySelectorAll(".hm-picks-clear")].map((button) => {
          const box = button.getBoundingClientRect();
          return {
            box: [box.top, box.bottom],
            hit:
              root
                .elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
                ?.closest("button") === button,
          };
        });
        return { position: getComputedStyle(bar).position, clears };
      });
      expect(layout.position).toBe("fixed");
      expect(layout.clears.map((c) => c.hit)).toEqual([true, true]);
      const [a, b] = layout.clears.map((c) => c.box) as [number[], number[]];
      expect(a[1] <= (b[0] as number) || b[1] <= (a[0] as number)).toBe(true);
      await page.close();
    });

    it("floats only the latest picked scope's chip on a phone, so every chip's clear button can be pressed", async () => {
      const page = await browser.newPage({ viewport: { width: 390, height: 850 } });
      await settle(page, `${origin}/two`);
      for (const id of ["a", "b"]) {
        await page
          .locator(`#${id} hatchmark-chart[block="sales.countries"] .hm-pick-b:visible`)
          .first()
          .click();
        await expect.poll(() => page.locator(`#${id} .hm-picks`).count()).toBe(1);
      }
      const positions = await page.evaluate(() =>
        ["a", "b"].map((id) => {
          const chip = document
            .getElementById(id)
            ?.shadowRoot?.querySelector(".hm-chips") as Element;
          return getComputedStyle(chip).position;
        }),
      );
      expect(positions).toEqual(["static", "fixed"]);
      for (const id of ["a", "b"]) {
        const clear = page.locator(`#${id} .hm-picks-clear`);
        await clear.scrollIntoViewIfNeeded();
        const hit = await clear.evaluate((button) => {
          const box = button.getBoundingClientRect();
          const root = button.getRootNode() as ShadowRoot;
          return (
            root
              .elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
              ?.closest("button") === button
          );
        });
        expect(hit, id).toBe(true);
      }
      const reachable = await page.evaluate(async () => {
        const bar = document.getElementById("b")?.shadowRoot?.querySelector(".hm-chips") as Element;
        const top = bar.getBoundingClientRect().top;
        const targets = [
          document.getElementById("a")?.shadowRoot?.querySelector(".hm-picks-clear"),
          [...document.querySelectorAll("#b hatchmark-chart")]
            .at(-1)
            ?.shadowRoot?.querySelectorAll(".hm-pick-b")
            .item(-1),
          ...([...document.querySelectorAll("#b hatchmark-chart")]
            .at(-1)
            ?.shadowRoot?.querySelectorAll(".hm-pick-b") ?? []),
        ].filter((el): el is Element => el instanceof Element);
        const last = targets.at(-1) as Element;
        const hits: boolean[] = [];
        for (const el of [targets[0] as Element, last]) {
          window.scrollBy(0, el.getBoundingClientRect().bottom - (top - 8));
          await new Promise((r) => requestAnimationFrame(r));
          const box = el.getBoundingClientRect();
          const hit = (el.getRootNode() as ShadowRoot).elementFromPoint(
            box.x + box.width / 2,
            box.y + box.height / 2,
          );
          hits.push(box.bottom <= top && (hit === el || el.contains(hit)));
        }
        return hits;
      });
      expect(reachable).toEqual([true, true]);
      await page.locator("#a .hm-picks-clear").click();
      await expect.poll(() => page.locator("#a .hm-picks").count()).toBe(0);
      expect(await page.locator("#b .hm-picks").count()).toBe(1);
      await page.close();
    });
  },
);
