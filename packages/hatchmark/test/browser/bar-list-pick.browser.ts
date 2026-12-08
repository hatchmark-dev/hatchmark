/// <reference lib="dom" />
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { type Browser, type BrowserType, chromium, type Page, webkit } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildProject, removeProjects, writeExample } from "../node/fixture.js";

const PERIOD = { asOf: "latest_data", range: "last_12_months", compare: "previous_period" };
const BLOCKS = [
  { type: "kpi", id: "revenue", metric: "revenue" },
  { type: "bar_list", id: "list", metric: "revenue", by: "country", limit: 8, span: 4 },
  { type: "bar", id: "channels", metrics: ["revenue"], by: "channel", span: 8 },
];
const LONG =
  " long category label created to test the reserved maximum width of a selection with a long name";

const projects: Record<"short" | "long", string> = { short: "", long: "" };

beforeAll(async () => {
  for (const labels of ["short", "long"] as const) {
    const root = await writeExample(
      {},
      { list: { title: "List", period: PERIOD, blocks: BLOCKS } },
    );
    if (labels === "long") {
      const orders = path.join(root, "data", "orders.csv");
      const [head = "", ...rows] = (await readFile(orders, "utf8")).trimEnd().split("\n");
      const country = head.split(",").indexOf("country");
      const renamed = rows.map((row) =>
        row
          .split(",")
          .map((cell, i) => (i === country ? cell + LONG : cell))
          .join(","),
      );
      await writeFile(orders, `${[head, ...renamed].join("\n")}\n`);
    }
    expect((await buildProject(root)).code).toBe(0);
    projects[labels] = root;
  }
});

afterAll(async () => {
  await removeProjects();
});

const settled = (page: Page) =>
  page.waitForFunction(() => !document.querySelector("main.hm-grid")?.hasAttribute("aria-busy"));

const heights = (page: Page) =>
  page.evaluate(async () => {
    document.body.getBoundingClientRect();
    await document.fonts.ready;
    const card = document.querySelector(".hm-bar-list-card");
    const rows = [...(card?.querySelectorAll(".hm-bar-list li") ?? [])];
    return [card, ...rows].map((e) => e?.getBoundingClientRect().height ?? 0);
  });

const expectHeights = async (page: Page, before: number[], message: string) => {
  const after = await heights(page);
  expect(
    after.map((height, i) => (Math.abs(height - (before[i] ?? 0)) < 1 ? before[i] : height)),
    message,
  ).toEqual(before);
};

describe.each([chromium, webkit].map((engine) => [engine.name(), engine] as const))(
  "a picked bar list row in %s",
  (_, engine: BrowserType) => {
    let browser: Browser;
    beforeAll(async () => {
      browser = await engine.launch();
    });
    afterAll(async () => {
      await browser?.close();
    });

    for (const labels of ["short", "long"] as const) {
      it(`keeps every row's height when a ${labels} label is picked and cleared`, async () => {
        for (const width of [1440, 1280, 900, 600, 390]) {
          const page = await browser.newPage({ viewport: { width, height: 900 } });
          await page.goto(`file://${path.join(projects[labels], "dist", "list", "index.html")}`);
          await settled(page);
          const before = await heights(page);
          for (let index = 0; index < 8; index++) {
            const row = page.locator(".hm-bar-list li").nth(index);
            await row.locator(".hm-pick-b").click();
            await settled(page);
            await expect
              .poll(() => row.getAttribute("class"), { message: `${width} px` })
              .toContain("hm-picked");
            await expectHeights(page, before, `row ${index} picked at ${width} px`);
            await page.locator(".hm-picks-clear").click();
            await settled(page);
            await expect
              .poll(() => row.getAttribute("class"), { message: `${width} px` })
              .not.toContain("hm-picked");
            await expectHeights(page, before, `row ${index} cleared at ${width} px`);
          }
          await page.close();
        }
      });
    }

    it("reads each row's name once", async () => {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.goto(`file://${path.join(projects.long, "dist", "list", "index.html")}`);
      await settled(page);
      const row = page.locator(".hm-bar-list li").nth(1);
      const name = (await row.locator(".hm-ml-n").getAttribute("title")) ?? "";
      expect(await row.locator(".hm-pick-b").ariaSnapshot()).toBe(`- button "${name}"`);
      await page.close();
    });
  },
);
