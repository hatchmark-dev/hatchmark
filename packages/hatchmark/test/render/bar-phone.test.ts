import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";
import type { BarData, DashboardData } from "../../src/compiler/dashboard-data.js";
import { blockDrawList, type ChartDrawList } from "../../src/render/draw.js";
import { breakLines, textWidth } from "../../src/render/measure.js";
import { renderChartSvg } from "../../src/render/page.js";

const variant = (name: string) => GALLERY.find((g) => g.variant === name)?.data as DashboardData;
const bar = (name: string) => {
  const data = variant(name);
  return { data, block: data.blocks.find((b) => b.type === "bar") as BarData };
};
const texts = (svg: string) => [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1]);
const style = { size: 12 };

describe("breakLines", () => {
  it("breaks at spaces and after hyphens, and refuses to cut a word", () => {
    const width = Math.max(textWidth("America", style), textWidth("Pacific", style)) + 1;
    expect(breakLines("North America", width, style, 2)).toEqual(["North", "America"]);
    expect(breakLines("Asia-Pacific", width, style, 2)).toEqual(["Asia-", "Pacific"]);
    expect(breakLines("Europe", width, style, 2)).toEqual(["Europe"]);
    expect(breakLines("Internationalization", width, style, 2)).toBeUndefined();
    expect(breakLines("Latin America and Caribbean", width, style, 2)).toBeUndefined();
  });
});

describe("category labels on phones", () => {
  it("puts region names on two lines under vertical bars, with no ellipsis", () => {
    const { data, block } = bar("bar-vertical");
    const svg = renderChartSvg(block, data, { width: 326, device: "phone" });
    const shown = texts(svg);
    for (const word of ["North", "America", "Europe", "Asia-Pacific", "Latin"]) {
      expect(shown).toContain(word);
    }
    expect(shown.some((t) => t?.includes("\u2026"))).toBe(false);
  });

  it("keeps desktop category labels as they were", () => {
    const { data, block } = bar("bar-vertical");
    const desktop = renderChartSvg(block, data, { width: 326, device: "desktop" });
    expect(texts(desktop)).not.toContain("America");
    expect(desktop).toContain('data-hm-o="v"');
  });

  for (const name of ["bar-long-labels", "bar-negative", "bar-long-categories"]) {
    it(`${name} switches to labelled rows with every label and value in full`, () => {
      const { data, block } = bar(name);
      const svg = renderChartSvg(block, data, { width: 326, device: "phone" });
      expect(svg).toContain('data-hm-o="h"');
      const shown = texts(svg).join(" ");
      expect(shown.includes("\u2026")).toBe(false);
      const categories = block.axis.kind === "category" ? block.axis.categories : [];
      for (const c of categories) {
        const name = c === null ? "(empty)" : String(c);
        for (const word of name.split(" ")) expect(shown).toContain(word);
      }
      const rects = [...svg.matchAll(/<rect [^>]*height="12"/g)];
      expect(rects.length).toBe(categories.length);
      const list = blockDrawList(block, data, { width: 326, device: "phone" }) as ChartDrawList;
      expect(list.items.some((i) => i.type === "text" && i.text.includes("\u2026"))).toBe(false);
    });
  }
});

describe("notices", () => {
  it("wraps a hidden target notice in full", () => {
    const data = variant("target-hidden");
    const block = data.blocks[0] as Parameters<typeof renderChartSvg>[0];
    const svg = renderChartSvg(block, data, { width: 326, device: "phone" });
    const notice = [...svg.matchAll(/<g class="hm-tkey">(.*?)<\/g>/g)]
      .map((m) => texts(m[1] as string).join(" "))
      .join(" ");
    expect(notice).toBe(
      "Quarterly plan not shown at this grain: it would split the target's buckets",
    );
  });
});
