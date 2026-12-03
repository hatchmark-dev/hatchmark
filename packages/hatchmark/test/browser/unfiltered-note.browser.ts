/// <reference lib="dom" />
import { pathToFileURL } from "node:url";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, writeProject } from "../node/fixture.js";

let browser: Browser;
let root: string;

beforeAll(async () => {
  const project = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "unfiltered",
      timezone: "UTC",
      sources: {
        orders: { type: "parquet", path: "orders.parquet" },
        visits: { type: "parquet", path: "visits.parquet" },
      },
    },
    "metrics/revenue.yaml": metric({
      type: "aggregate",
      table: "orders",
      time: "day",
      aggregate: "sum",
      column: "amount",
    }),
    "metrics/visits.yaml": metric({
      type: "aggregate",
      table: "visits",
      time: "day",
      aggregate: "sum",
      column: "n",
    }),
    "dashboards/d.yaml": {
      title: "D",
      period: { asOf: "2026-06-30", range: "all_time", compare: "none" },
      filters: [{ type: "select", id: "region", column: "region" }],
      blocks: [
        { type: "kpi", id: "revenue", metric: "revenue", title: "Revenue" },
        { type: "kpi", id: "visits", metric: "visits", title: "Visits" },
        { type: "line", id: "trend", metrics: ["visits"], grain: "day", title: "Visits by day" },
      ],
    },
  });
  root = project.root;
  const oracle = await Oracle.open();
  try {
    await oracle.run(
      `COPY (SELECT * FROM (VALUES (DATE '2026-06-01','West',10),(DATE '2026-06-02','East',20)) d(day,region,amount)) TO '${root}/orders.parquet' (FORMAT PARQUET)`,
    );
    await oracle.run(
      `COPY (SELECT * FROM (VALUES (DATE '2026-06-01',3),(DATE '2026-06-02',4)) d(day,n)) TO '${root}/visits.parquet' (FORMAT PARQUET)`,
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

for (const width of [1440, 390]) {
  it(`keeps the note on the cards the select leaves as they are, inside them, at ${width} px`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 1000 } });
    try {
      await page.goto(pathToFileURL(`${root}/dist/d/index.html`).href);
      const notes = page.locator(".hm-unfiltered");
      const check = async () => {
        await expect.poll(() => notes.count()).toBe(2);
        for (const note of await notes.all()) {
          expect(await note.isVisible()).toBe(true);
          expect(await note.textContent()).toBe("Not filtered by Region");
          const inside = await note.evaluate((el) => {
            const box = el.getBoundingClientRect();
            const card = (el.closest(".hm-kpi, .hm-card") as HTMLElement).getBoundingClientRect();
            return box.left >= card.left && box.right <= card.right && box.bottom <= card.bottom;
          });
          expect(inside).toBe(true);
        }
        const owners = await notes.evaluateAll((els) =>
          els.map(
            (el) => el.closest(".hm-kpi, .hm-card")?.textContent?.includes("Visits") ?? false,
          ),
        );
        expect(owners).toEqual([true, true]);
      };
      await check();
      await page.getByRole("radio", { name: "West" }).click();
      await expect.poll(() => new URL(page.url()).search).toBe("?region=West");
      await check();
    } finally {
      await page.close();
    }
  });
}
