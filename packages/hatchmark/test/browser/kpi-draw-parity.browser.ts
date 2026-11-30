import { readFile } from "node:fs/promises";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dashboard, kpi } from "../../gallery/fixtures.js";
import type { DashboardData, MetricInfo } from "../../src/compiler/dashboard-data.js";
import { dashboardDrawList, FONT_FILES, renderDashboardPage } from "../../src/render/index.js";
import GLOBAL from "../fixtures/global-sales/sales.data.json" with { type: "json" };

const short = kpi("short", "revenue", 123, 120);
const long = kpi("long", "revenue", 123_456_789, 1);
const single = kpi("single", "revenue", 12_345_678, 12_000_000, { span: 8 });
const spark = kpi("spark", "revenue", 123, 120, {
  sparkline: { grain: "month", buckets: ["2026-09-01", "2026-10-01"], values: [120, 123] },
});
const none = kpi("none", "revenue", 1_234_567_890, undefined);
const dollars = (data: DashboardData): DashboardData => ({
  ...data,
  metrics: {
    ...data.metrics,
    revenue: {
      ...(data.metrics.revenue as MetricInfo),
      format: { type: "currency", currency: "USD", compact: false },
    },
  },
});

const nestedSingle: DashboardData = {
  ...dollars(dashboard("one", "One", [single])),
  layoutGroups: [
    {
      span: 12,
      direction: "row",
      card: true,
      blocks: [{ span: 10, direction: "column", card: false, blocks: ["single"] }],
    },
  ],
};
const nestedMultiple: DashboardData = {
  ...dashboard("many", "Many", [short, long, spark, { ...short, id: "other" }]),
  layoutGroups: [
    {
      span: 12,
      direction: "row",
      card: true,
      blocks: [
        { span: 6, direction: "column", card: false, blocks: ["short", "long"] },
        { span: 6, direction: "row", card: false, blocks: ["spark", "other"] },
      ],
    },
  ],
};

const cases: [string, DashboardData, number][] = [
  ...[311, 329, 338, 366, 376].map((width): [string, DashboardData, number] => [
    "global sales",
    GLOBAL as unknown as DashboardData,
    width,
  ]),
  ["long value with no comparison", dollars(dashboard("none", "None", [short, none])), 366],
  ["nested singleton", nestedSingle, 366],
  ["isolated nested strips with a sparkline", nestedMultiple, 366],
  [
    "report without a break",
    { ...dashboard("report", "Report", [short, long]), report: { breaks: [] } },
    366,
  ],
  [
    "report with a break",
    { ...dashboard("report", "Report", [short, long]), report: { breaks: ["long"] } },
    366,
  ],
  [
    "unequal spans",
    dollars(
      dashboard("spans", "Spans", [
        { ...short, span: 9 },
        { ...single, span: 3 },
      ]),
    ),
    1024,
  ],
];

describe("KPI draw-list placement compared to the rendered web page", () => {
  let browser: Browser;
  let fonts: Record<string, string>;
  beforeAll(async () => {
    fonts = Object.fromEntries(
      await Promise.all(
        FONT_FILES.map(async ({ file }) => [
          file,
          `data:font/woff2;base64,${(await readFile(new URL(`../../assets/fonts/${file}`, import.meta.url))).toString("base64")}`,
        ]),
      ),
    );
    browser = await chromium.launch({ args: ["--font-render-hinting=none"] });
  });
  afterAll(async () => {
    await browser?.close();
  });

  it.each(cases)("%s (case %#)", async (label, data, viewport) => {
    const page = await browser.newPage({
      javaScriptEnabled: false,
      viewport: { width: viewport, height: 900 },
    });
    try {
      await page.setContent(renderDashboardPage(data, { assets: { runtime: "", fonts } }));
      const { width, web } = await page.evaluate(async () => {
        await document.fonts.ready;
        return {
          width: (document.querySelector(".hm-page") as Element).getBoundingClientRect().width,
          web: [...document.querySelectorAll(".hm-strip .hm-kpi")].map((tile) => {
            const value = (tile.querySelector(".hm-kpi-value") as Element).getBoundingClientRect();
            const delta = tile.querySelector(".hm-delta")?.getBoundingClientRect();
            return !delta ? "none" : delta.top >= value.bottom - 0.5 ? "below" : "inline";
          }),
        };
      });
      const draw = dashboardDrawList(data, { width, device: viewport > 600 ? "desktop" : "phone" });
      const placements = draw.blocks.flatMap((block) => {
        if (block.blockType !== "kpi" || block.status !== "drawn" || !("items" in block.list))
          return [];
        const texts = block.list.items.filter((item) => item.type === "text");
        const value = texts[1];
        const delta = texts.find((item) => /^[▲▼]/.test(item.text));
        return !delta || !value ? "none" : delta.y > value.y + 5 ? "below" : "inline";
      });
      if (label.includes("sparkline")) {
        const sparkBlock = draw.blocks.find((block) => block.id === "spark");
        expect(
          sparkBlock?.status === "drawn" &&
            "regions" in sparkBlock.list &&
            sparkBlock.list.regions?.length,
        ).toBe(2);
      }
      expect(placements, `${viewport}px viewport / ${width}px content`).toEqual(web);
    } finally {
      await page.close();
    }
  });
});
