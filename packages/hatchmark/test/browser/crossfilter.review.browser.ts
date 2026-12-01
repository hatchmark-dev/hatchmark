/// <reference lib="dom" />
import path from "node:path";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, removeProjects, writeProject } from "../node/fixture.js";

let browser: Browser;
let root: string;

const value = metric({
  type: "aggregate",
  table: "sales",
  time: "day",
  aggregate: "sum",
  column: "value",
});

beforeAll(async () => {
  const written = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "picks",
      timezone: "UTC",
      sources: { sales: { type: "csv", path: "data/sales.csv" } },
    },
    "data/sales.csv":
      "day,channel,value\n2025-01-17,mobile,80\n2025-01-17,Email,5\n2025-01-18,,17\n2026-05-01,other,90\n2026-06-25,Social,10\n2026-06-26,Email,20\n2026-06-30,Social,1\n",
    "metrics/value.yaml": value,
    "dashboards/shared.yaml": {
      title: "Shared",
      period: { asOf: "2026-06-30", range: "all_time", compare: "none" },
      blocks: [
        { type: "table", id: "top", by: ["channel"], metrics: ["value"], limit: 1 },
        { type: "table", id: "all", by: ["channel"], metrics: ["value"] },
        { type: "kpi", id: "total", metric: "value", compare: "none" },
      ],
    },
    "dashboards/top.yaml": {
      title: "Top",
      period: { asOf: "2026-06-30", range: "last_90_days", compare: "none" },
      filters: [
        {
          type: "period",
          id: "period",
          options: ["last_7_days", "last_90_days"],
          default: "last_90_days",
        },
      ],
      blocks: [
        { type: "table", id: "top", by: ["channel"], metrics: ["value"], limit: 1 },
        { type: "kpi", id: "total", metric: "value", compare: "none" },
      ],
    },
    "dashboards/ranged.yaml": {
      title: "Ranged",
      period: { asOf: "2026-06-30", range: "last_90_days", compare: "none" },
      filters: [
        {
          type: "period",
          id: "period",
          options: ["last_7_days", "last_90_days"],
          default: "last_90_days",
        },
      ],
      blocks: [
        { type: "kpi", id: "total", metric: "value", compare: "none" },
        { type: "bar", id: "channels", by: "channel", metrics: ["value"] },
        { type: "table", id: "rows", by: ["channel"], metrics: ["value"] },
      ],
    },
  });
  root = written.root;
  expect((await buildProject(root)).code).toBe(0);
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  await removeProjects();
});

async function open(name: string, query = ""): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  await page.goto(`file://${path.join(root, "dist", name, "index.html")}${query}`);
  return page;
}

const settled = (page: Page) =>
  page.waitForFunction(() => !document.querySelector("main.hm-grid")?.hasAttribute("aria-busy"));
const focusedCard = (page: Page) =>
  page.evaluate(() => [
    document.activeElement?.tagName,
    document.activeElement?.closest("[aria-labelledby]")?.getAttribute("aria-labelledby"),
  ]);

it("keeps keyboard focus on the control used when an earlier block on the column lacks it", async () => {
  const page = await open("shared");
  await page.locator('[aria-labelledby="hm-all-t"] tr[data-hm-k="Email"] button').focus();
  await page.keyboard.press("Space");
  await page.waitForFunction(() => location.search.includes("channel=Email"));
  await settled(page);
  expect(await focusedCard(page)).toEqual(["BUTTON", "hm-all-t"]);
  await page.locator("[data-hm-picks] button").focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => !location.search.includes("channel="));
  await settled(page);
  const [tag] = await focusedCard(page);
  expect(tag).not.toBe("BODY");
  await page.close();
});

it("clears a pick a custom range has no rows for, and says why", async () => {
  const page = await open("ranged", "?channel=other&period=2025-01-17..2025-01-17");
  await page.waitForFunction(() => !new URLSearchParams(location.search).has("channel"));
  await settled(page);
  expect(await page.locator("[data-hm-picks]").isHidden()).toBe(true);
  expect(new URL(page.url()).searchParams.get("period")).toBe("2025-01-17..2025-01-17");
  await expect
    .poll(() => page.locator(".hm-sr[aria-live]").allTextContents())
    .toContainEqual(expect.stringContaining("Channel other cleared: no data for it in this range"));
  await page.close();
});

it("moves focus to the picked block's title when a clear leaves no pick control", async () => {
  const page = await open("top", "?period=2025-01-17..2025-01-17&channel=Email");
  await settled(page);
  await expect.poll(() => page.locator("[data-hm-picks]").textContent()).toBe("Channel: Email");
  await page.locator("[data-hm-picks] button").focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => !location.search.includes("channel="));
  await settled(page);
  await expect.poll(() => focusedCard(page)).toEqual(["H2", "hm-top-t"]);
  await page.close();
});

for (const day of ["2025-01-18", "2025-01-19"]) {
  it(`clears a pick on a custom day with only empty categories or no rows (${day})`, async () => {
    const page = await open("ranged", `?channel=other&period=${day}..${day}`);
    await page.waitForFunction(() => !new URLSearchParams(location.search).has("channel"));
    await settled(page);
    expect(await page.locator("[data-hm-picks]").isHidden()).toBe(true);
    await page.close();
  });
}
