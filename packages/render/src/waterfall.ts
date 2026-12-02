import { scaleBand } from "d3-scale";
import type { Value, WaterfallData } from "../compiler/dashboard-data.js";
import {
  CAPTION,
  type ChartSize,
  drawYAxis,
  fraction,
  isNumber,
  LABEL_LINE,
  lowerFirst,
  metricOf,
  type RenderContext,
  svgRoot,
  yAxis,
} from "./chart.js";
import { formatDate, formatValue } from "./format.js";
import { textWidth, wrapLines } from "./measure.js";
import { r, svgLine, svgText } from "./svg.js";
import { type ColorKey, seriesFill } from "./theme.js";

const LABEL_LINES = 3;
const MIN_STEP = 56;
const NAME_LINES = 2;
const NAME_LINE = 16;
const ROW_GAP = 0.3;
const VALUE_STYLE = { size: CAPTION, weight: 500 } as const;
const TICK = { size: CAPTION } as const;

export interface WaterfallBar {
  kind: "opening" | "step" | "unexplained" | "closing";
  /** The axis label under the bar. */
  label: string;
  /** The tooltip and data-table heading. */
  heading: string;
  /** The level for the opening and closing bars, the change for the others. */
  value: Value;
  /** The running total before and after the bar; the opening and closing bars start at 0. */
  from: number;
  to: number;
  color: ColorKey;
}

function lastDay(window: { end: string; endAt?: string }): string {
  if (window.endAt !== undefined) return window.endAt.slice(0, 10);
  const t = new Date(`${window.end}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() - 1);
  return t.toISOString().slice(0, 10);
}

/** Whether the block can be drawn as a bridge: a value at both ends. */
export function waterfallDrawn(block: WaterfallData): boolean {
  return block.empty === undefined && isNumber(block.opening) && isNumber(block.closing);
}

export function waterfallEmptyText(block: WaterfallData, ctx: RenderContext): string {
  const metric = lowerFirst(metricOf(ctx, block.metric).label);
  if (block.empty === "no_complete_day") return "No complete day yet";
  if (block.empty === "no_data" || !isNumber(block.closing)) return `No ${metric} in this period`;
  return `No ${metric} at the start of this period`;
}

function waterfallLone(block: WaterfallData): boolean {
  return block.empty === undefined && !isNumber(block.opening) && isNumber(block.closing);
}

/**
 * The bars in order: the opening level, each step on the running total, the unexplained rest when
 * the steps do not reach the closing level, and the closing level; the closing level alone when
 * the period has no value at its start. The ends are neutral. A step's colour judges its direction
 * by the metric's better: good when it moves the metric the right way, bad otherwise, one colour
 * that does not judge for a neutral metric, and a baseline tick for no change.
 */
export function waterfallBars(block: WaterfallData, ctx: RenderContext): WaterfallBar[] {
  const lone = waterfallLone(block);
  if (!waterfallDrawn(block) && !lone) return [];
  const locale = ctx.data.locale;
  const better = metricOf(ctx, block.metric).better;
  const judged = (v: number): ColorKey =>
    v === 0
      ? "baseline"
      : better === "neutral"
        ? seriesFill(0)
        : v > 0 === (better === "up")
          ? "good"
          : "bad";
  const closing = block.closing as number;
  const end = block.window ? formatDate(lastDay(block.window), locale) : undefined;
  const closingBar: WaterfallBar = {
    kind: "closing",
    label: "End",
    heading: end ? `End, ${end}` : "End",
    value: closing,
    from: 0,
    to: closing,
    color: "textMuted",
  };
  if (lone) return [closingBar];
  const opening = block.opening as number;
  const start = block.window ? formatDate(block.window.start, locale) : undefined;
  const bars: WaterfallBar[] = [
    {
      kind: "opening",
      label: "Start",
      heading: start ? `Start, ${start}` : "Start",
      value: opening,
      from: 0,
      to: opening,
      color: "textMuted",
    },
  ];
  let level = opening;
  for (const s of block.steps) {
    const change = s.value ?? 0;
    const label = metricOf(ctx, s.metric).label;
    bars.push({
      kind: "step",
      label,
      heading: label,
      value: s.value,
      from: level,
      to: level + change,
      color: judged(change),
    });
    level += change;
  }
  if (block.unexplained !== undefined) {
    bars.push({
      kind: "unexplained",
      label: "Unexplained",
      heading: "Unexplained",
      value: block.unexplained,
      from: level,
      to: closing,
      color: "context",
    });
  }
  bars.push(closingBar);
  return bars;
}

/** A bar's value as its label reads: the level for the ends, a signed change for the others. */
export function waterfallText(
  bar: WaterfallBar,
  block: WaterfallData,
  ctx: RenderContext,
  style: "compact" | "full",
): string {
  const text = formatValue(bar.value, metricOf(ctx, block.metric), ctx.data.locale, style);
  const signed = bar.kind === "step" || bar.kind === "unexplained";
  return signed && isNumber(bar.value) && bar.value > 0 ? `+${text}` : text;
}

function minimumSize(bar: WaterfallBar): number {
  return bar.kind === "unexplained" ? 2 : 1;
}

function slotCount(block: WaterfallData, bars: readonly WaterfallBar[]): number {
  return bars.length === 1 ? block.steps.length + 2 : bars.length;
}

function columnsFit(bars: readonly WaterfallBar[], width: number, slots: number): boolean {
  const step = (width - 48) / (slots + (0.25 * (slots - 1)) / slots);
  return (
    step >= MIN_STEP && bars.every((b) => !wrapLines(b.label, step - 4, TICK, LABEL_LINES).cut)
  );
}

function rowLayout(bars: readonly WaterfallBar[], width: number, row: number) {
  const nameWidth = Math.min(
    Math.max(...bars.map((b) => textWidth(b.label, TICK))),
    Math.max(72, width * 0.36),
  );
  const names = bars.map((b) => wrapLines(b.label, nameWidth, TICK, NAME_LINES));
  const wraps = names.some((n) => n.lines.length > 1);
  const rowHeight = wraps ? Math.max(row, NAME_LINES * NAME_LINE + 6) : row;
  const first = bars.length === 1 ? 1 : 0;
  return { nameWidth, names, rowHeight, first, height: (bars.length + first) * rowHeight + 8 };
}

/** The card's chart height: the preset's for columns, one row per bar for rows. */
export function waterfallHeight(
  block: WaterfallData,
  ctx: RenderContext,
  width: number,
  chartHeight: number,
  row: number,
): number {
  const bars = waterfallBars(block, ctx);
  if (bars.length === 0 || columnsFit(bars, width, slotCount(block, bars))) return chartHeight;
  return rowLayout(bars, width, row).height;
}

function hidden(bar: WaterfallBar): boolean {
  return bar.kind === "opening" && bar.to === 0;
}

function valueColor(bar: WaterfallBar): ColorKey {
  return bar.kind === "opening" || bar.kind === "closing" ? "text" : "textMuted";
}

function renderRows(
  block: WaterfallData,
  ctx: RenderContext,
  size: ChartSize,
  bars: WaterfallBar[],
  row: number,
  label: string,
  standalone: { font: string; background: string } | undefined,
): string {
  const { paint } = ctx;
  const locale = ctx.data.locale;
  const texts = bars.map((b) => waterfallText(b, block, ctx, "compact"));
  const layout = rowLayout(bars, size.width, row);
  const valueWidth = Math.max(...texts.map((t) => textWidth(t, VALUE_STYLE)));
  const plotLeft = layout.nameWidth + 12;
  const plotRight = size.width - valueWidth - 10;
  const values = [0, ...bars.flatMap((b) => [b.from, b.to])];
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const x = (v: number) =>
    plotLeft + (hi === lo ? 0 : fraction(v, lo, hi)) * (plotRight - plotLeft);
  const h = layout.rowHeight;
  const rows = bars.length + layout.first;
  const thickness = h * (1 - ROW_GAP);
  const parts: string[] = [svgLine(paint, x(0), layout.first * h, x(0), rows * h, "baseline")];
  if (layout.first === 1) {
    parts.push(
      svgText(paint, 0, h / 2, waterfallEmptyText(block, ctx), { ...TICK, color: "textMuted" }),
    );
  }
  bars.forEach((bar, i) => {
    const top = (i + layout.first) * h;
    const cy = top + h / 2;
    const left = x(Math.min(bar.from, bar.to));
    const width = Math.max(minimumSize(bar), x(Math.max(bar.from, bar.to)) - left);
    if (!hidden(bar)) {
      parts.push(
        `<rect x="${r(left)}" y="${r(cy - thickness / 2)}" width="${r(width)}" height="${r(thickness)}" rx="${ctx.theme.radius.bar}"${paint.attrs(bar.color)}/>`,
      );
    }
    if (i < bars.length - 1 && !hidden(bar)) {
      parts.push(
        svgLine(
          paint,
          x(bar.to),
          cy + thickness / 2,
          x(bar.to),
          cy + h - thickness / 2,
          "borderStrong",
        ),
      );
    }
    const name = layout.names[i];
    name?.lines.forEach((line, j) => {
      parts.push(
        svgText(paint, 0, cy + (j - (name.lines.length - 1) / 2) * NAME_LINE, line, {
          ...TICK,
          color: "textMuted",
          ...(name.cut ? { title: bar.label } : {}),
        }),
      );
    });
    if (!hidden(bar)) {
      parts.push(
        svgText(paint, size.width, cy, texts[i] as string, {
          ...VALUE_STYLE,
          anchor: "end",
          color: valueColor(bar),
          lang: locale,
        }),
      );
    }
  });
  return svgRoot(
    size,
    label,
    {
      kind: "bar",
      o: "h",
      band: `${r(layout.first * h)},${r(rows * h)},${bars.length}`,
      plot: `0,0,${r(size.width)},${r(rows * h)}`,
    },
    parts.join(""),
    standalone,
  );
}

export function renderWaterfall(
  block: WaterfallData,
  ctx: RenderContext,
  size: ChartSize,
  standalone?: { font: string; background: string },
  row = 28,
): string {
  const { paint } = ctx;
  const locale = ctx.data.locale;
  const metric = metricOf(ctx, block.metric);
  const bars = waterfallBars(block, ctx);
  const label = block.title ?? `${metric.label} from the start of the period to its end`;
  const parts: string[] = [];
  if (bars.length === 0) {
    parts.push(
      svgText(paint, size.width / 2, (size.height - 24) / 2, waterfallEmptyText(block, ctx), {
        size: 13,
        anchor: "middle",
        color: "textMuted",
      }),
    );
    return svgRoot(size, label, { kind: "bar", o: "v" }, parts.join(""), standalone);
  }
  const slots = slotCount(block, bars);
  if (!columnsFit(bars, size.width, slots)) {
    return renderRows(block, ctx, size, bars, row, label, standalone);
  }

  const first = slots - bars.length;
  const texts = bars.map((b) => waterfallText(b, block, ctx, "compact"));
  const values = [0, ...bars.flatMap((b) => [b.from, b.to])];
  const provisional = yAxis(values, size.height, metric, locale);
  const plotLeft = provisional.labelWidth + 8;
  const plotRight = size.width;
  const band = scaleBand<number>()
    .domain(Array.from({ length: slots }, (_, i) => i))
    .range([plotLeft, plotRight])
    .paddingInner(0.25)
    .paddingOuter(0.125);
  const bw = band.bandwidth();
  const step = band.step();
  const names = bars.map((b) => wrapLines(b.label, step - 4, TICK, LABEL_LINES));
  const lines = Math.max(1, ...names.map((w) => w.lines.length));
  const plotBottom = size.height - 8 - lines * LABEL_LINE;
  const showValues = texts.every((t) => textWidth(t, VALUE_STYLE) <= step - 2);
  const top = showValues ? LABEL_LINE + 4 : 4;
  const axis = yAxis(values, plotBottom - top, metric, locale);
  const [d0, d1] = axis.domain;
  const y = (v: number) => plotBottom - fraction(v, d0, d1) * (plotBottom - top);
  parts.push(drawYAxis(paint, axis, y, plotLeft, plotRight));
  if (first > 0) {
    parts.push(
      svgText(
        paint,
        ((band(0) as number) + (band(first - 1) as number) + bw) / 2,
        (top + plotBottom) / 2,
        waterfallEmptyText(block, ctx),
        { size: 13, anchor: "middle", color: "textMuted" },
      ),
    );
  }

  bars.forEach((bar, i) => {
    const x = band(i + first) as number;
    const high = Math.max(bar.from, bar.to);
    const low = Math.min(bar.from, bar.to);
    const h = Math.max(minimumSize(bar), y(low) - y(high));
    if (!hidden(bar)) {
      parts.push(
        `<rect x="${r(x)}" y="${r(y(high))}" width="${r(bw)}" height="${r(h)}" rx="${ctx.theme.radius.bar}"${paint.attrs(bar.color)}/>`,
      );
    }
    if (bars[i + 1] !== undefined && !hidden(bar)) {
      const level = y(bar.to);
      parts.push(
        svgLine(paint, x + bw, level, band(i + first + 1) as number, level, "borderStrong"),
      );
    }
    if (showValues && !hidden(bar)) {
      const down = bar.to < bar.from || (bar.from === 0 && bar.to < 0);
      const ly = down ? y(low) + 4 + LABEL_LINE / 2 : y(high) - 4 - LABEL_LINE / 2;
      parts.push(
        svgText(paint, x + bw / 2, ly, texts[i] as string, {
          ...VALUE_STYLE,
          anchor: "middle",
          color: valueColor(bar),
          lang: locale,
        }),
      );
    }
    const name = names[i];
    name?.lines.forEach((line, j) => {
      parts.push(
        svgText(paint, x + bw / 2, plotBottom + 16 + j * LABEL_LINE, line, {
          ...TICK,
          anchor: "middle",
          color: "textSubtle",
          ...(name.cut ? { title: bar.label } : {}),
        }),
      );
    });
  });

  const left = (band(first) ?? plotLeft) - (step - bw) / 2;
  return svgRoot(
    size,
    label,
    {
      kind: "bar",
      o: "v",
      band: `${r(left)},${r(left + bars.length * step)},${bars.length}`,
      plot: `${r(plotLeft)},${r(top)},${r(plotRight)},${r(plotBottom)}`,
    },
    parts.join(""),
    standalone,
  );
}
