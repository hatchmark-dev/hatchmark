import { describe, expect, it } from "vitest";
import { textWidth, truncateEnd, wrapLines } from "../../src/render/index.js";
import { truncateDistinct } from "../../src/render/measure.js";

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
