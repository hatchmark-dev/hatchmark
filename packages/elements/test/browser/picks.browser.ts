/// <reference lib="dom" />
import { readFile } from "node:fs/promises";
import path from "node:path";
import { type Browser, type BrowserType, chromium, type Page, webkit } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { page as html, type Payments, servePayments } from "./payments-server.js";

type Chart = HTMLElement & {
  payload?: {
    block: { id: string; value?: number; pick?: { keys: (string | null)[] } };
    state: { picks?: Record<string, string>; cleared?: string };
  };
};
type Scope = HTMLElement & {
  picks: Record<string, Record<string, string>>;
  choose(dashboard: string, pick: { id: string; key: string }, source: Element, text: string): void;
};

const RANGE = { start: "2026-11-01", end: "2026-11-20" };
const CONTROLLED =
  '<script>const s=document.querySelector("hatchmark-scope");s.addEventListener("hatchmark-pick",(e)=>{const all={...s.picks};if(Object.keys(e.detail.picks).length)all[e.detail.dashboard]=e.detail.picks[e.detail.dashboard];else delete all[e.detail.dashboard];s.picks=all;});</script>';

let served: Payments;
let rows: { date: string; region: string; country: string; volume: number }[] = [];

const chart = (block: string) => `<hatchmark-chart block="${block}"></hatchmark-chart>`;

beforeAll(async () => {
  served = await servePayments({ loneDay: true });
  const csv = await readFile(path.join(served.root, "data", "payments.csv"), "utf8");
  const [head, ...lines] = csv.trim().split("\n");
  const columns = (head as string).split(",");
  rows = lines.map((line) => {
    const cells = Object.fromEntries(line.split(",").map((v, i) => [columns[i], v]));
    return {
      date: cells.date as string,
      region: cells.region as string,
      country: cells.country as string,
      volume: Number(cells.volume),
    };
  });
  served.pages.set(
    "/picks",
    html(
      `<hatchmark-scope endpoint="/api/v1" style="display:block;width:900px">${chart("picks.volume")}${chart("picks.top_countries")}${chart("picks.auth_by_region")}</hatchmark-scope>`,
    ),
  );
  served.pages.set(
    "/lone",
    html(`<hatchmark-scope endpoint="/api/v1">${chart("ranges.top_countries")}</hatchmark-scope>`),
  );
  served.pages.set(
    "/saved",
    html(
      `<hatchmark-scope endpoint="/api/v1" picks='{"ranges":{"country":"Iceland"}}'>${chart("ranges.volume")}${chart("ranges.auth_by_region")}${chart("ranges.top_countries")}</hatchmark-scope>${CONTROLLED}`,
    ),
  );
  served.pages.set(
    "/two",
    html(
      `<hatchmark-scope endpoint="/api/v1">${chart("global_payments.kpi_2")}${chart("global_payments.top_countries")}${chart("ranges.top_countries")}</hatchmark-scope>`,
    ),
  );
  served.pages.set(
    "/end",
    html(
      `<hatchmark-scope id="a" endpoint="/api/v1">${chart("ranges.top_countries")}${chart("global_payments.top_countries")}</hatchmark-scope><div style="height:700px"></div><hatchmark-scope id="b" endpoint="/api/v1">${chart("global_payments.daily_volume")}${chart("ranges.top_countries")}</hatchmark-scope>`,
    ).replace("padding:16px", "padding:0"),
  );
}, 180_000);

afterAll(async () => {
  await served?.close();
});

const focused = (page: Page) =>
  page.evaluate(() => {
    const host = document.activeElement;
    if (host === null || host === document.body) return "body";
    const inner = host.shadowRoot?.activeElement;
    return `${host.getAttribute("block") ?? host.tagName.toLowerCase()} ${inner?.id || inner?.className || "-"}`;
  });

const chips = (page: Page, scope = "hatchmark-scope") =>
  page.locator(`${scope} .hm-picks`).evaluateAll((els) => els.map((e) => e.textContent?.trim()));

const pickButton = (page: Page, block: string, key: string, scope = "hatchmark-scope") =>
  page
    .locator(`${scope} hatchmark-chart[block="${block}"] [data-hm-k="${key}"] .hm-pick-b`)
    .first();

const volume = (keep: (r: (typeof rows)[number]) => boolean) =>
  rows.filter(keep).reduce((sum, r) => sum + r.volume, 0);

const inWindow = (r: { date: string }, start: string, end: string) =>
  r.date >= start && r.date < end;

describe.each([
  ["Chromium", chromium],
  ["WebKit", webkit],
] as [string, BrowserType][])("picks on embedded charts in %s", (engine, type) => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await type.launch();
  });
  afterAll(async () => {
    await browser?.close();
  });

  it("lists a picked region's own countries, as its dashboard page does, and a country pick then replaces the region pick", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1400 } });
    await page.goto(`${served.origin}/picks`);
    const list = page.locator('hatchmark-chart[block="picks.top_countries"]');
    const kpi = page.locator('hatchmark-chart[block="picks.volume"]');
    await expect.poll(() => list.locator("[data-hm-k]").count()).toBeGreaterThan(0);
    const window = (await served.block("picks.top_countries")).block.window as {
      start: string;
      end: string;
    };
    const region = "Asia Pacific";
    await page.evaluate((region) => {
      const scope = document.querySelector("hatchmark-scope") as Scope;
      const source = document.querySelector(
        'hatchmark-chart[block="picks.auth_by_region"]',
      ) as Element;
      scope.choose("picks", { id: "region", key: region }, source, `Filtered to Region: ${region}`);
    }, region);
    const byCountry = new Map<string, number>();
    for (const r of rows)
      if (r.region === region && inWindow(r, window.start, window.end))
        byCountry.set(r.country, (byCountry.get(r.country) ?? 0) + r.volume);
    const top = [...byCountry]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([c]) => c);
    const names = (chart: Page | ReturnType<Page["locator"]>) =>
      chart.locator(".hm-ml-n").evaluateAll((els) => els.map((e) => e.textContent));
    await expect.poll(() => names(list)).toEqual(top);
    await expect
      .poll(() => kpi.evaluate((el) => (el as Chart).payload?.block.value))
      .toBe(volume((r) => r.region === region && inWindow(r, window.start, window.end)));
    const offered = await list.locator("[data-hm-k] .hm-pick-b:not([disabled])").count();
    const dashboard = await browser.newPage({ viewport: { width: 1280, height: 1400 } });
    await dashboard.goto(`${served.origin}/picks/?${new URLSearchParams({ region })}`);
    await expect.poll(() => names(dashboard)).toEqual(top);
    expect(offered).toBe(await dashboard.locator("[data-hm-k] .hm-pick-b:not([disabled])").count());
    await dashboard.close();

    const offeredKeys = (
      (await served.block("picks.top_countries")).block.pick as { keys: string[] }
    ).keys;
    const country = offeredKeys.find((k) => k !== "Iceland") as string;
    await page.evaluate((country) => {
      const scope = document.querySelector("hatchmark-scope") as Scope;
      const source = document.querySelector(
        'hatchmark-chart[block="picks.top_countries"]',
      ) as Element;
      scope.choose(
        "picks",
        { id: "country", key: country },
        source,
        `Filtered to Country: ${country}`,
      );
    }, country);
    await expect
      .poll(() => page.evaluate(() => (document.querySelector("hatchmark-scope") as Scope).picks))
      .toEqual({ picks: { country } });
    await expect
      .poll(() => kpi.evaluate((el) => (el as Chart).payload?.block.value))
      .toBe(volume((r) => r.country === country && inWindow(r, window.start, window.end)));
    expect(
      await page.evaluate(
        () =>
          document.querySelector("hatchmark-scope")?.shadowRoot?.querySelector("p[aria-live]")
            ?.textContent,
      ),
    ).toBe(`Filtered to Country: ${country}`);
    expect(await chips(page)).toEqual([`Country: ${country}`]);
    await page.close();
  });

  it("drops a reader's pick that a new period leaves with no rows, and gives focus back to the list its chip came from", async () => {
    expect(volume((r) => r.country === "Iceland" && inWindow(r, RANGE.start, "2026-11-21"))).toBe(
      0,
    );
    expect(volume((r) => r.country === "Iceland")).toBeGreaterThan(0);
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(`${served.origin}/lone`);
    const button = pickButton(page, "ranges.top_countries", "Iceland");
    await expect.poll(() => button.count()).toBe(1);
    await button.focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => chips(page)).toEqual(["Country: Iceland"]);
    await expect.poll(() => button.getAttribute("aria-pressed")).toBe("true");
    await page.locator("hatchmark-scope .hm-picks-clear").focus();
    await page.evaluate(
      (range) => document.querySelector("hatchmark-chart")?.setAttribute("period", range),
      `${RANGE.start}..${RANGE.end}`,
    );
    await expect.poll(() => chips(page)).toEqual([]);
    await expect.poll(() => focused(page)).toBe("ranges.top_countries hm-top_countries-t");
    await page.close();
  });

  for (const [which, blocks] of [
    ["every chart's period", ["ranges.volume", "ranges.auth_by_region", "ranges.top_countries"]],
    ["only the list's period", ["ranges.top_countries"]],
  ] as const)
    it(`drops a saved pick with no rows when ${which} changes, and gives focus back to the list that offers it`, async () => {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await page.goto(`${served.origin}/saved`);
      const list = page.locator('hatchmark-chart[block="ranges.top_countries"]');
      await list.evaluate(
        (el) =>
          (el as Chart).payload !== undefined ||
          new Promise((shown) =>
            el.addEventListener("hatchmark-state", (event) => {
              if ((event as CustomEvent<{ status: string }>).detail.status === "ready") shown(true);
            }),
          ),
      );
      expect(await chips(page)).toEqual(["Country: Iceland"]);
      expect(await list.locator("[data-hm-k]").count()).toBeGreaterThan(0);
      await page.locator("hatchmark-scope .hm-picks-clear").focus();
      const cleared = await page.locator("hatchmark-scope").evaluate(
        (scope, [blocks, range]) =>
          new Promise<string>((settled) => {
            const list = scope.querySelector('hatchmark-chart[block="ranges.top_countries"]');
            scope.addEventListener("hatchmark-pick", (event) => {
              const id = (event as CustomEvent<{ cleared?: string }>).detail.cleared;
              if (id === undefined) return;
              list?.addEventListener("hatchmark-state", (state) => {
                if ((state as CustomEvent<{ status: string }>).detail.status === "ready")
                  settled(id);
              });
            });
            for (const block of blocks as string[])
              scope
                .querySelector(`hatchmark-chart[block="${block}"]`)
                ?.setAttribute("period", range as string);
          }),
        [blocks, `${RANGE.start}..${RANGE.end}`] as const,
      );
      expect(cleared).toBe("country");
      expect(await chips(page)).toEqual([]);
      expect(
        await page.evaluate(() => (document.querySelector("hatchmark-scope") as Scope).picks),
      ).toEqual({});
      expect(await focused(page)).toBe("ranges.top_countries hm-top_countries-t");
      await page.locator('hatchmark-chart[block="ranges.top_countries"]').evaluate(
        (el) =>
          new Promise((redrawn) => {
            new MutationObserver(redrawn).observe(el.shadowRoot as ShadowRoot, { childList: true });
            (el.closest("hatchmark-scope") as HTMLElement).style.cssText =
              "display:block;width:1000px";
          }),
      );
      expect(await focused(page)).toBe("ranges.top_countries hm-top_countries-t");
      await page.close();
    });

  it("keeps focus in the list when a key is unpicked there from the keyboard", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(`${served.origin}/two`);
    const button = pickButton(page, "global_payments.top_countries", "Germany");
    await expect.poll(() => button.count()).toBe(1);
    await button.focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => chips(page)).toEqual(["Country: Germany"]);
    await expect.poll(() => button.getAttribute("aria-pressed")).toBe("true");
    await button.focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => chips(page)).toEqual([]);
    await expect.poll(() => focused(page)).toMatch(/^global_payments\.top_countries /);
    await page.close();
  });

  it("keeps a keyboard reader's focus on the pick when the chart redraws before its picked rows arrive", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(/Germany/, async (route) => {
      await held;
      await route.continue();
    });
    await page.goto(`${served.origin}/two`);
    const list = page.locator('hatchmark-chart[block="global_payments.top_countries"]');
    const button = pickButton(page, "global_payments.top_countries", "Germany");
    await expect.poll(() => button.count()).toBe(1);
    await button.focus();
    await page.keyboard.press("Enter");
    await page.evaluate(() => {
      (document.querySelector("hatchmark-scope") as HTMLElement).style.cssText =
        "display:block;width:1000px";
    });
    await expect.poll(() => button.getAttribute("aria-pressed")).toBe("true");
    expect(await focused(page)).toBe("global_payments.top_countries hm-pick-b");
    release();
    await expect
      .poll(() => list.evaluate((el) => (el as Chart).payload?.state.picks))
      .toEqual({ country: "Germany" });
    expect(await focused(page)).toBe("global_payments.top_countries hm-pick-b");
    await page.keyboard.press("Enter");
    await expect.poll(() => chips(page)).toEqual([]);
    await page.close();
  });

  it("leaves focus where the page moved it while a chart redraws", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(`${served.origin}/two`);
    const button = pickButton(page, "global_payments.top_countries", "Germany");
    await expect.poll(() => button.count()).toBe(1);
    await page.evaluate(() => {
      const outside = document.createElement("button");
      outside.id = "outside";
      outside.textContent = "Outside";
      document.body.prepend(outside);
    });
    await button.focus();
    await page.locator('hatchmark-chart[block="global_payments.top_countries"]').evaluate(
      (el) =>
        new Promise((redrawn) => {
          const root = el.shadowRoot as ShadowRoot;
          root.addEventListener("focusout", () => document.getElementById("outside")?.focus(), {
            once: true,
          });
          new MutationObserver(redrawn).observe(root, { childList: true });
          (el.closest("hatchmark-scope") as HTMLElement).style.cssText =
            "display:block;width:1000px";
        }),
    );
    const blurred = await page.evaluate(() => document.activeElement?.id === "outside");
    if (engine === "Chromium") expect(blurred).toBe(true);
    expect(await focused(page)).toBe(
      blurred ? "button -" : "global_payments.top_countries hm-pick-b",
    );
    await page.close();
  });

  it("leaves focus on a control the reader moved to while a pick was loading", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(/Germany/, async (route) => {
      await held;
      await route.continue();
    });
    await page.goto(`${served.origin}/two`);
    await page.evaluate(() => {
      const outside = document.createElement("button");
      outside.id = "outside";
      outside.textContent = "Outside";
      document.body.prepend(outside);
    });
    const list = page.locator('hatchmark-chart[block="global_payments.top_countries"]');
    const button = pickButton(page, "global_payments.top_countries", "Germany");
    await expect.poll(() => button.count()).toBe(1);
    await button.focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => chips(page)).toEqual(["Country: Germany"]);
    await page.locator("#outside").focus();
    release();
    await expect
      .poll(() => list.evaluate((el) => (el as Chart).payload?.state.picks))
      .toEqual({ country: "Germany" });
    expect(await focused(page)).toBe("button -");
    await page.close();
  });

  it("keeps focus on a chart's keyboard-pickable marks when the chart redraws", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1400 } });
    await page.goto(`${served.origin}/picks`);
    const bars = page.locator('hatchmark-chart[block="picks.auth_by_region"]');
    const marks = bars.locator("figure[data-hm-pick] svg[data-hm-kind][tabindex]:visible");
    await expect.poll(() => marks.count()).toBe(1);
    const kind = await marks.getAttribute("data-hm-kind");
    await marks.focus();
    await bars.evaluate(
      (el) =>
        new Promise((redrawn) => {
          new MutationObserver(redrawn).observe(el.shadowRoot as ShadowRoot, { childList: true });
          (el.closest("hatchmark-scope") as HTMLElement).style.cssText =
            "display:block;width:1000px";
        }),
    );
    expect(
      await bars.evaluate((el) => {
        const inner = el.shadowRoot?.activeElement;
        return document.activeElement === el && inner?.matches("figure[data-hm-pick] svg")
          ? [inner.getAttribute("data-hm-kind"), inner.getBoundingClientRect().width > 0]
          : null;
      }),
    ).toEqual([kind, true]);
    await page.close();
  });

  it("gives focus to the second dashboard's list when the second of two chips is cleared from the keyboard", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(`${served.origin}/two`);
    for (const [block, key, n] of [
      ["global_payments.top_countries", "Germany", 1],
      ["ranges.top_countries", "United States", 2],
    ] as const) {
      const button = pickButton(page, block, key);
      await expect.poll(() => button.count()).toBe(1);
      await button.focus();
      await page.keyboard.press("Enter");
      await expect.poll(() => page.locator("hatchmark-scope .hm-picks").count()).toBe(n);
    }
    expect(await chips(page)).toEqual(["Country: Germany", "Country: United States"]);
    await page.locator("hatchmark-scope .hm-picks-clear").nth(1).focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => chips(page)).toEqual(["Country: Germany"]);
    await expect.poll(() => focused(page)).toMatch(/^ranges\.top_countries /);
    await page.close();
  });

  it("keeps the last control of the last scope on a phone reachable above an earlier scope's floating chips", async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(`${served.origin}/end`);
    for (const [scope, block, n] of [
      ["#b", "ranges.top_countries", 1],
      ["#a", "ranges.top_countries", 1],
      ["#a", "global_payments.top_countries", 2],
    ] as const) {
      const button = page.locator(`${scope} hatchmark-chart[block="${block}"] .hm-pick-b`).first();
      await expect.poll(() => button.count()).toBe(1);
      await button.click();
      await expect.poll(() => page.locator(`${scope} .hm-picks`).count()).toBe(n);
    }
    const layout = await page.evaluate(async () => {
      await new Promise((r) => setTimeout(r, 300));
      window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const bar = (id: string) =>
        document.getElementById(id)?.shadowRoot?.querySelector(".hm-chips") as Element;
      const top = bar("a").getBoundingClientRect().top;
      const hits = (el: Element) => {
        const box = el.getBoundingClientRect();
        const hit = (el.getRootNode() as ShadowRoot).elementFromPoint(
          box.x + box.width / 2,
          box.y + box.height / 2,
        );
        return box.bottom <= top && (hit === el || el.contains(hit));
      };
      const last = [...document.querySelectorAll("#b hatchmark-chart")]
        .at(-1)
        ?.shadowRoot?.querySelectorAll(".hm-pick-b");
      const control = last?.item(last.length - 1) as Element;
      const lastHit = hits(control);
      const clear = document
        .getElementById("b")
        ?.shadowRoot?.querySelector(".hm-picks-clear") as Element;
      window.scrollBy(0, clear.getBoundingClientRect().bottom - (top - 8));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return {
        positions: [getComputedStyle(bar("a")).position, getComputedStyle(bar("b")).position],
        lastControl: lastHit,
        siblingClear: hits(clear),
      };
    });
    expect(layout).toEqual({
      positions: ["fixed", "static"],
      lastControl: true,
      siblingClear: true,
    });
    await page.close();
  });
});
