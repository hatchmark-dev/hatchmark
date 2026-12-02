import type { DashboardData, KpiData } from "@hatchmark/render/compiler/dashboard-data.js";
import { cssPaint, DEFAULT_THEME, LAYOUTS, renderBlocks } from "@hatchmark/render/index.js";
import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";

const found = GALLERY.find((v) => v.variant === "kpi-sparkline");
if (found === undefined) throw new Error("gallery variant kpi-sparkline missing");
const base = found.data;
const sample = base.blocks.find((b): b is KpiData => b.type === "kpi" && b.changePct !== undefined);
if (sample === undefined) throw new Error("kpi sample with a change missing");
const kpi = (id: string, span: number, extra: Partial<KpiData> = {}): KpiData => ({
  ...sample,
  id,
  span,
  ...extra,
});
const stripClass = (blocks: KpiData[]) => {
  const data: DashboardData = { ...base, blocks };
  const html = renderBlocks(blocks, { data, theme: DEFAULT_THEME, paint: cssPaint });
  return /<section class="(hm-strip[^"]*)"/.exec(html)?.[1] ?? "";
};
const below = (blocks: KpiData[]) =>
  LAYOUTS.flatMap((_, i) => (stripClass(blocks).split(" ").includes(`hm-db${i}`) ? [i] : []));

describe("KPI change placement per strip", () => {
  it("keeps every change beside its value where every tile has room", () => {
    const four = ["a", "b", "c", "d"].map((id) => kpi(id, 3));
    expect(below(four).filter((i) => LAYOUTS[i]?.grid)).toEqual([]);
  });

  it("puts every change of the strip below its value where one narrow tile has no room", () => {
    const tiles = [kpi("a", 1), ...["b", "c", "d"].map((id) => kpi(id, 3))];
    const narrow = below(tiles);
    expect(narrow).toEqual(expect.arrayContaining([0, 1, 2]));
    expect(below(["b", "c", "d"].map((id) => kpi(id, 3))).filter((i) => LAYOUTS[i]?.grid)).toEqual(
      [],
    );
  });

  it("decides without the tiles that show no change", () => {
    const quiet = { previousValue: null };
    expect(below([kpi("a", 1, quiet), kpi("b", 1, quiet)])).toEqual([]);
  });
});
