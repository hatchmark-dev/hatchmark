/// <reference lib="dom" />
import { pathToFileURL } from "node:url";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, removeProjects, writeProject } from "../node/fixture.js";

declare global {
  interface Window {
    releaseEngine?: () => void;
  }
}

let browser: Browser;
let root: string;

beforeAll(async () => {
  const multi = { type: "select", id: "category", column: "category", multiple: true };
  const period = { asOf: "2026-06-30", range: "all_time", compare: "none" };
  const blocks = [{ type: "kpi", id: "total", metric: "total" }];
  const project = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "combine",
      timezone: "UTC",
      sources: { events: { type: "csv", path: "events.csv" } },
    },
    "events.csv":
      "t,category,amount\n2026-06-01,A,10\n2026-06-02,B,20\n2026-06-03,C,40\n2026-06-04,D,80\n2026-06-05,,160\n2026-06-06,E,320\n",
    "metrics/total.yaml": metric({
      type: "aggregate",
      table: "events",
      time: "t",
      aggregate: "sum",
      column: "amount",
    }),
    "dashboards/d.yaml": { title: "D", period, filters: [multi], blocks },
  });
  root = project.root;
  const built = await buildProject(root);
  expect(built.code, JSON.stringify(built.report)).toBe(0);
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  await browser?.close();
  await removeProjects();
});

const url = (query = "") => `${pathToFileURL(`${root}/dist/d/index.html`).href}${query}`;

it("shows the set chosen last when a choice lands before the engine loads", async () => {
  const page = await browser.newPage();
  try {
    await page.addInitScript(() => {
      const append = HTMLHeadElement.prototype.append;
      HTMLHeadElement.prototype.append = function (...entries) {
        const engine = entries.some(
          (e) => e instanceof HTMLScriptElement && e.src.includes("hatchmark-periods"),
        );
        if (engine) window.releaseEngine = () => append.apply(this, entries);
        else append.apply(this, entries);
      };
    });
    await page.goto(url("?category=A&category=B"));
    await page.waitForFunction(() => Boolean(window.releaseEngine));
    await page.locator(".hm-select-button").click();
    await page.locator("[data-hm-option=C]").click();
    await page.evaluate(() => window.releaseEngine?.());
    const value = page.locator(".hm-kpi-value");
    await expect.poll(() => value.textContent()).toBe("70");
    await page.locator("[data-hm-option=C]").click();
    expect(new URL(page.url()).searchParams.getAll("category")).toEqual(["A", "B"]);
    await expect.poll(() => value.textContent()).toBe("30");
  } finally {
    await page.close();
  }
});

it("keeps every value checked apart from All, which also shows rows with no value", async () => {
  const page = await browser.newPage();
  try {
    await page.goto(url());
    const value = page.locator(".hm-kpi-value");
    await expect.poll(() => value.textContent()).toBe("630");
    await page.locator(".hm-select-button").click();
    await page.locator("[data-hm-option=E]").click();
    await expect.poll(() => value.textContent()).toBe("320");
    for (const key of ["A", "B", "C", "D"]) await page.locator(`[data-hm-option=${key}]`).click();
    await expect.poll(() => value.textContent()).toBe("470");
    await expect(page.locator("[data-hm-all]").getAttribute("aria-selected")).resolves.toBe(
      "false",
    );
    expect(new URL(page.url()).searchParams.getAll("category")).toEqual(["A", "B", "C", "D", "E"]);
    await page.locator("[data-hm-all]").click();
    await expect.poll(() => value.textContent()).toBe("630");
    expect(new URL(page.url()).searchParams.getAll("category")).toEqual([]);
  } finally {
    await page.close();
  }
});
