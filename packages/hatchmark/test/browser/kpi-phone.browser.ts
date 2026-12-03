import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DashboardData, MetricInfo } from "@hatchmark/render/compiler/dashboard-data.js";
import { FONT_FILES, renderDashboardPage } from "@hatchmark/render/index.js";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dashboard, kpi } from "../../gallery/fixtures.js";

let browser: Browser;
let dir: string;
let url: string;

const LABELS = [
  "Net revenue after refunds, credits and commissions",
  "Net revenue after refunds, chargebacks, partner fees and regional sales tax",
  "返金とリベートを除いた売上高と年間営業マージンと地域別の販売税",
  "Revenue after refunds and annual credits",
  "InternationalizationWithoutWhitespaceAndNoSoftBreaks",
];

beforeAll(async () => {
  browser = await chromium.launch();
  dir = await mkdtemp(path.join(tmpdir(), "hatchmark-kpi-phone-"));
  const assets = new URL("../../assets/", import.meta.url);
  await cp(new URL("runtime/hatchmark.js", assets), path.join(dir, "hatchmark.js"));
  const fonts: Record<string, string> = {};
  for (const font of FONT_FILES) {
    await cp(new URL(`fonts/${font.file}`, assets), path.join(dir, font.file));
    fonts[font.file] = font.file;
  }
  const own = (id: string, title: string) =>
    kpi(id, "revenue", 125, 120, {
      title,
      current: { start: "2026-10-22", end: "2026-10-29" },
      previous: { start: "2025-10-22", end: "2025-10-29" },
    });
  const base = dashboard(
    "phone",
    "Phone",
    LABELS.flatMap((title, i) => [own(`a${i}`, title), kpi(`b${i}`, "orders", 100, 90, { title })]),
  );
  const data: DashboardData = {
    ...base,
    metrics: {
      ...base.metrics,
      orders: { ...(base.metrics.orders as MetricInfo), description: "Orders placed." },
    },
  };
  await writeFile(
    path.join(dir, "phone.html"),
    renderDashboardPage(data, { assets: { runtime: "hatchmark.js", fonts } }),
  );
  url = `file://${path.join(dir, "phone.html")}`;
});

afterAll(async () => {
  await browser?.close();
  await rm(dir, { recursive: true, force: true });
});

describe("KPI text on phones", () => {
  for (const width of [320, 360, 390]) {
    it(`keeps every label to two lines and every note part on one line at ${width} px`, async () => {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      await page.goto(url);
      await page.evaluate(() => document.fonts.ready);
      const labels = await page
        .locator(".hm-kpi-label")
        .evaluateAll((nodes) => nodes.map((n) => n.getBoundingClientRect().height));
      expect(labels.length).toBe(2 * LABELS.length);
      for (const height of labels) expect(height).toBeLessThanOrEqual(32.5);
      const clipped = await page.locator(".hm-kpi-label").evaluateAll((nodes) =>
        nodes.map((n) => {
          const text = (n.querySelector(".hm-kpi-lt") ?? n) as HTMLElement;
          return {
            label: text.textContent,
            title: n.getAttribute("title"),
            cut: text.scrollHeight > text.clientHeight + 1,
            wide: text.scrollWidth > text.clientWidth + 1,
          };
        }),
      );
      for (const c of clipped) {
        expect(c.wide, `${c.label}`).toBe(false);
        if (c.cut) expect(c.title, `${c.label}`).toBe(c.label);
      }
      const parts = await page
        .locator(".hm-kpi-note-m > span > span")
        .evaluateAll((nodes) =>
          nodes.map((n) => ({ text: n.textContent, lines: n.getClientRects().length })),
        );
      expect(parts.length).toBeGreaterThan(0);
      for (const part of parts) expect(part.lines, part.text ?? "").toBe(1);
      await page.close();
    });
  }
});
