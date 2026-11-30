import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";
import type { MapData } from "../../src/compiler/dashboard-data.js";
import { usedGeographies } from "../../src/geo/index.js";
import { DEFAULT_THEME, renderDashboardPage } from "../../src/render/index.js";
import {
  symbolDotLimit,
  symbolKeyLabel,
  symbolKeyValues,
  symbolRadius,
} from "../../src/render/map.js";

const DESKTOP = 900;
const PHONE = 340;
const NUM = { type: "number" } as const;

describe("symbol sizes", () => {
  it("gives the peak the theme's largest radius, desktop and phone", () => {
    expect(symbolRadius(500, 500, DEFAULT_THEME, DESKTOP, NUM)).toBe(
      DEFAULT_THEME.map.symbol.maxRadius.desktop,
    );
    expect(symbolRadius(500, 500, DEFAULT_THEME, PHONE, NUM)).toBe(
      DEFAULT_THEME.map.symbol.maxRadius.mobile,
    );
  });

  it("makes area, not radius, proportional to the value", () => {
    const peak = symbolRadius(400, 400, DEFAULT_THEME, DESKTOP, NUM);
    const quarter = symbolRadius(100, 400, DEFAULT_THEME, DESKTOP, NUM);
    expect((quarter / peak) ** 2).toBeCloseTo(0.25, 12);
  });

  it("draws no symbol for zero, negative, missing or non-finite values", () => {
    for (const v of [0, -5, null, Number.NaN, Number.NEGATIVE_INFINITY])
      expect(symbolRadius(v, 100, DEFAULT_THEME, DESKTOP, NUM)).toBe(0);
    expect(symbolRadius(10, 0, DEFAULT_THEME, DESKTOP, NUM)).toBe(0);
  });

  it("draws a dot under the cutoff and a circle of at least the smallest radius from it", () => {
    const limit = symbolDotLimit(100, DEFAULT_THEME, DESKTOP, NUM);
    expect(symbolRadius(limit * (1 - 1e-9), 100, DEFAULT_THEME, DESKTOP, NUM)).toBe(0);
    expect(symbolRadius(limit, 100, DEFAULT_THEME, DESKTOP, NUM)).toBeGreaterThanOrEqual(
      DEFAULT_THEME.map.symbol.minRadius,
    );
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

describe("symbol key labels", () => {
  const usd = { type: "currency", currency: "USD", compact: true } as const;
  it("shows each key value exactly, including values under one unit", () => {
    expect(symbolKeyLabel(1_000_000, usd, "en-US")).toBe("$1M");
    expect(symbolKeyLabel(200_000, usd, "en-US")).toBe("$200K");
    expect(symbolKeyLabel(5, usd, "en-US")).toBe("$5");
    expect(symbolKeyLabel(0.5, usd, "en-US")).toBe("$0.5");
    expect(symbolKeyLabel(0.02, usd, "en-US")).toBe("$0.02");
    expect(symbolKeyLabel(0.002, { type: "percent" }, "en-US")).toBe("0.2%");
    expect(symbolKeyLabel(0.05, { type: "percent" }, "en-US")).toBe("5.0%");
    expect(symbolKeyLabel(0.592, usd, "en-US")).toBe("$0.592");
    expect(symbolKeyLabel(5.92, usd, "en-US")).toBe("$5.92");
    expect(symbolKeyLabel(592, usd, "en-US")).toBe("$592");
    expect(symbolKeyLabel(2_490_000, usd, "en-US")).toBe("$2.49M");
    expect(symbolKeyLabel(0.00592, usd, "en-US")).toBe("$0.00592");
    expect(symbolKeyLabel(0.592, { type: "percent" }, "en-US")).toBe("59.2%");
  });

  it("floors the cutoff at the format's smallest step", () => {
    const at = (peak: number, format: Parameters<typeof symbolKeyLabel>[1]) =>
      symbolKeyLabel(symbolDotLimit(peak, DEFAULT_THEME, DESKTOP, format), format, "en-US");
    expect(at(1e-120, usd)).toBe("$0.01");
    expect(at(1e-323, usd)).toBe("$0.01");
    expect(at(5e-324, usd)).toBe("$0.01");
    expect(symbolRadius(5e-324, 1e-323, DEFAULT_THEME, DESKTOP, usd)).toBe(0);
    expect(symbolDotLimit(0, DEFAULT_THEME, DESKTOP, usd)).toBe(0);
    expect(symbolDotLimit(Number.POSITIVE_INFINITY, DEFAULT_THEME, DESKTOP, usd)).toBe(0);
    expect(at(1, usd)).toBe("$0.01");
    expect(at(1e-9, { type: "percent" })).toBe("0.1%");
    expect(at(1e-9, NUM)).toBe("0.01");
    expect(at(1e-9, { type: "currency", currency: "USD", decimals: 0 })).toBe("$1");
  });

  it("names the dot cutoff with exactly the number circles are measured against", () => {
    const parse = (label: string) =>
      Number(
        label
          .replace(/[$,]/g, "")
          .replace("K", "e3")
          .replace("M", "e6")
          .replace("B", "e9")
          .replace("T", "e12"),
      );
    for (const peak of [100, 1, 0.5, 3.3, 1234.5, 7e9, 1e-120, 31_415.9])
      for (const width of [DESKTOP, PHONE]) {
        const limit = symbolDotLimit(peak, DEFAULT_THEME, width, usd);
        expect(limit, `${peak}`).toBeGreaterThan(0);
        expect(parse(symbolKeyLabel(limit, usd, "en-US")), `${peak}`).toBe(limit);
        expect(
          symbolRadius(limit, peak, DEFAULT_THEME, width, usd),
          `${peak}`,
        ).toBeGreaterThanOrEqual(DEFAULT_THEME.map.symbol.minRadius);
        const below = limit * (1 - 1e-9);
        expect(symbolRadius(below, peak, DEFAULT_THEME, width, usd), `${peak}`).toBe(0);
      }
    const label = (peak: number, width: number) =>
      symbolKeyLabel(symbolDotLimit(peak, DEFAULT_THEME, width, usd), usd, "en-US");
    expect(label(100, 1440)).toBe("$0.6");
    expect(symbolRadius(0.75, 100, DEFAULT_THEME, 1440, usd)).toBeGreaterThan(0);
    expect(symbolRadius(0.25, 100, DEFAULT_THEME, 1440, usd)).toBe(0);
    expect(label(420_000_000, 1440)).toBe("$2.5M");
    expect(label(420_000_000, PHONE)).toBe("$6.6M");
    expect(label(1, 1440)).toBe("$0.01");
  });

  it("never labels a key value above the peak or as zero", () => {
    for (const peak of [0.5, 0.07, 3.3, 1234.5, 7e9])
      for (const v of symbolKeyValues(peak)) {
        const label = symbolKeyLabel(v, usd, "en-US");
        expect(label, `${peak} ${v}`).not.toMatch(/^\$0$/);
        expect(
          Number(
            label.replace(/[$,]/g, "").replace("K", "e3").replace("M", "e6").replace("B", "e9"),
          ),
        ).toBe(v);
      }
  });
});

describe("symbol map styles", () => {
  const pages = GALLERY.filter((v) => v.component === "map").map((v) => {
    const html = renderDashboardPage(v.data, {
      assets: { runtime: "../_hatchmark/hatchmark.js", fonts: {} },
      geographies: usedGeographies(v.data.blocks),
    });
    return { symbols: (v.data.blocks[0] as MapData).shape === "symbols", html, variant: v.variant };
  });

  it("leave pages without a symbol map without symbol rules", () => {
    for (const p of pages.filter((p) => !p.symbols))
      for (const rule of [".hm-sym", ".hm-map-sized", ".hm-map-key", ".hm-map-keys"])
        expect(p.html.includes(rule), `${p.variant} ${rule}`).toBe(false);
  });

  it("leave every full page without a symbol map byte-identical", () => {
    const hashes: Record<string, string> = JSON.parse(
      readFileSync(new URL("./goldens/map-legacy-pages.sha256.json", import.meta.url), "utf8"),
    );
    const legacy = pages.filter((p) => !p.symbols);
    expect(legacy.map((p) => p.variant).sort()).toEqual(Object.keys(hashes).sort());
    for (const p of legacy)
      expect(createHash("sha256").update(p.html).digest("hex"), p.variant).toBe(hashes[p.variant]);
  });

  it("are on every page with a symbol map", () => {
    for (const p of pages.filter((p) => p.symbols))
      expect(p.html.includes(".hm-map-sized{container-type:inline-size}"), p.variant).toBe(true);
  });
});

describe("symbol map dot cutoff in the page", () => {
  const page = (values: [string, number][]) => {
    const v = GALLERY.find((g) => g.variant === "map-us-symbols");
    if (v === undefined) throw new Error("no map-us-symbols variant");
    const data = structuredClone(v.data);
    const block = data.blocks[0] as MapData;
    const template = block.regions[0] as MapData["regions"][number];
    block.regions = values.map(([id, value], i) => ({ ...template, id, value, rank: i + 1 }));
    return renderDashboardPage(data, {
      assets: { runtime: "../_hatchmark/hatchmark.js", fonts: {} },
      geographies: usedGeographies(data.blocks),
    });
  };
  const marks = (html: string, id: string) =>
    [...html.matchAll(new RegExp(`<circle [^>]*data-hm-r="${id}"[^>]*>`, "g"))].map((m) => m[0]);

  it("draws a ring at or over the cutoff the key names, a dot under it: $0.6 wide, $1.6 narrow", () => {
    const html = page([
      ["CA", 100],
      ["TX", 0.75],
      ["NY", 0.25],
    ]);
    expect(html).toContain("Under $0.6<");
    expect(html).toContain("Under $1.6<");
    const tx = marks(html, "TX");
    expect(tx.some((m) => m.includes("hm-sym-dot"))).toBe(true);
    expect(tx.some((m) => !m.includes("hm-sym-dot"))).toBe(true);
    expect(marks(html, "NY").length).toBeGreaterThan(0);
    for (const m of marks(html, "NY")) expect(m).toContain("hm-sym-dot");
  });

  it("draws dots under $0.01 when the cutoff underflows", () => {
    const html = page([
      ["CA", 1e-323],
      ["TX", 5e-324],
    ]);
    expect(html).toContain("Under $0.01<");
    for (const id of ["CA", "TX"]) {
      expect(marks(html, id).length).toBeGreaterThan(0);
      for (const m of marks(html, id)) expect(m).toContain("hm-sym-dot");
    }
  });

  it("renders values far below Intl's 20 decimals", () => {
    const html = page([
      ["CA", 1e-120],
      ["TX", 5e-121],
      ["NY", 1e-125],
    ]);
    expect(html).toContain("Under $0.01<");
    for (const m of marks(html, "NY")) expect(m).toContain("hm-sym-dot");
  });
});
