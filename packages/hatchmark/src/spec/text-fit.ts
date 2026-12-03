import type {
  BarData,
  BlockData,
  DashboardData,
  LineData,
  ScatterData,
} from "@hatchmark/render/compiler/dashboard-data.js";
import { isFaceted } from "@hatchmark/render/facet.js";
import { textWidth } from "@hatchmark/render/measure.js";
import { blockHeading, cardWidth, LAYOUTS, renderChartSvg } from "@hatchmark/render/page.js";
import {
  type GroupLayout,
  type HeightPreset,
  type LayoutTier,
  layoutItems,
  NAV_LAYOUTS,
  nestBlocks,
} from "@hatchmark/render/spec/layout.js";
import { readTitle, textContentHeight } from "@hatchmark/render/text.js";
import { DEFAULT_THEME, hexPaint, type Theme } from "@hatchmark/render/theme.js";

/** A layout tier a check measures at, and how its message names that width. */
export interface CheckTier {
  layout: LayoutTier;
  at: string;
}

const BESIDE_NAV: CheckTier = {
  layout: NAV_LAYOUTS[1] as LayoutTier,
  at: "1440 px beside the navigation",
};

/**
 * The tier text heights are compared at: 1280 px wide, the common laptop width; on a page beside
 * the navigation sidebar, the tier a 1440 px window gives it.
 */
export function fitTier(nav: boolean): CheckTier {
  return nav ? BESIDE_NAV : { layout: LAYOUTS[1], at: `${LAYOUTS[1].min} px` };
}

/**
 * The tier row groups are checked at: 1440 px wide; on a page beside the navigation sidebar, the
 * tier a 1440 px window gives it.
 */
export function rowTier(nav: boolean): CheckTier {
  return nav ? BESIDE_NAV : { layout: LAYOUTS[0], at: `${LAYOUTS[0].min} px` };
}

/** How much taller than the cards beside it a text card may be before HM5051 warns, in px. */
export const TEXT_TOLERANCE = 8;

/** A card's border and padding above and below its content, in px. */
function cardFrame(theme: Theme): number {
  return 2 + 2 * theme.density.cardPadding;
}

/** A card's title, subtitle and the space below them, in px. */
function cardHead(theme: Theme): number {
  return theme.type.title.lineHeight + 18;
}

/** A card's border and padding beside its content, in px. */
function cardSides(theme: Theme): number {
  return 2 + 2 * theme.density.cardPadding;
}

export function chartCardHeight(preset: HeightPreset, theme: Theme = DEFAULT_THEME): number {
  return cardFrame(theme) + cardHead(theme) + 14 + theme.height[preset].desktop.chart;
}

/**
 * Charts whose card height is their preset whatever the data: line, area, scatter and vertical
 * bars without split. A split draws a key entry per value, horizontal bars grow with their
 * categories, and pies and maps with their keys and lists.
 */
export function fixedHeightChart(
  block: { type: string; orientation?: string | undefined } | undefined,
  split: boolean,
): boolean {
  if (block === undefined || split) return false;
  if (block.type === "bar") return block.orientation !== "horizontal";
  return block.type === "line" || block.type === "area" || block.type === "scatter";
}

/** A table card's height from its rows: the head, the column header, the rows up to the preset's cap, and the total. */
export function tableCardHeight(
  rows: number,
  total: boolean,
  preset: HeightPreset,
  capped: boolean,
  theme: Theme = DEFAULT_THEME,
): number {
  const { tableRow } = theme.density;
  const cap = Math.round(theme.height[preset].desktop.tableRows * tableRow);
  const body = capped ? Math.min(rows * tableRow, cap) : rows * tableRow;
  return cardFrame(theme) + cardHead(theme) + 11 + tableRow - 4 + body + (total ? tableRow : 0);
}

export function textFitHeight(
  markdown: string,
  style: "note" | "lede",
  span: number,
  title: string | undefined,
  theme: Theme = DEFAULT_THEME,
  layout: LayoutTier = fitTier(false).layout,
): number {
  const width = cardWidth(layout, span, theme) - cardSides(theme);
  return cardFrame(theme) + textContentHeight(markdown, style, width, title, theme.type.title);
}

export interface TextFit {
  /** Index of the text block in the built blocks. */
  index: number;
  height: number;
  /** The tallest card beside it. */
  tallest: number;
}

type DrawnChart = LineData | BarData | ScatterData;

/** Whether the card's head is one title line and one subtitle line, as cardHead counts it. */
function plainHead(block: DrawnChart, data: DashboardData, width: number, theme: Theme): boolean {
  if (block.type !== "scatter" && (block.grains !== undefined || isFaceted(block))) return false;
  const { title, subtitle } = blockHeading(readTitle(block, { data }), {
    data,
    theme,
    paint: hexPaint(theme, "light"),
  });
  return (
    textWidth(title, theme.type.title) <= width && textWidth(subtitle, theme.type.caption) <= width
  );
}

function drawnChartCardHeight(
  block: DrawnChart,
  data: DashboardData,
  width: number,
  preset: HeightPreset,
  theme: Theme,
): number | undefined {
  if (!plainHead(block, data, width, theme)) return undefined;
  const chart =
    block.type === "scatter"
      ? theme.height[preset].desktop.chart
      : Number(
          /^<svg[^>]* height="([\d.]+)"/.exec(
            renderChartSvg({ ...block, height: preset }, data, { width, theme }),
          )?.[1],
        );
  return cardFrame(theme) + cardHead(theme) + 14 + chart;
}

/**
 * Text cards taller than every card in their row, once the data is known: tables by their rows,
 * and line, area, scatter and vertical bar charts as drawn at the card's width. Rows with a card
 * whose height this cannot know (KPIs, horizontal bars, splits, pies, maps, facets, grain
 * switches, chart titles that wrap) are skipped, and so are charts on report pages.
 */
export function textFits(
  data: DashboardData,
  split: ReadonlySet<string>,
  groups: readonly GroupLayout[] = [],
  theme: Theme = DEFAULT_THEME,
  tier: LayoutTier = fitTier(false).layout,
): TextFit[] {
  const blocks = data.blocks;
  const layout = layoutItems(nestBlocks(blocks, groups));
  const fixedChartAt = (b: BlockData | undefined) =>
    data.report === undefined && fixedHeightChart(b, b !== undefined && split.has(b.id));
  const rows = new Map<number, typeof layout>();
  for (const i of layout) rows.set(i.row, [...(rows.get(i.row) ?? []), i]);
  const drawn = new Map<(typeof layout)[number], number | undefined>();
  const drawnHeight = (i: (typeof layout)[number]) => {
    if (!drawn.has(i)) {
      drawn.set(
        i,
        drawnChartCardHeight(
          blocks[i.blocks[0] as number] as DrawnChart,
          data,
          cardWidth(tier, i.span, theme) - cardSides(theme),
          i.height,
          theme,
        ),
      );
    }
    return drawn.get(i);
  };
  return layout.flatMap((item) => {
    const block = blocks[item.blocks[0] as number];
    if (item.kind !== "text" || block?.type !== "text") return [];
    const mates = (rows.get(item.row) ?? []).filter((i) => i !== item);
    const tables = mates.flatMap((i) => {
      const t = blocks[i.blocks[0] as number];
      if (t?.type !== "table") return [];
      return [
        tableCardHeight(
          t.rows.length,
          t.total !== undefined,
          t.height ?? "default",
          t.overflow !== "page",
          theme,
        ),
      ];
    });
    const charts = mates.filter((i) => i.kind === "chart");
    if (tables.length === 0 && charts.length === 0) return [];
    const known = mates.every(
      (i) =>
        i.kind === "text" ||
        blocks[i.blocks[0] as number]?.type === "table" ||
        (i.kind === "chart" && fixedChartAt(blocks[i.blocks[0] as number])),
    );
    if (!known) return [];
    const others = charts.map(drawnHeight);
    if (others.some((h) => h === undefined)) return [];
    const height = textFitHeight(block.markdown, block.style, item.span, block.title, theme, tier);
    const tallest = Math.max(...tables, ...(others as number[]));
    if (height <= tallest + TEXT_TOLERANCE) return [];
    return [{ index: item.blocks[0] as number, height, tallest }];
  });
}
