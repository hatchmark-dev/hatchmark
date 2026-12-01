/// <reference lib="dom" />
import { type Browser, type BrowserType, chromium, type Page, webkit } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { page as html, type Payments, servePayments } from "./payments-server.js";

type Chart = HTMLElement & {
  block: string;
  period: unknown;
  filters: unknown;
  payload?: {
    block: { id: string; value?: number };
    state: { period: string; picks?: Record<string, string>; selects?: Record<string, string[]> };
  };
};

let served: Payments;

beforeAll(async () => {
  served = await servePayments();
  served.pages.set("/bare", html('<div id="host" style="width:800px"></div>'));
  served.pages.set(
    "/moved",
    html(
      '<hatchmark-scope endpoint="/api/v1"><div id="a"><hatchmark-chart block="picks.volume"></hatchmark-chart><hatchmark-chart block="picks.volume"></hatchmark-chart></div><div id="b"></div><hatchmark-chart block="picks.top_countries" style="width:640px"></hatchmark-chart></hatchmark-scope>',
    ),
  );
  served.pages.set(
    "/regions",
    html(
      '<hatchmark-scope endpoint="/api/v1" style="display:block;width:900px"><hatchmark-chart block="regions.volume"></hatchmark-chart><hatchmark-chart block="regions.region_map"></hatchmark-chart></hatchmark-scope>',
    ),
  );
}, 180_000);

afterAll(async () => {
  await served?.close();
});

const since = (from: number, part: string) =>
  served.requests.slice(from).filter((r) => r.includes(part));

async function bare(browser: Browser): Promise<{ page: Page; errors: string[] }> {
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  await page.goto(`${served.origin}/bare`);
  await page.waitForFunction(() => customElements.get("hatchmark-chart") !== undefined);
  return { page, errors };
}

async function add(page: Page, block: string, payload?: unknown): Promise<void> {
  await page.evaluate(
    ([block, payload]) => {
      const chart = document.createElement("hatchmark-chart") as Chart;
      chart.setAttribute("block", block as string);
      chart.setAttribute("endpoint", "/api/v1");
      if (payload) chart.payload = payload as Chart["payload"];
      document.getElementById("host")?.append(chart);
    },
    [block, payload],
  );
}

const shown = (page: Page) =>
  page.evaluate(() => {
    const chart = document.querySelector("hatchmark-chart") as Chart | null;
    return chart?.payload === undefined
      ? undefined
      : {
          block: chart.payload.block.id,
          period: chart.payload.state.period,
          value: chart.payload.block.value,
          selects: chart.payload.state.selects,
        };
  });

const slow = async (page: Page, pattern: RegExp, ms: number) =>
  page.route(pattern, async (route) => {
    await new Promise((r) => setTimeout(r, ms));
    await route.continue().catch(() => {});
  });

describe.each([
  ["Chromium", chromium],
  ["WebKit", webkit],
] as [string, BrowserType][])("<hatchmark-chart> changes and removals in %s", (engine, type) => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await type.launch();
  });
  afterAll(async () => {
    await browser?.close();
  });

  it("draws a given payload without a request, then fetches once for a new period and once for a new block", async () => {
    const { page, errors } = await bare(browser);
    const given = await served.block("picks.volume");
    const week = await served.block("picks.volume", "period=last_7_days");
    const from = served.requests.length;
    await add(page, "picks.volume", given);
    await expect.poll(() => page.locator("hatchmark-chart .hm-kpi-value").count()).toBe(1);
    await page.waitForTimeout(300);
    expect(served.requests.slice(from)).toEqual([]);
    await page.evaluate(() => {
      (document.querySelector("hatchmark-chart") as Chart).period = "last_7_days";
    });
    await expect.poll(() => shown(page).then((s) => s?.period)).toBe("last_7_days");
    expect((await shown(page))?.value).toBe(week.block.value);
    expect(since(from, "/blocks/volume")).toEqual([
      "/api/v1/dashboards/picks/blocks/volume?period=last_7_days",
    ]);
    await page.evaluate(() =>
      document.querySelector("hatchmark-chart")?.setAttribute("block", "picks.top_countries"),
    );
    await expect.poll(() => shown(page).then((s) => s?.block)).toBe("top_countries");
    expect(since(from, "/blocks/top_countries")).toEqual([
      "/api/v1/dashboards/picks/blocks/top_countries?period=last_7_days",
    ]);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("filters both copies of a block on a pick when one moved to another container, and clears both on a second click", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1200 } });
    await page.goto(`${served.origin}/moved`);
    await expect.poll(() => page.locator("hatchmark-chart .hm-kpi-value").count()).toBe(2);
    await page.evaluate(() => {
      const first = document.querySelector("#a hatchmark-chart");
      if (first) document.getElementById("b")?.append(first);
    });
    const list = page.locator('hatchmark-chart[block="picks.top_countries"]');
    await expect.poll(() => list.locator("[data-hm-k] .hm-pick-b").count()).toBeGreaterThan(0);
    const key = (await list.locator("[data-hm-k]").first().getAttribute("data-hm-k")) as string;
    const all = await served.block("picks.volume");
    const picked = await served.block(
      "picks.volume",
      new URLSearchParams({ country: key }).toString(),
    );
    expect(picked.block.value).not.toBe(all.block.value);
    const values = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('hatchmark-chart[block="picks.volume"]')].map((c) => [
          c.parentElement?.id,
          (c as Chart).payload?.block.value,
          (c as Chart).payload?.state.picks ?? {},
        ]),
      );
    await list.locator(`[data-hm-k="${key}"] .hm-pick-b`).first().click();
    await expect.poll(values).toEqual([
      ["a", picked.block.value, { country: key }],
      ["b", picked.block.value, { country: key }],
    ]);
    await list.locator(`[data-hm-k="${key}"] .hm-pick-b`).first().click();
    await expect.poll(values).toEqual([
      ["a", all.block.value, {}],
      ["b", all.block.value, {}],
    ]);
    await page.close();
  });

  it("draws a map coloured by category", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1200 } });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(`${served.origin}/regions`);
    const map = page.locator('hatchmark-chart[block="regions.region_map"]');
    await expect.poll(() => map.locator("figure[data-hm-map] path").count()).toBeGreaterThan(50);
    expect(await map.locator("[role=alert]").count()).toBe(0);
    const truth = await served.block("regions.region_map");
    const categories = (truth.block.categories as { label: string }[]).map((c) => c.label);
    expect(categories.length).toBeGreaterThan(1);
    const text = (await map.evaluate((el) => el.shadowRoot?.textContent ?? "")) as string;
    for (const label of categories) expect(text).toContain(label);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("shows the last block set when a slow earlier block answers after it", async () => {
    const { page, errors } = await bare(browser);
    await add(page, "picks.volume");
    await expect.poll(() => shown(page).then((s) => s?.block)).toBe("volume");
    await slow(page, /blocks\/top_countries/, 1200);
    await page.evaluate(async () => {
      const chart = document.querySelector("hatchmark-chart") as Chart;
      chart.block = "picks.top_countries";
      await new Promise((r) => setTimeout(r, 50));
      chart.block = "picks.volume";
      await new Promise((r) => setTimeout(r, 50));
      chart.block = "picks.auth_by_region";
    });
    await expect.poll(() => shown(page).then((s) => s?.block)).toBe("auth_by_region");
    await page.waitForTimeout(1600);
    expect((await shown(page))?.block).toBe("auth_by_region");
    expect(await page.locator("hatchmark-chart [data-hm-k='Japan']").count()).toBe(0);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("shows the last period set when a slow earlier period answers after it", async () => {
    const { page, errors } = await bare(browser);
    await add(page, "picks.volume");
    await expect.poll(() => shown(page).then((s) => s?.block)).toBe("volume");
    const week = await served.block("picks.volume", "period=last_7_days");
    await slow(page, /period=last_30_days/, 1200);
    await page.evaluate(async () => {
      const chart = document.querySelector("hatchmark-chart") as Chart;
      chart.period = "last_30_days";
      await new Promise((r) => setTimeout(r, 50));
      chart.period = "last_7_days";
    });
    await expect.poll(() => shown(page).then((s) => s?.period)).toBe("last_7_days");
    await page.waitForTimeout(1600);
    expect(await shown(page)).toMatchObject({ period: "last_7_days", value: week.block.value });
    expect(errors).toEqual([]);
    await page.close();
  });

  it("makes one request for a period, a block and filters changed in one task", async () => {
    const { page, errors } = await bare(browser);
    await add(page, "picks.volume");
    await expect.poll(() => shown(page).then((s) => s?.block)).toBe("volume");
    const truth = await served.block("picks.auth_by_region", "period=last_7_days&network=Visa");
    const from = served.requests.length;
    await page.evaluate(() => {
      const chart = document.querySelector("hatchmark-chart") as Chart;
      chart.period = "last_7_days";
      chart.setAttribute("block", "picks.auth_by_region");
      chart.filters = { network: "Visa" };
    });
    await expect.poll(() => shown(page).then((s) => s?.block)).toBe("auth_by_region");
    await page.waitForTimeout(300);
    expect(served.requests.slice(from)).toEqual([
      "/api/v1/dashboards/picks/blocks/auth_by_region?period=last_7_days&network=Visa",
    ]);
    expect(
      await page.evaluate(() =>
        JSON.stringify((document.querySelector("hatchmark-chart") as Chart).payload?.block),
      ),
    ).toBe(JSON.stringify(truth.block));
    expect(errors).toEqual([]);
    await page.close();
  });

  it("drops a block that answers after its chart was removed, without an error", async () => {
    const { page, errors } = await bare(browser);
    await add(page, "picks.volume");
    await expect.poll(() => shown(page).then((s) => s?.block)).toBe("volume");
    await slow(page, /blocks\/top_countries/, 800);
    await page.evaluate(async () => {
      const chart = document.querySelector("hatchmark-chart") as Chart;
      chart.block = "picks.top_countries";
      await new Promise((r) => setTimeout(r, 50));
      chart.remove();
      (window as unknown as { removed: Chart }).removed = chart;
    });
    await page.waitForTimeout(1200);
    expect(
      await page.evaluate(() => {
        const chart = (window as unknown as { removed: Chart }).removed;
        return [chart.payload?.block.id, chart.shadowRoot?.querySelectorAll("[data-hm-k]").length];
      }),
    ).toEqual(["volume", 0]);
    expect(errors).toEqual([]);
    await page.close();
  });

  it.skipIf(engine !== "Chromium")(
    "leaves no chart alive after 150 charts are created and removed",
    async () => {
      const { page } = await bare(browser);
      const payload = await served.block("global_payments.daily_volume");
      await page.evaluate(async (payload) => {
        const host = document.getElementById("host") as HTMLElement;
        for (let i = 0; i < 150; i++) {
          const chart = document.createElement("hatchmark-chart") as Chart;
          chart.setAttribute("block", "global_payments.daily_volume");
          chart.payload = payload as Chart["payload"];
          host.append(chart);
          await new Promise((r) => requestAnimationFrame(r));
          chart.remove();
        }
        await new Promise((r) => setTimeout(r, 500));
      }, payload);
      const cdp = await page.context().newCDPSession(page);
      const live = async () => {
        await cdp.send("HeapProfiler.collectGarbage");
        await cdp.send("HeapProfiler.collectGarbage");
        const proto = await cdp.send("Runtime.evaluate", {
          expression: "customElements.get('hatchmark-chart').prototype",
        });
        const found = await cdp.send("Runtime.queryObjects", {
          prototypeObjectId: proto.result.objectId as string,
        });
        const length = await cdp.send("Runtime.callFunctionOn", {
          objectId: found.objects.objectId as string,
          functionDeclaration: "function () { return this.length; }",
          returnByValue: true,
        });
        return length.result.value as number;
      };
      await expect.poll(live, { timeout: 10_000 }).toBe(0);
      await page.close();
    },
  );
});
