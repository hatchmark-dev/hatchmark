import { scaleBand } from "d3-scale";
import {
  NOTE_ROW,
  noteBands,
  noteKey,
  noteMarks,
  type PlacedNote,
  placeNotes,
  planNotes,
} from "./annotations.js";
import { timeLabels } from "./axis.js";
import {
  BODY,
  CAPTION,
  type ChartSize,
  drawYAxis,
  emptyNote,
  fraction,
  GROUP_STYLE,
  groupHeading,
  isNumber,
  LABEL_LINE,
  metricOf,
  type RenderContext,
  SHARE,
  shareAxis,
  svgRoot,
  yAxis,
} from "./chart.js";
import type { BarData, Value } from "./compiler/dashboard-data.js";
import { formatBucket, formatKey, formatValue } from "./format.js";
import { thinTicks } from "./labels.js";
import {
  breakLines,
  textWidth,
  truncateDistinct,
  truncateEnd,
  wrapLines,
  wrapWhole,
} from "./measure.js";
import { hatchDefs, hollowPoint, partialBar, partialId } from "./partial.js";
import { r, svgLine, svgText } from "./svg.js";
import {
  type ChartTargets,
  chartTargets,
  paceMarker,
  targetDash,
  targetExtent,
  targetKey,
} from "./target.js";
import { type ColorKey, type Paint, type SeriesPaint, seriesPaints, type Theme } from "./theme.js";

const BAR_THICKNESS = 10;
const GROUPED_LANE = LABEL_LINE;
const GROUPED_GAP = 4;
const GROUPED_THICKNESS = GROUPED_LANE - GROUPED_GAP;
const GROUP_GAP = 12;
const laneOffset = (k: number, count: number) => (k - (count - 1) / 2) * GROUPED_LANE;
const VALUE_GAP = 6;
const KEY_GAP = 16;

export function barCategories(block: BarData, locale: string): string[] {
  const axis = block.axis;
  if (axis.kind === "whole") return ["Total"];
  return axis.kind === "category"
    ? axis.categories.map((c) => formatKey(c, locale))
    : axis.buckets.map((b) => formatBucket(b, axis.grain, locale));
}

function extents(block: BarData, stacked: boolean): [number, number][][] {
  const n = barCategories(block, "en-US").length;
  const positive = new Array<number>(n).fill(0);
  const negative = new Array<number>(n).fill(0);
  return block.series.map((s) =>
    drawnValues(block, s).map((v, i): [number, number] => {
      if (!isNumber(v)) return [0, 0];
      if (!stacked) return [0, v];
      const base = v >= 0 ? (positive[i] as number) : (negative[i] as number);
      if (v >= 0) positive[i] = base + v;
      else negative[i] = base + v;
      return [base, base + v];
    }),
  );
}

function drawnValues(block: BarData, s: BarData["series"][number]): Value[] {
  return block.percent && s.share ? s.share : s.values;
}

/** The numbers a bar chart writes beside its bars: each bar's value, or each stack's total. */
export function barMarks(block: BarData): number[] {
  const stacked = (block.series.length > 1 && block.stack) || block.percent === true;
  const grouped = block.series.length > 1 && !stacked;
  return (
    grouped ? block.series.flatMap((s) => s.values) : (labelValues(block, stacked) ?? [])
  ).filter(isNumber);
}

function labelValues(block: BarData, stacked: boolean): Value[] | undefined {
  if (block.totals && (stacked || block.percent)) return block.totals;
  if (block.series.length === 1) return block.series[0]?.values;
  if (!stacked) return undefined;
  const n = block.series[0]?.values.length ?? 0;
  return Array.from({ length: n }, (_, i) => {
    const vals = block.series.map((s) => s.values[i]).filter(isNumber);
    return vals.length === 0 ? null : vals.reduce((a, b) => a + b, 0);
  });
}

export interface KeyItem {
  label: string;
  fill: ColorKey;
  heading?: string;
}

function keyItems(block: BarData, theme: Theme): KeyItem[] {
  const paints = seriesPaints(theme, block.series, block.groups?.length);
  return block.series.map((s, k) => {
    const heading = groupHeading(block, k);
    return {
      label: s.label,
      fill: (paints[k] as SeriesPaint).fill,
      ...(heading === undefined ? {} : { heading }),
    };
  });
}

export function drawKey(
  paint: Paint,
  items: readonly KeyItem[],
  width: number,
  fewest = 2,
): { svg: string; height: number } {
  if (items.length < fewest) return { svg: "", height: 0 };
  const parts: string[] = [];
  let x = 0;
  let row = 0;
  const texts = truncateDistinct(
    items.map((i) => i.label),
    width - 14,
    { size: CAPTION },
  );
  items.forEach(({ label, fill, heading }, i) => {
    const text = texts[i] as string;
    const w = 14 + textWidth(text, { size: CAPTION });
    if (heading !== undefined) {
      const shown = truncateEnd(heading, Math.max(width / 2, width - w - 8), GROUP_STYLE);
      const headingWidth = textWidth(shown, GROUP_STYLE) + 8;
      if (x > 0 && x + headingWidth + w > width) {
        x = 0;
        row++;
      }
      parts.push(
        svgText(paint, x, row * LABEL_LINE + LABEL_LINE / 2, shown, {
          ...GROUP_STYLE,
          color: "text",
          ...(shown === heading ? {} : { title: heading }),
        }),
      );
      x += headingWidth;
    }
    if (x > 0 && x + w > width) {
      x = 0;
      row++;
    }
    const cy = row * LABEL_LINE + LABEL_LINE / 2;
    parts.push(
      `<rect x="${r(x)}" y="${r(cy - 4)}" width="8" height="8" rx="1"${paint.attrs(fill)}/>`,
      svgText(paint, x + 14, cy, text, {
        size: CAPTION,
        color: "textMuted",
        ...(text === label ? {} : { title: label }),
      }),
    );
    x += w + KEY_GAP;
  });
  return { svg: `<g class="hm-key">${parts.join("")}</g>`, height: (row + 1) * LABEL_LINE + 8 };
}

const SHARE_AXIS_BAND = 20;
const SHARE_QUARTERS_WIDTH = 240;

const KEY_ROW = LABEL_LINE + 8;

const NAME_STYLE = { size: BODY };
const NAME_LINES = 2;
const NAME_LINE = 17;

function rowNames(names: string[], width: number, style: { size: number } = NAME_STYLE) {
  const column = Math.min(width * 0.4, Math.max(0, ...names.map((t) => textWidth(t, style))));
  return { column, wrapped: names.map((t) => wrapLines(t, column, style, NAME_LINES)) };
}

const nameStyle = (ctx: RenderContext) => (ctx.panel ? { size: CAPTION } : NAME_STYLE);
const nameLine = (ctx: RenderContext) => (ctx.panel ? LABEL_LINE : NAME_LINE);

export interface BarRows {
  barRow: number;
  barRowMax: number;
}

export function barRowHeight(
  block: BarData,
  ctx: RenderContext,
  chartHeight: number,
  rows: BarRows,
): number {
  const n = Math.max(1, barCategories(block, ctx.data.locale).length);
  const count = block.series.length;
  if (count > 1 && !block.stack) {
    const span = block.percent
      ? (count + 1) * BAR_THICKNESS
      : count * GROUPED_LANE - GROUPED_GAP + GROUP_GAP;
    return Math.max(rows.barRow, span);
  }
  return Math.max(rows.barRow, Math.min(rows.barRowMax, Math.floor(chartHeight / n)));
}

function seriesKey(paint: Paint, block: BarData, ctx: RenderContext, width: number) {
  const title = ctx.panel?.title;
  if (title === undefined) return drawKey(paint, keyItems(block, ctx.theme), width);
  const shown = truncateEnd(title, width, GROUP_STYLE);
  const text = svgText(paint, 0, LABEL_LINE / 2, shown, {
    ...GROUP_STYLE,
    color: "text",
    ...(shown === title ? {} : { title }),
  });
  return { svg: `<g class="hm-key">${text}</g>`, height: KEY_ROW };
}

function goalKey(block: BarData, ctx: RenderContext, width: number, empty: boolean) {
  const goals = chartTargets(block, ctx);
  const key = goals && !empty ? targetKey(ctx, goals, width, "tick") : { svg: "", height: 0 };
  return { goals, key };
}

const hasValues = (block: BarData) => block.series.some((s) => s.values.some(isNumber));

function goalReach(goals: ChartTargets | undefined, i: number, k?: number): number[] {
  return (goals?.tracks ?? [])
    .filter((t) => t.drawn && (k === undefined || t.series === k))
    .flatMap((t) => [t.values[i] ?? null, t.pace?.[i] ?? null])
    .filter(isNumber);
}

function barScale(block: BarData, ctx: RenderContext, width: number) {
  const stacked = (block.series.length > 1 && block.stack) || block.percent === true;
  const ext = extents(block, stacked);
  const empty = !hasValues(block);
  const blank = empty && ctx.panel === undefined;
  const { goals, key: goalRow } = goalKey(block, ctx, width, empty);
  const ends = [
    ...ext.flat().flat(),
    ...(empty ? [] : targetExtent(goals)),
    ...(ctx.panel?.extent ?? []),
  ];
  const keyHeight = goalRow.height + seriesKey(cssLessPaint, block, ctx, width).height;
  return { stacked, ext, empty, blank, goals, goalRow, ends, keyHeight };
}

const COLUMN_BAND = 24;
const COLUMN_LINE = 15;
const CATEGORY_STYLE = { size: CAPTION };

function columnBand(block: BarData, ctx: RenderContext, width: number, height: number) {
  const { blank, ends, keyHeight } = barScale(block, ctx, width);
  const locale = ctx.data.locale;
  const plotHeight = height - keyHeight - 8 - COLUMN_BAND;
  const metric = metricOf(ctx, block.series[0]?.metric ?? "");
  const axis = block.percent
    ? shareAxis(ends, plotHeight, locale)
    : yAxis(ends, plotHeight, metric, locale);
  return scaleBand<number>()
    .domain(barCategories(block, locale).map((_, i) => i))
    .range([blank ? 0 : axis.labelWidth + 8, width])
    .paddingInner(0.25)
    .paddingOuter(0.125);
}

function labelledRows(
  block: BarData,
  ctx: RenderContext,
  width: number,
  phoneChart: number | undefined,
): boolean {
  if (phoneChart === undefined || ctx.panel || block.axis.kind !== "category") return false;
  const names = barCategories(block, ctx.data.locale);
  if (block.orientation === "horizontal") {
    return rowNames(names, width, nameStyle(ctx)).wrapped.some((w) => w.cut);
  }
  const height = phoneChart + Math.max(0, barScale(block, ctx, width).keyHeight - KEY_ROW);
  const step = columnBand(block, ctx, width, height).step();
  return names.some((t) => breakLines(t, step - 4, CATEGORY_STYLE, 2) === undefined);
}

const ROW_LINE = 16;
const ROW_NAME_GAP = 4;
const ROW_BAR = GROUPED_THICKNESS;
const ROW_GAP = 10;
const EMPTY_BAND = 24;

function valueLines(label: string, width: number, room: number): string[] {
  const whole = wrapWhole(label, width, CATEGORY_STYLE);
  if (textWidth(whole.at(-1) ?? "", CATEGORY_STYLE) <= room) return whole;
  const pieces = label.split(/(?<=[ -])/);
  let best: string[] | undefined;
  for (let i = 1; i < pieces.length; i++) {
    const tail = pieces.slice(i).join("").trimEnd();
    if (textWidth(tail, CATEGORY_STYLE) > room) continue;
    const lines = [
      ...wrapWhole(pieces.slice(0, i).join("").trimEnd(), width, CATEGORY_STYLE),
      tail,
    ];
    if (best === undefined || lines.length <= best.length) best = lines;
  }
  return best ?? [...whole.slice(0, -1), ...wrapWhole(whole.at(-1) ?? "", room, CATEGORY_STYLE)];
}

function rowsLayout(block: BarData, ctx: RenderContext, width: number) {
  const locale = ctx.data.locale;
  const names = barCategories(block, locale);
  const only = block.series.length === 1 && !block.percent ? block.series[0] : undefined;
  const metric = metricOf(ctx, only?.metric ?? "");
  const values = only?.values.map((v) =>
    isNumber(v) ? formatValue(v, metric, locale, "headline") : "",
  );
  const wrapped = names.map((t, i) => {
    const value = values?.[i] ?? "";
    const room = width - (value ? textWidth(value, CATEGORY_STYLE) + 12 : 0);
    return valueLines(t, width, room);
  });
  const nameLines = Math.max(1, ...wrapped.map((lines) => lines.length));
  const grouped = block.series.length > 1 && !block.stack && !block.percent;
  const bars = grouped ? block.series.length * GROUPED_LANE - GROUPED_GAP : ROW_BAR;
  const barTop = nameLines * ROW_LINE + ROW_NAME_GAP;
  return {
    names,
    values,
    wrapped,
    nameLines,
    grouped,
    bars,
    barTop,
    rowH: barTop + bars + ROW_GAP,
  };
}

export function barHeight(
  block: BarData,
  ctx: RenderContext,
  width: number,
  chartHeight: number,
  rows: BarRows,
  phone = false,
): number {
  if (block.axis.kind === "whole") return wholeLayout(block, ctx, width).height;
  const key = barScale(block, ctx, width).keyHeight;
  const names = barCategories(block, ctx.data.locale);
  if (labelledRows(block, ctx, width, phone ? chartHeight : undefined)) {
    const empty = hasValues(block) ? 0 : EMPTY_BAND;
    return key + empty + Math.max(1, names.length) * rowsLayout(block, ctx, width).rowH;
  }
  if (block.orientation === "vertical") return chartHeight + Math.max(0, key - KEY_ROW);
  const wraps = rowNames(names, width, nameStyle(ctx)).wrapped.some((w) => w.lines.length > 1);
  const row = barRowHeight(block, ctx, chartHeight, rows);
  return (
    key +
    Math.max(1, names.length) * (wraps ? Math.max(row, NAME_LINES * nameLine(ctx) + 6) : row) +
    (block.percent ? SHARE_AXIS_BAND : 0)
  );
}

const cssLessPaint: Paint = { attrs: () => "" };

export function renderBar(
  block: BarData,
  ctx: RenderContext,
  size: ChartSize,
  standalone?: { font: string; background: string },
): string {
  if (block.axis.kind === "whole") return renderWhole(block, ctx, size, standalone);
  const { paint, data } = ctx;
  const locale = data.locale;
  const names = barCategories(block, locale);
  const n = names.length;
  const series = block.series;
  const multi = series.length > 1;
  const { stacked, ext, empty, blank, goals, goalRow, ends } = barScale(block, ctx, size.width);
  const metric = metricOf(ctx, series[0]?.metric ?? "");
  const valueAxis = (height: number) =>
    block.percent ? shareAxis(ends, height, locale) : yAxis(ends, height, metric, locale);
  const goalPad = Math.max(
    ctx.theme.target.tick.width / 2 + ctx.theme.target.tick.haloWidth,
    ctx.theme.target.pace.size / 2,
  );
  const clear = (end: number, reach: number[], neg: boolean) => {
    const far = neg ? Math.min(end, ...reach) : Math.max(end, ...reach);
    return { far, pad: far === end ? 0 : goalPad };
  };
  const totals = labelValues(block, stacked);
  const totalText = totals?.map((v) =>
    isNumber(v) ? formatValue(v, metric, locale, "compact") : "",
  );
  const paints = seriesPaints(ctx.theme, series, block.groups?.length);
  const strokeOf = (k: number) => (paints[k] as SeriesPaint).stroke;
  const fillOf = (k: number) => (paints[k] as SeriesPaint).fill;
  const ownKey = seriesKey(paint, block, ctx, size.width);
  const key = {
    height: goalRow.height + ownKey.height,
    svg:
      goalRow.svg +
      (goalRow.height > 0 && ownKey.svg
        ? `<g transform="translate(0,${goalRow.height})">${ownKey.svg}</g>`
        : ownKey.svg),
  };
  const parts: string[] = [key.svg];
  const label = block.title ?? series.map((s) => s.label).join(", ");
  const partial = series.map((s) =>
    ctx.data.metrics[s.metric]?.nature === "point"
      ? new Set<number>()
      : new Set((s.partial ?? []).map((p) => p.index)),
  );
  const markers = series.map((s) =>
    ctx.data.metrics[s.metric]?.nature === "point"
      ? new Set((s.partial ?? []).map((p) => p.index))
      : new Set<number>(),
  );
  const marks: string[] = [];
  const hatch = partialId(block, size.width);
  const anyPartial = !empty && partial.some((p) => p.size > 0);
  const defs = (x: number, y: number) =>
    anyPartial
      ? hatchDefs(
          paint,
          hatch,
          series.map((_, k) => fillOf(k)),
          ctx.theme.partial.spacing,
          x,
          y,
        )
      : "";

  if (labelledRows(block, ctx, size.width, size.phoneChart)) {
    const top = key.height + (empty ? EMPTY_BAND : 0);
    const rows = rowsLayout(block, ctx, size.width);
    const inset = goals && !empty ? goalPad : 0;
    const [lo, hi] = [Math.min(0, ...ends), Math.max(0, ...ends)];
    const valueTexts = rows.grouped
      ? series.map((s) =>
          s.values.map((v) => (isNumber(v) ? formatValue(v, metric, locale, "compact") : "")),
        )
      : [];
    const valueStyle = { size: CAPTION, weight: 500 } as const;
    const labelRoom =
      Math.max(0, ...valueTexts.flat().map((t) => textWidth(t, valueStyle))) + VALUE_GAP + inset;
    const showValues = rows.grouped && size.width - labelRoom * (lo < 0 ? 2 : 1) >= size.width / 2;
    const left = showValues && lo < 0 ? labelRoom : inset;
    const right = size.width - (showValues ? labelRoom : inset);
    const scale = (v: number) => (hi === lo ? left : left + fraction(v, lo, hi) * (right - left));
    const barY = (i: number, k?: number) =>
      top + i * rows.rowH + rows.barTop + (rows.grouped && k !== undefined ? k * GROUPED_LANE : 0);
    parts.push(defs(0, top));
    names.forEach((name, i) => {
      const y0 = top + i * rows.rowH;
      const lines = rows.wrapped[i] as string[];
      lines.forEach((line, j) => {
        parts.push(
          svgText(
            paint,
            0,
            y0 + ROW_LINE / 2 + (rows.nameLines - lines.length + j) * ROW_LINE,
            line,
            { ...CATEGORY_STYLE, color: "textMuted" },
          ),
        );
      });
      const value = rows.values?.[i];
      if (value) {
        parts.push(
          svgText(paint, size.width, y0 + rows.barTop - ROW_NAME_GAP - ROW_LINE / 2, value, {
            ...CATEGORY_STYLE,
            anchor: "end",
            color: partial.some((p) => p.has(i)) ? "textMuted" : "text",
            lang: locale,
          }),
        );
      }
      series.forEach((_, k) => {
        const [a, b] = (ext[k] as [number, number][])[i] as [number, number];
        if (a === b) return;
        const y = barY(i, k);
        const x0 = Math.min(scale(a), scale(b));
        const w = Math.max(1, Math.abs(scale(b) - scale(a)));
        parts.push(
          partial[k]?.has(i)
            ? partialBar(ctx, hatch, fillOf(k), x0, y, w, ROW_BAR, w)
            : `<rect x="${r(x0)}" y="${r(y)}" width="${r(w)}" height="${ROW_BAR}" rx="${ctx.theme.radius.bar}"${paint.attrs(fillOf(k))}/>`,
        );
        if (markers[k]?.has(i))
          marks.push(hollowPoint(ctx, strokeOf(k), scale(b), y + ROW_BAR / 2));
        if (showValues) {
          const neg = b < 0;
          const { far, pad } = clear(b, goalReach(goals, i, k), neg);
          const gap = VALUE_GAP + pad;
          parts.push(
            svgText(
              paint,
              scale(far) + (neg ? -gap : gap),
              y + ROW_BAR / 2,
              (valueTexts[k] as string[])[i] as string,
              { ...valueStyle, anchor: neg ? "end" : "start", color: "textMuted", lang: locale },
            ),
          );
        }
      });
      if (lo < 0) {
        const y = barY(i);
        parts.push(svgLine(paint, scale(0), y - 2, scale(0), y + rows.bars + 2, "baseline"));
      }
    });
    parts.push(...marks);
    if (!empty && goals) {
      parts.push(
        ...goalMarks(ctx, goals, n, rows.grouped, series.length, {
          position: scale,
          across: (i, k) => {
            const y = barY(i, k);
            return [y, y + (k === undefined ? rows.bars : ROW_BAR)];
          },
          spans: names.map((_, i): [number, number] => [barY(i) - 2, barY(i) + rows.bars + 2]),
          horizontal: true,
        }),
      );
    }
    if (empty)
      parts.push(
        emptyNote(paint, series, ctx, size.width / 2, key.height + EMPTY_BAND / 2, block.withheld),
      );
    return svgRoot(
      size,
      label,
      {
        kind: "bar",
        o: "h",
        band: `${r(top)},${r(top + n * rows.rowH)},${n}`,
        plot: `0,${r(top)},${r(size.width)},${r(top + n * rows.rowH)}`,
      },
      parts.join(""),
      standalone,
    );
  }

  if (block.orientation === "horizontal") {
    const top = key.height;
    const band = block.percent ? SHARE_AXIS_BAND : 0;
    const rowH = (size.height - top - band) / Math.max(1, n);
    const fitted = rowNames(names, size.width, nameStyle(ctx));
    const nameBand = fitted.column + 12;
    const wrapped = fitted.wrapped;
    const grouped = multi && !stacked;
    const valueStyle = {
      size: grouped || ctx.panel ? CAPTION : BODY,
      weight: ctx.panel ? 400 : 500,
    } as const;
    const valueTexts = grouped
      ? series.map((s) =>
          s.values.map((v) => (isNumber(v) ? formatValue(v, metric, locale, "compact") : "")),
        )
      : [totalText ?? []];
    const hasNegative = ends.some((v) => v < 0);
    const panelTexts = [...(ctx.panel?.extent ?? []), ...(ctx.panel?.marks ?? [])].map((v) =>
      block.percent ? "" : formatValue(v, metric, locale, "compact"),
    );
    const textWidthMax = Math.max(
      0,
      ...[...valueTexts.flat(), ...panelTexts].map((t) => textWidth(t, valueStyle)),
    );
    const plotRoom = size.width - nameBand;
    const labelRoom = (textWidthMax + VALUE_GAP) * (hasNegative ? 2 : 1);
    const showValues = plotRoom - labelRoom >= plotRoom / 2;
    const valueWidth = showValues ? textWidthMax : 0;
    const barLeft = nameBand + (hasNegative && showValues ? valueWidth + VALUE_GAP : 0);
    const barRight = size.width - (showValues ? valueWidth + VALUE_GAP : 0);
    const shares =
      block.percent && !blank
        ? shareAxis(ends, barRight - barLeft, locale, SHARE_QUARTERS_WIDTH)
        : undefined;
    const [lo, hi] = shares?.domain ?? [Math.min(0, ...ends), Math.max(0, ...ends)];
    const scale = (v: number) =>
      hi === lo ? barLeft : barLeft + fraction(v, lo, hi) * (barRight - barLeft);
    const zero = scale(0);
    parts.push(defs(barLeft, top));
    shares?.ticks.forEach((t, k) => {
      const x = scale(t);
      parts.push(
        svgLine(paint, x, top, x, top + n * rowH, t === 0 ? "baseline" : "grid"),
        svgText(paint, x, top + n * rowH + band / 2 + 2, shares.labels[k] as string, {
          size: CAPTION,
          anchor: k === 0 ? "start" : k === shares.ticks.length - 1 ? "end" : "middle",
          color: "textSubtle",
          lang: shares.locale,
        }),
      );
    });
    names.forEach((name, i) => {
      const cy = top + i * rowH + rowH / 2;
      const { lines, cut } = wrapped[i] as { lines: string[]; cut: boolean };
      lines.forEach((line, j) => {
        parts.push(
          svgText(paint, 0, cy + (j - (lines.length - 1) / 2) * nameLine(ctx), line, {
            ...nameStyle(ctx),
            color: "textMuted",
            ...(cut ? { title: name } : {}),
          }),
        );
      });
      series.forEach((_, k) => {
        const [a, b] = (ext[k] as [number, number][])[i] as [number, number];
        if (a === b) return;
        const thick = grouped ? GROUPED_THICKNESS : BAR_THICKNESS;
        const offset = grouped ? laneOffset(k, series.length) : 0;
        const x0 = Math.min(scale(a), scale(b));
        const w = Math.max(1, Math.abs(scale(b) - scale(a)));
        parts.push(
          partial[k]?.has(i)
            ? partialBar(ctx, hatch, fillOf(k), x0, cy + offset - thick / 2, w, thick, w)
            : `<rect x="${r(x0)}" y="${r(cy + offset - thick / 2)}" width="${r(w)}" height="${thick}" rx="${ctx.theme.radius.bar}"${paint.attrs(fillOf(k))}/>`,
        );
        if (markers[k]?.has(i)) marks.push(hollowPoint(ctx, strokeOf(k), scale(b), cy + offset));
        if (grouped && showValues) {
          const text = (valueTexts[k] as string[])[i] as string;
          const neg = b < 0;
          const { far, pad } = clear(
            b,
            goalReach(goals, i, series.length > 1 ? k : undefined),
            neg,
          );
          const gap = VALUE_GAP + pad;
          parts.push(
            svgText(paint, scale(far) + (neg ? -gap : gap), cy + offset, text, {
              ...valueStyle,
              anchor: neg ? "end" : "start",
              color: "textMuted",
              lang: locale,
            }),
          );
        }
      });
      if (!grouped && showValues) {
        const total = totals?.[i];
        if (isNumber(total)) {
          const end = stacked
            ? Math.max(...ext.map((e) => (e[i] as [number, number])[1]), 0)
            : total;
          const neg = !stacked && total < 0;
          const { far, pad } = clear(neg ? total : end, goalReach(goals, i), neg);
          const gap = VALUE_GAP + pad;
          parts.push(
            svgText(
              paint,
              scale(far) + (neg ? -gap : gap),
              cy,
              (totalText as string[])[i] as string,
              {
                ...valueStyle,
                anchor: neg ? "end" : "start",
                color: ctx.panel || partial.some((p) => p.has(i)) ? "textMuted" : "text",
                lang: locale,
              },
            ),
          );
        }
      }
    });
    if (hasNegative) {
      parts.push(svgLine(paint, zero, top, zero, top + n * rowH, "baseline"));
    }
    parts.push(...marks);
    if (!empty && goals) {
      parts.push(
        ...goalMarks(ctx, goals, n, grouped, series.length, {
          position: scale,
          across: (i, k) => {
            const thick = grouped ? GROUPED_THICKNESS : BAR_THICKNESS;
            const cy = top + i * rowH + rowH / 2;
            const offset = k === undefined || !grouped ? 0 : laneOffset(k, series.length);
            return [cy + offset - thick / 2, cy + offset + thick / 2];
          },
          spans: [[top, top + n * rowH]],
          horizontal: true,
        }),
      );
    }
    if (empty)
      parts.push(
        emptyNote(paint, series, ctx, size.width / 2, top + (n * rowH) / 2, block.withheld),
      );
    return svgRoot(
      size,
      label,
      {
        kind: "bar",
        o: "h",
        band: `${r(top)},${r(top + n * rowH)},${n}`,
        plot: `0,${r(top)},${r(size.width)},${r(top + n * rowH)}`,
      },
      parts.join(""),
      standalone,
    );
  }

  const valueLabels = ctx.panel?.labels.value !== false;
  const valueStyle = { size: CAPTION } as const;
  const provisionalTop = key.height + 8;
  const band = columnBand(block, ctx, size.width, size.height);
  const [plotLeft, plotRight] = band.range() as [number, number];
  const bw = band.bandwidth();
  const step = band.step();
  const broken =
    size.phoneChart !== undefined && !ctx.panel && block.axis.kind === "category"
      ? names.map((t) => breakLines(t, step - 4, CATEGORY_STYLE, 2) ?? [t])
      : undefined;
  const bottomBand = COLUMN_BAND + (broken?.some((lines) => lines.length > 1) ? COLUMN_LINE : 0);
  const showValues =
    !empty &&
    ctx.panel === undefined &&
    totalText !== undefined &&
    n <= 24 &&
    totalText.every((t) => textWidth(t, valueStyle) <= step - 2);
  const gap = (step - bw) / 2;
  const slot = (i: number): [number, number] => [
    (band(i) as number) - gap,
    (band(i) as number) + bw + gap,
  ];
  const middle = (i: number) => (band(i) as number) + bw / 2;
  const notes = placeNotes(block.axis, block.annotations);
  const noteAnchor = (p: PlacedNote) => (p.span ? slot(p.first)[0] : middle(p.first));
  const plan = planNotes(notes, noteAnchor, plotLeft, plotRight);
  const footnotes = noteKey(ctx, notes, plan.numbered && ctx.panel === undefined, size.width);
  const top = provisionalTop + (showValues ? LABEL_LINE : 0) + plan.rows * NOTE_ROW;
  const plotBottom = size.height - bottomBand;
  const axis = valueAxis(plotBottom - top);
  const [d0, d1] = axis.domain;
  const y = (v: number) => plotBottom - fraction(v, d0, d1) * (plotBottom - top);
  parts.push(defs(plotLeft, top));
  parts.push(
    noteBands(ctx, notes, slot, top, plotBottom),
    blank
      ? svgLine(paint, plotLeft, plotBottom, plotRight, plotBottom, "baseline")
      : drawYAxis(paint, axis, y, plotLeft, plotRight, valueLabels),
    noteMarks(
      ctx,
      notes,
      noteAnchor,
      {
        top,
        bottom: (p) => {
          const tops = ext.flatMap((e) => {
            const [a, b] = e[p.first] ?? [0, 0];
            return a === b ? [] : [Math.min(y(a), y(b))];
          });
          if (tops.length === 0) return plotBottom;
          const total = totals?.[p.first];
          const labelled = showValues && isNumber(total) && total >= 0;
          return Math.min(...tops) - (labelled ? LABEL_LINE + 6 : 3);
        },
        left: plotLeft,
        right: plotRight,
        plan,
      },
      ctx.panel === undefined || ctx.panel.notes === true,
    ),
  );
  const inner = scaleBand<number>()
    .domain(series.map((_, k) => k))
    .range([0, bw])
    .paddingInner(multi && !stacked ? 0.1 : 0);
  names.forEach((_, i) => {
    const x0 = band(i) as number;
    series.forEach((_, k) => {
      const [a, b] = (ext[k] as [number, number][])[i] as [number, number];
      if (a === b) return;
      const x = stacked || !multi ? x0 : x0 + (inner(k) as number);
      const w = stacked || !multi ? bw : inner.bandwidth();
      const top1 = Math.min(y(a), y(b));
      const h = Math.max(1, Math.abs(y(b) - y(a)));
      parts.push(
        partial[k]?.has(i)
          ? partialBar(ctx, hatch, fillOf(k), x, top1, w, h, h)
          : `<rect x="${r(x)}" y="${r(top1)}" width="${r(w)}" height="${r(h)}" rx="${ctx.theme.radius.bar}"${paint.attrs(fillOf(k))}/>`,
      );
      if (markers[k]?.has(i)) marks.push(hollowPoint(ctx, strokeOf(k), x + w / 2, y(b)));
    });
    if (showValues) {
      const total = totals?.[i];
      if (isNumber(total)) {
        const end = stacked
          ? total >= 0
            ? Math.max(...ext.map((e) => (e[i] as [number, number])[1]), 0)
            : Math.min(...ext.map((e) => (e[i] as [number, number])[1]), 0)
          : total;
        const { far, pad } = clear(end, goalReach(goals, i), total < 0);
        const ly =
          total >= 0 ? y(far) - 4 - pad - LABEL_LINE / 2 : y(far) + 4 + pad + LABEL_LINE / 2;
        parts.push(
          svgText(paint, x0 + bw / 2, ly, (totalText as string[])[i] as string, {
            ...valueStyle,
            anchor: "middle",
            color: "textMuted",
            lang: locale,
          }),
        );
      }
    }
  });

  parts.push(...marks);
  if (!empty && goals) {
    const groupedBars = multi && !stacked;
    parts.push(
      ...goalMarks(ctx, goals, n, groupedBars, series.length, {
        position: y,
        across: (i, k) => {
          const x0 = band(i) as number;
          if (k === undefined || !groupedBars) return [x0, x0 + bw];
          const x = x0 + (inner(k) as number);
          return [x, x + inner.bandwidth()];
        },
        spans: [[plotLeft, plotRight]],
        horizontal: false,
      }),
    );
  }
  const centre = (i: number) => (band(i) as number) + bw / 2;
  if (block.axis.kind === "time") {
    parts.push(
      ...timeLabels(block.axis, centre, locale, 0, size.width).map((l) =>
        svgText(paint, l.x, plotBottom + 16, l.text, {
          size: CAPTION,
          anchor: "middle",
          color: "textSubtle",
          lang: locale,
        }),
      ),
    );
  } else if (broken) {
    broken.forEach((lines, i) => {
      lines.forEach((line, j) => {
        parts.push(
          svgText(paint, centre(i), plotBottom + 16 + j * COLUMN_LINE, line, {
            ...CATEGORY_STYLE,
            anchor: "middle",
            color: "textSubtle",
          }),
        );
      });
    });
  } else {
    const tick = { size: CAPTION };
    const fitted = names.map((t) => truncateEnd(t, step - 4, tick));
    const readable = fitted.every((t, i) => t === names[i] || Array.from(t).length >= 4);
    const placed = readable
      ? fitted.map((t, i) => ({ index: i, centre: centre(i), text: t }))
      : thinTicks(
          names.map((t, i) => ({
            pos: centre(i),
            width: textWidth(truncateEnd(t, 120, tick), tick),
            phase: i,
          })),
          [1, 2, 3, 4, 5, 10, 20],
          8,
          0,
          size.width,
        ).map((p) => ({ ...p, text: truncateEnd(names[p.index] as string, 120, tick) }));
    parts.push(
      ...placed.map((p) =>
        svgText(paint, p.centre, plotBottom + 16, p.text, {
          ...tick,
          anchor: "middle",
          color: "textSubtle",
          ...(p.text === names[p.index] ? {} : { title: names[p.index] as string }),
        }),
      ),
    );
  }
  if (empty)
    parts.push(
      emptyNote(
        paint,
        series,
        ctx,
        (plotLeft + plotRight) / 2,
        (top + plotBottom) / 2,
        block.withheld,
      ),
    );
  parts.push(footnotes.svg(size.height));
  return svgRoot(
    { width: size.width, height: size.height + footnotes.height },
    label,
    {
      kind: "bar",
      o: "v",
      band: `${r((band(0) ?? plotLeft) - (step - bw) / 2)},${r((band(0) ?? plotLeft) - (step - bw) / 2 + n * step)},${n}`,
      plot: `${r(plotLeft)},${r(top)},${r(plotRight)},${r(plotBottom)}`,
      ...(plan.numbered ? { notes: "n" } : {}),
    },
    parts.join(""),
    standalone,
  );
}

const WHOLE_THICKNESS = 20;
const WHOLE_GAP = 2;
const WHOLE_KEY_TOP = 16;
const WHOLE_ROW = 24;
const WHOLE_SHARE_WIDTH = 48;
const WHOLE_NAME_LINES = 4;
const WHOLE_VALUE_STYLE = { size: BODY, weight: 500 } as const;

function wholeLayout(block: BarData, ctx: RenderContext, width: number) {
  const metric = metricOf(ctx, block.series[0]?.metric ?? "");
  const locale = ctx.data.locale;
  const values = block.series.map((s) =>
    formatValue(s.values[0] ?? null, metric, locale, "compact"),
  );
  const total = block.totals?.[0];
  const totalText = isNumber(total ?? null)
    ? formatValue(total ?? null, metric, locale, "compact")
    : undefined;
  const valueWidth = Math.max(
    0,
    ...[...values, totalText ?? ""].map((t) => textWidth(t, WHOLE_VALUE_STYLE)),
  );
  const nameWidth = Math.max(40, width - 14 - VALUE_GAP * 2 - valueWidth - WHOLE_SHARE_WIDTH);
  let y = WHOLE_THICKNESS + WHOLE_KEY_TOP;
  const rows = block.series.map((s) => {
    const { lines, cut } = wrapLines(s.label, nameWidth, NAME_STYLE, WHOLE_NAME_LINES);
    const height = Math.max(WHOLE_ROW, lines.length * NAME_LINE + 7);
    const row = { lines, cut, y, height };
    y += height;
    return row;
  });
  const totalRow =
    totalText === undefined || rows.length === 0 ? undefined : { y, height: WHOLE_ROW };
  if (totalRow || rows.length === 0) y += WHOLE_ROW;
  return { metric, values, totalText, rows, totalRow, height: y };
}

function renderWhole(
  block: BarData,
  ctx: RenderContext,
  size: ChartSize,
  standalone?: { font: string; background: string },
): string {
  const { paint } = ctx;
  const locale = ctx.data.locale;
  const series = block.series;
  const layout = wholeLayout(block, ctx, size.width);
  const paints = seriesPaints(ctx.theme, series, block.groups?.length);
  const fillOf = (k: number): ColorKey =>
    block.otherParts !== undefined && k === series.length - 1
      ? "context"
      : (paints[k] as SeriesPaint).fill;
  const parts: string[] = [];
  const empty = !hasValues(block);
  const ext = extents(block, true).map((e) => e[0] as [number, number]);
  const lo = Math.min(0, ...ext.flat());
  const hi = Math.max(0, ...ext.flat());
  const scale = (v: number) => (hi === lo ? 0 : fraction(v, lo, hi) * size.width);
  if (empty) {
    parts.push(
      `<rect x="0" y="0" width="${r(size.width)}" height="${WHOLE_THICKNESS}" rx="${ctx.theme.radius.bar}"${paint.attrs("grid")}/>`,
      emptyNote(
        paint,
        series,
        ctx,
        size.width / 2,
        WHOLE_THICKNESS + WHOLE_KEY_TOP + WHOLE_ROW / 2,
        block.withheld,
      ),
    );
  }
  ext.forEach(([a, b], k) => {
    if (a === b) return;
    const x0 = Math.min(scale(a), scale(b)) + (k > 0 ? WHOLE_GAP / 2 : 0);
    const x1 = Math.max(scale(a), scale(b)) - (k < series.length - 1 ? WHOLE_GAP / 2 : 0);
    parts.push(
      `<rect x="${r(x0)}" y="0" width="${r(Math.max(1, x1 - x0))}" height="${WHOLE_THICKNESS}" rx="${ctx.theme.radius.bar}"${paint.attrs(fillOf(k))}/>`,
    );
  });
  const shareRight = size.width;
  const valueRight = size.width - WHOLE_SHARE_WIDTH - VALUE_GAP;
  series.forEach((s, k) => {
    const row = layout.rows[k];
    if (!row) return;
    const cy = row.y + row.height / 2;
    parts.push(
      `<rect x="0" y="${r(cy - 4)}" width="8" height="8" rx="1"${paint.attrs(fillOf(k))}/>`,
    );
    row.lines.forEach((line, j) => {
      parts.push(
        svgText(paint, 14, cy + (j - (row.lines.length - 1) / 2) * NAME_LINE, line, {
          ...NAME_STYLE,
          color: "textMuted",
          ...(row.cut ? { title: s.label } : {}),
        }),
      );
    });
    parts.push(
      svgText(paint, valueRight, cy, layout.values[k] as string, {
        ...WHOLE_VALUE_STYLE,
        anchor: "end",
        color: "text",
        lang: locale,
      }),
    );
    const share = s.share?.[0];
    if (isNumber(share ?? null)) {
      parts.push(
        svgText(paint, shareRight, cy, formatValue(share ?? null, SHARE, locale, "full"), {
          size: CAPTION,
          anchor: "end",
          color: "textMuted",
          lang: locale,
        }),
      );
    }
  });
  const total = layout.totalRow;
  if (total && layout.totalText !== undefined) {
    const cy = total.y + total.height / 2;
    parts.push(
      svgText(paint, 14, cy, "Total", { ...NAME_STYLE, color: "text" }),
      svgText(paint, valueRight, cy, layout.totalText, {
        ...WHOLE_VALUE_STYLE,
        anchor: "end",
        color: "text",
        lang: locale,
      }),
    );
  }
  return svgRoot(
    { width: size.width, height: layout.height },
    block.title ??
      `${layout.metric.label} by ${(block.axis as { column: string }).column.replaceAll("_", " ")}`,
    {
      kind: "bar",
      o: "h",
      band: `0,${WHOLE_THICKNESS},1`,
      plot: `0,0,${r(size.width)},${WHOLE_THICKNESS}`,
    },
    parts.join(""),
    standalone,
  );
}

function goalMarks(
  ctx: RenderContext,
  goals: ChartTargets,
  n: number,
  grouped: boolean,
  seriesCount: number,
  geometry: {
    position: (v: number) => number;
    across: (i: number, k: number | undefined) => [number, number];
    spans: readonly [number, number][];
    horizontal: boolean;
  },
): string[] {
  const { paint, theme } = ctx;
  const tick = theme.target.tick;
  const { position, across, spans, horizontal } = geometry;
  const end = (spans.at(-1) as [number, number])[1];
  const line = (a: number, b: number, at: number, stroke: string) =>
    horizontal
      ? `<line x1="${r(at)}" y1="${r(a)}" x2="${r(at)}" y2="${r(b)}"${stroke}/>`
      : `<line x1="${r(a)}" y1="${r(at)}" x2="${r(b)}" y2="${r(at)}"${stroke}/>`;
  const halo = `${paint.attrs(undefined, tick.halo)} stroke-width="${tick.width + 2 * tick.haloWidth}"`;
  const ink = `${paint.attrs(undefined, tick.color, "hm-target")} stroke-width="${tick.width}"`;
  const out: string[] = [];
  for (const track of goals.tracks) {
    if (!track.drawn) continue;
    const k = grouped && seriesCount > 1 ? track.series : undefined;
    for (let i = 0; i < n; i++) {
      const v = track.values[i];
      const [a, b] = across(i, k);
      if (isNumber(v)) {
        const at = position(v);
        out.push(
          line(a - tick.overhang, b + tick.overhang, at, halo),
          line(a - tick.overhang, b + tick.overhang, at, ink),
        );
      }
      const pace = track.pace?.[i];
      if (isNumber(pace)) {
        const mid = (a + b) / 2;
        out.push(
          horizontal ? paceMarker(ctx, position(pace), mid) : paceMarker(ctx, mid, position(pace)),
        );
      }
    }
  }
  const w = goals.window;
  if (w?.drawn && isNumber(w.value)) {
    const at = position(w.value);
    const stroke = `${paint.attrs(undefined, theme.target.line.color, "hm-target")}${targetDash(ctx)}`;
    out.push(...spans.map(([a, b]) => line(a, b, at, stroke)));
    if (isNumber(w.pace ?? null)) {
      const p = position(w.pace as number);
      out.push(horizontal ? paceMarker(ctx, p, end) : paceMarker(ctx, end - 4, p));
    }
  }
  return out;
}
