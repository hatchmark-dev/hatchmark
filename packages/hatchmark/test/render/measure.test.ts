import { textWidth, truncateEnd, wrapLines } from "@hatchmark/render/index.js";
import { truncateDistinct } from "@hatchmark/render/measure.js";
import { describe, expect, it } from "vitest";

describe("textWidth", () => {
  it("measures IBM Plex Sans advances with kerning, scaled by size", () => {
    expect(textWidth("0", { size: 10 })).toBe(6);
    expect(textWidth("AV", { size: 10 })).toBeLessThan(
      textWidth("A", { size: 10 }) + textWidth("V", { size: 10 }),
    );
    expect(textWidth("Revenue", { size: 24 })).toBeCloseTo(
      textWidth("Revenue", { size: 12 }) * 2,
      10,
    );
    expect(textWidth("Revenue", { size: 12, weight: 600 })).toBeGreaterThan(
      textWidth("Revenue", { size: 12 }),
    );
  });

  it("estimates characters outside the bundled subsets instead of failing", () => {
    expect(textWidth("東京", { size: 12 })).toBe(24);
  });
});

describe("truncateEnd", () => {
  const style = { size: 13 };
  it("keeps text that fits and cuts the end of text that does not", () => {
    expect(truncateEnd("Canada", 200, style)).toBe("Canada");
    const short = truncateEnd("Technical shells and insulated outerwear", 120, style);
    expect(short).toMatch(/^Technical.+\u2026$/);
    expect(textWidth(short, style)).toBeLessThanOrEqual(120);
    expect(truncateEnd("Outerwear", 5, style)).toBe("\u2026");
  });
});

describe("truncateDistinct", () => {
  const style = { size: 11 };
  const prefix = "Independent merchants enrolled in the New England processing programme";

  it("cuts like truncateEnd while the cut texts stay apart", () => {
    const texts = ["Technical shells and insulated outerwear", "Canada", "Base layers for winter"];
    expect(truncateDistinct(texts, 120, style)).toEqual(
      texts.map((t) => truncateEnd(t, 120, style)),
    );
  });

  it("keeps the words where texts differ when the cut would make them look the same", () => {
    for (const width of [80, 120, 200, 300]) {
      const texts = [`${prefix} East`, `${prefix} West`, `${prefix} - Central region`];
      const shown = truncateDistinct(texts, width, style);
      expect(new Set(shown).size, `${width}px`).toBe(3);
      for (const s of shown) expect(textWidth(s, style)).toBeLessThanOrEqual(width);
    }
    const [east, west] = truncateDistinct([`${prefix} East`, `${prefix} West`], 200, style);
    expect(east).toMatch(/^Independent.*\u2026East$/);
    expect(west).toMatch(/^Independent.*\u2026West$/);
  });

  it("keeps the differing part when it sits in a long token, in scripts without spaces, or in an emoji", () => {
    const style12 = { size: 12 };
    const p = "Cross-border card-not-present payments from US merchants settled in";
    for (const [width, texts] of [
      [220, ["A", "B", "C"].map((x) => `${p} ${"a".repeat(55)}${x} Programme`)],
      [200, ["東", "西", "北"].map((x) => `${"世界の売上高と取引件数".repeat(4)}${x}共同計画`)],
      [200, ["א", "ב", "ג"].map((x) => `${"מדידתהפעילותהעסקית".repeat(4)}${x}תכניתמשותפת`)],
      [
        310,
        ["Group A West", "Group A East", "Group B West", "Group B East"].map(
          (x) => `${p} ${x} ${"a common very long suffix ".repeat(5).trim()}`,
        ),
      ],
    ] as const) {
      const shown = truncateDistinct(texts, width, style12);
      expect(new Set(shown).size, `${width}px ${shown.join(" | ")}`).toBe(texts.length);
      for (const s of shown) expect(textWidth(s, style12)).toBeLessThanOrEqual(width);
    }
  });

  it("never rewrites into emoji or pictographs, and keeps every label that does not collide as truncateEnd cuts it", () => {
    const style12 = { size: 12 };
    const p = "Cross-border card-not-present payments from US merchants settled in";
    for (const [width, texts] of [
      [310, ["©️", "™️", "®️"].map((x) => `${p} ${x.repeat(24)}`)],
      [310, ["😀", "😺", "🤖"].map((x) => `${p} ${x.repeat(24)}`)],
      [38, ["💻", "🔬", "🚀"].map((x) => `${p} 👨‍${x} common suffix`)],
      [310, ["1️⃣", "2️⃣"].map((x) => `${p} ${x.repeat(24)}`)],
      [310, ["🇺🇸", "🇨🇦", "🇲🇽"].map((x) => `${p} ${x.repeat(24)}`)],
    ] as const) {
      expect(truncateDistinct(texts, width, style12)).toEqual(
        texts.map((t) => truncateEnd(t, width, style12)),
      );
    }
    const sharedFallback = [
      ...["West", "East"].map((x) => `WWWWWWWWWW ${x} data alpha beta gamma`),
      ...["😀", "😺"].map((x) => `…West data alphazzz ${x}`),
    ];
    const cuts = sharedFallback.map((t) => truncateEnd(t, 100, style12));
    const shown = truncateDistinct(sharedFallback, 100, style12);
    expect(shown.slice(2)).toEqual(cuts.slice(2));
    expect(shown.slice(0, 2)).not.toContain(cuts[2]);
    expect(new Set(shown.slice(0, 2)).size).toBe(2);
    const kept = ["Renewals ✔️ North America", "Other"];
    expect(truncateDistinct(kept, 150, style12)).toEqual(
      kept.map((t) => truncateEnd(t, 150, style12)),
    );
  });

  it("never gives a cut text the shown text of another, and stays one ellipsis when nothing fits", () => {
    const style12 = { size: 12 };
    const p = "Cross-border card-not-present payments from US merchants settled in";
    const literal = "Cross-border card-not-present pa\u2026West";
    const shown = truncateDistinct([`${p} East`, `${p} West`, literal], 220, style12);
    expect(shown[2]).toBe(literal);
    expect(new Set(shown).size).toBe(3);
    const tiny = truncateDistinct(
      ["East", "West", "North"].map((x) => `${p} ${x}`),
      10,
      style12,
    );
    expect(tiny).toEqual(["\u2026", "\u2026", "\u2026"]);
    for (const s of truncateDistinct(["(empty)", '"(empty)"', '""(empty)""'], 16, style12))
      expect(textWidth(s, style12)).toBeLessThanOrEqual(16);
  });

  it("leaves identical texts and texts that fit alone", () => {
    expect(truncateDistinct(["Same", "Same"], 200, style)).toEqual(["Same", "Same"]);
    const long = `${prefix} East`;
    expect(truncateDistinct([long, long, "Other"], 120, style)).toEqual([
      truncateEnd(long, 120, style),
      truncateEnd(long, 120, style),
      "Other",
    ]);
  });
});

describe("wrapLines", () => {
  const style = { size: 13 };
  it("wraps at spaces and cuts the end only when the lines run out", () => {
    expect(wrapLines("Base layers", 200, style, 2)).toEqual({ lines: ["Base layers"], cut: false });
    const two = wrapLines("Technical shells & outerwear", 120, style, 2);
    expect(two).toEqual({ lines: ["Technical shells &", "outerwear"], cut: false });
    const cut = wrapLines("Technical shells and insulated outerwear", 100, style, 2);
    expect(cut.cut).toBe(true);
    expect(cut.lines).toHaveLength(2);
    expect(cut.lines[1]).toMatch(/\u2026$/);
    for (const line of cut.lines) expect(textWidth(line, style)).toBeLessThanOrEqual(100);
  });
});
