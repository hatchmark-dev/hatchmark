import type { BarData, DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import { blockDrawList, type ChartDrawList } from "@hatchmark/render/draw.js";
import { breakLines, textWidth, wrapWhole } from "@hatchmark/render/measure.js";
import { renderChartSvg } from "@hatchmark/render/page.js";
import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";

const variant = (name: string) => GALLERY.find((g) => g.variant === name)?.data as DashboardData;
const bar = (name: string) => {
  const data = variant(name);
  return { data, block: data.blocks.find((b) => b.type === "bar") as BarData };
};
const texts = (svg: string) =>
  [...svg.matchAll(/<text[^>]*>(?:<title>[^<]*<\/title>)?([^<]*)<\/text>/g)].map((m) =>
    (m[1] ?? "").replaceAll("&amp;", "&").replaceAll("&#39;", "'"),
  );
const vertical = bar("bar-vertical");
const withCategories = (categories: string[], values: (number | null)[]): BarData => {
  const { block } = vertical;
  return {
    ...block,
    axis: { ...block.axis, categories } as BarData["axis"],
    series: [{ ...(block.series[0] as BarData["series"][number]), values }],
  };
};
const phone = (block: BarData, width = 320, height?: number) =>
  renderChartSvg(block, vertical.data, {
    width,
    device: "phone",
    ...(height === undefined ? {} : { height }),
  });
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

describe("labelled rows keep every character", () => {
  const long = "North-American-Enterprise-Operations-ServiceNetwork-FinancingNetwork";
  const block = withCategories(
    [long, "Europe", "Asia-Pacific", "Latin America"],
    [866, 535, 313, 129],
  );

  it("breaks a hyphenated label at its hyphens and a word wider than the row between characters", () => {
    for (const width of [320, 390]) {
      const shown = texts(phone(block, width));
      expect(
        shown.some((t) => t.includes("\u2026")),
        `${width}`,
      ).toBe(false);
      expect(shown.join(""), `${width}`).toContain(long);
    }
  });

  it("shows each row's value in headline format", () => {
    const shown = texts(phone(block));
    for (const value of ["$866", "$535", "$313", "$129"]) expect(shown).toContain(value);
  });

  it("keeps a window target line inside the bar band of each row", () => {
    const svg = phone({
      ...block,
      target: {
        id: "plan",
        metric: "revenue",
        label: "Annual plan",
        window: { value: 380, pace: 395 },
      },
    } as BarData);
    const lines = [
      ...svg.matchAll(/<line [^>]*y1="([\d.]+)"[^>]*y2="([\d.]+)"[^>]*class="hm-target"/g),
    ];
    const labels = [
      ...svg.matchAll(/<text [^>]*y="([\d.]+)"[^>]*>(?:<title>[^<]*<\/title>)?[A-Za-z]/g),
    ].map((m) => Number(m[1]));
    expect(lines.length).toBeGreaterThan(0);
    for (const [, a, b] of lines) {
      for (const y of labels)
        expect(y < Number(a) - 4 || y > Number(b) + 4, `label at ${y}`).toBe(true);
    }
  });

  it("puts the empty note above the rows instead of over a label", () => {
    const empty = withCategories(
      [
        "International Account Management and Geographic Sales Operations for Indigenous Enterprises",
        "New England Customer Retention and Geographic Sales Operations for Small Enterprises",
        "California International Customer Analytics and Geographic Sales Operations for Health",
      ],
      [null, null, null],
    );
    const svg = phone(empty, 324);
    const ys = [...svg.matchAll(/<text [^>]*y="([\d.]+)"[^>]*>([^<]*)<\/text>/g)].map((m) => ({
      y: Number(m[1]),
      text: m[2] ?? "",
    }));
    const note = ys.find(
      (t) => !/Operations|Enterprises|Health|International|England|California/.test(t.text),
    );
    expect(note).toBeDefined();
    for (const label of ys.filter((t) => t !== note)) {
      expect(Math.abs(label.y - (note?.y ?? 0)), label.text).toBeGreaterThanOrEqual(16);
    }
  });

  it("decides on rows with the chart height the caller passes", () => {
    const short = withCategories(["WWWWWW", "Europe", "Asia", "Latin"], [-1010, 1000, 0, 0]);
    expect(phone(short, 320, 90)).toContain('data-hm-o="v"');
  });
});

describe("notices keep every character", () => {
  it("wraps an author's plan name wider than the chart without dropping the reason", () => {
    const data = variant("target-hidden");
    const block = data.blocks[0] as Parameters<typeof renderChartSvg>[0] & { target: object };
    const label =
      "FY26-North-American-Enterprise-Operations-ServiceNetwork-FinancingNetwork-Regional-Annual-Growth-and-Operations";
    for (const [width, device] of [
      [320, "phone"],
      [552, "desktop"],
    ] as const) {
      const svg = renderChartSvg(
        { ...block, target: { ...block.target, label } } as typeof block,
        data,
        { width, device },
      );
      const notice = texts(
        (svg.match(/<g class="hm-tkey">(.*?)<\/g>/) ?? ["", ""])[1] as string,
      ).join("");
      expect(notice.includes("\u2026"), `${width}`).toBe(false);
      expect(notice.replaceAll(" ", ""), `${width}`).toContain(label);
      expect(notice.replaceAll(" ", "")).toContain("itwouldsplitthetarget'sbuckets");
    }
  });
});

describe("round-three invariants", () => {
  it("grows a line chart for a long notice instead of squeezing its plot", () => {
    const data = variant("target-hidden");
    const block = data.blocks[0] as Parameters<typeof renderChartSvg>[0] & { target: object };
    const label = Array.from({ length: 40 }, (_, i) => `Regional-plan-${i}`).join(" ");
    for (const device of ["phone", "desktop"] as const) {
      const svg = renderChartSvg(
        { ...block, target: { ...block.target, label } } as typeof block,
        data,
        { width: 320, device },
      );
      const [, height] = /viewBox="0 0 [\d.]+ ([\d.]+)"/.exec(svg) ?? [];
      const plot = (/data-hm-plot="([^"]+)"/.exec(svg)?.[1] ?? "").split(",").map(Number);
      const base = renderChartSvg(block, data, { width: 320, device });
      const basePlot = (/data-hm-plot="([^"]+)"/.exec(base)?.[1] ?? "").split(",").map(Number);
      expect((plot[3] as number) - (plot[1] as number), device).toBeCloseTo(
        (basePlot[3] as number) - (basePlot[1] as number),
        0,
      );
      const ys = [...svg.matchAll(/<text [^>]*y="([\d.]+)"/g)].map((m) => Number(m[1]));
      for (const y of ys) expect(y, device).toBeLessThanOrEqual(Number(height));
    }
  });

  it("keeps a full-width first line and moves only a suffix beside the value", () => {
    const width = 320;
    const words =
      "Wholesale revenue through partner networks in the northern region of the country".split(" ");
    let prefix = "";
    for (const word of words) {
      const next = prefix ? prefix + " " + word : word;
      if (textWidth(next, style) > 290) break;
      prefix = next;
    }
    const label = prefix + " US";
    expect(textWidth(label, style)).toBeGreaterThan(width - textWidth("$866K", style) - 12);
    const block = withCategories([label, "Europe", "Asia", "Latin"], [866000, 535000, 313000, 1]);
    const shown = texts(phone(block, width));
    expect(shown).toContain(prefix);
    expect(shown).toContain("US");
    expect(shown).toContain("$866K");
    expect(shown.indexOf("US")).toBe(shown.indexOf(prefix) + 1);
  });

  it("sizes each row's last label line by that row's own value", () => {
    const width = 320;
    const label = Array.from("Wholesale revenue through partner networks in the region")
      .reduce((acc, ch) => (textWidth(acc + ch, style) <= width - 30 ? acc + ch : acc), "")
      .trimEnd();
    const block = withCategories(
      [label, "Europe", "Asia-Pacific", "Latin America"],
      [null, 866000, 535000, 1],
    );
    const shown = texts(phone(block, width));
    expect(shown).toContain(label);
  });

  it("reserves value room only on the label line that carries the value", () => {
    const width = 320;
    const labels = [
      "Enterprise accounts managed through regional partner networks",
      "Small business accounts in the Pacific Northwest region",
      "Europe",
      "Asia-Pacific",
    ];
    const block = withCategories(labels, [866, 535, 313, 129]);
    const shown = texts(phone(block, width));
    const value = Math.max(...["$866", "$535", "$313", "$129"].map((t) => textWidth(t, style)));
    let checked = 0;
    for (const label of labels) {
      const lines = wrapWhole(label, width, style);
      const last = lines.at(-1) ?? "";
      if (textWidth(last, style) + value + 12 > width) continue;
      checked += lines.length > 1 ? 1 : 0;
      for (const line of lines) expect(shown, label).toContain(line);
    }
    expect(checked).toBeGreaterThan(0);
  });
});
