/// <reference lib="dom" />

import type { DashboardData, FunnelData } from "@hatchmark/render/compiler/dashboard-data.js";
import { renderDashboardPage } from "@hatchmark/render/index.js";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";

const WIDTHS = [1440, 1024, 390, 320];
const UNBROKEN = "EnterpriseAnnualSubscriptionRenewalConfirmation";

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
});

function page(name: string, edit: (data: DashboardData) => DashboardData = (d) => d): string {
  const original = GALLERY.find((g) => g.variant === name)?.data;
  if (original === undefined) throw new Error(`gallery variant ${name} missing`);
  return renderDashboardPage(edit(original), { assets: { runtime: "", fonts: {} } });
}

const unbroken = (data: DashboardData): DashboardData => {
  const block = data.blocks[0] as FunnelData;
  const first = block.steps[0]?.metric as string;
  const metric = data.metrics[first];
  if (metric === undefined) throw new Error("no metric");
  const { title: _, ...untitled } = block;
  return {
    ...data,
    metrics: { ...data.metrics, [first]: { ...metric, label: UNBROKEN } },
    blocks: [untitled, { ...block, id: "titled", title: "Conversion" }],
  };
};

describe("funnel cards fit their width", () => {
  for (const [name, edit] of [
    ["funnel-checkout", undefined],
    ["funnel-long-names", undefined],
    ["funnel-checkout", unbroken],
  ] as const) {
    for (const width of WIDTHS) {
      it(`${name}${edit ? " with an unbroken label" : ""} at ${width} px`, async () => {
        const tab = await browser.newPage({ viewport: { width, height: 1000 } });
        try {
          await tab.setContent(page(name, edit));
          const found = await tab.evaluate(() => {
            const spills: string[] = [];
            for (const card of document.querySelectorAll(".hm-funnel-card")) {
              const edge = card.getBoundingClientRect();
              for (const cell of card.querySelectorAll(
                "h2, header p, .hm-fn-n, .hm-fn-v, .hm-fn-note, .hm-fn-total",
              )) {
                const range = document.createRange();
                range.selectNodeContents(cell);
                const out = [...range.getClientRects()].some(
                  (r) => r.left < edge.left - 0.5 || r.right > edge.right + 0.5,
                );
                if (out || cell.scrollWidth > cell.clientWidth + 1)
                  spills.push(cell.textContent ?? "");
              }
            }
            return { spills, scroll: document.documentElement.scrollWidth > window.innerWidth };
          });
          expect(found).toEqual({ spills: [], scroll: false });
        } finally {
          await tab.close();
        }
      });
    }
  }
});
