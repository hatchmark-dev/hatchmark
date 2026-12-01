import type {
  BarData,
  LineData,
  PieData,
  ScatterData,
  ScatterPoint,
  Value,
  WaterfallData,
} from "../compiler/dashboard-data.js";
import { describeNotes, type NoteRuntime, noteRuntime, placeNotes } from "./annotations.js";
import { barCategories } from "./bar.js";
import {
  groupHeading,
  isNumber,
  lowerFirst,
  metricOf,
  type RenderContext,
  SHARE,
  seriesName,
} from "./chart.js";
import { formatBucket, formatSpan, formatValue } from "./format.js";
import { plottedValues, readoutHead, readoutValue } from "./line.js";
import { bucketLines, bucketName, partialPositions } from "./partial.js";
import { isPie, pieCuts, pieEmptyText, pieItems, pieNote } from "./pie.js";
import { scatterOrder, scatterPoints } from "./scatter.js";
import { esc, langAttr } from "./svg.js";
import {
  type ChartTargets,
  chartTargets,
  describeTargets,
  percentText,
  type TargetRuntime,
  targetRuntime,
} from "./target.js";
import { type SeriesPaint, seriesPaints } from "./theme.js";
import { waterfallBars, waterfallEmptyText, waterfallText } from "./waterfall.js";

type ChartBlock = LineData | BarData;

function scatterMetrics(block: ScatterData): string[] {
  return [block.x, block.y, ...(block.size === undefined ? [] : [block.size])];
}

function describeScatter(block: ScatterData, ctx: RenderContext): string {
  const points = scatterPoints(block);
  const label = (m: string) => metricOf(ctx, m).label;
  const column = block.column.replaceAll("_", " ");
  const count = `${points.length} ${points.length === 1 ? "point" : "points"}`;
  const sized = block.size === undefined ? "" : `, sized by ${lowerFirst(label(block.size))}`;
  const colored =
    block.color === undefined ? "" : `, coloured by ${block.color.replaceAll("_", " ")}`;
  const parts = [
    `Scatter plot of ${label(block.y)} against ${label(block.x)} by ${column}${sized}${colored}, ${count}.`,
  ];
  if (points.length === 0) return `${parts[0]} No data in this period.`;
  for (const axis of ["y", "x"] as const) {
    const metric = axis === "y" ? block.y : block.x;
    const max = points.reduce((a, b) => (b[axis] > a[axis] ? b : a));
    const min = points.reduce((a, b) => (b[axis] < a[axis] ? b : a));
    parts.push(
      `Highest ${lowerFirst(label(metric))} ${max.label} at ${full(ctx, metric, max[axis])}, lowest ${min.label} at ${full(ctx, metric, min[axis])}.`,
    );
  }
  if (block.omittedPoints) {
    parts.push(`${block.omittedPoints} more without a value are not shown.`);
  }
  return parts.join(" ");
}

function colorLabels(block: ScatterData): (p: ScatterPoint) => string {
  const id = (v: ScatterPoint["color"]) => JSON.stringify(v ?? null);
  const labels = new Map<string, string>();
  const taken = new Set<string>();
  for (const c of block.colors ?? []) {
    if (c.key === undefined) continue;
    labels.set(id(c.key), c.label);
    taken.add(c.label);
  }
  const folded = new Map<string, ScatterPoint["color"]>();
  for (const p of block.points)
    if (p.color !== undefined && !labels.has(id(p.color))) folded.set(id(p.color), p.color);
  for (const [key, value] of folded) {
    if (value === null || value === undefined || String(value) === "(empty)") continue;
    if (taken.has(String(value))) continue;
    labels.set(key, String(value));
    taken.add(String(value));
  }
  const written = new Set(
    [...(block.colors ?? []).map((c) => c.key), ...folded.values()].flatMap((v) =>
      v === null || v === undefined ? [] : [String(v)],
    ),
  );
  for (const [key, value] of folded) {
    if (labels.has(key)) continue;
    const raw =
      value === null ? "(empty)" : String(value) === "(empty)" ? '"(empty)"' : String(value);
    let label = raw;
    for (let n = 2; taken.has(label) || (label !== raw && written.has(label)); n++)
      label = `${raw} #${n}`;
    labels.set(key, label);
    taken.add(label);
  }
  return (p) => (p.color === undefined ? "" : (labels.get(id(p.color)) ?? ""));
}

function scatterTable(block: ScatterData, ctx: RenderContext, caption: string): string {
  const metrics = scatterMetrics(block);
  const colorHead =
    block.color === undefined
      ? ""
      : `<th scope="col">${esc(block.color.replaceAll("_", " "))}</th>`;
  const head = `<tr><th scope="col">${esc(block.column.replaceAll("_", " "))}</th>${colorHead}${metrics.map((m) => `<th scope="col">${esc(metricOf(ctx, m).label)}</th>`).join("")}</tr>`;
  const colorLabel = colorLabels(block);
  const rows = block.points
    .map((p) => {
      const values = [p.x, p.y, ...(block.size === undefined ? [] : [p.size ?? null])];
      const color = block.color === undefined ? "" : `<td>${esc(colorLabel(p))}</td>`;
      return `<tr><th scope="row">${esc(p.label)}</th>${color}${values.map((v, k) => `<td${langAttr(ctx.data.locale)}>${esc(full(ctx, metrics[k] as string, v))}</td>`).join("")}</tr>`;
    })
    .join("");
  return `<div class="hm-sr"><table><caption>${esc(caption)}</caption><thead>${head}</thead><tbody>${rows}</tbody></table></div>`;
}

function scatterRuntimeData(block: ScatterData, ctx: RenderContext): ChartRuntimeData {
  const points = scatterPoints(block);
  const ordered = scatterOrder(block).map((i) => points[i] as (typeof points)[number]);
  const locale = ctx.data.locale;
  return {
    kind: "scatter",
    swatch: "square",
    headers: ordered.map((p) => p.label),
    ...(block.colors === undefined
      ? {}
      : {
          status: ordered.map(colorLabels(block)),
          colors: ordered.map((p) => block.colors?.[p.group ?? 0]?.slot ?? 0),
        }),
    series: scatterMetrics(block).map((m, k) => {
      const v = ordered.map((p) => (k === 0 ? p.x : k === 1 ? p.y : (p.size ?? null)));
      return {
        label: metricOf(ctx, m).label,
        color: 1,
        v,
        text: v.map((value) => full(ctx, m, value)),
        short: v.map((value) => formatValue(value, metricOf(ctx, m), locale, "compact")),
      };
    }),
  };
}

function positions(block: ChartBlock, ctx: RenderContext): string[] {
  if (block.axis.kind !== "time") return barCategories(block as BarData, ctx.data.locale);
  const partial = partialPositions(block, ctx);
  return block.axis.buckets.map((_, i) => bucketName(block, i, ctx, partial));
}

const full = (ctx: RenderContext, metric: string, v: Value | undefined) =>
  formatValue(v ?? null, metricOf(ctx, metric), ctx.data.locale, "full");

export function describeChart(
  input: ChartBlock | PieData | ScatterData | WaterfallData,
  ctx: RenderContext,
): string {
  if (input.type === "waterfall") return describeWaterfall(input, ctx);
  if (isPie(input)) return describePie(input, ctx);
  if (input.type === "scatter") return describeScatter(input, ctx);
  const block = input;
  const axis = block.axis;
  if (axis.kind === "whole") return describeWhole(block, axis.column, ctx);
  const names =
    axis.kind === "time"
      ? axis.buckets.map((b) => formatBucket(b, axis.grain, ctx.data.locale))
      : positions(block, ctx);
  const series = block.series;
  const kind =
    block.type === "bar"
      ? `${block.orientation === "horizontal" ? "Horizontal bar" : "Bar"} chart${block.percent ? ", stacked to 100%" : series.length > 1 ? (block.stack ? ", stacked" : ", grouped") : ""}`
      : `${block.type === "area" ? "Area" : "Line"} chart${block.percent ? ", stacked to 100%" : block.stack ? ", stacked" : ""}`;
  const over =
    block.axis.kind === "time"
      ? `by ${block.axis.grain}, ${formatSpan(block.axis.window, ctx.data.locale)}`
      : `by ${block.axis.column.replaceAll("_", " ")}, ${names.length} ${names.length === 1 ? "category" : "categories"}${block.type === "bar" && block.omittedCategories ? ` of ${names.length + block.omittedCategories}` : ""}`;
  const parts = [`${kind} of ${seriesNames(block)} ${over}.`];
  for (const s of series.slice(0, 3)) {
    const defined = s.values.map((v, i) => ({ v, i })).filter((p) => isNumber(p.v)) as {
      v: number;
      i: number;
    }[];
    if (defined.length === 0) {
      parts.push(`${s.label}: no data.`);
      continue;
    }
    const max = defined.reduce((a, b) => (b.v > a.v ? b : a));
    const min = defined.reduce((a, b) => (b.v < a.v ? b : a));
    const first = defined[0] as { v: number; i: number };
    const last = defined[defined.length - 1] as { v: number; i: number };
    const prefix = series.length > 1 ? `${s.label}: ` : "";
    parts.push(
      block.axis.kind === "time"
        ? `${prefix}from ${full(ctx, s.metric, first.v)} in ${names[first.i]} to ${full(ctx, s.metric, last.v)} in ${names[last.i]}; highest ${full(ctx, s.metric, max.v)} in ${names[max.i]}, lowest ${full(ctx, s.metric, min.v)} in ${names[min.i]}.`
        : `${prefix}highest ${names[max.i]} at ${full(ctx, s.metric, max.v)}, lowest ${names[min.i]} at ${full(ctx, s.metric, min.v)}.`,
    );
  }
  if (series.length > 3) parts.push(`${series.length - 3} more series in the data table.`);
  const partial = partialPositions(block, ctx);
  for (const i of partial.keys()) parts.push(`${bucketLines(block, i, ctx, partial).line}.`);
  const targets = describeTargets(chartTargets(block, ctx), names, ctx);
  if (targets) parts.push(targets);
  const notes = describeNotes(placeNotes(block.axis, block.annotations), ctx);
  if (notes) parts.push(notes);
  return parts.join(" ");
}

function describeWhole(block: ChartBlock, column: string, ctx: RenderContext): string {
  const metric = block.series[0]?.metric ?? "";
  const total = block.totals?.[0];
  const parts = block.series.map(
    (s) =>
      `${s.label} ${full(ctx, s.metric, s.values[0])}${s.share ? ` (${share(ctx, s.share[0])})` : ""}`,
  );
  return `Bar stacked to 100% of ${metricOf(ctx, metric).label} by ${column.replaceAll("_", " ")}${isNumber(total ?? null) ? `, total ${full(ctx, metric, total)}` : ""}. ${parts.length === 0 ? "No data." : `${parts.join("; ")}.`}`;
}

function wholeTable(
  block: ChartBlock,
  column: string,
  ctx: RenderContext,
  caption: string,
): string {
  const lang = langAttr(ctx.data.locale);
  const metric = block.series[0]?.metric ?? "";
  const shared = block.series.some((s) => s.share);
  const rows = block.series
    .map(
      (s) =>
        `<tr><th scope="row">${esc(s.label)}</th><td${lang}>${esc(full(ctx, s.metric, s.values[0]))}</td>${shared ? `<td${lang}>${esc(share(ctx, s.share?.[0]))}</td>` : ""}</tr>`,
    )
    .join("");
  const total = block.totals
    ? `<tr><th scope="row">Total</th><td${lang}>${esc(full(ctx, metric, block.totals[0]))}</td>${shared ? "<td></td>" : ""}</tr>`
    : "";
  return `<div class="hm-sr"><table><caption>${esc(caption)}</caption><thead><tr><th scope="col">${esc(column.replaceAll("_", " "))}</th><th scope="col">${esc(metricOf(ctx, metric).label)}</th>${shared ? '<th scope="col">Share</th>' : ""}</tr></thead><tbody>${rows}${total}</tbody></table></div>`;
}

function seriesNames(block: ChartBlock): string {
  const names: string[] = [];
  block.series.forEach((s, k) => {
    if (s.group === undefined) {
      names.push(s.label);
      return;
    }
    const heading = groupHeading(block, k);
    if (heading === undefined) return;
    const members = block.series.filter((t) => t.group?.index === s.group?.index);
    names.push(`${heading} (${members.map((t) => t.label).join(", ")})`);
  });
  return names.join(", ");
}

const share = (ctx: RenderContext, v: Value | undefined) =>
  formatValue(v ?? null, SHARE, ctx.data.locale, "full");

export function chartTable(
  input: ChartBlock | PieData | ScatterData | WaterfallData,
  ctx: RenderContext,
  caption: string,
): string {
  if (input.type === "waterfall") return waterfallTable(input, ctx, caption);
  if (isPie(input)) return pieTable(input, ctx, caption);
  if (input.type === "scatter") return scatterTable(input, ctx, caption);
  const block = input;
  if (block.axis.kind === "whole") return wholeTable(block, block.axis.column, ctx, caption);
  const names = positions(block, ctx);
  const totals = block.totals;
  const metric = block.series[0]?.metric ?? "";
  const partial = partialPositions(block, ctx);
  const lang = langAttr(ctx.data.locale);
  const total = (i: number) => {
    const text = full(ctx, metric, totals?.[i] ?? null);
    const { note } = totalPartial(block, i) ? bucketLines(block, i, ctx, partial) : {};
    return note ? `<td>${esc(`${text} \u00B7 ${note}`)}</td>` : `<td${lang}>${esc(text)}</td>`;
  };
  const cell = (s: ChartBlock["series"][number], i: number) =>
    s.share
      ? `${full(ctx, s.metric, s.values[i])} (${share(ctx, s.share[i])})`
      : full(ctx, s.metric, s.values[i]);
  const corner =
    block.axis.kind === "time" ? "Period" : esc(block.axis.column.replaceAll("_", " "));
  const head = block.groups
    ? groupedHead(block, corner, totals !== undefined)
    : `<tr><th scope="col">${corner}</th>${block.series.map((s) => `<th scope="col">${esc(s.label)}</th>`).join("")}${totals ? '<th scope="col">Total</th>' : ""}</tr>`;
  const rows = names
    .map(
      (name, i) =>
        `<tr><th scope="row">${esc(name)}</th>${block.series.map((s) => `<td${lang}>${esc(cell(s, i))}</td>`).join("")}${totals ? total(i) : ""}</tr>`,
    )
    .join("");
  const cols = block.groups ? groupedCols(block, totals !== undefined) : "";
  const table = `<div class="hm-sr"><table><caption>${esc(caption)}</caption>${cols}<thead>${head}</thead><tbody>${rows}</tbody></table></div>`;
  return table + targetTable(block, ctx, caption, names);
}

function targetTable(
  block: ChartBlock,
  ctx: RenderContext,
  caption: string,
  names: readonly string[],
): string {
  const targets = chartTargets(block, ctx);
  if (targets === undefined || targets.hidden !== undefined) return "";
  const lang = langAttr(ctx.data.locale);
  const locale = ctx.data.locale;
  const value = (v: Value | undefined) =>
    isNumber(v) ? formatValue(v, targets.metric, locale, "full") : "\u2014";
  const columns = targets.tracks.flatMap((t) => [
    { head: t.label, cell: (i: number) => value(t.values[i]) },
    ...(t.pace?.some(isNumber)
      ? [{ head: `${t.label} pace`, cell: (i: number) => value(t.pace?.[i]) }]
      : []),
    {
      head: `${t.label} attained`,
      cell: (i: number) => {
        const a = t.percent[i];
        return isNumber(a ?? null) ? percentText((a as number) / 100, locale) : "\u2014";
      },
    },
  ]);
  const windowTable = targetWindowTable(targets, caption, ctx);
  if (columns.length === 0) return windowTable;
  const corner =
    block.axis.kind === "time" ? "Period" : esc(block.axis.column.replaceAll("_", " "));
  const rows = names
    .map(
      (name, i) =>
        `<tr><th scope="row">${esc(name)}</th>${columns.map((c) => `<td${lang}>${esc(c.cell(i))}</td>`).join("")}</tr>`,
    )
    .join("");
  return `<div class="hm-sr"><table><caption>${esc(`${caption}: ${targets.label}`)}</caption><thead><tr><th scope="col">${corner}</th>${columns.map((c) => `<th scope="col">${esc(c.head)}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table></div>${windowTable}`;
}

function targetWindowTable(targets: ChartTargets, caption: string, ctx: RenderContext): string {
  const w = targets.window;
  if (w === undefined) return "";
  const locale = ctx.data.locale;
  const value = (v: Value | undefined) =>
    isNumber(v) ? formatValue(v, targets.metric, locale, "full") : "\u2014";
  const a = w.percent;
  const cells = [
    ["Target", value(w.value)],
    ...(isNumber(w.pace ?? null) ? [["Pace to date", value(w.pace)]] : []),
    ["Attained", isNumber(a) ? percentText(a / 100, locale) : "\u2014"],
  ] as const;
  const lang = langAttr(locale);
  return `<div class="hm-sr"><table><caption>${esc(`${caption}: ${targets.label} for the period`)}</caption><thead><tr>${cells.map(([h]) => `<th scope="col">${h}</th>`).join("")}</tr></thead><tbody><tr>${cells.map(([, c]) => `<td${lang}>${esc(c)}</td>`).join("")}</tr></tbody></table></div>`;
}

function groupedHead(block: ChartBlock, corner: string, total: boolean): string {
  const top: string[] = [`<th scope="col" rowspan="2">${corner}</th>`];
  const members: string[] = [];
  block.series.forEach((s, k) => {
    if (s.group === undefined) {
      top.push(`<th scope="col" rowspan="2">${esc(s.label)}</th>`);
      return;
    }
    members.push(`<th scope="col">${esc(s.label)}</th>`);
    const heading = groupHeading(block, k);
    if (heading === undefined) return;
    const size = block.series.filter((t) => t.group?.index === s.group?.index).length;
    top.push(`<th scope="colgroup" colspan="${size}">${esc(heading)}</th>`);
  });
  if (total) top.push('<th scope="col" rowspan="2">Total</th>');
  return `<tr>${top.join("")}</tr><tr>${members.join("")}</tr>`;
}

function groupedCols(block: ChartBlock, total: boolean): string {
  const cols = ["<colgroup><col></colgroup>"];
  block.series.forEach((s, k) => {
    if (s.group === undefined) {
      cols.push("<colgroup><col></colgroup>");
      return;
    }
    if (groupHeading(block, k) === undefined) return;
    const size = block.series.filter((t) => t.group?.index === s.group?.index).length;
    cols.push(`<colgroup span="${size}"></colgroup>`);
  });
  if (total) cols.push("<colgroup><col></colgroup>");
  return cols.join("");
}

function totalPartial(block: ChartBlock, i: number): boolean {
  return (
    (block.totals === undefined || isNumber(block.totals[i])) &&
    block.series.some((s) => isNumber(s.values[i]) && (s.partial ?? []).some((p) => p.index === i))
  );
}

export interface ChartRuntimeData {
  kind: "line" | "bar" | "pie" | "scatter";
  swatch: "line" | "square";
  colors?: number[];
  cuts?: number[];
  groups?: string[];
  ordered?: true;
  headers: string[];
  series: {
    label: string;
    color: number | string;
    group?: number;
    name?: string;
    v: Value[];
    text: string[];
    short: string[];
    y?: Value[];
    pct?: string[];
    partial?: number[];
  }[];
  total?: string[];
  heads?: string[];
  status?: string[];
  totalStatus?: string[];
  targets?: TargetRuntime[];
  notes?: NoteRuntime[];
  /** The key a reader picks with each position, null where none (BlockCommon.pick). */
  keys?: (string | null)[];
}

export function chartRuntimeData(
  input: ChartBlock | PieData | ScatterData | WaterfallData,
  ctx: RenderContext,
): ChartRuntimeData {
  if (input.type === "waterfall") return waterfallRuntimeData(input, ctx);
  if (isPie(input)) return pieRuntimeData(input, ctx);
  if (input.type === "scatter") return scatterRuntimeData(input, ctx);
  const block = input;
  const locale = ctx.data.locale;
  const stacked =
    block.percent === true ||
    (block.stack === true && (block.series.length > 1 || block.totals !== undefined));
  const plotted = block.type === "bar" ? undefined : plottedValues(block);
  const metric = metricOf(ctx, block.series[0]?.metric ?? "");
  const partial = partialPositions(block, ctx);
  const lines =
    block.axis.kind === "time"
      ? block.axis.buckets.map((_, i) => bucketLines(block, i, ctx, partial))
      : undefined;
  const paints = seriesPaints(ctx.theme, block.series, block.groups?.length);
  const color = (k: number) => {
    if (block.type === "bar" && block.otherParts !== undefined && k === block.series.length - 1) {
      return 0;
    }
    const slot = (paints[k] as SeriesPaint).stroke.slice(1);
    return /^\d+$/.test(slot) ? Number(slot) : slot;
  };
  return {
    kind: block.type === "bar" ? "bar" : "line",
    swatch: block.type === "line" ? "line" : "square",
    headers: lines ? lines.map((l) => l.date) : positions(block, ctx),
    ...(lines && partial.size > 0 ? { status: lines.map((l) => l.status ?? "") } : {}),
    ...(block.groups ? { groups: block.groups.map((g) => g.label) } : {}),
    ...(block.ordered ? { ordered: true as const } : {}),
    series: block.series.map((s, k) => ({
      label: s.label,
      color: color(k),
      ...(s.group === undefined ? {} : { group: s.group.index }),
      ...(seriesName(block, k) === s.label ? {} : { name: seriesName(block, k) }),
      v: s.values,
      text: s.values.map((v) => full(ctx, s.metric, v)),
      short:
        block.type === "bar"
          ? s.values.map((v) => formatValue(v, metricOf(ctx, s.metric), locale, "compact"))
          : s.values.map((_, i) => readoutValue(block, k, i, ctx)),
      ...(plotted && stacked ? { y: plotted[k] as Value[] } : {}),
      ...(stacked && s.share ? { pct: s.share.map((v) => share(ctx, v)) } : {}),
      ...(s.partial?.length && ctx.data.metrics[s.metric]?.nature !== "point"
        ? { partial: s.partial.map((p) => p.index) }
        : {}),
    })),
    ...(stacked && block.totals
      ? { total: block.totals.map((v) => full(ctx, block.series[0]?.metric ?? "", v)) }
      : stacked
        ? {
            total: (block.series[0]?.values ?? []).map((_, i) => {
              const vals = block.series.map((s) => s.values[i]).filter(isNumber);
              return vals.length === 0
                ? "\u2014"
                : formatValue(
                    vals.reduce((a, b) => a + b, 0),
                    metric,
                    locale,
                    "full",
                  );
            }),
          }
        : {}),
    ...(block.type !== "bar" && block.stack && block.totals
      ? { heads: block.axis.buckets.map((_, i) => readoutHead(block, i, ctx)) }
      : {}),
    ...(lines && stacked && partial.size > 0
      ? {
          totalStatus: lines.map((l, i) => (totalPartial(block, i) ? (l.status ?? "") : "")),
        }
      : {}),
    ...goalRows(block, ctx),
    ...noteRows(block, ctx),
    ...(block.type === "bar" && block.pick ? { keys: block.pick.keys } : {}),
  };
}

function noteRows(block: ChartBlock, ctx: RenderContext): { notes?: NoteRuntime[] } {
  const placed = placeNotes(block.axis, block.annotations);
  return placed.length === 0 ? {} : { notes: noteRuntime(placed, ctx) };
}

function goalRows(block: ChartBlock, ctx: RenderContext): { targets?: TargetRuntime[] } {
  const n = positions(block, ctx).length;
  const targets = targetRuntime(chartTargets(block, ctx), n, ctx);
  return targets === undefined ? {} : { targets };
}

function describeWaterfall(block: WaterfallData, ctx: RenderContext): string {
  const metric = metricOf(ctx, block.metric);
  const bars = waterfallBars(block, ctx);
  if (bars.length === 0) {
    return `Waterfall chart of ${metric.label}: ${waterfallEmptyText(block, ctx).toLowerCase()}.`;
  }
  if (bars.length === 1) {
    return `Waterfall chart of ${metric.label}: ${waterfallEmptyText(block, ctx).toLowerCase()}; it is ${full(ctx, block.metric, bars[0]?.value)} at the end.`;
  }
  const [first, ...rest] = bars;
  const last = rest.pop();
  const steps = rest.map((b) => `${b.label} ${waterfallText(b, block, ctx, "full")}`).join(", ");
  return [
    `Waterfall chart of ${metric.label} from ${full(ctx, block.metric, first?.value)} at the start to ${full(ctx, block.metric, last?.value)} at the end.`,
    `${steps}.`,
  ].join(" ");
}

function waterfallTable(block: WaterfallData, ctx: RenderContext, caption: string): string {
  const metric = metricOf(ctx, block.metric);
  const lang = langAttr(ctx.data.locale);
  const rows = waterfallBars(block, ctx)
    .map(
      (b) =>
        `<tr><th scope="row">${esc(b.heading)}</th><td${lang}>${esc(waterfallText(b, block, ctx, "full"))}</td><td${lang}>${esc(full(ctx, block.metric, b.to))}</td></tr>`,
    )
    .join("");
  return `<div class="hm-sr"><table><caption>${esc(caption)}</caption><thead><tr><th scope="col">Bar</th><th scope="col">Value</th><th scope="col">${esc(metric.label)} after</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

function waterfallRuntimeData(block: WaterfallData, ctx: RenderContext): ChartRuntimeData {
  const metric = metricOf(ctx, block.metric);
  const bars = waterfallBars(block, ctx);
  const locale = ctx.data.locale;
  const level = bars.map((b) => b.to);
  const changes = bars.map((b) => (b.kind === "opening" || b.kind === "closing" ? null : b.value));
  return {
    kind: "bar",
    swatch: "square",
    headers: bars.map((b) => b.heading),
    series: [
      {
        label: metric.label,
        color: 1,
        v: level,
        text: level.map((v) => full(ctx, block.metric, v)),
        short: level.map((v) => formatValue(v, metric, locale, "compact")),
      },
      {
        label: "Change",
        color: 0,
        v: changes,
        text: bars.map((b, i) => (changes[i] === null ? "" : waterfallText(b, block, ctx, "full"))),
        short: bars.map((b, i) =>
          changes[i] === null ? "" : waterfallText(b, block, ctx, "compact"),
        ),
      },
    ],
  };
}

function describePie(block: PieData, ctx: RenderContext): string {
  const metric = metricOf(ctx, block.metric);
  const items = pieItems(block);
  const kind = block.type === "donut" ? "Donut chart" : "Pie chart";
  const by = block.column.replaceAll("_", " ");
  if (items.length === 0 || block.whole === 0) {
    const note = pieNote(block, ctx);
    const total = isNumber(block.total) ? `, total ${full(ctx, block.metric, block.total)}` : "";
    return [
      `${kind} of ${metric.label} by ${by}: ${pieEmptyText(block, ctx).toLowerCase()}${total}.`,
      ...(note ? [note] : []),
    ].join(" ");
  }
  const slices = items
    .map((i) => `${i.label} ${share(ctx, i.share)} (${full(ctx, block.metric, i.value)})`)
    .join(", ");
  const note = pieNote(block, ctx);
  return [
    `${kind} of ${metric.label} by ${by}, ${items.length} ${items.length === 1 ? "slice" : "slices"}, total ${full(ctx, block.metric, block.total)}.`,
    `${slices}.`,
    ...(note ? [note] : []),
  ].join(" ");
}

function pieTable(block: PieData, ctx: RenderContext, caption: string): string {
  const metric = metricOf(ctx, block.metric);
  const lang = langAttr(ctx.data.locale);
  const rows = pieItems(block)
    .map(
      (i) =>
        `<tr><th scope="row">${esc(i.label)}</th><td${lang}>${esc(full(ctx, block.metric, i.value))}</td><td${lang}>${esc(share(ctx, i.share))}</td></tr>`,
    )
    .join("");
  return `<div class="hm-sr"><table><caption>${esc(caption)}</caption><thead><tr><th scope="col">${esc(block.column.replaceAll("_", " "))}</th><th scope="col">${esc(metric.label)}</th><th scope="col">Share</th></tr></thead><tbody>${rows}</tbody><tfoot><tr><th scope="row">Total</th><td${lang}>${esc(full(ctx, block.metric, block.total))}</td><td></td></tr></tfoot></table></div>`;
}

function pieRuntimeData(block: PieData, ctx: RenderContext): ChartRuntimeData {
  const metric = metricOf(ctx, block.metric);
  const items = pieItems(block);
  return {
    kind: "pie",
    swatch: "square",
    headers: items.map((i) => i.label),
    colors: items.map((i) => (i.color === "context" ? 0 : Number(i.color.slice(1)))),
    cuts: pieCuts(block),
    series: [
      {
        label: metric.label,
        color: 1,
        v: items.map((i) => i.value),
        text: items.map((i) => full(ctx, block.metric, i.value)),
        short: items.map((i) => formatValue(i.value, metric, ctx.data.locale, "compact")),
        pct: items.map((i) => share(ctx, i.share)),
      },
    ],
    ...(block.pick ? { keys: block.pick.keys } : {}),
  };
}
