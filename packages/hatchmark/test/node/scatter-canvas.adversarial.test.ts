import type { ScatterData } from "@hatchmark/render/compiler/dashboard-data.js";
import {
  cardWidth,
  cssPaint,
  DEFAULT_THEME,
  LAYOUTS,
  type RenderContext,
  renderChartSvg,
  renderDashboardPage,
} from "@hatchmark/render/index.js";
import { CANVAS_FROM, renderScatter } from "@hatchmark/render/scatter.js";
import { describe, expect, it, vi } from "vitest";
import { COUNTY_GROWTH } from "../../gallery/county-growth.js";
import { GALLERY } from "../../gallery/variants.js";
import { textComparer } from "../../src/compiler/assemble.js";
import { densityOracle, densityPages, countyVariant as variant } from "./scatter-density-oracle.js";

const FULL = process.env.HM_SWEEP === "full";
if (FULL) vi.setConfig({ testTimeout: 60_000 });
const assets = { runtime: "hatchmark.js", fonts: {} };

const attr = (svg: string, name: string) =>
  svg.match(new RegExp(` data-hm-${name}="([^"]*)"`))?.[1];

describe("canvas mark density against a brute-force oracle", () => {
  for (const [name, { data, sized }] of Object.entries(densityPages())) {
    it(`${name}: fill, edge and isolated marks match on every layout`, { timeout: 30_000 }, () => {
      const html = renderDashboardPage(data, { assets, sources: [] });
      const fronts = [...html.matchAll(/<svg [^>]*data-hm-fill="[^>]*>/g)].map((m) => m[0]);
      expect(fronts.length).toBeGreaterThan(0);
      for (const svg of fronts) {
        const pts = (attr(svg, "pts") ?? "").split(",").map((p) => p.split(" ").map(Number));
        const plot = (attr(svg, "plot") ?? "").split(",").map(Number);
        const want = densityOracle(pts, plot, sized);
        expect(Number(attr(svg, "fill")), `coverage ${want.coverage}`).toBeCloseTo(want.fill, 2);
        expect(attr(svg, "edge")).toBe(want.edge);
        const got = new Set((attr(svg, "solo") ?? "").split(" ").filter(Boolean).map(Number));
        const border = new Set(want.borderline);
        const expected = new Set(want.solo);
        expect(want.solo.filter((k) => !got.has(k) && !border.has(k))).toEqual([]);
        expect([...got].filter((k) => !expected.has(k) && !border.has(k))).toEqual([]);
      }
    });
  }
});

describe(`below ${CANVAS_FROM} points a scatter stays one SVG of circles (HM_SWEEP=full for every count)`, () => {
  const counts = FULL
    ? Array.from({ length: CANVAS_FROM }, (_, n) => n)
    : [0, 1, 2, 3, 50, 333, 500, 777, CANVAS_FROM - 2, CANVAS_FROM - 1];
  for (const name of ["scatter-counties", "scatter-counties-sized"]) {
    it(`${name} sliced to ${counts.length} counts at three widths`, () => {
      const v = variant(name);
      const block = v.data.blocks[0] as ScatterData;
      const ctx: RenderContext = { data: v.data, theme: DEFAULT_THEME, paint: cssPaint };
      for (const n of counts) {
        for (const width of [1180, 560, 320]) {
          const svg = renderScatter({ ...block, points: block.points.slice(0, n) }, ctx, {
            width,
            height: 320,
          });
          const at = `${n} points at ${width}px`;
          expect(svg.startsWith("<svg "), at).toBe(true);
          expect(svg, at).not.toMatch(/<canvas|hm-layers|data-hm-fill|data-hm-solo|data-hm-edge/);
          expect(svg.match(/<circle [^>]*fill-opacity="0\.7"\/>/g)?.length ?? 0, at).toBe(n);
        }
      }
    });
  }

  it(`${CANVAS_FROM} points move the marks to a canvas, and the standalone SVG keeps circles`, () => {
    const v = variant("scatter-counties");
    const block = v.data.blocks[0] as ScatterData;
    const ctx: RenderContext = { data: v.data, theme: DEFAULT_THEME, paint: cssPaint };
    const at = renderScatter({ ...block, points: block.points.slice(0, CANVAS_FROM) }, ctx, {
      width: 1180,
      height: 320,
    });
    expect(at).toContain('<canvas class="hm-marks"');
    expect(at).not.toMatch(/fill-opacity="0\.7"\/>/);
    const standalone = renderChartSvg(block, v.data, {
      width: cardWidth(LAYOUTS[0], block.span) - 34,
    });
    expect(standalone).not.toContain("<canvas");
    expect(standalone.match(/<circle [^>]*fill-opacity="0\.7"\/>/g)?.length).toBe(
      block.points.length,
    );
  });

  it("gallery pages whose scatters are all under the threshold have no canvas", () => {
    const small = GALLERY.filter((g) => {
      const scatters = g.data.blocks.filter((b): b is ScatterData => b.type === "scatter");
      return scatters.length > 0 && scatters.every((b) => b.points.length < CANVAS_FROM);
    });
    expect(small.length).toBeGreaterThan(0);
    for (const g of small) {
      expect(renderDashboardPage(g.data, { assets, sources: [] }), g.variant).not.toContain(
        "<canvas",
      );
    }
  });
});

const folded = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

function natural(a: string, b: string): number {
  const runs = (text: string) => folded(text).match(/\d+|\D+/g) ?? [];
  const [x, y] = [runs(a), runs(b)];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const [p = "", q = ""] = [x[i], y[i]];
    if (p === q) continue;
    if (/^\d/.test(p) && /^\d/.test(q)) return Number(p) - Number(q) || p.length - q.length;
    return p < q ? -1 : 1;
  }
  return x.length - y.length;
}

const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

describe("name ties order naturally, as an independent comparer does (HM_SWEEP=full for 60,000 keys)", () => {
  const engine = textComparer("en-US");
  const tieBreak = (a: string, b: string) => engine(a, b) || byCodePoint(a, b);
  const oracle = (a: string, b: string) => natural(a, b) || byCodePoint(a, b);

  it("prefix-and-number keys like the fixtures' sort the same way", () => {
    const keys: string[] = [];
    for (let i = 0; i < (FULL ? 10_000 : 1_200); i++) {
      for (const prefix of ["a", "b", "c", "f", "k", "M"]) keys.push(prefix + i);
    }
    expect([...keys].sort(tieBreak)).toEqual([...keys].sort(oracle));
  });

  it("county names with numbered twins sort the same way", () => {
    const counties = COUNTY_GROWTH.map(([county]) => county);
    const keys = [...counties];
    for (const [k, county] of counties.slice(0, FULL ? counties.length : 400).entries()) {
      keys.push(`${county} ${k}`, `${county} ${k * 10}`);
    }
    expect([...keys].sort(tieBreak)).toEqual([...keys].sort(oracle));
  });
});
