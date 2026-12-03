/// <reference lib="dom" />
import { mkdir, readFile, writeFile } from "node:fs/promises";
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
import { crossKey, type SegmentData } from "../../src/compiler/index.js";
import { buildProject, copyProject, EXAMPLE, removeProjects } from "../node/fixture.js";

const F = "```";
const fence = (...lines: string[]) => [`${F}hatchmark`, ...lines, F, ""];
const REPORT = [
  "---",
  "title: Channel review",
  "period:",
  "  asOf: latest_data",
  "  range: last_12_months",
  "  compare: previous_period",
  "---",
  "",
  "Revenue reached {{revenue}} over the year.",
  "",
  ...fence("type: kpi", "metric: revenue"),
  ...fence("type: bar", "id: by_channel", "metrics: [revenue]", "by: channel"),
  "---",
  "",
  ...fence("type: donut", "id: by_category", "metric: revenue", "by: category"),
];

let browser: Browser;
let root: string;

beforeAll(async () => {
  root = await copyProject(EXAMPLE, "hm-report-pick-");
  await mkdir(path.join(root, "reports"));
  await writeFile(path.join(root, "reports", "review.md"), REPORT.join("\n"));
  const built = await buildProject(root);
  expect(built.code, JSON.stringify(built.report)).toBe(0);
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  await browser?.close();
  await removeProjects();
});

async function embedded(): Promise<{ html: string; data: SegmentData }> {
  const html = await readFile(path.join(root, "dist", "review", "index.html"), "utf8");
  const json = html.match(
    /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s,
  );
  return { html, data: readSegments(JSON.parse(json?.[1] ?? "{}")) };
}

function pickedData(data: SegmentData, id: string, key: string): DashboardData {
  const pick = data.picks?.[crossKey("", id, key)];
  const base = data.states[""]?.data;
  if (pick === undefined || base === undefined) throw new Error(`no pick ${id}=${key}`);
  const shown = base.periodFilter?.selected;
  const own: BlockData[] = pick.blocks[""] ?? (shown ? (pick.blocks[shown] ?? []) : []);
  return { ...base, blocks: base.blocks.map((b) => own.find((o) => o.id === b.id) ?? b) };
}

const headline = (data: DashboardData) => {
  const block = data.blocks.find((b): b is KpiData => b.type === "kpi" && b.metric === "revenue");
  const info = data.metrics.revenue;
  if (!block || !info) throw new Error("no revenue KPI");
  return formatValue(block.value, info, data.locale, "headline");
};

const settled = (page: Page) =>
  page.waitForFunction(() => !document.querySelector("main")?.hasAttribute("aria-busy"));
const revenue = (page: Page) => page.locator(".hm-kpi .hm-kpi-value").first().textContent();
const donut = (page: Page) =>
  page.locator('figure[data-hm-chart="by_category"] svg[data-hm-kind]:visible').innerHTML();

describe("a pick on a report page", () => {
  it("redraws every section the way a dashboard does and keeps the sections", async () => {
    const { html, data } = await embedded();
    expect(html).toContain('<main class="hm-sections"');
    expect(data.crossfilter?.find((c) => c.id === "channel")?.blocks).toEqual(["by_channel"]);
    const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(`file://${path.join(root, "dist", "review", "index.html")}`);
    const before = { revenue: await revenue(page), donut: await donut(page) };
    expect(before.revenue).toBe(headline(data.states[""]?.data as DashboardData));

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
    expect(new URL(page.url()).searchParams.get("channel")).toBe(first);
    const picked = pickedData(data, "channel", first);
    await expect.poll(() => revenue(page)).toBe(headline(picked));
    expect(await revenue(page)).not.toBe(before.revenue);
    expect(await donut(page)).not.toBe(before.donut);
    expect(await page.locator("main.hm-sections > section.hm-grid").count()).toBe(2);
    expect(await page.locator(".hm-report .hm-prose").first().textContent()).toContain(
      headline(picked),
    );

    await page.goto(
      `file://${path.join(root, "dist", "review", "index.html")}?channel=${encodeURIComponent(first)}`,
    );
    await settled(page);
    await expect.poll(() => revenue(page)).toBe(headline(picked));
    expect(await page.locator("main.hm-sections > section.hm-grid").count()).toBe(2);
    expect(errors).toEqual([]);
    await page.close();
  }, 60_000);
});
