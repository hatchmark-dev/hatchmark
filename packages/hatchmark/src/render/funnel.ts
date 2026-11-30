import type { FunnelData } from "../compiler/dashboard-data.js";
import { isNumber, lowerFirst, metricOf, type RenderContext, withheldText } from "./chart.js";
import { formatSpan, formatValue } from "./format.js";
import { esc, langAttr } from "./svg.js";
import { sizeCss, type Theme } from "./theme.js";

export function funnelHeading(
  block: FunnelData,
  ctx: RenderContext,
): { title: string; subtitle: string } {
  const first = metricOf(ctx, block.steps[0]?.metric ?? "").label;
  const last = lowerFirst(metricOf(ctx, block.steps.at(-1)?.metric ?? "").label);
  const what = `${first} to ${last}`;
  const span = block.window && !block.empty ? formatSpan(block.window, ctx.data.locale) : undefined;
  return {
    title: block.title ?? what,
    subtitle: [block.title ? what : undefined, span].filter(Boolean).join(", "),
  };
}

/** The step after the largest step-over-step drop, when there are two drops or more to compare. */
export function funnelWorstStep(block: FunnelData): number | undefined {
  let worst: number | undefined;
  let lowest = 1;
  let drops = 0;
  block.steps.forEach((step, i) => {
    if (!isNumber(step.fromPrevious)) return;
    drops++;
    if (step.fromPrevious < lowest) {
      lowest = step.fromPrevious;
      worst = i;
    }
  });
  return drops >= 2 ? worst : undefined;
}

/** The note under each row: its share of the step before, the largest drop, and on the last row the share of the first. */
export function funnelNotes(
  block: FunnelData,
  ctx: RenderContext,
): { step: string; worst: boolean; overall: string }[] {
  const share = (v: number) =>
    formatValue(
      v,
      { format: { type: "percent", decimals: Math.abs(v) < 0.1 ? 2 : 1 } },
      ctx.data.locale,
      "full",
    );
  const label = (i: number) => lowerFirst(metricOf(ctx, block.steps[i]?.metric ?? "").label);
  const worstStep = funnelWorstStep(block);
  const last = block.steps.length - 1;
  return block.steps.map((s, i) => {
    const worst = i === worstStep && isNumber(s.fromPrevious);
    const step = isNumber(s.fromPrevious)
      ? [
          `${share(s.fromPrevious)} of ${label(i - 1)}`,
          ...(worst ? [`${share(1 - s.fromPrevious)} drop off here`] : []),
        ].join(" \u00B7 ")
      : "";
    const overall =
      i === last && last >= 2 && isNumber(block.overall)
        ? `${share(block.overall)} of ${label(0)} overall`
        : "";
    return { step, worst, overall };
  });
}

export function renderFunnel(block: FunnelData, ctx: RenderContext): string {
  const first = metricOf(ctx, block.steps[0]?.metric ?? "");
  const lang = langAttr(ctx.data.locale);
  const why = block.withheld
    ? withheldText(
        block.withheld.singleOnly,
        block.withheld.metrics.map((m) => metricOf(ctx, m).label),
      )
    : block.empty === "no_complete_day"
      ? "No complete day yet"
      : block.empty || block.steps.every((s) => !s.value)
        ? `No ${lowerFirst(first.label)} in this period`
        : undefined;
  if (why !== undefined) {
    return `<div class="hm-funnel"><p class="hm-fn-empty">${esc(why)}</p></div>`;
  }
  const peak = Math.max(0, ...block.steps.map((s) => (isNumber(s.value) ? s.value : 0)));
  const notes = funnelNotes(block, ctx);
  const rows = block.steps.map((step, i) => {
    const metric = metricOf(ctx, step.metric);
    const width = isNumber(step.value) && peak > 0 ? (Math.max(0, step.value) / peak) * 100 : 0;
    const bar =
      width > 0 ? `<i class="hm-b-c1" style="width:${Math.round(width * 10) / 10}%"></i>` : "";
    const note = notes[i];
    const parts = [
      note?.step ? `<span${note.worst ? ' class="hm-fn-worst"' : ""}>${esc(note.step)}</span>` : "",
      note?.overall ? `<span>${esc(note.overall)}</span>` : "",
    ].filter(Boolean);
    const text =
      parts.length > 0 ? `<span class="hm-fn-note"${lang}>${parts.join(" \u00B7 ")}</span>` : "";
    const value = formatValue(step.value, metric, ctx.data.locale, "compact");
    return `<li><span class="hm-fn-n">${esc(metric.label)}</span><span class="hm-fn-v${isNumber(step.value) ? "" : " hm-null"}"${lang}>${esc(value)}</span><span class="hm-fn-bar">${bar}</span>${text}</li>`;
  });
  const label = `${funnelHeading(block, ctx).title}, ${block.steps.length} steps`;
  return `<div class="hm-funnel"><ol aria-label="${esc(label)}">${rows.join("")}</ol></div>`;
}

export function funnelStyles(theme: Theme): string {
  return [
    ".hm-funnel ol{display:flex;flex-direction:column;gap:4px;list-style:none;margin:0;padding:0}",
    `.hm-funnel li{display:grid;grid-template-columns:minmax(0,1fr) auto;column-gap:12px;row-gap:4px;padding:6px 4px;border-radius:${theme.radius.control}px;${sizeCss(theme.type.body)}}`,
    ".hm-funnel li:first-child{margin-bottom:4px}.hm-funnel li:hover{background:var(--hm-card-alt)}.hm-funnel li:hover .hm-fn-bar{background:var(--hm-card)}",
    ".hm-fn-n{font-weight:500;color:var(--hm-text);overflow-wrap:anywhere}.hm-fn-v{font-weight:500;color:var(--hm-text);text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}.hm-fn-v.hm-null{color:var(--hm-text-subtle)}",
    ".hm-fn-bar{grid-column:1/-1;height:10px;border-radius:2px;background:var(--hm-card-alt);overflow:hidden}.hm-fn-bar i{display:block;height:100%;min-width:1px}",
    `.hm-fn-note{grid-column:1/-1;${sizeCss(theme.type.caption)};color:var(--hm-text-muted);overflow-wrap:anywhere}.hm-fn-worst{color:var(--hm-bad)}`,
    ".hm-fn-empty{color:var(--hm-text-muted);padding:24px 0;text-align:center}",
  ].join("");
}
