/// <reference lib="dom" />
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DashboardData, KpiData } from "@hatchmark/render/compiler/dashboard-data.js";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { formatValue } from "@hatchmark/render/index.js";
import { type Browser, chromium, type Page, webkit } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { combinedState, type SegmentData, stateKey } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import {
  buildProject,
  metric,
  removeProjects,
  writeExample,
  writeProject,
} from "../node/fixture.js";

const KPIS = [
  { type: "kpi", id: "revenue", metric: "revenue" },
  { type: "kpi", id: "orders", metric: "orders" },
];
const PERIOD = { asOf: "latest_data", range: "last_12_months", compare: "previous_period" };
const REGION = { type: "select", id: "region", label: "Region", column: "region" };
const COUNTRY = { type: "select", id: "country", label: "Country", column: "country" };
const CHANNEL = { type: "select", id: "channel", label: "Channel", column: "channel" };
const CLUBS = ["Americas", "EMEA", "APAC"];
const MAP = {
  type: "map",
  id: "countries",
  geo: "world-countries",
  region: "country",
  value: "revenue",
};

const REPORT = [
  "---",
  "title: By region",
  "period: { asOf: latest_data, range: last_12_months, compare: previous_period }",
  "filters:",
  "  - type: select",
  "    id: region",
  "    label: Region",
  "    column: region",
  `    options: [${CLUBS.join(", ")}]`,
  "---",
  "",
  "Every number below follows the region picked.",
  "",
  "```hatchmark",
  "type: kpi",
  "id: revenue",
  "metric: revenue",
  "```",
  "",
  "```hatchmark",
  "type: bar",
  "id: channels",
  "title: Revenue by channel",
  "metrics: [revenue]",
  "by: channel",
  "orientation: horizontal",
  "```",
  "",
  "```hatchmark",
  "type: line",
  "id: months",
  "title: Revenue by month",
  "metrics: [revenue]",
  "grain: month",
  "```",
  "",
].join("\n");

let browser: Browser;
let root: string;

beforeAll(async () => {
  root = await writeExample(
    {},
    {
      region: { title: "Region", period: PERIOD, filters: [REGION], blocks: KPIS },
      channel: { title: "Channel", period: PERIOD, filters: [CHANNEL], blocks: KPIS },
      listed: {
        title: "Listed",
        period: PERIOD,
        filters: [{ ...REGION, options: CLUBS }],
        blocks: KPIS,
      },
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
  await mkdir(path.join(root, "reports"));
  await writeFile(path.join(root, "reports", "by-region.md"), REPORT);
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
  return readSegments(JSON.parse(json?.[1] ?? "{}"));
}

const shown = (data: DashboardData | undefined, metric: string) => {
  const block = data?.blocks.find((b): b is KpiData => b.type === "kpi" && b.metric === metric);
  const info = data?.metrics[metric];
  if (!data || !block || !info) throw new Error(`no KPI ${metric}`);
  return formatValue(block.value, info, data.locale, "headline");
};

const settled = (page: Page) =>
  page.waitForFunction(() => !document.querySelector("main")?.hasAttribute("aria-busy"));
const kpi = (page: Page, label: string) =>
  page
    .locator(".hm-kpi")
    .filter({ has: page.locator(".hm-kpi-label", { hasText: new RegExp(`^${label}`) }) })
    .locator(".hm-kpi-value")
    .textContent();
const button = (page: Page, id: string) =>
  page.locator(`[data-hm-select="${id}"] .hm-select-button`);
const value = (page: Page, id: string) =>
  page
    .locator(
      `[data-hm-select="${id}"] :is([data-hm-select-value], [role=radio][aria-checked=true])`,
    )
    .textContent();
const barBottom = (page: Page) =>
  page.evaluate(() => {
    const box = document.querySelector(".hm-nav")?.getBoundingClientRect();
    return box && box.width === window.innerWidth ? box.bottom : 0;
  });
const option = (page: Page, id: string, key: string) =>
  page.locator(`[data-hm-select="${id}"] [data-hm-option="${key}"]`);

describe("select filter", () => {
  it("shows each value's numbers and keeps the choice in the URL across a reload", async () => {
    const { states } = await embedded("channel");
    const { page, errors } = await open("channel");
    expect(await value(page, "channel")).toBe("All");
    expect(await kpi(page, "Revenue")).toBe(shown(states[stateKey([[]], "")]?.data, "revenue"));

    await button(page, "channel").click();
    expect(await button(page, "channel").getAttribute("aria-expanded")).toBe("true");
    await option(page, "channel", "Social").click();
    await settled(page);
    expect(await button(page, "channel").getAttribute("aria-expanded")).toBe("false");
    const social = states[stateKey([["Social"]], "")]?.data;
    await expect.poll(() => kpi(page, "Revenue")).toBe(shown(social, "revenue"));
    expect(await kpi(page, "Orders")).toBe(shown(social, "orders"));
    expect(await value(page, "channel")).toBe("Social");
    expect(new URL(page.url()).searchParams.getAll("channel")).toEqual(["Social"]);

    await page.reload();
    await settled(page);
    expect(await value(page, "channel")).toBe("Social");
    await expect.poll(() => kpi(page, "Revenue")).toBe(shown(social, "revenue"));

    await button(page, "channel").click();
    await page.locator('[data-hm-select="channel"] [data-hm-all]').click();
    await settled(page);
    expect(new URL(page.url()).searchParams.has("channel")).toBe(false);
    expect(errors).toEqual([]);
  });

  it("draws few choices as buttons, chosen with a click or the arrow keys", async () => {
    const { states, selects } = await embedded("region");
    const keys = (selects?.[0]?.options ?? []).map((o) => o.key);
    const next = keys[keys.indexOf("APAC") + 1] ?? "";
    const { page, errors } = await open("region");
    const radios = page.locator('[data-hm-select="region"] [role=radio]');
    expect(await radios.allTextContents()).toEqual(["All", ...keys]);
    expect(keys).toHaveLength(3);
    expect(await value(page, "region")).toBe("All");
    await option(page, "region", "APAC").click();
    await settled(page);
    const apac = states[stateKey([["APAC"]], "")]?.data;
    await expect.poll(() => kpi(page, "Revenue")).toBe(shown(apac, "revenue"));
    expect(new URL(page.url()).searchParams.getAll("region")).toEqual(["APAC"]);
    await expect.poll(() => page.evaluate(() => document.activeElement?.textContent)).toBe("APAC");
    await page.keyboard.press("ArrowRight");
    await settled(page);
    expect(await value(page, "region")).toBe(next);
    await expect
      .poll(() => kpi(page, "Revenue"))
      .toBe(shown(states[stateKey([[next]], "")]?.data, "revenue"));
    await expect
      .poll(() => page.locator(".hm-sr[aria-live]").allTextContents())
      .toContain(`Region: ${next}`);
    await page.keyboard.press("Home");
    await settled(page);
    expect(await value(page, "region")).toBe("All");
    expect(new URL(page.url()).searchParams.has("region")).toBe(false);
    expect(await page.locator('[data-hm-select="region"] [role=radio][tabindex="0"]').count()).toBe(
      1,
    );
    expect(errors).toEqual([]);
  });

  it("offers only the listed options, in their order, opening on the first", async () => {
    const { states, selects } = await embedded("listed");
    expect(selects?.[0]?.listed).toBe(true);
    expect(Object.keys(states)).toHaveLength(3);
    const { page, errors } = await open("listed");
    const radios = page.locator('[data-hm-select="region"] [role=radio]');
    expect(await radios.allTextContents()).toEqual(CLUBS);
    expect(await value(page, "region")).toBe("Americas");
    await expect
      .poll(() => kpi(page, "Revenue"))
      .toBe(shown(states[stateKey([["Americas"]], "")]?.data, "revenue"));
    await option(page, "region", "APAC").focus();
    await page.keyboard.press("ArrowRight");
    await settled(page);
    expect(await value(page, "region")).toBe("Americas");
    expect(new URL(page.url()).searchParams.has("region")).toBe(false);
    await page.keyboard.press("ArrowLeft");
    await settled(page);
    expect(await value(page, "region")).toBe("APAC");
    expect(new URL(page.url()).searchParams.getAll("region")).toEqual(["APAC"]);

    for (const query of ["?region=", "?region", "?region=Mars"]) {
      const bad = await open("listed", query);
      expect(await value(bad.page, "region"), query).toBe("Americas");
      expect(new URL(bad.page.url()).searchParams.has("region"), query).toBe(false);
      expect(bad.errors, query).toEqual([]);
    }
    expect(errors).toEqual([]);
  });

  it("works with the keyboard and announces the choice", async () => {
    const { states } = await embedded("channel");
    const { page } = await open("channel");
    await button(page, "channel").focus();
    await page.keyboard.press("ArrowDown");
    const list = page.locator('[data-hm-select="channel"] [role=listbox]');
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute("role")))
      .toBe("listbox");
    expect(await list.getAttribute("aria-activedescendant")).toMatch(/-all$/);
    await page.keyboard.press("End");
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await settled(page);
    expect(await value(page, "channel")).toBe("Affiliate");
    await expect
      .poll(() => kpi(page, "Revenue"))
      .toBe(shown(states[stateKey([["Affiliate"]], "")]?.data, "revenue"));
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.className))
      .toBe("hm-select-button");
    await expect
      .poll(() => page.locator(".hm-sr[aria-live]").allTextContents())
      .toContain("Channel: Affiliate");

    await page.keyboard.press("Enter");
    await page.keyboard.type("e");
    await page.keyboard.press("Escape");
    expect(await value(page, "channel")).toBe("Affiliate");
    expect(await button(page, "channel").getAttribute("aria-expanded")).toBe("false");
  });

  it("follows the period presets for each value", async () => {
    const { states } = await embedded("periods");
    const { page, errors } = await open("periods");
    expect(await value(page, "region")).toBe("EMEA");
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

  it("picks one value from All, and makes every value All when no row lacks a region", async () => {
    const { states, selects } = await embedded("multi");
    expect(selects?.[0]?.blanks).toBeUndefined();
    const keys = (selects?.[0]?.options ?? []).map((o) => o.key);
    expect(keys.length).toBeGreaterThan(2);
    const allRevenue = shown(states[stateKey([[]], "")]?.data, "revenue");
    const firstRevenue = shown(states[stateKey([keys.slice(0, 1)], "")]?.data, "revenue");
    const all = (page: Page) => page.locator('[data-hm-select="region"] [data-hm-all]');
    const checked = (page: Page) =>
      page
        .locator('[data-hm-select="region"] [data-hm-option][aria-selected="true"]')
        .evaluateAll((items) => items.map((i) => (i as HTMLElement).dataset.hmOption));

    const first = await open("multi");
    await button(first.page, "region").click();
    expect(await all(first.page).getAttribute("aria-selected")).toBe("true");
    expect(await checked(first.page)).toEqual([]);
    await option(first.page, "region", keys[0] ?? "").click();
    await settled(first.page);
    expect(await all(first.page).getAttribute("aria-selected")).toBe("false");
    expect(await checked(first.page)).toEqual(keys.slice(0, 1));
    expect(await value(first.page, "region")).toBe(keys[0]);
    await expect.poll(() => kpi(first.page, "Revenue")).toBe(firstRevenue);
    expect(new URL(first.page.url()).searchParams.getAll("region")).toEqual(keys.slice(0, 1));
    await all(first.page).click();
    await settled(first.page);
    expect(await checked(first.page)).toEqual([]);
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
    expect(await all(second.page).getAttribute("aria-selected")).toBe("true");
    expect(await checked(second.page)).toEqual([]);
    expect(await value(second.page, "region")).toBe("All");
    await expect.poll(() => kpi(second.page, "Revenue")).toBe(allRevenue);
    expect(second.page.url()).toBe(viaAll);
    expect(new URL(viaAll).searchParams.has("region")).toBe(false);
  });

  it("keeps a report's control above its blocks, live and focused, as each choice redraws them", async () => {
    const { states } = await embedded("by-region");
    for (const width of [1280, 390]) {
      const { page, errors } = await open("by-region", "", { width });
      const bands = page.locator(".hm-band-controls");
      expect(await bands.count()).toBe(1);
      expect(await page.locator(".hm-header [data-hm-select]").count()).toBe(0);
      for (const key of ["APAC", "EMEA"]) {
        await option(page, "region", key).click();
        await settled(page);
        expect(await value(page, "region")).toBe(key);
        await expect
          .poll(() => kpi(page, "Revenue"))
          .toBe(shown(states[stateKey([[key]], "")]?.data, "revenue"));
      }
      await page.keyboard.press("ArrowLeft");
      await settled(page);
      expect(await value(page, "region")).toBe("Americas");
      await expect
        .poll(() => page.evaluate(() => document.activeElement?.textContent))
        .toBe("Americas");
      expect(
        await page
          .locator('[data-hm-chart="channels"] > .hm-v')
          .evaluateAll((layers) => layers.filter((l) => l.querySelector("svg") === null).length),
      ).toBe(0);
      if (width < 600) {
        await page.evaluate(() => {
          const card = document.querySelector('[aria-labelledby="hm-months-t"]');
          document.body.style.paddingBottom = `${window.innerHeight}px`;
          window.scrollTo(0, (card?.getBoundingClientRect().top ?? 0) + window.scrollY - 40);
        });
        await expect.poll(async () => (await bands.boundingBox())?.y).toBe(await barBottom(page));
      }
      expect(errors).toEqual([]);
    }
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
    const phone = await open("channel", "", { width: 375 });
    const box = await button(phone.page, "channel").boundingBox();
    expect(box?.width).toBeGreaterThan(300);
    const wide = await open("channel", "", { width: 560 });
    const edges = await button(wide.page, "channel").evaluate((b) => {
      const chevron = b.querySelector(".hm-select-chevron")?.getBoundingClientRect();
      const value = b.querySelector(".hm-select-value")?.getBoundingClientRect();
      return {
        gap: b.getBoundingClientRect().right - (chevron?.right ?? 0),
        overlap: (value?.right ?? 0) - (chevron?.left ?? 0),
      };
    });
    expect(edges.gap).toBeLessThanOrEqual(12);
    expect(edges.overlap).toBeLessThanOrEqual(0);
    await button(phone.page, "channel").click();
    const panel = await phone.page
      .locator('[data-hm-select="channel"] .hm-select-panel')
      .boundingBox();
    const buttons = await open("region", "", { width: 320 });
    const row = await buttons.page.locator('[data-hm-select="region"] .hm-seg').boundingBox();
    const first = await option(buttons.page, "region", "APAC").boundingBox();
    const last = await option(buttons.page, "region", "EMEA").boundingBox();
    expect(first?.y).toBe(last?.y);
    expect((row?.x ?? -1) >= 0 && (row?.x ?? 0) + (row?.width ?? 0) <= 320).toBe(true);
    expect((panel?.x ?? -1) >= 0 && (panel?.x ?? 0) + (panel?.width ?? 0) <= 375).toBe(true);
  });
});

describe("listed selects with a period filter and two bands", () => {
  const CHANNELS = ["Email", "Social", "Paid"];
  const DEVICES = ["Desktop", "Phone"];
  const day = (i: number) =>
    new Date(Date.UTC(2026, 2, 3) + i * 86_400_000).toISOString().slice(0, 10);
  const ORDERS = Array.from({ length: 90 }, (_, i) => ({
    day: day(i),
    channel: CHANNELS[i % 3] as string,
    amount: i + 1,
  }));
  const VISITS = Array.from({ length: 90 }, (_, i) => ({
    day: day(i),
    device: DEVICES[i % 2] as string,
    visits: 100 + i,
  }));
  const revenue = (channel: string, from: string) =>
    ORDERS.filter((o) => o.channel === channel && o.day >= from).reduce((s, o) => s + o.amount, 0);
  const visits = (device: string) =>
    VISITS.filter((v) => v.device === device).reduce((s, v) => s + v.visits, 0);
  const PERIOD = { asOf: "2026-05-31", range: "last_90_days", compare: "none" };
  const LISTED_CHANNEL = { type: "select", id: "channel", column: "channel", options: CHANNELS };
  const LISTED_DEVICE = { type: "select", id: "device", column: "device", options: DEVICES };
  let own: string;
  let engines: Browser[];

  beforeAll(async () => {
    ({ root: own } = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "bands",
        timezone: "UTC",
        sources: {
          orders: { type: "csv", path: "data/orders.csv" },
          visits: { type: "csv", path: "data/visits.csv" },
        },
      },
      "data/orders.csv": `day,channel,amount\n${ORDERS.map((o) => `${o.day},${o.channel},${o.amount}`).join("\n")}\n`,
      "data/visits.csv": `day,device,visits\n${VISITS.map((v) => `${v.day},${v.device},${v.visits}`).join("\n")}\n`,
      "metrics/revenue.yaml": metric({
        type: "aggregate",
        table: "orders",
        time: "day",
        aggregate: "sum",
        column: "amount",
        label: "Revenue",
      }),
      "metrics/visits.yaml": metric({
        type: "aggregate",
        table: "visits",
        time: "day",
        aggregate: "sum",
        column: "visits",
        label: "Visits",
      }),
      "dashboards/periods.yaml": {
        title: "Periods",
        period: PERIOD,
        filters: [
          {
            type: "period",
            id: "period",
            options: ["last_30_days", "last_90_days"],
            default: "last_90_days",
            custom: false,
          },
          LISTED_CHANNEL,
        ],
        blocks: [{ type: "kpi", id: "revenue", metric: "revenue" }],
      },
      "dashboards/custom.yaml": {
        title: "Custom",
        period: PERIOD,
        filters: [
          {
            type: "period",
            id: "period",
            options: ["last_30_days", "last_90_days"],
            default: "last_90_days",
          },
          { ...LISTED_CHANNEL, options: [...CHANNELS, "Ghost"] },
        ],
        blocks: [{ type: "kpi", id: "revenue", metric: "revenue" }],
      },
      "reports/bands.md": [
        "---",
        "title: Bands",
        "period: { asOf: 2026-05-31, range: last_90_days, compare: none }",
        "filters:",
        ...[LISTED_DEVICE, LISTED_CHANNEL].flatMap((f) => [
          "  - type: select",
          `    id: ${f.id}`,
          `    column: ${f.column}`,
          `    options: [${f.options.join(", ")}]`,
        ]),
        "---",
        "",
        "```hatchmark",
        "type: kpi",
        "id: revenue",
        "metric: revenue",
        "```",
        "",
        "```hatchmark",
        "type: line",
        "id: revenue_line",
        "metrics: [revenue]",
        "grain: week",
        "```",
        "",
        "Visits follow their own control.",
        "",
        "```hatchmark",
        "type: kpi",
        "id: visits",
        "metric: visits",
        "```",
        "",
        "```hatchmark",
        "type: line",
        "id: visits_line",
        "metrics: [visits]",
        "grain: week",
        "```",
        "",
      ].join("\n"),
    }));
    expect((await buildProject(own)).code).toBe(0);
    engines = [await chromium.launch(), await webkit.launch()];
  });

  afterAll(async () => {
    for (const engine of engines ?? []) await engine.close();
  });

  const visit = async (engine: Browser, name: string, query = "", width = 1280) => {
    const page = await engine.newPage({ viewport: { width, height: 460 } });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(`file://${path.join(own, "dist", name, "index.html")}${query}`);
    return { page, errors };
  };
  const number = async (page: Page, label: string) =>
    Number((await kpi(page, label))?.replace(/[^0-9.]/g, ""));

  it("keeps the shared period for a listed value, from a link and after a choice", async () => {
    const html = await readFile(path.join(own, "dist", "periods", "index.html"), "utf8");
    const segments = readSegments(
      JSON.parse(
        html.match(
          /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s,
        )?.[1] ?? "{}",
      ),
    ) as SegmentData;
    expect(Object.values(segments.states).every((s) => s.periods !== undefined)).toBe(true);
    const { page, errors } = await visit(
      engines[0] as Browser,
      "periods",
      "?period=last_30_days&channel=Paid",
    );
    await settled(page);
    await expect.poll(() => number(page, "Revenue")).toBe(revenue("Paid", "2026-05-02"));
    await option(page, "channel", "Social").click();
    await settled(page);
    await expect.poll(() => number(page, "Revenue")).toBe(revenue("Social", "2026-05-02"));
    expect(new URL(page.url()).searchParams.get("period")).toBe("last_30_days");
    expect(errors).toEqual([]);
    await page.close();
  });

  it("keeps a custom range across an option no row holds", async () => {
    const range = "2026-04-01..2026-04-30";
    const inApril = (channel: string) =>
      ORDERS.filter((o) => o.channel === channel && o.day.startsWith("2026-04")).reduce(
        (s, o) => s + o.amount,
        0,
      );
    const { page, errors } = await visit(
      engines[0] as Browser,
      "custom",
      `?period=${range}&channel=Paid`,
    );
    await settled(page);
    await expect.poll(() => number(page, "Revenue")).toBe(inApril("Paid"));
    await option(page, "channel", "Ghost").click();
    await settled(page);
    expect(new URL(page.url()).searchParams.get("period")).toBe(range);
    await expect.poll(() => number(page, "Revenue")).toBe(0);
    await option(page, "channel", "Paid").click();
    await settled(page);
    expect(new URL(page.url()).searchParams.get("period")).toBe(range);
    await expect.poll(() => number(page, "Revenue")).toBe(inApril("Paid"));
    const direct = await visit(engines[0] as Browser, "custom", `?period=${range}&channel=Ghost`);
    await settled(direct.page);
    expect(new URL(direct.page.url()).searchParams.get("period")).toBe(range);
    expect([...errors, ...direct.errors]).toEqual([]);
    await page.close();
    await direct.page.close();
  });

  it("keys each control by its filter, whatever order the bands draw them in", async () => {
    const { page, errors } = await visit(engines[0] as Browser, "bands", "?channel=Paid");
    await settled(page);
    expect(await value(page, "channel")).toBe("Paid");
    await expect.poll(() => number(page, "Revenue")).toBe(revenue("Paid", "2026-03-03"));
    await expect.poll(() => number(page, "Visits")).toBe(visits("Desktop"));
    await option(page, "channel", "Social").click();
    await settled(page);
    expect(await value(page, "channel")).toBe("Social");
    await expect.poll(() => number(page, "Revenue")).toBe(revenue("Social", "2026-03-03"));
    await option(page, "device", "Phone").click();
    await settled(page);
    expect(await value(page, "device")).toBe("Phone");
    expect(await value(page, "channel")).toBe("Social");
    await expect.poll(() => number(page, "Visits")).toBe(visits("Phone"));
    expect(new URL(page.url()).searchParams.get("channel")).toBe("Social");
    expect(errors).toEqual([]);
    await page.close();
  });

  it("keeps a pinned control pinned when a choice redraws the page, in Chromium and WebKit", async () => {
    for (const engine of engines)
      for (const width of [320, 1280]) {
        const { page, errors } = await visit(engine, "bands", "", width);
        const band = page.locator('[data-hm-filter-band="channel"]');
        const top = await band.evaluate((b) => b.getBoundingClientRect().top + window.scrollY);
        await page.evaluate((y) => window.scrollTo(0, y + 40), top);
        const before = await page.evaluate(() => window.scrollY);
        expect(before).toBeGreaterThan(0);
        const box = await option(page, "channel", "Paid").boundingBox();
        await page.mouse.click(
          (box?.x ?? 0) + (box?.width ?? 0) / 2,
          (box?.y ?? 0) + (box?.height ?? 0) / 2,
        );
        await settled(page);
        await expect.poll(() => number(page, "Revenue")).toBe(revenue("Paid", "2026-03-03"));
        expect(await page.evaluate(() => window.scrollY)).toBeGreaterThanOrEqual(before);
        expect((await band.boundingBox())?.y).toBe(await barBottom(page));
        expect(errors).toEqual([]);
        await page.close();
      }
  });
});
