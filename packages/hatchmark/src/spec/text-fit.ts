import type { BlockData } from "../compiler/dashboard-data.js";
import { cardWidth, LAYOUTS } from "../render/page.js";
import { textCardHeight } from "../render/text.js";
import { DEFAULT_THEME } from "../render/theme.js";
import { type GroupLayout, type HeightPreset, layoutItems, nestBlocks } from "./layout.js";

/** The desktop layout text heights are compared at: 1280 px wide, the common laptop width. */
export const FIT_LAYOUT = LAYOUTS[1];

/** How much taller than the cards beside it a text card may be before HM5051 warns, in px. */
export const TEXT_TOLERANCE = 8;

export function chartCardHeight(preset: HeightPreset): number {
  const { cardPadding } = DEFAULT_THEME.density;
  return 2 + 2 * cardPadding + 38 + 14 + DEFAULT_THEME.height[preset].desktop.chart;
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
): number {
  const { cardPadding, tableRow } = DEFAULT_THEME.density;
  const cap = Math.round(DEFAULT_THEME.height[preset].desktop.tableRows * tableRow);
  const body = capped ? Math.min(rows * tableRow, cap) : rows * tableRow;
  return 2 + 2 * cardPadding + 38 + 11 + tableRow - 4 + body + (total ? tableRow : 0);
}

export function textFitHeight(
  markdown: string,
  style: "note" | "lede",
  span: number,
  title: string | undefined,
): number {
  const { cardPadding } = DEFAULT_THEME.density;
  const width = cardWidth(FIT_LAYOUT, span) - 2 * cardPadding - 2;
  return textCardHeight(markdown, style, width, title, cardPadding);
}

export interface TableFit {
  /** Index of the text block in the built blocks. */
  index: number;
  height: number;
  /** The tallest card beside it. */
  tallest: number;
}

/**
 * Text cards taller than every card in a row that holds a table, once the table's rows are known.
 * Rows with a card whose height this cannot know (KPIs, horizontal bars, pies, maps) are skipped.
 */
export function tableFits(
  blocks: readonly BlockData[],
  split: ReadonlySet<string>,
  groups: readonly GroupLayout[] = [],
): TableFit[] {
  const layout = layoutItems(nestBlocks(blocks, groups));
  const fixedChartAt = (b: BlockData | undefined) =>
    fixedHeightChart(b, b !== undefined && split.has(b.id));
  return layout.flatMap((item) => {
    const block = blocks[item.blocks[0] as number];
    if (item.kind !== "text" || block?.type !== "text") return [];
    const mates = layout.filter((i) => i.row === item.row && i !== item);
    const tables = mates.flatMap((i) => {
      const t = blocks[i.blocks[0] as number];
      if (t?.type !== "table") return [];
      return [
        tableCardHeight(
          t.rows.length,
          t.total !== undefined,
          t.height ?? "default",
          t.overflow !== "page",
        ),
      ];
    });
    if (tables.length === 0) return [];
    const charts = mates.filter((i) => i.kind === "chart");
    const known = mates.every(
      (i) =>
        i.kind === "text" ||
        blocks[i.blocks[0] as number]?.type === "table" ||
        (i.kind === "chart" && fixedChartAt(blocks[i.blocks[0] as number])),
    );
    if (!known) return [];
    const others = charts.map((i) => chartCardHeight(i.height));
    const height = textFitHeight(block.markdown, block.style, item.span, block.title);
    const tallest = Math.max(...tables, ...others);
    if (height <= tallest + TEXT_TOLERANCE) return [];
    return [{ index: item.blocks[0] as number, height, tallest }];
  });
}
