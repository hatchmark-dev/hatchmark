/// <reference lib="dom" />
import path from "node:path";
import { type Browser, chromium, type Locator, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildProject, removeProjects, writeExample } from "../node/fixture.js";

const PERIOD = { asOf: "latest_data", range: "last_12_months", compare: "previous_period" };

let browser: Browser;
let root: string;

beforeAll(async () => {
  root = await writeExample(
    {},
    {
      rows: {
        title: "Rows",
        period: PERIOD,
        blocks: [
          { type: "kpi", id: "revenue", metric: "revenue" },
          { type: "bar_list", id: "list", metric: "revenue", by: "country", limit: 8, span: 4 },
          {
            type: "map",
            id: "world",
            geo: "world-countries",
            region: "country",
            value: "revenue",
            span: 8,
          },
          { type: "table", id: "countries", by: ["country"], metrics: ["revenue"], limit: 6 },
        ],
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

async function open(scheme: "light" | "dark" = "light", width = 1280): Promise<Page> {
  const page = await browser.newPage({ viewport: { width, height: 1000 }, colorScheme: scheme });
  await page.goto(`file://${path.join(root, "dist", "rows", "index.html")}`);
  await settled(page);
  return page;
}

const settled = (page: Page) =>
  page.waitForFunction(() => !document.querySelector("main.hm-grid")?.hasAttribute("aria-busy"));
const list = (page: Page) => page.locator('[aria-labelledby="hm-list-t"] .hm-map-list');
const mapList = (page: Page) => page.locator('[aria-labelledby="hm-world-t"] .hm-map-list');
const table = (page: Page) => page.locator('[aria-labelledby="hm-countries-t"] table');

interface RowLook {
  name: string;
  weights: string[];
  colors: string[];
  bar: string;
  background: string;
  shadow: string;
  outline: string;
  cells: number[][];
}

const looks = (rows: Locator): Promise<RowLook[]> =>
  rows.evaluateAll((items) =>
    items.map((li) => {
      const cells = [...li.querySelectorAll(".hm-ml-k, .hm-ml-n, .hm-ml-v")].map((c) =>
        getComputedStyle(c),
      );
      const bar = li.querySelector(".hm-ml-bar i");
      const style = getComputedStyle(li);
      return {
        name: li.querySelector(".hm-ml-n")?.textContent ?? "",
        weights: cells.map((c) => c.fontWeight),
        colors: cells.map((c) => c.color),
        bar: bar ? getComputedStyle(bar).filter : "none",
        background: style.backgroundColor,
        shadow: style.boxShadow,
        outline: `${style.outlineStyle} ${style.outlineWidth}`,
        cells: [...li.children].map((c) => {
          const r = c.getBoundingClientRect();
          return [r.left, r.width];
        }),
      };
    }),
  );

const ink = (page: Page) =>
  page.evaluate(() => {
    const probe = document.createElement("span");
    probe.style.color = "var(--hm-text)";
    document.querySelector(".hm-root")?.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });

async function pick(page: Page, name: string): Promise<void> {
  await list(page).locator("li", { hasText: name }).locator(".hm-pick-b").click();
  await settled(page);
  await expect.poll(() => page.locator("[data-hm-picks]").isVisible()).toBe(true);
  await page.mouse.move(0, 0);
}

describe("a picked row in a bar list, a map's list and a table", () => {
  it("leaves every row alone until a pick", async () => {
    const page = await open();
    const rows = await looks(list(page).locator("li"));
    expect(rows.length).toBeGreaterThan(2);
    for (const row of rows) {
      expect(row.bar, row.name).toBe("none");
      expect(row.weights, row.name).toEqual(["400", "400", "400"]);
    }
    await page.close();
  });

  it("dims the other bars and sets the picked row's rank, name and value in ink at 600", async () => {
    const page = await open();
    const before = await looks(list(page).locator("li"));
    const beforeMap = await looks(mapList(page).locator("li[data-hm-r]"));
    const picked = before[1]?.name ?? "";
    await pick(page, picked);
    const text = await ink(page);
    for (const [where, rows] of [
      ["bar list", list(page).locator("li")],
      ["map list", mapList(page).locator("li[data-hm-r]")],
    ] as const) {
      const after = await looks(rows);
      const on = after.filter((r) => r.name === picked);
      expect(on.length, where).toBe(1);
      for (const row of after) {
        const label = `${where}: ${row.name}`;
        expect(row.background, label).toBe("rgba(0, 0, 0, 0)");
        expect(row.shadow, label).toBe("none");
        if (row.name === picked) {
          expect(row.bar, label).toBe("none");
          expect(row.weights, label).toEqual(["600", "600", "600"]);
          expect(row.colors, label).toEqual([text, text, text]);
        } else {
          expect(row.bar, label).toBe("opacity(0.35)");
          expect(row.weights, label).toEqual(["400", "400", "400"]);
        }
      }
    }
    expect(
      (await looks(list(page).locator("li"))).map((r) => r.cells),
      "bar list columns keep their place and width",
    ).toEqual(before.map((r) => r.cells));
    expect(
      (await looks(mapList(page).locator("li[data-hm-r]"))).map((r) => r.cells),
      "map list columns keep their place and width",
    ).toEqual(beforeMap.map((r) => r.cells));
    const button = list(page).locator("li", { hasText: picked }).locator(".hm-pick-b");
    expect(await button.getAttribute("aria-pressed")).toBe("true");
    expect(await table(page).locator("tr.hm-picked").count()).toBe(1);
    const cells = (row: Locator) =>
      row.locator("> *").evaluateAll((all) =>
        all.map((c) => {
          const s = getComputedStyle(c);
          return { weight: s.fontWeight, paint: [s.backgroundColor, s.boxShadow] };
        }),
      );
    const on = await cells(table(page).locator("tr.hm-picked"));
    const off = await cells(table(page).locator("tr[data-hm-k]:not(.hm-picked)").first());
    expect(on.map((c) => c.weight)).toEqual(on.map(() => "600"));
    expect(off.map((c) => c.weight)).not.toContain("600");
    expect(
      on.map((c) => c.paint),
      "no band or bracket on the picked row",
    ).toEqual(off.map((c) => c.paint));
    await page.close();
  });

  it("brings a dimmed bar back to full strength under the pointer", async () => {
    const page = await open();
    const [first, second] = await looks(list(page).locator("li"));
    await pick(page, second?.name ?? "");
    const other = list(page).locator("li", { hasText: first?.name ?? "" });
    expect((await looks(other))[0]?.bar).toBe("opacity(0.35)");
    await other.hover();
    expect((await looks(other))[0]?.bar).toBe("none");
    await page.close();
  });

  it("rings the whole row, not the name, when a row button has keyboard focus", async () => {
    const page = await open();
    const [first, second] = await looks(list(page).locator("li"));
    await pick(page, second?.name ?? "");
    const row = list(page).locator("li", { hasText: first?.name ?? "" });
    await row.locator(".hm-pick-b").evaluate((b: HTMLElement) => b.focus({ focusVisible: true }));
    expect((await looks(row))[0]?.outline).toBe("solid 2px");
    expect(await row.locator(".hm-pick-b").evaluate((b) => getComputedStyle(b).outlineStyle)).toBe(
      "none",
    );
    const tr = table(page).locator("tr[data-hm-k]").first();
    await tr.locator(".hm-pick-b").evaluate((b: HTMLElement) => b.focus({ focusVisible: true }));
    const edges = await tr
      .locator("> *")
      .evaluateAll((cells) =>
        cells.map((c) => getComputedStyle(c).boxShadow.match(/inset/g)?.length ?? 0),
      );
    expect(edges.length).toBeGreaterThan(1);
    for (const n of edges) expect(n).toBe(2);
    expect(await tr.locator(".hm-pick-b").evaluate((b) => getComputedStyle(b).outlineStyle)).toBe(
      "none",
    );
    await page.close();
  });

  it("dims to grey in dark mode, so the faded bars stay clean on the dark card", async () => {
    const page = await open("dark");
    const [first, second] = await looks(list(page).locator("li"));
    await pick(page, second?.name ?? "");
    const rows = await looks(list(page).locator("li"));
    expect(rows.find((r) => r.name === first?.name)?.bar).toBe("grayscale(1) opacity(0.4)");
    expect(rows.find((r) => r.name === second?.name)?.bar).toBe("none");
    await page.close();
  });
});
