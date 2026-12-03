import type { DashboardData, ScatterData } from "@hatchmark/render/compiler/dashboard-data.js";
import { COUNTY_GROWTH } from "../../gallery/county-growth.js";
import { colored } from "../../gallery/scatter-colors.js";
import { SCATTER_COUNTIES } from "../../gallery/scatter-counties.js";

export const countyVariant = (name: string) => {
  const found = SCATTER_COUNTIES.find((v) => v.variant === name);
  if (!found) throw new Error(`gallery variant ${name} is missing`);
  return found;
};

export function densityPages(): Record<string, { data: DashboardData; sized: boolean }> {
  const base = countyVariant("scatter-counties").data;
  const block = base.blocks[0] as ScatterData;
  const pts = COUNTY_GROWTH.map(([county, region, natural, migration]) => ({
    key: county,
    label: county,
    x: natural,
    y: migration,
    state: county.slice(-2),
    region,
  })).sort((a, b) => b.y - a.y || a.label.localeCompare(b.label));
  const byState = colored(pts.map(({ state, region: _, ...p }) => ({ ...p, color: state })));
  const { colors: _colors, color: _color, ...plain } = block;
  return {
    counties: { data: base, sized: false },
    sized: { data: countyVariant("scatter-counties-sized").data, sized: true },
    "coloured by state": { data: { ...base, blocks: [{ ...block, ...byState }] }, sized: false },
    uncoloured: {
      data: {
        ...base,
        blocks: [{ ...plain, points: pts.map(({ state: _s, region: _r, ...p }) => p) }],
      },
      sized: false,
    },
  };
}

export interface Density {
  coverage: number;
  fill: number;
  edge: "card" | "none" | "large";
  solo: number[];
  borderline: number[];
}

export function densityOracle(pts: number[][], plot: number[], sized: boolean): Density {
  const [left = 0, top = 0, right = 0, bottom = 0] = plot;
  const coverage =
    pts.reduce((sum, [, , r = 0]) => sum + Math.PI * r * r, 0) / ((right - left) * (bottom - top));
  if (coverage <= 0.2) return { coverage, fill: 0.7, edge: "card", solo: [], borderline: [] };
  const solo: number[] = [];
  const borderline: number[] = [];
  const largest = Math.max(...pts.map(([, , r = 0]) => r));
  const byX = pts.map((_, k) => k).sort((a, b) => (pts[a]?.[0] ?? 0) - (pts[b]?.[0] ?? 0));
  byX.forEach((k, at) => {
    const [x = 0, y = 0, r = 0] = pts[k] ?? [];
    const reach = r + largest + 1;
    let gap = Number.POSITIVE_INFINITY;
    for (const step of [-1, 1]) {
      for (let i = at + step; i >= 0 && i < byX.length; i += step) {
        const [ox = 0, oy = 0, or = 0] = pts[byX[i] ?? 0] ?? [];
        if (Math.abs(ox - x) > reach) break;
        gap = Math.min(gap, Math.hypot(ox - x, oy - y) - r - or);
      }
    }
    if (gap >= 0) solo.push(k);
    if (Math.abs(gap) < 0.15) borderline.push(k);
  });
  return {
    coverage,
    fill: Math.min(0.7, Math.max(0.35, 0.7 * Math.sqrt(0.2 / coverage))),
    edge: sized ? "large" : "none",
    solo,
    borderline,
  };
}
