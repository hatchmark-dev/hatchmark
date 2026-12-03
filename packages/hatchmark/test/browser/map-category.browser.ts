/// <reference lib="dom" />
import { readFile } from "node:fs/promises";
import path from "node:path";
import type {
  BlockData,
  DashboardData,
  KpiData,
  MapData,
} from "@hatchmark/render/compiler/dashboard-data.js";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { formatValue } from "@hatchmark/render/index.js";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { crossKey, type SegmentData } from "../../src/compiler/index.js";
import { buildProject, removeProjects, writeExample } from "../node/fixture.js";

const MAP = {
  type: "map",
  id: "regions",
  geo: "world-countries",
  region: "country",
  value: "region",
};

let browser: Browser;
let root: string;

beforeAll(async () => {
  root = await writeExample(
    {},
    {
      regions: {
        title: "Regions",
        period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
        blocks: [{ type: "kpi", id: "revenue", metric: "revenue" }, MAP],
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

async function open(query = ""): Promise<{ page: Page; errors: string[] }> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(`file://${path.join(root, "dist", "regions", "index.html")}${query}`);
  return { page, errors };
}

async function embedded(): Promise<SegmentData> {
  const html = await readFile(path.join(root, "dist", "regions", "index.html"), "utf8");
  const json = html.match(
    /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s,
  );
  return readSegments(JSON.parse(json?.[1] ?? "{}"));
}

function base(data: SegmentData): DashboardData {
  const shown = data.states[""]?.data;
  if (shown === undefined) throw new Error("no base state");
  return shown;
}

function categoryMap(data: DashboardData): MapData {
  const block = data.blocks.find((b): b is MapData => b.type === "map");
  if (block?.categories === undefined) throw new Error("no category map");
  return block;
}

function picked(data: SegmentData, key: string): DashboardData {
  const pick = data.picks?.[crossKey("", "country", key)];
  const shown = base(data);
  if (pick === undefined) throw new Error(`no pick country=${key}`);
  const own: BlockData[] = pick.blocks[""] ?? [];
  return { ...shown, blocks: shown.blocks.map((b) => own.find((o) => o.id === b.id) ?? b) };
}

const revenue = (data: DashboardData) => {
  const block = data.blocks.find((b): b is KpiData => b.type === "kpi");
  const info = data.metrics.revenue;
  if (!block || !info) throw new Error("no revenue KPI");
  return formatValue(block.value, info, data.locale, "headline");
};

const settled = (page: Page) =>
  page.waitForFunction(() => !document.querySelector("main.hm-grid")?.hasAttribute("aria-busy"));

describe("category map in a browser", () => {
  it("lists every value in the key with its count of regions, most regions first", async () => {
    const map = categoryMap(base(await embedded()));
    const { page, errors } = await open();
    const items = page.locator('figure[data-hm-map="regions"] .hm-map-legend .hm-map-cat');
    const shown = await items.evaluateAll((els) =>
      els.map((el) => [...el.children].slice(1).map((c) => c.textContent)),
    );
    expect(shown).toEqual(map.categories?.map((c) => [c.label, String(c.regions)]));
    const counts = map.categories?.map((c) => c.regions) ?? [];
    expect(counts).toEqual([...counts].sort((a, b) => b - a));
    expect(errors).toEqual([]);
    await page.close();
  });

  it("groups the list under each value, in the key's order, with every coloured region", async () => {
    const map = categoryMap(base(await embedded()));
    const { page, errors } = await open();
    const list = page.locator('figure[data-hm-map="regions"] ol.hm-map-cats');
    const groups = await list
      .locator("li.hm-ml-g")
      .evaluateAll((els) =>
        els.map((el) => [
          el.querySelector(".hm-ml-gn")?.textContent,
          el.querySelector(".hm-ml-v")?.textContent,
        ]),
      );
    expect(groups.slice(0, map.categories?.length)).toEqual(
      map.categories?.map((c) => [c.label, String(c.regions)]),
    );
    const coloured = map.regions.filter((g) => g.category !== undefined).map((g) => g.id);
    const rows = await list
      .locator("li[data-hm-r]")
      .evaluateAll((els) => els.map((el) => el.getAttribute("data-hm-r")));
    expect(rows.toSorted()).toEqual(coloured.toSorted());
    expect(errors).toEqual([]);
    await page.close();
  });

  it("shows a region's value on hover and filters the other blocks when clicked", async () => {
    const data = await embedded();
    const map = categoryMap(base(data));
    const region = map.regions.find((g) => g.id === "BRA");
    const label =
      region?.category === undefined ? undefined : map.categories?.[region.category]?.label;
    expect(label).toBeDefined();
    const { page, errors } = await open();
    const brazil = await page
      .locator('figure[data-hm-map="regions"] svg[data-hm-kind=map] [data-hm-r="BRA"]')
      .boundingBox();
    if (brazil === null) throw new Error("Brazil is not drawn");
    await page.mouse.move(brazil.x + brazil.width / 2, brazil.y + brazil.height / 2);
    expect(await page.locator(".hm-tip-h").textContent()).toBe("Brazil");
    expect(await page.locator(".hm-tip-v").textContent()).toBe(label);
    await page.mouse.down();
    await page.mouse.up();
    await settled(page);
    const key = new URL(page.url()).searchParams.get("country");
    expect(key).not.toBeNull();
    expect(await page.locator(".hm-kpi .hm-kpi-value").first().textContent()).toBe(
      revenue(picked(data, key as string)),
    );
    expect(await page.locator("[data-hm-picks]").textContent()).toBe(`Country: ${key}`);
    await expect
      .poll(() => page.locator('figure[data-hm-map="regions"] .hm-pick-ring path').count())
      .toBeGreaterThan(0);
    expect(errors).toEqual([]);
    await page.close();
  });
});
