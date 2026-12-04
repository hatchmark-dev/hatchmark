/// <reference lib="dom" />
import { pathToFileURL } from "node:url";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, writeProject } from "../node/fixture.js";

const LABELS = ["Region", "NorthAmericaPartnerResellerLifecycleClassification"];

let browser: Browser;
const roots = new Map<string, string>();

async function project(label: string) {
  const { root } = await writeProject({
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
      filters: [{ type: "select", id: "region", column: "region", label }],
      blocks: [
        { type: "kpi", id: "revenue", metric: "revenue", title: "Revenue" },
        { type: "kpi", id: "visits", metric: "visits", title: "Visits" },
        { type: "line", id: "trend", metrics: ["visits"], grain: "day", title: "Visits by day" },
        { type: "table", id: "tab", metrics: ["visits"], by: ["state"], title: "Visits by state" },
        {
          type: "map",
          id: "where",
          value: "visits",
          region: "state",
          geo: "us-states",
          title: "Visits map",
        },
      ],
    },
  });
  const oracle = await Oracle.open();
  try {
    await oracle.run(
      `COPY (SELECT * FROM (VALUES (DATE '2026-06-01','West',10),(DATE '2026-06-02','East',20)) d(day,region,amount)) TO '${root}/orders.parquet' (FORMAT PARQUET)`,
    );
    await oracle.run(
      `COPY (SELECT * FROM (VALUES (DATE '2026-06-01','CA',3),(DATE '2026-06-02','NY',4)) d(day,state,n)) TO '${root}/visits.parquet' (FORMAT PARQUET)`,
    );
  } finally {
    oracle.close();
  }
  const built = await buildProject(root);
  expect(built.code, JSON.stringify(built.report)).toBe(0);
  return root;
}

beforeAll(async () => {
  for (const label of LABELS) roots.set(label, await project(label));
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  await browser?.close();
  await removeProjects();
});

for (const label of LABELS)
  for (const width of [1440, 390, 320]) {
    it(`keeps the note "Not filtered by ${label.slice(0, 12)}…" inside each card the select leaves as it is, at ${width} px`, async () => {
      const page = await browser.newPage({ viewport: { width, height: 1000 } });
      try {
        await page.goto(pathToFileURL(`${roots.get(label)}/dist/d/index.html`).href);
        const notes = page.locator(".hm-unfiltered");
        const check = async () => {
          await expect.poll(() => notes.count()).toBe(4);
          for (const note of await notes.all()) {
            expect(await note.isVisible()).toBe(true);
            expect(await note.textContent()).toBe(`Not filtered by ${label}`);
            const fits = await note.evaluate((el) => {
              const range = document.createRange();
              range.selectNodeContents(el);
              const text = range.getBoundingClientRect();
              const card = (el.closest(".hm-kpi, .hm-card") as HTMLElement).getBoundingClientRect();
              const box = el.getBoundingClientRect();
              return {
                inCard:
                  text.left >= card.left - 0.5 &&
                  text.right <= card.right + 0.5 &&
                  text.bottom <= card.bottom + 0.5,
                inBox: text.right <= box.right + 0.5 && text.left >= box.left - 0.5,
              };
            });
            expect(fits).toEqual({ inCard: true, inBox: true });
          }
          const owners = await notes.evaluateAll((els) =>
            els.map(
              (el) => el.closest(".hm-kpi, .hm-card")?.textContent?.includes("Visits") ?? false,
            ),
          );
          expect(owners).toEqual([true, true, true, true]);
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
