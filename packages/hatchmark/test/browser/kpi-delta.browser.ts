/// <reference lib="dom" />
import { readFile } from "node:fs/promises";
import { FONT_FILES, renderDashboardPage } from "@hatchmark/render/index.js";
import { type Browser, chromium, webkit } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dashboard, kpi } from "../../gallery/fixtures.js";
import type { DashboardData } from "../../src/compiler/index.js";

const WIDTHS = [1440, 1280, 1024, 900, 390, 375, 360, 320];

let browsers: Browser[] = [];
let fonts: Record<string, string> = {};
beforeAll(async () => {
  browsers = [
    await chromium.launch({ args: ["--font-render-hinting=none"] }),
    await webkit.launch(),
  ];
  fonts = Object.fromEntries(
    await Promise.all(
      FONT_FILES.map(async ({ file }) => [
        file,
        `data:font/woff2;base64,${(await readFile(new URL(`../../assets/fonts/${file}`, import.meta.url))).toString("base64")}`,
      ]),
    ),
  );
});
afterAll(async () => {
  await Promise.all(browsers.map((b) => b.close()));
});

const revenue = (id: string, value: number, previous: number | null) =>
  kpi(id, "revenue", value, previous);
const euros = (data: DashboardData, compact?: boolean): DashboardData => {
  const metric = data.metrics.revenue;
  if (metric === undefined) throw new Error("revenue metric missing");
  return {
    ...data,
    locale: "de-DE",
    metrics: {
      ...data.metrics,
      revenue: {
        ...metric,
        format: {
          type: "currency",
          currency: "EUR",
          ...(compact === undefined ? {} : { compact }),
        },
      },
    },
  };
};

const CASES: [string, DashboardData][] = [
  [
    "a column group, drawn two-up on phones",
    {
      ...dashboard("column", "Column", [
        revenue("big", 1_843_210, 835_322),
        revenue("small", 123, 120),
      ]),
      layoutGroups: [{ span: 12, direction: "column", card: true, blocks: ["big", "small"] }],
    },
  ],
  [
    "a full de-DE euro figure",
    euros(
      dashboard("figure", "Figure", [
        revenue("short", 123, 120),
        revenue("long", 1_234_567_890, 1_100_000_000),
      ]),
      false,
    ),
  ],
  [
    "a long percentage change",
    euros(
      dashboard("delta", "Delta", [revenue("short", 123, 120), revenue("long", 123_456_789, 1)]),
    ),
  ],
  [
    "a full de-DE euro figure with no comparison",
    euros(
      dashboard("missing", "Missing", [
        revenue("short", 123, 120),
        revenue("long", 1_234_567_890, null),
      ]),
      false,
    ),
  ],
  [
    "a longer figure with no comparison beside a zoomed one",
    euros(
      dashboard("zoomed", "Zoomed", [
        revenue("short", 12_345_678, 12_000_000),
        revenue("long", 1_234_567_890_123, null),
      ]),
      false,
    ),
  ],
  [
    "no comparisons",
    euros(
      dashboard("none", "None", [
        revenue("short", 123, null),
        revenue("long", 1_234_567_890, null),
      ]),
      false,
    ),
  ],
  [
    "a tall single-span figure far wider than its tile",
    euros(
      dashboard("huge", "Huge", [
        { ...revenue("huge", 1e308, null), span: 1, height: "tall" },
        revenue("short", 123, 120),
      ]),
      false,
    ),
  ],
  [
    "a tall single-span figure far wider than its tile, with a comparison",
    euros(
      dashboard("huge-change", "Huge change", [
        { ...revenue("huge", 1e308, 1e307), span: 1, height: "tall" },
        revenue("short", 123, 120),
      ]),
      false,
    ),
  ],
  [
    "a figure that is still too wide at the smallest zoom",
    euros(
      dashboard("wrap", "Wrap", [revenue("short", 123, 120), revenue("long", 1e45, 1e44)]),
      false,
    ),
  ],
  [
    "four KPIs of different lengths",
    dashboard("four", "Four", [
      revenue("a", 8_730_000, 6_410_000),
      revenue("b", 8_840_000, 6_740_000),
      revenue("c", 3_400_000, 2_640_000),
      revenue("d", 1_976, 1_897),
    ]),
  ],
];

describe("KPI changes in a strip", () => {
  it.each(CASES)("share one placement and stay inside their tiles: %s", async (_, data) => {
    const html = renderDashboardPage(data, { assets: { runtime: "", fonts } });
    for (const browser of browsers) {
      const page = await browser.newPage({ javaScriptEnabled: false });
      await page.setContent(html);
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 900 });
        const strips = await page.evaluate(async () => {
          await document.fonts.ready;
          return [...document.querySelectorAll(".hm-strip")].map((strip) =>
            [...strip.querySelectorAll(".hm-kpi")].map((tile) => {
              const value = tile.querySelector(".hm-kpi-value") as HTMLElement;
              const delta = tile.querySelector(".hm-delta") as HTMLElement | null;
              const edge = tile.getBoundingClientRect().right;
              const texts = [value, ...(delta ? [delta] : [])].flatMap((el) =>
                [...el.childNodes].filter(
                  (n) =>
                    n.nodeType === 3 || (n as Element).getAttribute?.("aria-hidden") === "true",
                ),
              );
              const spill = Math.max(
                0,
                ...texts.flatMap((n) => {
                  const range = document.createRange();
                  range.selectNode(n);
                  return [...range.getClientRects()].map((r) => r.right - edge);
                }),
              );
              const below = delta
                ? delta.getBoundingClientRect().top >= value.getBoundingClientRect().bottom - 0.5
                : undefined;
              return { below, spill };
            }),
          );
        });
        for (const tiles of strips) {
          const at = `${browser.browserType().name()} ${width}px`;
          expect(new Set(tiles.flatMap((t) => t.below ?? [])).size, at).toBeLessThanOrEqual(1);
          for (const t of tiles) expect(t.spill, at).toBeLessThanOrEqual(0.5);
        }
      }
      await page.close();
    }
  });
});
