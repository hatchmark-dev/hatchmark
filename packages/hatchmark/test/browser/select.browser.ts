/// <reference lib="dom" />
import { readFile } from "node:fs/promises";
import path from "node:path";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DashboardData, KpiData } from "../../src/compiler/dashboard-data.js";
import { combinedState, type SegmentData, stateKey } from "../../src/compiler/index.js";
import { formatValue } from "../../src/render/index.js";
import { buildProject, removeProjects, writeExample } from "../node/fixture.js";

const KPIS = [
  { type: "kpi", id: "revenue", metric: "revenue" },
  { type: "kpi", id: "orders", metric: "orders" },
];
const PERIOD = { asOf: "latest_data", range: "last_12_months", compare: "previous_period" };
const REGION = { type: "select", id: "region", label: "Region", column: "region" };
const COUNTRY = { type: "select", id: "country", label: "Country", column: "country" };
const MAP = {
  type: "map",
  id: "countries",
  geo: "world-countries",
  region: "country",
  value: "revenue",
};

let browser: Browser;
let root: string;

beforeAll(async () => {
  root = await writeExample(
    {},
    {
      region: { title: "Region", period: PERIOD, filters: [REGION], blocks: KPIS },
      periods: {
        title: "Periods",
        period: PERIOD,
        filters: [
          {
            type: "period",
            id: "period",
            options: ["last_30_days", "last_12_months"],
            default: "last_12_months",
          },
          { ...REGION, default: "EMEA" },
        ],
        blocks: KPIS,
      },
      countries: {
        title: "Countries",
        period: PERIOD,
        filters: [{ ...COUNTRY, default: "US" }],
        blocks: [...KPIS, MAP],
      },
      multi: {
        title: "Multi",
        period: PERIOD,
        filters: [{ ...REGION, multiple: true }],
        blocks: KPIS,
      },
    },
  );
  expect((await buildProject(root)).code).toBe(0);
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  await removeProjects();
});

const file = (name: string) => `file://${path.join(root, "dist", name, "index.html")}`;

async function open(
  name: string,
  query = "",
  options: { width?: number; javaScriptEnabled?: boolean } = {},
): Promise<{ page: Page; errors: string[] }> {
  const page = await browser.newPage({
    viewport: { width: options.width ?? 1280, height: 1000 },
    javaScriptEnabled: options.javaScriptEnabled ?? true,
  });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(`${file(name)}${query}`);
  return { page, errors };
}

async function embedded(name: string): Promise<SegmentData> {
  const html = await readFile(path.join(root, "dist", name, "index.html"), "utf8");
  const json = html.match(
    /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s,
  );
  return JSON.parse(json?.[1] ?? "{}");
}

const shown = (data: DashboardData | undefined, metric: string) => {
  const block = data?.blocks.find((b): b is KpiData => b.type === "kpi" && b.metric === metric);
  const info = data?.metrics[metric];
  if (!data || !block || !info) throw new Error(`no KPI ${metric}`);
  return formatValue(block.value, info, data.locale, "headline");
};

const settled = (page: Page) =>
  page.waitForFunction(() => !document.querySelector("main.hm-grid")?.hasAttribute("aria-busy"));
const kpi = (page: Page, label: string) =>
  page.locator(".hm-kpi", { hasText: label }).locator(".hm-kpi-value").textContent();
const button = (page: Page, id: string) =>
  page.locator(`[data-hm-select="${id}"] .hm-select-button`);
const value = (page: Page, id: string) =>
  page.locator(`[data-hm-select="${id}"] [data-hm-select-value]`).textContent();
const option = (page: Page, id: string, key: string) =>
  page.locator(`[data-hm-select="${id}"] [data-hm-option="${key}"]`);

describe("select filter", () => {
  it("shows each value's numbers and keeps the choice in the URL across a reload", async () => {
    const { states } = await embedded("region");
    const { page, errors } = await open("region");
    expect(await value(page, "region")).toBe("All");
    expect(await kpi(page, "Revenue")).toBe(shown(states[stateKey([[]], "")]?.data, "revenue"));

    await button(page, "region").click();
    expect(await button(page, "region").getAttribute("aria-expanded")).toBe("true");
    await option(page, "region", "APAC").click();
    await settled(page);
    expect(await button(page, "region").getAttribute("aria-expanded")).toBe("false");
    const apac = states[stateKey([["APAC"]], "")]?.data;
    await expect.poll(() => kpi(page, "Revenue")).toBe(shown(apac, "revenue"));
    expect(await kpi(page, "Orders")).toBe(shown(apac, "orders"));
    expect(await value(page, "region")).toBe("APAC");
    expect(new URL(page.url()).searchParams.getAll("region")).toEqual(["APAC"]);

    await page.reload();
    await settled(page);
    expect(await value(page, "region")).toBe("APAC");
    await expect.poll(() => kpi(page, "Revenue")).toBe(shown(apac, "revenue"));

    await button(page, "region").click();
    await page.locator('[data-hm-select="region"] [data-hm-all]').click();
    await settled(page);
    expect(new URL(page.url()).searchParams.has("region")).toBe(false);
    expect(errors).toEqual([]);
  });

  it("works with the keyboard and announces the choice", async () => {
    const { states } = await embedded("region");
    const { page } = await open("region");
    await button(page, "region").focus();
    await page.keyboard.press("ArrowDown");
    const list = page.locator('[data-hm-select="region"] [role=listbox]');
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute("role")))
      .toBe("listbox");
    expect(await list.getAttribute("aria-activedescendant")).toMatch(/-all$/);
    await page.keyboard.press("End");
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await settled(page);
    expect(await value(page, "region")).toBe("Americas");
    await expect
      .poll(() => kpi(page, "Revenue"))
      .toBe(shown(states[stateKey([["Americas"]], "")]?.data, "revenue"));
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.className))
      .toBe("hm-select-button");
    await expect
      .poll(() => page.locator(".hm-sr[aria-live]").allTextContents())
      .toContain("Region: Americas");

    await page.keyboard.press("Enter");
    await page.keyboard.type("e");
    await page.keyboard.press("Escape");
    expect(await value(page, "region")).toBe("Americas");
    expect(await button(page, "region").getAttribute("aria-expanded")).toBe("false");
  });

  it("follows the period presets for each value", async () => {
    const { states } = await embedded("periods");
    const { page, errors } = await open("periods");
    expect(await value(page, "region")).toBe("EMEA");
    await button(page, "region").click();
    await option(page, "region", "Americas").click();
    await settled(page);
    await page.locator(".hm-period-button").click();
    await page.locator('[data-hm-preset="last_30_days"]').click();
    await settled(page);
    const state = states[stateKey([["Americas"]], "")];
    await expect
      .poll(() => kpi(page, "Revenue"))
      .toBe(shown(state?.periods?.presets.last_30_days, "revenue"));
    const url = new URL(page.url());
    expect(url.searchParams.get("region")).toBe("Americas");
    expect(url.searchParams.get("period")).toBe("last_30_days");
    expect(errors).toEqual([]);
  });

  it("filters a long list with the search field and opens on the map region's name", async () => {
    const { page, errors } = await open("countries");
    expect(await value(page, "country")).toBe("United States");
    await button(page, "country").click();
    const search = page.locator('[data-hm-select="country"] .hm-select-search');
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.className))
      .toBe("hm-select-search");
    await search.fill("germ");
    const visible = page.locator('[data-hm-select="country"] [role=option]:not([hidden])');
    expect(await visible.allTextContents()).toEqual(["Germany"]);
    await page.keyboard.press("Enter");
    await settled(page);
    expect(await value(page, "country")).toBe("Germany");
    expect(new URL(page.url()).searchParams.get("country")).toBe("Germany");
    expect(await page.locator("[data-hm-map]").count()).toBe(1);
    expect(errors).toEqual([]);
  });

  it("picks several values in a multiple select, adding up the values in the browser", async () => {
    const data = await embedded("multi");
    const options = data.selects?.[0]?.options ?? [];
    const set = ["APAC", "EMEA"];
    expect(data.states[stateKey([set], "")]).toBeUndefined();
    const combined = combinedState(
      data.combine as NonNullable<SegmentData["combine"]>,
      stateKey([[]], ""),
      { region: set },
      { region: options.filter((o) => set.includes(o.key)).map((o) => o.value) },
    );
    const { page } = await open("multi", "?region=EMEA");
    await button(page, "region").click();
    await option(page, "region", "APAC").click();
    await settled(page);
    expect(await button(page, "region").getAttribute("aria-expanded")).toBe("true");
    expect(await value(page, "region")).toBe("APAC, EMEA");
    await expect.poll(() => kpi(page, "Revenue")).toBe(shown(combined?.data, "revenue"));
    await expect.poll(() => kpi(page, "Orders")).toBe(shown(combined?.data, "orders"));
    expect(new URL(page.url()).searchParams.getAll("region")).toEqual(["APAC", "EMEA"]);
  });

  it("keeps All apart from every value checked in a multiple select", async () => {
    const { states, selects, combine } = await embedded("multi");
    const options = selects?.[0]?.options ?? [];
    const keys = options.map((o) => o.key);
    const every = combinedState(
      combine as NonNullable<SegmentData["combine"]>,
      stateKey([[]], ""),
      { region: keys },
      { region: options.map((o) => o.value) },
    );
    expect(keys.length).toBeGreaterThan(2);
    const allRevenue = shown(states[stateKey([[]], "")]?.data, "revenue");
    const all = (page: Page) => page.locator('[data-hm-select="region"] [data-hm-all]');
    const checked = (page: Page) =>
      page
        .locator('[data-hm-select="region"] [data-hm-option][aria-selected="true"]')
        .evaluateAll((items) => items.map((i) => (i as HTMLElement).dataset.hmOption));

    const first = await open("multi");
    await button(first.page, "region").click();
    expect(await all(first.page).getAttribute("aria-selected")).toBe("true");
    expect(await checked(first.page)).toEqual(keys);
    await option(first.page, "region", keys[0] ?? "").click();
    await settled(first.page);
    expect(await all(first.page).getAttribute("aria-selected")).toBe("false");
    expect(await checked(first.page)).toEqual(keys.slice(1));
    expect(await value(first.page, "region")).toBe(keys.slice(1).join(", "));
    expect(new URL(first.page.url()).searchParams.getAll("region")).toEqual(keys.slice(1));
    await all(first.page).click();
    await settled(first.page);
    expect(await checked(first.page)).toEqual(keys);
    expect(await value(first.page, "region")).toBe("All");
    await expect.poll(() => kpi(first.page, "Revenue")).toBe(allRevenue);
    const viaAll = first.page.url();

    const second = await open("multi", `?region=${encodeURIComponent(keys[0] ?? "")}`);
    await button(second.page, "region").click();
    expect(await checked(second.page)).toEqual(keys.slice(0, 1));
    await option(second.page, "region", keys[0] ?? "").click();
    expect(await checked(second.page)).toEqual(keys.slice(0, 1));
    for (const key of keys.slice(1)) await option(second.page, "region", key).click();
    await settled(second.page);
    expect(await all(second.page).getAttribute("aria-selected")).toBe("false");
    expect(await checked(second.page)).toEqual(keys);
    expect(await value(second.page, "region")).toBe(keys.join(", "));
    await expect.poll(() => kpi(second.page, "Revenue")).toBe(shown(every?.data, "revenue"));
    expect(new URL(second.page.url()).searchParams.getAll("region")).toEqual(keys);
    await all(second.page).click();
    await settled(second.page);
    await expect.poll(() => kpi(second.page, "Revenue")).toBe(allRevenue);
    expect(second.page.url()).toBe(viaAll);
    expect(new URL(viaAll).searchParams.has("region")).toBe(false);
  });

  it("ignores a URL value that is not an option", async () => {
    const { page, errors } = await open("region", "?region=Mars");
    expect(await value(page, "region")).toBe("All");
    expect(new URL(page.url()).searchParams.has("region")).toBe(false);
    expect(errors).toEqual([]);
  });

  it("states the applied value without scripts and fits a phone", async () => {
    const { page } = await open("periods", "", { javaScriptEnabled: false });
    expect(await value(page, "region")).toBe("EMEA");
    const phone = await open("region", "", { width: 375 });
    const box = await button(phone.page, "region").boundingBox();
    expect(box?.width).toBeGreaterThan(300);
    await button(phone.page, "region").click();
    const panel = await phone.page
      .locator('[data-hm-select="region"] .hm-select-panel')
      .boundingBox();
    expect((panel?.x ?? -1) >= 0 && (panel?.x ?? 0) + (panel?.width ?? 0) <= 375).toBe(true);
  });
});
