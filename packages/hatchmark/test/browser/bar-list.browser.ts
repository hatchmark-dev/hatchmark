/// <reference lib="dom" />

import type { BarListData, DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import { DEFAULT_THEME, pageStyles, renderDashboardPage } from "@hatchmark/render/index.js";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";

const WIDTHS = [1440, 1280, 1024, 900, 390];

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
});

function page(name: string, edit: (block: BarListData) => BarListData = (b) => b): string {
  const original = GALLERY.find((g) => g.variant === name)?.data;
  if (original === undefined) throw new Error(`gallery variant ${name} missing`);
  const data: DashboardData = {
    ...original,
    blocks: original.blocks.map((b) => (b.type === "bar_list" ? edit(b) : b)),
  };
  return renderDashboardPage(data, { assets: { runtime: "", fonts: {} } });
}

async function open(html: string, width: number): Promise<Page> {
  const tab = await browser.newPage({ viewport: { width, height: 1000 } });
  await tab.setContent(html);
  return tab;
}

interface Row {
  track: number;
  fill: number;
  spills: string[];
}

const measure = (tab: Page): Promise<Row[]> =>
  tab.evaluate(() =>
    [...document.querySelectorAll(".hm-bar-list-card")].flatMap((card) => {
      const edge = card.getBoundingClientRect();
      return [...card.querySelectorAll(".hm-map-list li")].map((li) => {
        const spills = [...li.querySelectorAll(".hm-ml-n, .hm-ml-v")].flatMap((cell) => {
          const range = document.createRange();
          range.selectNodeContents(cell);
          const out = [...range.getClientRects()].some(
            (r) => r.left < edge.left - 0.5 || r.right > edge.right + 0.5,
          );
          const cut = cell.scrollWidth > cell.clientWidth + 1;
          return out || cut ? [cell.textContent ?? ""] : [];
        });
        const track = li.querySelector(".hm-ml-bar")?.getBoundingClientRect().width ?? 0;
        const fill = li.querySelector(".hm-ml-bar i")?.getBoundingClientRect().width ?? 0;
        return { track, fill, spills };
      });
    }),
  );

const percents = (b: BarListData): BarListData => ({
  ...b,
  span: 1,
  rows: b.rows.map((r, i) => ({ ...r, value: i === 0 ? 1.05 : 0.55 - i * 0.05 })),
});

const CASES: [string, string][] = [
  ["span 1 with percents over 100%", page("bar-list-lowest", percents)],
  ["long names", page("bar-list-long-names")],
  ["two side by side", page("bar-list-pair")],
  ["top 10", page("bar-list-top")],
];

describe("bar list in a browser", () => {
  for (const [name, html] of CASES) {
    it(`keeps a 48 px track and every name and value inside the card: ${name}`, async () => {
      for (const width of WIDTHS) {
        const tab = await open(html, width);
        const rows = await measure(tab);
        expect(rows.length, `${width} px`).toBeGreaterThan(0);
        for (const row of rows) {
          expect(row.track, `${width} px`).toBeGreaterThanOrEqual(48);
          expect(row.spills, `${width} px`).toEqual([]);
        }
        await tab.close();
      }
    });
  }

  it("draws a span 1 list 3 columns wide, with fills in proportion", async () => {
    const tab = await open(page("bar-list-lowest", percents), 1440);
    const rows = await measure(tab);
    for (const row of rows) {
      expect(row.fill).toBeLessThanOrEqual(row.track + 0.5);
    }
    const [first, second] = rows as [Row, Row];
    expect(Math.abs(first.fill - first.track)).toBeLessThan(1);
    expect(Math.abs(second.fill / first.fill - 0.5 / 1.05)).toBeLessThan(0.02);
    await tab.close();
  });

  it("keeps one line per row when the names fit", async () => {
    const tab = await open(page("bar-list-top"), 1440);
    const heights = await tab
      .locator(".hm-map-list li")
      .evaluateAll((rows) => rows.map((r) => Math.round(r.getBoundingClientRect().height)));
    expect(new Set(heights)).toEqual(new Set([24]));
    await tab.close();
  });
});
