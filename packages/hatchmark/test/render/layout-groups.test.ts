import type {
  BlockData,
  DashboardData,
  KpiData,
  LineData,
} from "@hatchmark/render/compiler/dashboard-data.js";
import {
  cssPaint,
  DEFAULT_THEME,
  LAYOUTS,
  renderBlocks,
  renderDashboardPage,
} from "@hatchmark/render/index.js";
import type { GroupLayout } from "@hatchmark/render/spec/layout.js";
import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";

const sample = (variant: string) => {
  const found = GALLERY.find((v) => v.variant === variant);
  if (found === undefined) throw new Error(`gallery variant ${variant} missing`);
  return found.data;
};
const base = sample("line-split");
const line = (id: string, span: number) => ({ ...(base.blocks[0] as LineData), id, span });
const kpis = (sample("kpi-sparkline").blocks as KpiData[]).slice(0, 1);
const kpi = (id: string): KpiData => ({ ...(kpis[0] as KpiData), id, span: 3 });

function page(blocks: BlockData[], layoutGroups: GroupLayout[]): DashboardData {
  return { ...base, blocks, layoutGroups };
}
const render = (data: DashboardData) =>
  renderBlocks(data.blocks, { data, theme: DEFAULT_THEME, paint: cssPaint });
const svgWidths = (html: string, id: string) =>
  [...html.slice(html.indexOf(`data-hm-chart="${id}"`)).matchAll(/<svg[^>]* width="(\d+)"/g)]
    .slice(0, 3)
    .map((m) => Number(m[1]));

describe("group rendering", () => {
  const rail: GroupLayout = { span: 3, direction: "column", card: true, blocks: ["a", "b", "c"] };
  const data = page([line("map", 9), kpi("a"), kpi("b"), kpi("c")], [rail]);

  it("draws a rail as one card holding a vertical strip beside the chart", () => {
    const html = render(data);
    expect(html).toMatch(
      /<section class="hm-group hm-group-card" style="--span:3"><div class="hm-group-body hm-group-col"><section class="hm-strip hm-strip-col[ a-z0-9-]*" style="--span:9[^"]*"/,
    );
    expect(html.indexOf('data-hm-chart="map"')).toBeLessThan(html.indexOf("hm-group-card"));
  });

  it("gives charts in a row group their share of the group's width", () => {
    const row: GroupLayout = {
      span: 12,
      direction: "row",
      card: false,
      blocks: ["wide", "narrow"],
    };
    const grouped = render(page([line("wide", 9), line("narrow", 3)], [row]));
    expect(grouped).toContain(
      '<div class="hm-group hm-group-body hm-group-row" style="--span:12;--tracks:minmax(0,9fr) minmax(0,3fr)">',
    );
    const { gap, cardPadding } = DEFAULT_THEME.density;
    const inner = (share: number) =>
      Math.floor(((LAYOUTS[0].content - gap) * share) / 12) - 2 * cardPadding - 2;
    expect(svgWidths(grouped, "wide")[0]).toBe(inner(9));
    expect(svgWidths(grouped, "narrow")[0]).toBe(inner(3));
  });

  it("stacks a span-3 row of a one-column line and a KPI instead of drawing a zero track", () => {
    const html = render(
      page(
        [line("l", 1), kpi("k")],
        [{ span: 3, direction: "row", card: true, blocks: ["l", "k"] }],
      ),
    );
    expect(html).toContain('<div class="hm-group-body hm-group-col">');
    expect(html).not.toMatch(/minmax\(0,0(\.0+)?fr\)|width="-?0"|width="-/);
    expect(Math.min(...svgWidths(html, "l"))).toBeGreaterThan(0);
  });

  it("stacks a row beside a one-column nested column, so the nested line keeps its width", () => {
    const nested: GroupLayout = { span: 1, direction: "column", card: false, blocks: ["l", "k1"] };
    const html = render(
      page(
        [line("l", 12), kpi("k1"), { ...kpi("k2"), span: 12 }],
        [{ span: 3, direction: "row", card: true, blocks: [nested, "k2"] }],
      ),
    );
    expect(html).toContain(
      '<section class="hm-group hm-group-card" style="--span:3"><div class="hm-group-body hm-group-col">',
    );
    expect(html).not.toMatch(/width="-|width="0"/);
    const { gap, cardPadding } = DEFAULT_THEME.density;
    const column = (LAYOUTS[2].content - 11 * gap) / 12;
    const card = Math.floor(3 * column + 2 * gap);
    expect(svgWidths(html, "l")).toContain(card - 2 - 2 * cardPadding - 2);
  });

  it("stacks a row only at the widths where its KPIs would lose their tile", () => {
    const data = page(
      [kpi("a"), kpi("b"), kpi("c"), line("l", 9)],
      [{ span: 8, direction: "row", card: false, blocks: ["a", "b", "c", "l"] }],
    );
    const html = render(data);
    expect(html).toContain('<div class="hm-group hm-group-body hm-group-row hm-gs1 hm-gs2"');
    const css = renderDashboardPage(data, { assets: { runtime: "", fonts: {} } });
    expect(css).toContain(".hm-gs1{grid-template-columns:minmax(0,1fr)}");
    expect(css).toContain(".hm-gs2{grid-template-columns:minmax(0,1fr)}");
  });

  it("stacks a strip whose span-weighted KPI would fall below its tile", () => {
    const data = page(
      [{ ...kpi("n"), span: 1 }, { ...kpi("w"), span: 12 }, line("l", 12)],
      [{ span: 12, direction: "row", card: true, blocks: ["n", "w"] }],
    );
    expect(render(data)).toMatch(
      /<section class="hm-strip hm-ss0 hm-ss1 hm-ss2[ a-z0-9-]*" style="--span:13"/,
    );
    const css = renderDashboardPage(data, { assets: { runtime: "", fonts: {} } });
    expect(css).toContain(".hm-ss0{display:flex;flex-direction:column}");
  });

  it("draws a text block inside a group", () => {
    const text = sample("text-lede").blocks.find((b) => b.type === "text");
    if (text === undefined) throw new Error("text sample missing");
    const html = render(
      page(
        [{ ...text, id: "t" }, line("l", 8)],
        [{ span: 12, direction: "row", card: false, blocks: ["t", "l"] }],
      ),
    );
    expect(html).toMatch(
      /<div class="hm-group hm-group-body hm-group-row" style="--span:12;--tracks:[^"]+">.*hm-text/s,
    );
  });

  it("draws a bar list and a map with a metric switch inside a group", () => {
    const all = GALLERY.flatMap((v) => v.data.blocks);
    const list = all.find((b) => b.type === "bar_list");
    const map = all.find((b) => b.type === "map" && b.values !== undefined);
    if (list === undefined || map === undefined) throw new Error("gallery samples missing");
    const html = render(
      page(
        [
          { ...list, id: "list" },
          { ...map, id: "switch" },
        ],
        [{ span: 12, direction: "row", card: false, blocks: ["list", "switch"] }],
      ),
    );
    const group = html.slice(html.indexOf('<div class="hm-group'));
    expect(group).toContain("hm-bar-list-card");
    expect(group).toMatch(/hm-map-card[^>]*data-hm-grains/);
  });

  it("leaves out a group whose blocks the page lacks", () => {
    const html = render(page([line("map", 9)], [rail]));
    expect(html).not.toContain("hm-group");
  });

  it("adds the group styles only to pages with groups", () => {
    const assets = { runtime: "", fonts: {} };
    expect(renderDashboardPage(data, { assets })).toContain(".hm-group-card{");
    expect(renderDashboardPage(page(data.blocks, []), { assets })).not.toContain(".hm-group-card{");
  });
});
