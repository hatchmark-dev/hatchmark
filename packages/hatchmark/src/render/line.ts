import { area as d3area, line as d3line } from "d3-shape";
import type { LineData, Value } from "../compiler/dashboard-data.js";
import {
  NOTE_ROW,
  type NotePlan,
  noteBands,
  noteKey,
  noteMarks,
  type PlacedNote,
  placeNotes,
  planNotes,
} from "./annotations.js";
import { timeLabels } from "./axis.js";
import {
  CAPTION,
  type ChartSize,
  drawYAxis,
  emptyNote,
  fraction,
  GROUP_STYLE,
  groupHeading,
  isNumber,
  LABEL_LINE,
  lastDefined,
  metricOf,
  type RenderContext,
  SHARE,
  seriesName,
  shareAxis,
  svgRoot,
  yAxis,
} from "./chart.js";
import { formatValue } from "./format.js";
import { stackLabels } from "./labels.js";
import { textWidth, truncateEnd } from "./measure.js";
import {
  bucketLines,
  hatchDefs,
  hollowPoint,
  partialBar,
  partialId,
  partialPositions,
  partialRegion,
} from "./partial.js";
import { r, svgLine, svgText } from "./svg.js";
import {
  chartTargets,
  paceMarker,
  targetDash,
  targetExtent,
  targetKey,
  targetRuntime,
} from "./target.js";
import { type SeriesPaint, seriesPaints } from "./theme.js";

export const DIRECT_LABEL_MIN_PLOT = 320;
const MAX_DIRECT_SERIES = 6;
const LINE_WIDTH = 1.75;
const LEGEND_NAME_X = 13;
const LEGEND_GAP = 16;
const LEGEND_ROW = LABEL_LINE + 4;

export function stackBands(block: LineData): { lower: Value[][]; upper: Value[][] } {
  const drawn = block.series.map((s) => drawnValues(block, s));
  if (!(block.type === "area" && block.stack)) return { lower: drawn.map(() => []), upper: drawn };
  const bands = stack(drawn);
  if (!block.percent) return { lower: bands.lower, upper: bands.upper };
  const positive = stack(
    block.series.map((s) => s.values.map((v) => (isNumber(v) ? Math.max(0, v) : null))),
  );
  const shared = block.series.every((s) => s.share !== undefined);
  const withheld = shared && drawn.every((v) => v.every((share) => share === null));
  const kept = block.axis.buckets.map(
    (_, i) =>
      shared && !block.series.some((s) => isNumber(s.values[i]) && (s.values[i] as number) < 0),
  );
  const shown = block.axis.buckets.map(
    (_, i) =>
      !withheld && (positive.up[i] as number) > 0 && !(shared && block.totals?.[i] === null),
  );
  const scale = (from: Value[][], legacy: Value[][]) =>
    from.map((values, k) =>
      values.map((v, i) => {
        if (kept[i]) return legacy[k]?.[i] ?? null;
        return shown[i] && isNumber(v) ? v / (positive.up[i] as number) : null;
      }),
    );
  return { lower: scale(positive.lower, bands.lower), upper: scale(positive.upper, bands.upper) };
}

function stack(values: Value[][]): { lower: Value[][]; upper: Value[][]; up: number[] } {
  const up = (values[0] ?? []).map(() => 0);
  const down = (values[0] ?? []).map(() => 0);
  const lower: Value[][] = [];
  const upper: Value[][] = [];
  for (const series of values) {
    lower.push(series.map((v, i) => (isNumber(v) ? ((v < 0 ? down : up)[i] as number) : null)));
    upper.push(
      series.map((v, i) => {
        if (!isNumber(v)) return null;
        const totals = v < 0 ? down : up;
        totals[i] = (totals[i] as number) + v;
        return totals[i] as number;
      }),
    );
  }
  return { lower, upper, up };
}

export function drawnValues(block: LineData, s: LineData["series"][number]): Value[] {
  return block.percent && s.share ? s.share : s.values;
}

export function readoutValue(block: LineData, k: number, i: number, ctx: RenderContext): string {
  const s = block.series[k];
  if (s === undefined) return "";
  const value = formatValue(
    s.values[i] ?? null,
    metricOf(ctx, s.metric),
    ctx.data.locale,
    "compact",
  );
  if (!block.percent || !s.share) return value;
  return `${value} ${formatValue(s.share[i] ?? null, SHARE, ctx.data.locale, "compact")}`;
}

export function readoutHead(block: LineData, i: number, ctx: RenderContext): string {
  const bucket = block.axis.buckets[i];
  if (bucket === undefined) return "";
  const period = bucketLines(block, i, ctx).date;
  if (!block.stack || block.totals === undefined) return period;
  const metric = metricOf(ctx, block.series[0]?.metric ?? "");
  return `${period} · Total ${formatValue(block.totals[i] ?? null, metric, ctx.data.locale, "compact")}`;
}

export function plottedValues(block: LineData): Value[][] {
  return stackBands(block).upper;
}

function panelHead(
  block: LineData,
  ctx: RenderContext,
  width: number,
  live: { value: number | undefined } | undefined,
): string[] {
  const style = { size: CAPTION } as const;
  const title = ctx.panel?.title ?? "";
  const valueWidth = live?.value;
  const dated = live !== undefined && ctx.panel?.dated === true;
  const heads = dated
    ? block.axis.buckets.map((_, i) => textWidth(readoutHead(block, i, ctx), style))
    : [];
  const own = width - (valueWidth === undefined ? 0 : valueWidth + 6);
  const shown = truncateEnd(title, dated ? own - 12 - Math.max(0, ...heads) : own, GROUP_STYLE);
  const last = Math.max(...block.series.map((s) => lastDefined(s.values)));
  return [
    svgText(ctx.paint, 0, LABEL_LINE / 2, shown, {
      ...GROUP_STYLE,
      color: "text",
      ...(shown === title ? {} : { title }),
    }),
    valueWidth === undefined
      ? ""
      : svgText(
          ctx.paint,
          textWidth(shown, GROUP_STYLE) + 6,
          LABEL_LINE / 2,
          last >= 0 ? readoutValue(block, 0, last, ctx) : "",
          { ...style, color: "textMuted", className: "hm-rv hm-rv-0", lang: ctx.data.locale },
        ),
    dated
      ? svgText(ctx.paint, width, LABEL_LINE / 2, "", {
          ...style,
          anchor: "end",
          color: "textSubtle",
          className: "hm-rh hm-rh-live",
        })
      : "",
  ];
}

/** The height of a line or area chart: its preset, plus the lines a wrapped target notice adds. */
export function lineHeight(
  block: LineData,
  ctx: RenderContext,
  width: number,
  base: number,
): number {
  const goals = chartTargets(block, ctx);
  const empty = stackBands(block).upper.flat().filter(isNumber).length === 0;
  const key = goals && !empty ? targetKey(ctx, goals, width, "line").height : 0;
  return base + Math.max(0, key - (LABEL_LINE + 8));
}

export function renderLine(
  block: LineData,
  ctx: RenderContext,
  size: ChartSize,
  standalone?: { font: string; background: string },
): string {
  const { paint, data } = ctx;
  const locale = data.locale;
  const n = block.axis.buckets.length;
  const series = block.series;
  const paints = seriesPaints(ctx.theme, series, block.groups?.length);
  const strokeOf = (k: number) => (paints[k] as SeriesPaint).stroke;
  const fillOf = (k: number) => (paints[k] as SeriesPaint).fill;
  const dash = ctx.theme.groups?.dash;
  const dashOf = (k: number) => (dash && paints[k]?.secondary ? ` stroke-dasharray="${dash}"` : "");
  const metric = block.percent ? SHARE : metricOf(ctx, series[0]?.metric ?? "");
  const shown = (k: number) => (block.percent ? SHARE : metricOf(ctx, series[k]?.metric ?? ""));
  const bands = stackBands(block);
  const plotted = bands.upper;
  const goals = chartTargets(block, ctx);
  const seriesValues = plotted.flat().filter(isNumber);
  const empty = seriesValues.length === 0;
  const blank = empty && ctx.panel === undefined;
  const values = blank
    ? seriesValues
    : [...seriesValues, ...targetExtent(goals), ...(ctx.panel?.extent ?? [])];
  const key = goals && !empty ? targetKey(ctx, goals, size.width, "line") : { svg: "", height: 0 };

  const nameStyle = { size: CAPTION, weight: 500 } as const;
  const directName = (k: number) => seriesName(block, k);
  const lastIndex = series.map((s) => lastDefined(s.values));
  const lastText = series.map((s, k) =>
    formatValue(drawnValues(block, s)[lastIndex[k] ?? -1] ?? null, shown(k), locale, "compact"),
  );
  const directWidth =
    Math.max(
      0,
      ...series.map(
        (s, k) =>
          12 +
          textWidth(directName(k), nameStyle) +
          6 +
          textWidth(lastText[k] as string, { size: CAPTION }),
      ),
    ) + 8;

  const valueLabels = ctx.panel?.labels.value !== false;
  const bottomBand = 24;
  const top0 = 8;
  const valueAxis = (height: number) =>
    block.percent ? shareAxis(values, height, locale) : yAxis(values, height, metric, locale);
  const provisional = valueAxis(size.height - top0 - bottomBand - key.height);
  const left = blank ? 0 : provisional.labelWidth + 8;
  const direct =
    !empty &&
    ctx.panel === undefined &&
    series.length <= MAX_DIRECT_SERIES &&
    size.width - left - directWidth >= DIRECT_LABEL_MIN_PLOT;

  const partial = partialPositions(block, ctx);
  const hatch = partialId(block, size.width);
  const flowPartial = !empty && [...partial.values()].some((p) => !p.point);
  const hatchedAt = (k: number, i: number) =>
    flowPartial &&
    ctx.data.metrics[series[k]?.metric ?? ""]?.nature !== "point" &&
    (series[k]?.partial ?? []).some((p) => p.index === i);
  const hidden = (show: boolean) => (show ? "" : ' visibility="hidden"');
  let readout = "";
  let legendHeight = 0;
  if (!direct && !blank && series.length > 0) {
    const last = Math.max(...lastIndex);
    const lines = last >= 0 ? bucketLines(block, last, ctx, partial) : undefined;
    const style = { size: CAPTION } as const;
    const valueWidth = series.map((s, k) =>
      Math.max(0, ...s.values.map((_, i) => textWidth(readoutValue(block, k, i, ctx), style))),
    );
    const parts = ctx.panel
      ? panelHead(
          block,
          ctx,
          size.width,
          series.length === 1 ? { value: valueWidth[0] } : undefined,
        )
      : [
          svgText(paint, 0, LABEL_LINE / 2, last >= 0 ? readoutHead(block, last, ctx) : "", {
            ...style,
            color: "textSubtle",
            className: "hm-rh",
          }),
        ];
    const inline = ctx.panel !== undefined;
    let x = 0;
    let row = 1;
    if (partial.size > 0 && !inline) {
      const cy = LEGEND_ROW + LABEL_LINE / 2;
      const swatch = series.some((_, k) => hatchedAt(k, last)) && Boolean(lines?.status);
      if (flowPartial) {
        parts.push(
          `<g class="hm-rsw"${hidden(swatch)}>${partialBar(ctx, hatch, "textSubtle", 0, cy - 4, 8, 8, 8)}</g>`,
        );
      }
      parts.push(
        svgText(paint, flowPartial ? LEGEND_NAME_X : 0, cy, lines?.status ?? "", {
          ...style,
          color: "textMuted",
          className: "hm-rs",
        }),
      );
      row = 2;
    }
    series.forEach((s, k) => {
      if (inline) return;
      const width = LEGEND_NAME_X + textWidth(s.label, style) + 6 + (valueWidth[k] as number);
      const fullHeading = groupHeading(block, k);
      const heading =
        fullHeading === undefined
          ? undefined
          : truncateEnd(fullHeading, Math.max(size.width / 2, size.width - width - 8), GROUP_STYLE);
      if (heading !== undefined) {
        const headingWidth = textWidth(heading, GROUP_STYLE) + 8;
        if (x > 0 && x + headingWidth + width > size.width) {
          x = 0;
          row++;
        }
        parts.push(
          svgText(paint, x, row * LEGEND_ROW + LABEL_LINE / 2, heading, {
            ...GROUP_STYLE,
            color: "text",
            className: "hm-rg",
            ...(heading === fullHeading ? {} : { title: fullHeading ?? "" }),
          }),
        );
        x += headingWidth;
      }
      if (x > 0 && x + width > size.width) {
        x = 0;
        row++;
      }
      const cy = row * LEGEND_ROW + LABEL_LINE / 2;
      const room = size.width - x - LEGEND_NAME_X - 6 - (valueWidth[k] as number);
      const name = truncateEnd(s.label, room, style);
      parts.push(
        `<circle cx="${r(x + 4)}" cy="${r(cy)}" r="4"${paint.attrs(strokeOf(k), undefined, `hm-rd-${k}`)}${hidden(!hatchedAt(k, last))}/>`,
        flowPartial
          ? `<g class="hm-rq-${k}"${hidden(hatchedAt(k, last))}>${partialBar(ctx, hatch, fillOf(k), x, cy - 4, 8, 8, 8)}</g>`
          : "",
        svgText(paint, x + LEGEND_NAME_X, cy, name, {
          ...style,
          color: "textMuted",
          ...(name === s.label ? {} : { title: s.label }),
        }),
        svgText(
          paint,
          x + LEGEND_NAME_X + textWidth(name, style) + 6,
          cy,
          readoutValue(block, k, last, ctx),
          { ...style, color: "text", className: `hm-rv hm-rv-${k}`, lang: ctx.data.locale },
        ),
      );
      x += width + LEGEND_GAP;
    });
    const goalRows = targetRuntime(goals, block.axis.buckets.length, ctx) ?? [];
    const at = (texts: string[] | undefined) => texts?.[last] ?? "";
    const widest = (texts: string[] | undefined) =>
      Math.max(0, ...(texts ?? []).map((t) => textWidth(t, style)));
    goalRows.forEach((goal, j) => {
      row++;
      const cy = row * LEGEND_ROW + LABEL_LINE / 2;
      const name = truncateEnd(
        goal.label,
        size.width - LEGEND_NAME_X - 6 - widest(goal.text),
        style,
      );
      parts.push(
        `<line x1="0" y1="${r(cy)}" x2="10" y2="${r(cy)}"${paint.attrs(undefined, ctx.theme.target.line.color)}${targetDash(ctx)}/>`,
        svgText(paint, LEGEND_NAME_X + 2, cy, name, {
          ...style,
          color: "textMuted",
          ...(name === goal.label ? {} : { title: goal.label }),
        }),
        svgText(paint, LEGEND_NAME_X + 2 + textWidth(name, style) + 6, cy, at(goal.text), {
          ...style,
          color: "text",
          className: `hm-rtv-${j}`,
          lang: ctx.data.locale,
        }),
      );
      let dx = LEGEND_NAME_X + 2;
      for (const [label, texts, kind] of [
        ["Pace to date", goal.pace, "p"],
        ["Attained", goal.att, "a"],
      ] as const) {
        if (texts === undefined || !texts.some((t) => t !== "")) continue;
        const width = textWidth(label, style) + 6 + widest(texts);
        if (dx > LEGEND_NAME_X + 2 && dx + width > size.width) dx = LEGEND_NAME_X + 2;
        if (dx === LEGEND_NAME_X + 2) row++;
        const ry = row * LEGEND_ROW + LABEL_LINE / 2;
        parts.push(
          svgText(paint, dx, ry, label, { ...style, color: "textMuted" }),
          svgText(paint, dx + textWidth(label, style) + 6, ry, at(texts), {
            ...style,
            color: "text",
            className: `hm-rt${kind}-${j}`,
            lang: ctx.data.locale,
          }),
        );
        dx += width + LEGEND_GAP;
      }
    });
    legendHeight = (inline ? row - 1 : row) * LEGEND_ROW + LABEL_LINE;
    readout = `<g class="hm-readout"${key.height > 0 ? ` transform="translate(0,${key.height})"` : ""}>${parts.join("")}</g>`;
  }

  const notes = placeNotes(block.axis, block.annotations);
  const noteAnchor = (from: number, to: number) => (p: PlacedNote) => {
    const at = (i: number) => (n > 1 ? from + (i * (to - from)) / (n - 1) : (from + to) / 2);
    if (!p.span) return at(p.first);
    return p.first > 0 ? (at(p.first - 1) + at(p.first)) / 2 : from;
  };
  const above = legendHeight > 0 ? legendHeight + 16 : top0;
  const frame = (plan: NotePlan) => {
    const footnotes = noteKey(ctx, notes, plan.numbered && ctx.panel === undefined, size.width);
    const top = above + key.height + plan.rows * NOTE_ROW;
    const height = above + size.height - top0 + footnotes.height;
    const plotBottom = height - bottomBand - footnotes.height;
    const axis = valueAxis(plotBottom - top);
    const [d0, d1] = axis.domain;
    const y = (v: number) => plotBottom - fraction(v, d0, d1) * (plotBottom - top);
    const targets = series.map((_, k) => {
      const v = (plotted[k] as Value[])[lastIndex[k] ?? -1];
      return isNumber(v) ? y(v) : plotBottom;
    });
    const centres = direct ? stackLabels(targets, LABEL_LINE, 2, 0, plotBottom + 4) : [];
    const moved = centres.some((c, k) => Math.abs(c - (targets[k] as number)) > 0.5);
    const plotLeft = blank ? 0 : axis.labelWidth + 8;
    const plotRight = size.width - (direct ? directWidth + (moved ? 6 : 0) : 4);
    const fit = planNotes(notes, noteAnchor(plotLeft, plotRight), plotLeft, plotRight);
    return {
      plan,
      fit,
      footnotes,
      top,
      height,
      plotBottom,
      axis,
      d0,
      d1,
      y,
      targets,
      centres,
      moved,
      plotLeft,
      plotRight,
    };
  };
  const roughRight = size.width - (direct ? directWidth : 4);
  let settled = frame(planNotes(notes, noteAnchor(left, roughRight), left, roughRight));
  while ((settled.fit.numbered && !settled.plan.numbered) || settled.fit.rows > settled.plan.rows) {
    settled = frame({
      numbered: settled.plan.numbered || settled.fit.numbered,
      rows: Math.max(settled.plan.rows, settled.fit.rows),
    });
  }
  const {
    plan,
    footnotes,
    top,
    height,
    plotBottom,
    axis,
    d0,
    d1,
    y,
    targets,
    centres,
    moved,
    plotLeft,
    plotRight,
  } = settled;
  const plotWidth = plotRight - plotLeft;
  const step = n > 1 ? plotWidth / (n - 1) : 0;
  const x = (i: number) => (n > 1 ? plotLeft + i * step : plotLeft + plotWidth / 2);

  const parts: string[] = [key.svg, readout];
  const slot = (i: number): [number, number] => [
    i > 0 ? (x(i - 1) + x(i)) / 2 : plotLeft,
    i < n - 1 ? (x(i) + x(i + 1)) / 2 : plotRight,
  ];
  const merge = (indices: number[]) =>
    indices
      .sort((a, b) => a - b)
      .map(slot)
      .reduce<[number, number][]>((acc, [a, b]) => {
        const last = acc.at(-1);
        if (last && a <= last[1] + 0.01) last[1] = Math.max(last[1], b);
        else acc.push([a, b]);
        return acc;
      }, []);
  const flowAt = (k: number) =>
    ctx.data.metrics[series[k]?.metric ?? ""]?.nature === "point"
      ? []
      : (series[k]?.partial ?? [])
          .map((p) => p.index)
          .filter((i) => i < n && isNumber(series[k]?.values[i]));
  const slices = [...partial]
    .filter(([, p]) => !p.point)
    .map(([i]) => slot(i))
    .sort((a, b) => a[0] - b[0]);
  const bandSlices = series.map((_, k) => merge(flowAt(k)));
  if (slices.length > 0 && !empty) {
    const box = ([a, b]: [number, number]): [number, number, number, number] => [
      a,
      0,
      b - a,
      height,
    ];
    const outside = (cut: [number, number][]) => {
      const edges = [plotLeft - 2, ...cut.flat(), plotRight + 2];
      const keep: [number, number][] = [];
      for (let j = 0; j + 1 < edges.length; j += 2) {
        keep.push([edges[j] as number, edges[j + 1] as number]);
      }
      return keep.map(box);
    };
    const clips: Record<string, [number, number, number, number][]> = {};
    bandSlices.forEach((cut, k) => {
      if (block.type !== "area" || cut.length === 0) return;
      clips[`whole${k}`] = outside(cut);
      clips[`part${k}`] = cut.map(box);
    });
    parts.push(
      hatchDefs(
        paint,
        hatch,
        ["textSubtle", ...series.map((_, k) => fillOf(k))],
        ctx.theme.partial.spacing,
        plotLeft,
        top,
        clips,
      ),
      ...slices.map(([a, b]) => partialRegion(ctx, hatch, a, b, top, plotBottom)),
    );
  }
  parts.push(
    noteBands(ctx, notes, slot, top, plotBottom),
    blank
      ? svgLine(paint, plotLeft, plotBottom, plotRight, plotBottom, "baseline")
      : drawYAxis(paint, axis, y, plotLeft, plotRight, valueLabels),
    noteMarks(
      ctx,
      notes,
      noteAnchor(plotLeft, plotRight),
      { top, bottom: plotBottom, left: plotLeft, right: plotRight, plan },
      ctx.panel === undefined || ctx.panel.notes === true,
    ),
  );

  const stacked = block.type === "area" && block.stack === true;
  if (block.type === "area") {
    const order = series.map((_, k) => k).reverse();
    for (const k of order) {
      const lower = bands.lower[k] as Value[];
      const area = d3area<Value>()
        .defined((v) => isNumber(v))
        .x((_, i) => x(i))
        .y0((_, i) => y(stacked ? (lower[i] as number) : Math.max(d0, Math.min(0, d1))))
        .y1((v) => y(v as number))
        .digits(1)(plotted[k] as Value[]);
      if (area && (empty || (bandSlices[k] ?? []).length === 0)) {
        parts.push(`<path d="${area}"${paint.attrs(fillOf(k))} fill-opacity="0.14"/>`);
      } else if (area) {
        parts.push(
          `<path d="${area}"${paint.attrs(fillOf(k))} fill-opacity="0.14" clip-path="url(#${hatch}-whole${k})"/>`,
          `<path d="${area}" fill="url(#${hatch}-${fillOf(k)})" opacity="${ctx.theme.partial.areaHatchOpacity}" clip-path="url(#${hatch}-part${k})"/>`,
        );
      }
    }
  }
  const drawnTracks = empty ? [] : (goals?.tracks ?? []).filter((t) => t.drawn);
  const goalLine = ctx.theme.target.line;
  const ceiling = stacked && block.percent === true ? series.length - 1 : -1;
  for (let k = series.length - 1; k >= 0; k--) {
    const vals = plotted[k] as Value[];
    const path = d3line<Value>()
      .defined((v) => isNumber(v))
      .x((_, i) => x(i))
      .y((v) => y(v as number))
      .digits(1)(vals);
    if (path && k !== ceiling) {
      parts.push(
        `<path d="${path}"${paint.attrs("none", strokeOf(k))}${dashOf(k)} stroke-width="${LINE_WIDTH}" stroke-linejoin="round" stroke-linecap="round"/>`,
      );
    }
    vals.forEach((v, i) => {
      if (isNumber(v) && !isNumber(vals[i - 1]) && !isNumber(vals[i + 1])) {
        parts.push(`<circle cx="${r(x(i))}" cy="${r(y(v))}" r="2"${paint.attrs(strokeOf(k))}/>`);
      }
    });
    const start = vals.findIndex(isNumber);
    const begun = vals[start];
    if (ctx.panel && start > 0 && isNumber(begun) && isNumber(vals[start + 1])) {
      parts.push(
        `<circle cx="${r(x(start))}" cy="${r(y(begun))}" r="3.5"${paint.attrs(strokeOf(k))}/>`,
      );
    }
    for (const { index } of series[k]?.partial ?? []) {
      const v = vals[index];
      if (isNumber(v)) parts.push(hollowPoint(ctx, strokeOf(k), x(index), y(v)));
    }
  }

  for (const track of drawnTracks) {
    const path = d3line<Value>()
      .defined((v) => isNumber(v))
      .x((_, i) => x(i))
      .y((v) => y(v as number))
      .digits(1)(track.values);
    if (path) {
      parts.push(
        `<path d="${path}"${paint.attrs("none", goalLine.color, "hm-target")}${targetDash(ctx)} stroke-linejoin="round"/>`,
      );
    }
    track.values.forEach((v, i) => {
      if (isNumber(v) && !isNumber(track.values[i - 1]) && !isNumber(track.values[i + 1])) {
        const half = Math.min(6, step / 2 || 6);
        parts.push(
          svgLine(paint, x(i) - half, y(v), x(i) + half, y(v), goalLine.color, targetDash(ctx)),
        );
      }
    });
  }
  for (const track of drawnTracks) {
    track.pace?.forEach((p, i) => {
      if (isNumber(p)) parts.push(paceMarker(ctx, x(i), y(p)));
    });
  }
  parts.push(
    ...timeLabels(block.axis, x, locale, 0, size.width).map((label) =>
      svgText(paint, label.x, plotBottom + 16, label.text, {
        size: CAPTION,
        anchor: "middle",
        color: "textSubtle",
        lang: locale,
      }),
    ),
    footnotes.svg(plotBottom + bottomBand),
  );

  if (empty)
    parts.push(
      emptyNote(
        paint,
        series,
        ctx,
        plotLeft + plotWidth / 2,
        (top + plotBottom) / 2,
        block.withheld,
      ),
    );

  if (direct) {
    const labelX = plotRight + (moved ? 14 : 8);
    series.forEach((_, k) => {
      const centre = centres[k] as number;
      const target = targets[k] as number;
      if (moved && Math.abs(centre - target) > 0.5) {
        parts.push(
          `<polyline points="${r(plotRight + 2)},${r(target)} ${r(plotRight + 6)},${r(target)} ${r(plotRight + 10)},${r(centre)}"${paint.attrs("none", "textSubtle")}/>`,
        );
      }
      const name = directName(k);
      const nameWidth = textWidth(name, nameStyle);
      parts.push(
        `<circle cx="${r(labelX + 4)}" cy="${r(centre)}" r="4"${paint.attrs(strokeOf(k))}/>`,
        svgText(paint, labelX + 12, centre, name, {
          ...nameStyle,
          color: "text",
        }),
        svgText(paint, labelX + 12 + nameWidth + 6, centre, lastText[k] as string, {
          size: CAPTION,
          color: "textMuted",
          lang: locale,
        }),
      );
    });
  }

  return svgRoot(
    { width: size.width, height },
    block.title ?? series.map((s) => s.label).join(", "),
    {
      kind: "line",
      x: `${r(x(0))},${r(x(n - 1))},${n}`,
      y: `${d0},${d1},${r(plotBottom)},${r(top)}`,
      plot: `${r(plotLeft)},${r(top)},${r(plotRight)},${r(plotBottom)}`,
      ...(direct || (ctx.panel !== undefined && series.length > 1) ? {} : { readout: 1 }),
      ...(plan.numbered ? { notes: "n" } : {}),
    },
    parts.join(""),
    standalone,
  );
}
