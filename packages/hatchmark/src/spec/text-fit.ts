import type { BlockData } from "../compiler/dashboard-data.js";
import { cardWidth, LAYOUTS } from "../render/page.js";
import { textContentHeight } from "../render/text.js";
import { DEFAULT_THEME, type Theme } from "../render/theme.js";
import { type GroupLayout, type HeightPreset, layoutItems, nestBlocks } from "./layout.js";

/** The desktop layout text heights are compared at: 1280 px wide, the common laptop width. */
export const FIT_LAYOUT = LAYOUTS[1];

/** How much taller than the cards beside it a text card may be before HM5051 warns, in px. */
export const TEXT_TOLERANCE = 8;

/** A card's border and padding above and below its content, in px. */
function cardFrame(theme: Theme): number {
  return theme.frame
    ? theme.frame.width + theme.frame.paddingTop
    : 2 + 2 * theme.density.cardPadding;
}

/** A card's title, subtitle and the space below them, in px. */
function cardHead(theme: Theme): number {
  return theme.type.title.lineHeight + 18;
}

/** A card's border and padding beside its content, in px. */
function cardSides(theme: Theme): number {
  return theme.frame ? 0 : 2 + 2 * theme.density.cardPadding;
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
): number {
  const width = cardWidth(FIT_LAYOUT, span, theme) - cardSides(theme);
  return cardFrame(theme) + textContentHeight(markdown, style, width, title, theme.type.title);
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
  theme: Theme = DEFAULT_THEME,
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
          theme,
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
    const others = charts.map((i) => chartCardHeight(i.height, theme));
    const height = textFitHeight(block.markdown, block.style, item.span, block.title, theme);
    const tallest = Math.max(...tables, ...others);
    if (height <= tallest + TEXT_TOLERANCE) return [];
    return [{ index: item.blocks[0] as number, height, tallest }];
  });
}
