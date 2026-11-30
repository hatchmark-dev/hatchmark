import { describe, expect, it } from "vitest";
import { dashboard, kpi } from "../../gallery/fixtures.js";
import { GALLERY } from "../../gallery/variants.js";
import type { DashboardData } from "../../src/compiler/dashboard-data.js";
import {
  blockDrawList,
  type ChartDrawList,
  type DrawItem,
  dashboardDrawList,
} from "../../src/render/draw.js";
import { textWidth } from "../../src/render/measure.js";
import GLOBAL_SALES from "../fixtures/global-sales/sales.data.json" with { type: "json" };

const variant = (name: string) => GALLERY.find((g) => g.variant === name)?.data as DashboardData;

const tile = (data: DashboardData, id: string, width = 179) => {
  const doc = dashboardDrawList(data, { width: 2 * width + 12, device: "phone" });
  const block = doc.blocks.find((b) => b.id === id);
  if (block?.status !== "drawn" || block.list.type !== "kpi") throw new Error(`${id} not drawn`);
  return { block, list: block.list };
};

const rects = (items: readonly DrawItem[]) => items.filter((i) => i.type === "rect");

describe("phone KPI draw lists", () => {
  it("paints the surplus past the target over card, as the web mixes it", () => {
    for (const id of ["refunds", "zero_target"]) {
      const shown = rects(tile(variant("target-kpi-edges"), id).list.items);
      const surplus = shown.findIndex((r) => r.type === "rect" && r.fillOpacity === 0.45);
      expect(surplus, id).toBeGreaterThan(0);
      const [under, over] = [shown[surplus - 1], shown[surplus]];
      expect(under, id).toMatchObject({ fill: "card", x: over?.x, width: over?.width, y: over?.y });
    }
  });

  it("speaks the target state when the target has no number", () => {
    const edges = variant("target-kpi-edges");
    expect(tile(edges, "hidden_segment").list.label).toContain(
      "FY plan hidden, A segment is on that the target can't follow",
    );
    expect(tile(edges, "no_target").list.label).toContain("No FY plan for this period");
  });

  it("breaks a note segment only where it is wider than the tile, between value and relation", () => {
    const own = kpi("own", "revenue", 125, 120, {
      current: { start: "2026-10-22", end: "2026-10-29" },
      previous: { start: "2025-10-22", end: "2025-10-29" },
    });
    const data = dashboard("notes", "Notes", [own, kpi("other", "orders", 100, 90)]);
    for (const width of [131, 147, 200, 320]) {
      const list = blockDrawList(own, data, {
        width: width + 32,
        device: "phone",
      }) as ChartDrawList;
      const lines = list.items.flatMap((i) =>
        i.type === "text" && i.fill === "textSubtle" ? [i.text] : [],
      );
      const whole = "vs $120 a year earlier";
      const fits = textWidth(whole, { size: 12 }) <= width;
      expect(lines.slice(1), `${width}`).toEqual(fits ? [whole] : ["vs $120", "a year earlier"]);
    }
  });

  it("gives every KPI of a web strip the strip's id, and its period line when spans match", () => {
    const sales = dashboardDrawList(GLOBAL_SALES as unknown as DashboardData, {
      width: 358,
      device: "phone",
    }).blocks.filter((b) => b.blockType === "kpi");
    expect(sales.map((b) => b.strip)).toEqual(
      sales.map(() => ({
        id: "revenue",
        period: "12 months to Oct 30, 2026 · vs a year earlier",
      })),
    );
    const own = kpi("own", "revenue", 125, 120, {
      current: { start: "2026-10-22", end: "2026-10-29" },
      previous: { start: "2025-10-22", end: "2025-10-29" },
    });
    const mixed = dashboardDrawList(
      dashboard("mixed", "Mixed", [own, kpi("other", "orders", 1, 2)]),
      {
        width: 358,
        device: "phone",
      },
    ).blocks;
    expect(mixed.map((b) => b.strip)).toEqual([{ id: "own" }, { id: "own" }]);
  });

  it("names the days point-in-time KPIs read at, with no shared period line", () => {
    const spans = {
      current: { start: "2026-10-01", end: "2026-11-01" },
      previous: { start: "2025-10-01", end: "2025-11-01" },
    };
    const level = kpi("level", "revenue", 125, 120, {
      ...spans,
      currentAt: "2026-10-31",
      previousAt: "2025-10-31",
    });
    const data = dashboard("levels", "Levels", [level, kpi("other", "orders", 100, 90, spans)]);
    const doc = dashboardDrawList(data, { width: 358, device: "phone" });
    expect(doc.blocks.map((b) => b.strip)).toEqual([{ id: "level" }, { id: "level" }]);
    const { list } = tile(data, "level");
    const note = list.items
      .flatMap((i) => (i.type === "text" && i.fill === "textSubtle" ? [i.text] : []))
      .join(" ");
    expect(note).toContain("Oct 2025");
    expect(note).not.toContain("a year earlier");
  });

  it("names the previous span when only the current value is read at a day", () => {
    const ratio = kpi("ratio", "revenue", 0.3, 0.25, {
      current: { start: "2026-08-01", end: "2026-11-01" },
      previous: { start: "2025-08-01", end: "2025-11-01" },
      currentAt: "2026-10-31",
    });
    const data = dashboard("ratio", "Ratio", [ratio, kpi("other", "orders", 100, 90)]);
    const note = tile(data, "ratio")
      .list.items.flatMap((i) => (i.type === "text" && i.fill === "textSubtle" ? [i.text] : []))
      .join(" ");
    expect(note).toContain("2025");
    expect(note).not.toContain("a year earlier");
  });

  it("keeps desktop KPIs free of strip period lines", () => {
    const blocks = dashboardDrawList(GLOBAL_SALES as unknown as DashboardData, {
      width: 1392,
      device: "desktop",
    }).blocks.filter((b) => b.blockType === "kpi");
    expect(blocks.every((b) => b.strip?.period === undefined)).toBe(true);
  });
});
