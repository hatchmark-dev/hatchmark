import { describe, expect, it } from "vitest";
import { DEFAULT_THEME } from "../../src/render/index.js";
import { symbolKeyValues, symbolRadius } from "../../src/render/map.js";

const DESKTOP = 900;
const PHONE = 340;

describe("symbol sizes", () => {
  it("gives the peak the theme's largest radius, desktop and phone", () => {
    expect(symbolRadius(500, 500, DEFAULT_THEME, DESKTOP)).toBe(
      DEFAULT_THEME.map.symbol.maxRadius.desktop,
    );
    expect(symbolRadius(500, 500, DEFAULT_THEME, PHONE)).toBe(
      DEFAULT_THEME.map.symbol.maxRadius.mobile,
    );
  });

  it("makes area, not radius, proportional to the value", () => {
    const peak = symbolRadius(400, 400, DEFAULT_THEME, DESKTOP);
    const quarter = symbolRadius(100, 400, DEFAULT_THEME, DESKTOP);
    expect((quarter / peak) ** 2).toBeCloseTo(0.25, 12);
  });

  it("draws no symbol for zero, negative, missing or non-finite values", () => {
    for (const v of [0, -5, null, Number.NaN, Number.NEGATIVE_INFINITY])
      expect(symbolRadius(v, 100, DEFAULT_THEME, DESKTOP)).toBe(0);
    expect(symbolRadius(10, 0, DEFAULT_THEME, DESKTOP)).toBe(0);
  });

  it("draws no symbol under the smallest radius", () => {
    const { maxRadius, minRadius } = DEFAULT_THEME.map.symbol;
    const below = (minRadius / maxRadius.desktop) ** 2 * 0.99;
    expect(symbolRadius(below, 1, DEFAULT_THEME, DESKTOP)).toBe(0);
    expect(symbolRadius(below * 1.02, 1, DEFAULT_THEME, DESKTOP)).toBeGreaterThanOrEqual(minRadius);
  });
});

describe("symbol key values", () => {
  it("picks round values at or under the peak, a quarter and a sixteenth of it", () => {
    expect(symbolKeyValues(1_600_000)).toEqual([1_000_000, 200_000, 100_000]);
    expect(symbolKeyValues(420)).toEqual([200, 100, 20]);
    expect(symbolKeyValues(0.07)).toEqual([0.05, 0.01, 0.002]);
  });

  it("never shows a value above the peak, and nothing without a positive peak", () => {
    for (const peak of [1, 3.3, 99, 1234.5, 7e9])
      for (const v of symbolKeyValues(peak)) expect(v).toBeLessThanOrEqual(peak);
    expect(symbolKeyValues(0)).toEqual([]);
    expect(symbolKeyValues(-3)).toEqual([]);
    expect(symbolKeyValues(Number.POSITIVE_INFINITY)).toEqual([]);
  });
});
