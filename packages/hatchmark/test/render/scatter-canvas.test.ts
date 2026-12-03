import type { ScatterData } from "@hatchmark/render/compiler/dashboard-data.js";
import {
  cssPaint,
  DEFAULT_THEME,
  type RenderContext,
  renderDashboardPage,
} from "@hatchmark/render/index.js";
import { CANVAS_FROM, renderScatter } from "@hatchmark/render/scatter.js";
import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";

const variant = GALLERY.find((v) => v.variant === "scatter-counties");
if (variant === undefined) throw new Error("scatter-counties gallery variant missing");
const block = variant.data.blocks[0] as ScatterData;
const ctx: RenderContext = { data: variant.data, theme: DEFAULT_THEME, paint: cssPaint };
const size = { width: 1180, height: 320 };
const standalone = { font: "IBM Plex Sans", background: "#ffffff" };

const withPoints = (n: number): ScatterData => ({ ...block, points: block.points.slice(0, n) });

const attr = (markup: string, name: string) =>
  new RegExp(` data-hm-${name}="([^"]*)"`).exec(markup)?.[1];

describe("scatter marks on a canvas", () => {
  it("draws circles in SVG below the threshold and a canvas from it", () => {
    const below = renderScatter(withPoints(CANVAS_FROM - 1), ctx, size);
    expect(below.startsWith("<svg ")).toBe(true);
    expect(below).not.toContain("<canvas");
    expect(below.match(/<circle [^>]*class="hm-pt[ "]/g)).toHaveLength(CANVAS_FROM - 1);
    const at = renderScatter(withPoints(CANVAS_FROM), ctx, size);
    expect(at).toMatch(/^<div class="hm-layers" style="[^"]*"><svg style="[^"]*" /);
    expect(at).toMatch(
      /<canvas class="hm-marks" aria-hidden="true" style="[^"]*"><\/canvas><\/div>$/,
    );
    expect(at).not.toContain("<circle ");
  });

  it("keeps every axis, label and data attribute of the SVG version, in the same order", () => {
    const layered = renderScatter(block, ctx, size);
    const svg = renderScatter(block, ctx, size, standalone);
    const front =
      /^<div class="hm-layers"[^>]*>(<svg [^>]*>)(.*?)<\/svg><svg class="hm-back"[^>]*>(.*?)<\/svg><canvas/.exec(
        layered,
      );
    expect(front).not.toBeNull();
    const [, root = "", over = "", under = ""] = front ?? [];
    for (const name of ["kind", "plot", "pts"]) {
      expect(attr(root, name), name).toBe(attr(svg, name));
    }
    expect(attr(root, "pts")?.split(",")).toHaveLength(block.points.length);
    expect(root).toContain('role="img"');
    const body = /^<svg [^>]*><rect [^>]*\/>(.*)<\/svg>$/.exec(svg)?.[1] ?? "";
    const circles = body.match(/<circle [^>]*\/>/g) ?? [];
    expect(circles).toHaveLength(block.points.length);
    expect(body).toBe(under + circles.join("") + over);
  });

  it("adds nothing to a page whose scatters stay under the threshold", () => {
    const options = { assets: { runtime: "hatchmark.js", fonts: {} }, sources: [] };
    const sparse = { ...variant.data, blocks: [withPoints(CANVAS_FROM - 1)] };
    expect(renderDashboardPage(sparse, options)).not.toContain("hm-layers");
    expect(renderDashboardPage(variant.data, options)).toContain('<div class="hm-layers"');
  });

  it("drops the edge and fades dense marks, keeping full fill on marks that touch nothing", () => {
    const layered = renderScatter(block, ctx, size);
    expect(attr(layered, "edge")).toBe("none");
    const fill = Number(attr(layered, "fill"));
    expect(fill).toBeGreaterThanOrEqual(0.35);
    expect(fill).toBeLessThan(0.7);
    const pts = (attr(layered, "pts") ?? "").split(",").map((p) => p.split(" ").map(Number));
    const gap = (k: number, j: number) => {
      const [x = 0, y = 0, r = 0] = pts[k] ?? [];
      const [ox = 0, oy = 0, or = 0] = pts[j] ?? [];
      return Math.hypot(ox - x, oy - y) - r - or;
    };
    const nearest = pts.map((_, k) =>
      Math.min(...pts.map((__, j) => (j === k ? Number.POSITIVE_INFINITY : gap(k, j)))),
    );
    const solo = new Set((attr(layered, "solo") ?? "").split(" ").map(Number));
    expect(solo.size).toBeGreaterThan(0);
    nearest.forEach((d, k) => {
      if (solo.has(k)) expect(d, `point ${k}`).toBeGreaterThan(-0.2);
      else expect(d, `point ${k}`).toBeLessThan(0.2);
    });
  });

  it("keeps the edge and full fill when marks cover little of the plot", () => {
    const roomy = renderScatter(block, ctx, { width: 9000, height: 6000 });
    expect(attr(roomy, "edge")).toBe("series");
    expect(attr(roomy, "fill")).toBe("0.7");
    expect(attr(roomy, "solo")).toBe("");
  });

  it("a standalone SVG always draws circles", () => {
    const svg = renderScatter(block, ctx, size, standalone);
    expect(svg).not.toContain("<canvas");
    expect(svg.match(/<circle [^>]*class="hm-pt[ "]/g)).toHaveLength(block.points.length);
  });

  it("outlines and haloes SVG marks only where the canvas would keep their edge", () => {
    const dense = renderScatter(block, ctx, size, standalone);
    expect(dense.match(/<circle /g)).toHaveLength(block.points.length);
    expect(dense).not.toContain("hm-pt-halo");
    const roomy = renderScatter(block, ctx, { width: 9000, height: 6000 }, standalone);
    expect(roomy.match(/<circle /g)).toHaveLength(2 * block.points.length);
    expect(roomy.match(/hm-pt-halo/g)).toHaveLength(block.points.length);
  });
});
