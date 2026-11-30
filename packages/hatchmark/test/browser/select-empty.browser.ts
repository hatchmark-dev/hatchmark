/// <reference lib="dom" />
import { pathToFileURL } from "node:url";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, writeProject } from "../node/fixture.js";

let browser: Browser;
let root: string;

beforeAll(async () => {
  const project = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "empty",
      timezone: "UTC",
      sources: { events: { type: "parquet", path: "events.parquet" } },
    },
    "metrics/total.yaml": metric({
      type: "aggregate",
      table: "events",
      time: "t",
      aggregate: "sum",
      column: "amount",
    }),
    "dashboards/d.yaml": {
      title: "D",
      period: { asOf: "2026-06-30", range: "all_time", compare: "none" },
      filters: [
        {
          type: "period",
          id: "period",
          options: ["all_time", "last_90_days"],
          default: "all_time",
        },
        { type: "select", id: "category", column: "category", multiple: true, default: ["", "B"] },
      ],
      blocks: [{ type: "kpi", id: "total", metric: "total" }],
    },
  });
  root = project.root;
  const oracle = await Oracle.open();
  try {
    await oracle.run(
      `COPY (SELECT * FROM (VALUES (DATE '2026-06-01','A',10),(DATE '2026-06-02','B',20),(DATE '2026-06-03','',40),(DATE '2026-06-04','C',80)) d(t,category,amount)) TO '${root}/events.parquet' (FORMAT PARQUET)`,
    );
  } finally {
    oracle.close();
  }
  const built = await buildProject(root);
  expect(built.code, JSON.stringify(built.report)).toBe(0);
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  await browser?.close();
  await removeProjects();
});

const total = (page: Page) => page.locator(".hm-kpi-value").textContent();
const settled = (page: Page) =>
  page.waitForFunction(() => !document.querySelector("main.hm-grid")?.hasAttribute("aria-busy"));

it("gives empty text and All their own links, which reload to the same total", async () => {
  const page = await browser.newPage();
  try {
    await page.goto(pathToFileURL(`${root}/dist/d/index.html`).href);
    await expect.poll(() => total(page)).toBe("60");
    await page.locator(".hm-select-button").click();
    await page.locator("[data-hm-option=B]").click();
    await expect.poll(() => total(page)).toBe("40");
    expect(new URL(page.url()).search).toBe("?category=");
    await page.reload();
    await settled(page);
    await expect.poll(() => total(page)).toBe("40");

    await page.locator(".hm-select-button").click();
    await page.locator("[data-hm-all]").click();
    await expect.poll(() => total(page)).toBe("150");
    expect(new URL(page.url()).search).toBe("?category");
    await page.reload();
    await settled(page);
    await expect.poll(() => total(page)).toBe("150");
  } finally {
    await page.close();
  }
});
