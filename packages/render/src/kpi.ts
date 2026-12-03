import { fraction, isNumber, metricOf, type RenderContext, withheldText } from "./chart.js";
import type { DashboardData, KpiData, LineData, MetricInfo } from "./compiler/dashboard-data.js";
import {
  dataThrough,
  formatBucket,
  formatChange,
  formatDate,
  formatPreviousSpan,
  formatReadAt,
  formatRelation,
  formatSpan,
  formatTrailingSpan,
  formatValue,
  parseDate,
} from "./format.js";
import { textWidth, wrapLines } from "./measure.js";
import { bucketLines, partialPositions, timeOf } from "./partial.js";
import { esc, langAttr, r, scriptJson } from "./svg.js";
import { attainmentPercent, hiddenParts, kpiJudgement, kpiMeter, percentText } from "./target.js";
import { unfilteredNote } from "./unfiltered.js";

/** A KPI's change against its comparison, as its card shows it. */
export interface KpiDelta {
  text: string;
  direction: "up" | "down" | "flat";
  judged: "good" | "bad" | "neutral";
}

export function kpiDelta(
  block: KpiData,
  metric: Pick<MetricInfo, "format" | "better">,
  locale: string,
): KpiDelta | undefined {
  if (block.value === null || block.previousValue === undefined || block.previousValue === null) {
    return undefined;
  }
  const kind = block.changeKind ?? (metric.format.type === "percent" ? "points" : "relative");
  const raw = kind === "points" ? (block.changePct ?? block.change) : block.changePct;
  const text = formatChange(raw, kind, locale);
  if (text === undefined || !isNumber(raw)) return undefined;
  const direction = raw > 0 ? "up" : raw < 0 ? "down" : "flat";
  const judged =
    direction === "flat" || metric.better === "neutral"
      ? "neutral"
      : (direction === "up") === (metric.better === "up")
        ? "good"
        : "bad";
  return { text, direction, judged };
}

export function kpiFigure(
  block: KpiData,
  ctx: RenderContext,
): { value: string; change?: string; arrow: string } {
  const locale = ctx.data.locale;
  const metric = metricOf(ctx, block.metric);
  const value = formatValue(block.value, metric, locale, "headline");
  const change = kpiDelta(block, metric, locale);
  if (change === undefined) return { value, arrow: "" };
  const arrow = change.direction === "up" ? "\u25B2" : change.direction === "down" ? "\u25BC" : "";
  return { value, change: change.text, arrow };
}

/**
 * The period line a strip of KPIs shares on phones, such as "12 months to Oct 30, 2026 · vs a year
 * earlier", when every KPI covers the same span and compares with the same one.
 */
export function stripPeriod(kpis: readonly KpiData[], data: DashboardData): string | undefined {
  const [first] = kpis;
  const current = first?.current;
  const previous = first?.previous;
  if (current === undefined || previous === undefined) return undefined;
  const same = kpis.every(
    (k) =>
      k.currentAt === undefined &&
      k.previousAt === undefined &&
      k.current?.start === current.start &&
      k.current.end === current.end &&
      k.previous?.start === previous.start &&
      k.previous.end === previous.end,
  );
  if (!same) return undefined;
  const relation = formatRelation(previous, current, data.locale).text;
  const shown = data.period.current;
  if (shown !== undefined && shown.start === current.start && shown.end === current.end) {
    return `Compared with ${relation}`;
  }
  return `${formatTrailingSpan(current, data.asOf, data.locale)} \u00B7 vs ${relation}`;
}

/**
 * A KPI's note on phones, as segments a line may break between. inStrip is true when the strip's
 * period line already names the span and the comparison.
 */
export function kpiNoteSegments(block: KpiData, ctx: RenderContext, inStrip: boolean): string[][] {
  const { data } = ctx;
  const locale = data.locale;
  const metric = metricOf(ctx, block.metric);
  const lower = metric.better === "down" ? [["lower is better"]] : [];
  if (block.presetOnly === true) return [[withheldText(block.singleOnly)], ...lower];
  if (block.value === null) return [["No data in this period"], ...lower];
  const { current, previous, previousValue, currentAt, previousAt } = block;
  const compared = previous !== undefined && previousValue !== undefined;
  const segments = inStrip
    ? []
    : currentAt !== undefined
      ? [[formatReadAt(current, currentAt, locale).at]]
      : current !== undefined
        ? [[formatTrailingSpan(current, data.asOf, locale)]]
        : compared
          ? []
          : [["All time"]];
  const read =
    compared && previousAt !== undefined
      ? formatReadAt(previous, previousAt, locale, currentAt)
      : undefined;
  if (compared && previousValue === null) {
    segments.push([
      `No ${read?.at ?? formatPreviousSpan(previous, current, locale)} data to compare`,
    ]);
  } else if (compared) {
    const value = formatValue(previousValue, metric, locale, "headline");
    const relation =
      read !== undefined
        ? { text: read.phrase, range: false }
        : current === undefined || currentAt !== undefined
          ? { text: formatPreviousSpan(previous, current, locale), range: true }
          : formatRelation(previous, current, locale);
    segments.push(
      inStrip ? [`vs ${value}`] : [`vs ${value}`, `${relation.range ? "in " : ""}${relation.text}`],
    );
  }
  const cutoff = cutoffNote(block, ctx);
  if (cutoff !== undefined) segments.push([cutoff]);
  return [...segments, ...lower];
}

function cutoffNote(block: KpiData, ctx: RenderContext): string | undefined {
  const endAt = block.current?.endAt ?? block.throughAt;
  if (endAt === undefined || block.value === null) return undefined;
  const { locale } = ctx.data;
  const shown = ctx.data.period.current;
  const day = (date: string) => parseDate(date).getTime() / 86_400_000;
  const through = dataThrough(ctx.data);
  const pageDay =
    shown === undefined
      ? through && day(through.day)
      : shown.endAt === undefined
        ? day(shown.end) - 1
        : day(shown.endAt.slice(0, 10));
  if (pageDay === undefined) return undefined;
  const behind = Math.round(pageDay - day(endAt.slice(0, 10)));
  return behind > 0
    ? `data through ${formatDate(endAt.slice(0, 10), locale)}, ${timeOf(endAt, locale)} \u00B7 ${behind} ${behind === 1 ? "day" : "days"} behind`
    : `in progress (through ${timeOf(endAt, locale)})`;
}

const CHECK_WIDTHS = [147, 326];
const TILE_TEXT_AT_320 = 111;
const TILE_WIDTHS = [TILE_TEXT_AT_320, ...CHECK_WIDTHS];

const cutAt = (label: string, widths: readonly number[]) =>
  widths.some((width) => wrapLines(label, width, { size: 12 }, 2).cut);

/** Whether a KPI label needs more than two lines on phones at the widths `hatchmark check` measures. */
export function kpiLabelOverflows(label: string): boolean {
  return cutAt(label, CHECK_WIDTHS);
}

export function renderKpi(block: KpiData, ctx: RenderContext, inStrip = false): string {
  const locale = ctx.data.locale;
  const lang = langAttr(locale);
  const metric = metricOf(ctx, block.metric);
  const label = block.title ?? metric.label;
  const value = formatValue(block.value, metric, locale, "headline");
  const change = kpiDelta(block, metric, locale);
  let delta = "";
  if (change !== undefined) {
    const { text: changeText, direction, judged } = change;
    const arrow = direction === "up" ? "\u25B2" : direction === "down" ? "\u25BC" : "";
    const spoken =
      direction === "flat"
        ? "no change"
        : `${direction}${judged === "neutral" ? "" : `, ${judged === "good" ? "better" : "worse"}`}`;
    delta = `<span class="hm-delta hm-${judged}">${arrow ? `<span aria-hidden="true">${arrow}</span>\u2009` : ""}${esc(changeText)}<span class="hm-sr"${lang ? ' lang="en"' : ""}> (${spoken})</span></span>`;
  }
  const shown = ctx.data.period.current;
  const currentAt =
    block.currentAt !== undefined
      ? formatReadAt(block.current, block.currentAt, locale).at
      : block.current === undefined
        ? undefined
        : formatSpan(block.current, locale);
  const own =
    block.current !== undefined &&
    shown !== undefined &&
    (block.current.start !== shown.start || block.current.end !== shown.end)
      ? `${currentAt} \u00B7 `
      : "";
  let note: string;
  if (block.presetOnly === true) note = withheldText(block.singleOnly);
  else if (block.value === null) note = "No data in this period";
  else if (block.previous === undefined || block.previousValue === undefined) {
    note = currentAt ?? "All time";
  } else {
    const read =
      block.previousAt === undefined
        ? undefined
        : formatReadAt(block.previous, block.previousAt, locale, block.currentAt);
    const span = read?.at ?? formatPreviousSpan(block.previous, block.current, locale);
    note =
      block.previousValue === null
        ? `${own}No ${span} data to compare`
        : `${own}vs ${formatValue(block.previousValue, metric, locale, "headline")} ${read?.phrase ?? `in ${span}`}`;
  }
  const cutoff = cutoffNote(block, ctx);
  if (cutoff !== undefined) note += ` \u00B7 ${cutoff}`;
  if (metric.better === "down") note += " \u00B7 lower is better";
  let spark = "";
  let runtime = "";
  let table = "";
  const values = block.sparkline?.values ?? [];
  const defined = values.filter(isNumber);
  if (defined.length > 1) {
    const lo = Math.min(...defined);
    const hi = Math.max(...defined);
    const x = (i: number) => (i / (values.length - 1)) * 100;
    const y = (v: number) => (hi === lo ? 12 : 22 - fraction(v, lo, hi) * 20);
    let d = "";
    let pen = false;
    values.forEach((v, i) => {
      if (!isNumber(v)) {
        pen = false;
        return;
      }
      d += `${pen ? "L" : "M"}${r(x(i))},${r(y(v))}`;
      pen = true;
    });
    const sparkline = block.sparkline as NonNullable<KpiData["sparkline"]>;
    const end = values.findLastIndex(isNumber);
    const last = values[end];
    const { pointRadius, pointRing } = ctx.theme.partial;
    const dot = (color: "c1" | "card", width: number) =>
      `<path d="M${r(x(end))},${r(y(last as number))}h0"${ctx.paint.attrs("none", color)} stroke-width="${width}" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`;
    const sparkEnd =
      isNumber(last) && sparkline.partial?.some((p) => p.index === end)
        ? dot("c1", 2 * pointRadius + pointRing) + dot("card", 2 * pointRadius - pointRing)
        : "";
    const asLine: LineData = {
      type: "line",
      id: block.id,
      span: block.span,
      axis: {
        kind: "time",
        grain: sparkline.grain,
        buckets: sparkline.buckets,
        window: { start: sparkline.buckets[0] ?? "", end: sparkline.buckets.at(-1) ?? "" },
      },
      series: [
        {
          key: block.metric,
          metric: block.metric,
          label,
          values,
          ...(sparkline.partial ? { partial: sparkline.partial } : {}),
        },
      ],
    };
    const partial = partialPositions(asLine, ctx);
    const lines = sparkline.buckets.map((_, i) => bucketLines(asLine, i, ctx, partial));
    const headers = lines.map((l) => l.date);
    const named = sparkline.buckets.map((b) => formatBucket(b, sparkline.grain, locale));
    const partialLine = [...partial.keys()].map((i) => lines[i]?.line).at(-1);
    const text = values.map((v) => formatValue(v, metric, locale, "full"));
    table = `<div class="hm-sr"><table><caption>${esc(`${label} by ${sparkline.grain}`)}</caption><thead><tr><th scope="col">Period</th><th scope="col">${esc(label)}</th></tr></thead><tbody>${lines.map((l, i) => `<tr><th scope="row">${esc(l.line)}</th><td${lang}>${esc(text[i] as string)}</td></tr>`).join("")}</tbody></table></div>`;
    const geometry = `data-hm-kind="line" data-hm-x="0,100,${values.length}" data-hm-y="${hi === lo ? `${lo},${lo + 1},12,12` : `${lo},${hi},22,2`}" data-hm-plot="0,0,100,24"`;
    spark = `<svg class="hm-spark" viewBox="0 0 100 24" preserveAspectRatio="none" overflow="visible" tabindex="0" role="img" aria-label="${esc(`${label} by ${sparkline.grain}, ${named[0]} to ${named.at(-1)}${partialLine ? `; ${partialLine}` : ""}`)}" ${geometry}><path d="${d}"${ctx.paint.attrs("none", "c1")} stroke-width="1.5" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>${sparkEnd}</svg>`;
    runtime = `<script type="application/json">${scriptJson({
      kind: "line",
      headers,
      ...(partial.size > 0 ? { status: lines.map((l) => l.status ?? "") } : {}),
      series: [
        {
          label,
          color: 1,
          v: values,
          text,
          short: values.map((v) => formatValue(v, metric, locale, "compact")),
        },
      ],
    })}</script>`;
  }
  const labelTitle = cutAt(label, TILE_WIDTHS) ? ` title="${esc(label)}"` : "";
  return [
    `<div class="hm-kpi" style="--span:${block.span}"${block.height && block.height !== "default" ? ` data-hm-height="${block.height}"` : ""}${runtime ? ` data-hm-chart="${esc(block.id)}"` : ""}>`,
    runtime,
    metric.description
      ? `<div class="hm-kpi-label"${labelTitle}><button type="button" class="hm-kpi-about" aria-describedby="hm-${esc(block.id)}-about" aria-controls="hm-${esc(block.id)}-about" aria-expanded="false"><span class="hm-kpi-lt">${esc(label)}</span></button></div><div class="hm-kpi-desc" role="tooltip" id="hm-${esc(block.id)}-about">${esc(metric.description)}</div>`
      : `<div class="hm-kpi-label"${labelTitle}>${esc(label)}</div>`,
    `<div class="hm-kpi-figure"${lang}><span class="hm-kpi-value${block.value === null ? " hm-null" : ""}">${esc(value)}</span>${delta}</div>`,
    `<div class="hm-kpi-note">${esc(note)}</div>`,
    `<div class="hm-kpi-note-m">${kpiNoteSegments(block, ctx, inStrip)
      .map((parts) => `<span>${parts.map((part) => `<span>${esc(part)}</span>`).join(" ")}</span>`)
      .join(" ")}</div>`,
    spark,
    kpiTarget(block, ctx),
    unfilteredNote(block),
    table,
    "</div>",
  ].join("");
}

export const KPI_SPARK_COLUMN = 96;
export const KPI_GOAL_STEP = 4;
export const KPI_GOAL_MIN = 160;
export const KPI_GOAL_MAX = 324;

function kpiTarget(block: KpiData, ctx: RenderContext): string {
  const target = block.target;
  if (target === undefined) return "";
  const locale = ctx.data.locale;
  const lang = langAttr(locale);
  const metric = metricOf(ctx, block.metric);
  const value = (v: number) => formatValue(v, metric, locale, "headline");
  const muted = (text: string) => `<span class="hm-kt-muted">${esc(text)}</span>`;
  const shell = (
    state: string,
    lead: string,
    goal: string[],
    extra: { fill?: string; spoken?: string; plain?: [string, string]; paced?: boolean } = {},
  ) => {
    const hide = extra.spoken === undefined ? "" : ' aria-hidden="true"';
    const note = goal.join(" · ");
    const target = extra.plain === undefined ? undefined : goal.at(-1);
    const [strong, rest] = extra.plain ?? ["", ""];
    const need =
      target === undefined
        ? Infinity
        : textWidth(strong, { size: 12, weight: 500 }) +
          textWidth(strong ? ` ${rest}` : rest, { size: 12 }) +
          16 +
          textWidth(target, { size: 12 });
    const room = Math.max(KPI_GOAL_MIN, Math.ceil(need / KPI_GOAL_STEP) * KPI_GOAL_STEP);
    const part = (text: string, i: number) => {
      const kind =
        extra.paced && i === 0
          ? "hm-kt-p"
          : target !== undefined && i === goal.length - 1
            ? "hm-kt-g"
            : "";
      return `<span${kind ? ` class="${kind}"` : ""}>${esc(text)}</span>`;
    };
    return [
      `<div class="hm-kt" data-hm-t="${state}"${room <= KPI_GOAL_MAX ? ` data-hm-gw="${room}"` : ""}>`,
      extra.spoken === undefined ? "" : `<div class="hm-sr">${esc(extra.spoken)}</div>`,
      `<div class="hm-kt-row"${hide}><span class="hm-kt-lead">${lead}</span>${target === undefined ? "" : `<span class="hm-kt-gm"${lang}>${esc(target)}</span>`}</div>`,
      `<div class="hm-kt-bar" aria-hidden="true">${extra.fill ?? ""}</div>`,
      `<div class="hm-kt-note"${hide}${note ? `${lang} title="${esc(note)}"` : ""}>${goal.map(part).join('<span class="hm-kt-sep"> · </span>')}</div>`,
      "</div>",
    ].join("");
  };
  if (target.hidden !== undefined) {
    const { lead, reason } = hiddenParts(target.label, target.hidden);
    return shell("none", muted(lead), [`${reason.charAt(0).toUpperCase()}${reason.slice(1)}`]);
  }
  if (!isNumber(target.value))
    return shell("none", muted(`No ${target.label} for this period`), []);
  const pace = target.pace;
  const goal = [
    ...(isNumber(pace ?? null) ? [`Pace ${value(pace as number)}`] : []),
    `${target.label} ${value(target.value)}`,
  ];
  const paced = isNumber(pace ?? null);
  const judged = kpiJudgement(block.value, target, metric.better);
  if (judged === undefined) {
    const lead = "No value to compare with the target";
    return shell("none", muted(lead), goal, { plain: ["", lead] });
  }
  const actual = block.value as number;
  const against = pace ?? target.value;
  const named = isNumber(pace ?? null) ? "pace" : "target";
  const tone = judged === "behind" ? " hm-bad" : judged === "neutral" ? "" : " hm-good";
  const percent = attainmentPercent(actual, against);
  const gap = actual - against;
  const meter = kpiMeter(actual, against);
  const fill =
    meter === undefined
      ? ""
      : [
          `<span class="hm-kt-fill" style="width:${r(meter.fill * 100)}%"></span>`,
          meter.surplus > 0
            ? `<span class="hm-kt-plus" style="left:${r(meter.tick * 100)}%;width:${r(meter.surplus * 100)}%"></span>`
            : "",
          `<span class="hm-kt-tick" style="left:${r(meter.tick * 100)}%"></span>`,
        ].join("");
  const amount =
    percent === null
      ? metric.format.type === "percent"
        ? (formatChange(Math.abs(gap), "points", locale) ?? "").replace(/^\+/, "")
        : value(Math.abs(gap))
      : percent === 100
        ? "less than 1%"
        : percentText(Math.abs(percent - 100) / 100, locale);
  const phrase = `its ${value(against)} ${isNumber(pace ?? null) ? "pace" : target.label}`;
  const relation =
    gap === 0
      ? `level with ${phrase}`
      : metric.better === "up"
        ? `${amount} ${gap > 0 ? "ahead of" : "behind"} ${phrase}`
        : `${amount} ${gap > 0 ? "above" : "below"} ${phrase}${metric.better === "down" ? ", lower is better" : ""}`;
  const spoken = `${metric.label} is ${relation}${isNumber(pace ?? null) ? `; ${target.label} ${value(target.value)}` : ""}`;
  if (percent === null) {
    const lead = against <= 0 ? "Target is zero or below" : "No attainment";
    return shell(judged, muted(lead), goal, { fill, spoken, plain: ["", lead] });
  }
  const attained = percentText(percent / 100, locale);
  const of = paced ? `of ${value(pace as number)} pace` : `of ${named}`;
  return shell(
    judged,
    `<span class="hm-kt-att${tone}"${lang}>${esc(attained)}</span> <span class="hm-kt-muted hm-kt-of">of ${paced ? `<span class="hm-kt-pv"${lang}>${esc(value(pace as number))} </span>` : ""}${named}</span>`,
    goal,
    { fill, spoken, plain: [attained, of], paced },
  );
}
