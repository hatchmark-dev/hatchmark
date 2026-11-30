import type { Theme } from "../render/theme.js";
import {
  columnsWidth,
  type GroupMeasure,
  type HeightPreset,
  type LayoutItem,
  stripFits,
} from "./layout.js";
import { chartCardHeight, fixedHeightChart } from "./text-fit.js";

/** HM5080 warns when the KPIs of a row fill less than this share of its height at 1440 px. */
export const KPI_FILL_MIN = 1 / 3;

export interface KpiTile {
  sparkline: boolean;
  target: boolean;
}

export interface KpiShape {
  tiles: readonly KpiTile[];
  stacked: boolean;
}

const KPI_GAP = 4;
const SPARK_MARGIN = 8;
const TARGET_MARGIN = 8;

/** The height of one KPI cell: padding, label, figure, note, sparkline and target meter. */
export function kpiTileHeight(tile: KpiTile, preset: HeightPreset, theme: Theme): number {
  const size = theme.height[preset].desktop;
  const caption = theme.type.caption.lineHeight;
  const padding = theme.frame ? 0 : 2 * theme.density.kpiPadding;
  const spark = tile.sparkline ? KPI_GAP + SPARK_MARGIN + size.sparkline : 0;
  const target = tile.target
    ? KPI_GAP + TARGET_MARGIN + caption + KPI_GAP + theme.target.meterHeight + KPI_GAP + caption
    : 0;
  return padding + caption + KPI_GAP + size.kpiLineHeight + KPI_GAP + caption + spark + target;
}

/** The height of a KPI strip, or of a group that holds one: its frame, title and cells. */
export function kpiShapeHeight(
  shape: KpiShape,
  preset: HeightPreset,
  title: boolean,
  theme: Theme,
): number {
  const frame = theme.frame ? theme.frame.width + theme.frame.paddingTop : 2;
  const head = title
    ? theme.type.title.lineHeight + (theme.frame ? 14 : theme.density.cardPadding)
    : 0;
  const cells = shape.tiles.map((tile) => kpiTileHeight(tile, preset, theme));
  const between = theme.frame ? theme.frame.kpi.phoneRowGap : 0;
  const body = shape.stacked
    ? cells.reduce((sum, h) => sum + h, 0) + between * (cells.length - 1)
    : Math.max(...cells);
  return frame + head + body;
}

export type KpiOption = "stack" | "sparklines" | "row";

export interface KpiFill {
  /** The top-level layout item: a KPI strip, or a group that holds only KPIs. */
  item: LayoutItem;
  /** The KPI strip itself. */
  strip: LayoutItem;
  height: number;
  row: number;
  /** The valid changes that leave no warning by the same estimate; a row of their own always does. */
  options: KpiOption[];
}

interface RowBlock {
  type: string;
  orientation?: string | undefined;
  split?: unknown;
  sparkline?: boolean | undefined;
  target?: unknown;
}

/**
 * KPI strips, and groups that hold only KPIs, whose content fills less than KPI_FILL_MIN of the
 * height a fixed-height chart beside them gives their row. Like the renderer, only a strip inside a
 * group stacks when its KPIs do not fit side by side. A row is at least as tall as its
 * fixed-height charts, so cards whose height depends on the data are left out of the row height.
 */
export function kpiFills(
  top: readonly LayoutItem[],
  blocks: readonly (RowBlock | undefined)[],
  theme: Theme,
  measure: GroupMeasure,
  timed: (index: number) => boolean,
): KpiFill[] {
  return top.flatMap((item) => {
    const strip =
      item.kind === "strip"
        ? item
        : item.kind === "group" && item.children?.length === 1 && item.children[0]?.kind === "strip"
          ? item.children[0]
          : undefined;
    if (strip === undefined) return [];
    const charts = top.flatMap((mate) => {
      if (mate.row !== item.row || mate === item || mate.kind !== "chart") return [];
      const block = blocks[mate.blocks[0] as number];
      if (!fixedHeightChart(block, block?.split !== undefined)) return [];
      return [chartCardHeight(mate.height, theme)];
    });
    if (charts.length === 0) return [];
    const row = Math.max(...charts);
    const grouped = item.kind === "group";
    const width =
      columnsWidth(measure, item.span) - (grouped && item.card === true && !measure.ruled ? 2 : 0);
    const tiles = strip.blocks.map((i) => ({
      sparkline: blocks[i]?.sparkline === true,
      target: blocks[i]?.target !== undefined,
    }));
    const stacked = strip.direction === "column" || (grouped && !stripFits(strip, width, measure));
    const fill = (shape: KpiShape) => {
      const height = kpiShapeHeight(shape, strip.height, item.title !== undefined, theme);
      return { height, clears: height >= row * KPI_FILL_MIN };
    };
    const now = fill({ tiles, stacked });
    if (now.clears) return [];
    const options: KpiOption[] = [];
    if (!stacked && tiles.length > 1 && fill({ tiles, stacked: true }).clears) {
      options.push("stack");
    }
    const lacking = strip.blocks.filter((i) => blocks[i]?.sparkline !== true);
    const sparked = tiles.map((t) => ({ ...t, sparkline: true }));
    if (lacking.length > 0 && lacking.every(timed) && fill({ tiles: sparked, stacked }).clears) {
      options.push("sparklines");
    }
    options.push("row");
    return [{ item, strip, height: now.height, row, options }];
  });
}
