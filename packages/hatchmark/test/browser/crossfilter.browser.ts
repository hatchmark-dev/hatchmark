/// <reference lib="dom" />
import { readFile } from "node:fs/promises";
import path from "node:path";
import type {
  BlockData,
  DashboardData,
  KpiData,
} from "@hatchmark/render/compiler/dashboard-data.js";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { formatValue } from "@hatchmark/render/index.js";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { crossKey, type SegmentData, stateKey } from "../../src/compiler/index.js";
import { buildProject, removeProjects, writeExample } from "../node/fixture.js";

const PERIOD = { asOf: "latest_data", range: "last_12_months", compare: "previous_period" };
const KPIS = [
  { type: "kpi", id: "revenue", metric: "revenue" },
  { type: "kpi", id: "orders", metric: "orders" },
];
const CHANNELS = { type: "bar", id: "by_channel", metrics: ["revenue"], by: "channel" };
const COUNTRIES = {
  type: "table",
  id: "countries",
  by: ["country"],
  metrics: ["revenue"],
  limit: 6,
};
const MAP = {
  type: "map",
  id: "world",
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
      plain: {
        title: "Plain",
        period: PERIOD,
        blocks: [
          ...KPIS,
          CHANNELS,
          { type: "donut", id: "by_category", metric: "revenue", by: "category" },
        ],
      },
      filtered: {
        title: "Filtered",
        period: PERIOD,
        filters: [
          {
            type: "period",
            id: "period",
            options: ["last_30_days", "last_12_months"],
            default: "last_12_months",
            custom: false,
          },
          { type: "select", id: "region", label: "Region", column: "region" },
        ],
        blocks: [...KPIS, CHANNELS, COUNTRIES, MAP],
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

async function open(
  name: string,
  query = "",
  width = 1280,
): Promise<{ page: Page; errors: string[] }> {
  const page = await browser.newPage({ viewport: { width, height: 1000 } });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(`file://${path.join(root, "dist", name, "index.html")}${query}`);
  return { page, errors };
}

async function embedded(name: string): Promise<SegmentData> {
  const html = await readFile(path.join(root, "dist", name, "index.html"), "utf8");
  const json = html.match(
    /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s,
  );
  return readSegments(JSON.parse(json?.[1] ?? "{}"));
}

/** The data a pick shows, put together from its combination's state independently of the runtime. */
function pickedData(data: SegmentData, header: string, id: string, key: string): DashboardData {
  const pick = data.picks?.[crossKey(header, id, key)];
  const base = data.states[header]?.data;
  if (pick === undefined || base === undefined) throw new Error(`no pick ${id}=${key}`);
  const shown = base.periodFilter?.selected;
  const own: BlockData[] = pick.blocks[""] ?? (shown ? (pick.blocks[shown] ?? []) : []);
  return { ...base, blocks: base.blocks.map((b) => own.find((o) => o.id === b.id) ?? b) };
}

const headline = (data: DashboardData, metric: string) => {
  const block = data.blocks.find((b): b is KpiData => b.type === "kpi" && b.metric === metric);
  const info = data.metrics[metric];
  if (!block || !info) throw new Error(`no KPI ${metric}`);
  return formatValue(block.value, info, data.locale, "headline");
};

const settled = (page: Page) =>
  page.waitForFunction(() => !document.querySelector("main.hm-grid")?.hasAttribute("aria-busy"));
const kpi = (page: Page, label: string) =>
  page
    .locator(".hm-kpi")
    .filter({ has: page.locator(".hm-kpi-label", { hasText: new RegExp(`^${label}`) }) })
    .locator(".hm-kpi-value")
    .textContent();
const param = (page: Page, name: string) => new URL(page.url()).searchParams.get(name);

describe("picking a category filters the other blocks", () => {
  it("picks a bar with the keyboard, shows it, keeps it in the URL and clears it", async () => {
    const data = await embedded("plain");
    const channel = data.crossfilter?.find((c) => c.id === "channel");
    expect(channel?.blocks).toEqual(["by_channel"]);
    const { page, errors } = await open("plain");
    await page.locator('figure[data-hm-chart="by_channel"] svg[data-hm-kind]:visible').focus();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await settled(page);
    const keys = JSON.parse(
      (await page
        .locator('figure[data-hm-chart="by_channel"] > script[type="application/json"]')
        .textContent()) ?? "{}",
    ).keys as string[];
    const first = keys[0] as string;
    expect(param(page, "channel")).toBe(first);
    expect(await kpi(page, "Revenue")).toBe(
      headline(pickedData(data, "", "channel", first), "revenue"),
    );
    expect(await page.locator("[data-hm-picks]").textContent()).toBe(`Channel: ${first}`);
    await expect.poll(() => page.locator(".hm-pick-band").count()).toBeGreaterThan(0);
    const bars = await page
      .locator('figure[data-hm-chart="by_channel"] > script[type="application/json"]')
      .textContent();
    expect(JSON.parse(bars ?? "{}").headers).toHaveLength(keys.length);
    await page.getByRole("button", { name: `Clear Channel: ${first}` }).click();
    await settled(page);
    expect(param(page, "channel")).toBeNull();
    expect(await page.locator("[data-hm-picks]").isHidden()).toBe(true);
    expect(await kpi(page, "Revenue")).toBe(
      headline(data.states[""]?.data as DashboardData, "revenue"),
    );
    expect(errors).toEqual([]);
    await page.close();
  });

  it("picks a table row by click, follows the header filters and opens from a shared link", async () => {
    const data = await embedded("filtered");
    const all = stateKey([[]], "");
    const country = data.crossfilter?.find((c) => c.id === "country");
    expect(country?.blocks).toEqual(["countries", "world"]);
    const { page, errors } = await open("filtered");
    const row = page.locator('table[data-hm-pick="country"] tr[data-hm-k]').first();
    const key = (await row.getAttribute("data-hm-k")) as string;
    await row.locator(".hm-pick-b").click();
    await settled(page);
    expect(param(page, "country")).toBe(key);
    expect(await row.locator(".hm-pick-b").getAttribute("aria-pressed")).toBe("true");
    expect(await kpi(page, "Orders")).toBe(
      headline(pickedData(data, all, "country", key), "orders"),
    );
    await expect
      .poll(() => page.locator('figure[data-hm-map="world"] .hm-pick-ring path').count())
      .toBeGreaterThan(0);
    const link = page.url();
    await page.close();

    const shared = await open("filtered", new URL(link).search);
    await settled(shared.page);
    expect(await kpi(shared.page, "Orders")).toBe(
      headline(pickedData(data, all, "country", key), "orders"),
    );
    expect(await shared.page.locator("[data-hm-picks]").textContent()).toBe(`Country: ${key}`);
    expect([...errors, ...shared.errors]).toEqual([]);
    await shared.page.close();
  });

  it("drops a pick the header filters have no data for, and says so", async () => {
    const data = await embedded("filtered");
    const region = data.selects?.find((s) => s.id === "region");
    const picks = Object.keys(data.picks ?? {}).map(
      (k) => JSON.parse(k) as [string, string, string],
    );
    const stays = (r: string, key: string) =>
      picks.some(([h, id, k]) => h === stateKey([[r]], "") && id === "country" && k === key);
    const all = picks.filter(([h, id]) => h === stateKey([[]], "") && id === "country");
    const [, , key] = all.find(([, , k]) => region?.options.some((o) => !stays(o.key, k))) ?? [];
    const other = region?.options.find((o) => key !== undefined && !stays(o.key, key))?.key;
    if (key === undefined || other === undefined)
      throw new Error("every country is in every region");
    const { page, errors } = await open("filtered", `?country=${encodeURIComponent(key)}`);
    await settled(page);
    await page.locator('[data-hm-select="region"] [role=radio]', { hasText: other }).click();
    await settled(page);
    expect(param(page, "country")).toBeNull();
    expect(param(page, "region")).toBe(other);
    expect(await page.locator("[data-hm-picks]").isHidden()).toBe(true);
    await expect
      .poll(() => page.locator(".hm-header-side .hm-sr[aria-live]").allTextContents())
      .toContainEqual(expect.stringContaining(`Country ${key} cleared`));
    expect(errors).toEqual([]);
    await page.close();
  });

  it("picks a bar by click and a slice with the keyboard, fading the other slices", async () => {
    const { page, errors } = await open("plain");
    const svg = page.locator('figure[data-hm-chart="by_channel"] svg[data-hm-kind]:visible');
    const [start = 0, end = 0] = ((await svg.getAttribute("data-hm-band")) ?? "")
      .split(",")
      .map(Number);
    const [left = 0, top = 0, right = 0, bottom = 0] = (
      (await svg.getAttribute("data-hm-plot")) ?? ""
    )
      .split(",")
      .map(Number);
    const view = await svg.evaluate((s) => (s as SVGSVGElement).viewBox.baseVal.width);
    const box = await svg.boundingBox();
    const keys = JSON.parse(
      (await page
        .locator('figure[data-hm-chart="by_channel"] > script[type="application/json"]')
        .textContent()) ?? "{}",
    ).keys as string[];
    const step = (end - start) / keys.length;
    const scale = (box?.width ?? 0) / view;
    const vertical = (await svg.getAttribute("data-hm-o")) === "v";
    const along = start + step * 1.5;
    const across = vertical ? (top + bottom) / 2 : (left + right) / 2;
    await page.mouse.click(
      (box?.x ?? 0) + (vertical ? along : across) * scale,
      (box?.y ?? 0) + (vertical ? across : along) * scale,
    );
    await settled(page);
    expect(param(page, "channel")).toBe(keys[1]);
    const donut = page.locator('figure[data-hm-chart="by_category"] svg[data-hm-kind]:visible');
    await donut.focus();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await settled(page);
    expect(param(page, "channel")).toBeNull();
    expect(param(page, "category")).not.toBeNull();
    const faded = page.locator('figure[data-hm-chart="by_category"] svg.hm-picked:visible');
    await expect.poll(() => faded.locator(".hm-slice.hm-sel").count()).toBe(1);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("keeps the clear button in reach at the bottom of a phone screen", async () => {
    const { page } = await open("plain", "", 390);
    await page.locator('figure[data-hm-chart="by_channel"] svg[data-hm-kind]:visible').focus();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await settled(page);
    const chip = page.locator("[data-hm-picks]");
    expect(await chip.evaluate((el) => getComputedStyle(el).position)).toBe("fixed");
    const box = await chip.boundingBox();
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBeGreaterThan(900);
    await page.close();
  });
});
