import type { DashboardData, KpiData } from "@hatchmark/render/compiler/dashboard-data.js";
import { renderFragment } from "@hatchmark/render/page.js";
import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";

const base = GALLERY.find((v) => v.variant === "target-kpi-share")?.data as DashboardData;
const kpi = base.blocks.find((b) => b.type === "kpi" && (b as KpiData).target) as KpiData;
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();

function card(value: number, target: number) {
  const block: KpiData = {
    ...kpi,
    id: "k",
    value,
    target: { id: "plan", label: "Plan", value: target, attainment: value / target },
  };
  const html = renderFragment({ ...base, blocks: [block] });
  const kt = html.slice(html.indexOf('<div class="hm-kt"'));
  return {
    label: text(kt.match(/<span class="hm-kt-lead">(.*?)<\/span><\/div>/)?.[1] ?? ""),
    spoken: text(kt.match(/<div class="hm-sr">(.*?)<\/div>/)?.[1] ?? ""),
  };
}

describe("a KPI's spoken gap agrees with its visible share", () => {
  it("says the difference between the shown percent and 100%", () => {
    const mismatches: string[] = [];
    for (const target of [200, 400, 1000, 5_500_000]) {
      for (let step = -300; step <= 300; step++) {
        const value = target + (target / 1000) * step;
        const { label, spoken } = card(value, target);
        const shown = Number(label.match(/^(-?[\d,]+)%/)?.[1]?.replace(/,/g, ""));
        if (spoken.includes("level with")) {
          if (value !== target) mismatches.push(`${value} vs ${target}: ${spoken}`);
          continue;
        }
        const said = spoken.includes("less than 1%")
          ? 0
          : Number(spoken.match(/ is ([\d,]+)% /)?.[1]?.replace(/,/g, ""));
        if (said !== Math.abs(shown - 100))
          mismatches.push(`${value} vs ${target}: ${label} but ${spoken}`);
      }
    }
    expect(mismatches).toEqual([]);
  });
});
