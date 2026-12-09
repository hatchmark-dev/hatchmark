import { isNumber, metricOf, type RenderContext, resolveSubtitle, withheldText } from "./chart.js";
import type { FunnelData } from "./compiler/dashboard-data.js";
import { formatSpan, formatValue } from "./format.js";
import { timeOf } from "./partial.js";
import { esc, langAttr } from "./svg.js";
import { sizeCss, type Theme } from "./theme.js";

export function funnelHeading(
  block: FunnelData,
  ctx: RenderContext,
): { title: string; subtitle: string } {
  const locale = ctx.data.locale;
  const first = metricOf(ctx, block.steps[0]?.metric ?? "").label;
  const last = metricOf(ctx, block.steps.at(-1)?.metric ?? "").label;
  const what = `${first} to ${last}`;
  const window = block.empty ? undefined : block.window;
  const span = window ? formatSpan(window, locale) : undefined;
  const progress = window?.endAt
    ? `in progress (through ${timeOf(window.endAt, locale)})`
    : undefined;
  return {
    title: block.title ?? what,
    subtitle: resolveSubtitle(
      block.subtitle,
      [[block.title ? what : undefined, span].filter(Boolean).join(", "), progress]
        .filter(Boolean)
        .join(" \u00B7 "),
    ),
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

function share(value: number, ctx: RenderContext, decimals = Math.abs(value) < 0.1 ? 2 : 1) {
  return formatValue(value, { format: { type: "percent", decimals } }, ctx.data.locale, "full");
}

/** The note under each row: its share of the step before, and the largest drop. */
export function funnelNotes(
  block: FunnelData,
  ctx: RenderContext,
): { text: string; worst: boolean }[] {
  const worstStep = funnelWorstStep(block);
  return block.steps.map((s, i) => {
    if (!isNumber(s.fromPrevious)) return { text: "", worst: false };
    const previous = metricOf(ctx, block.steps[i - 1]?.metric ?? "").label;
    const worst = i === worstStep;
    const lost = 1 - s.fromPrevious;
    const lostText = lost > 0 && lost < 0.005 ? `<${share(0.01, ctx, 0)}` : share(lost, ctx, 0);
    const drop = worst ? ` \u00B7 ${lostText} drop off here` : "";
    return { text: `${share(s.fromPrevious, ctx)} of ${previous}${drop}`, worst };
  });
}

/** The share of the first step that reaches the last, with three steps or more. */
export function funnelOverall(block: FunnelData, ctx: RenderContext): string {
  if (block.steps.length < 3 || !isNumber(block.overall)) return "";
  const first = metricOf(ctx, block.steps[0]?.metric ?? "").label;
  return `${share(block.overall, ctx)} of ${first} overall`;
}

function emptyText(block: FunnelData, ctx: RenderContext): string | undefined {
  const label = (metric: string | undefined) => metricOf(ctx, metric ?? "").label;
  if (block.empty === "no_complete_day") return "No complete day yet";
  if (block.empty && block.lagging) return `No ${label(block.lagging)} data for this period yet`;
  if (block.empty || block.steps.every((s) => s.value === 0)) {
    return `No ${label(block.steps[0]?.metric)} in this period`;
  }
  return undefined;
}

export function renderFunnel(block: FunnelData, ctx: RenderContext): string {
  const lang = langAttr(ctx.data.locale);
  const why = emptyText(block, ctx);
  if (why !== undefined) {
    return `<div class="hm-funnel"><p class="hm-fn-empty">${esc(why)}</p></div>`;
  }
  const withheld = block.withheld
    ? withheldText(
        block.withheld.singleOnly,
        block.withheld.metrics.map((m) => metricOf(ctx, m).label),
      )
    : "";
  if (block.steps.every((s) => s.value === null)) {
    return `<div class="hm-funnel"><p class="hm-fn-empty">${esc(withheld || "No data in this period")}</p></div>`;
  }
  const peak = Math.max(0, ...block.steps.map((s) => (isNumber(s.value) ? s.value : 0)));
  const notes = funnelNotes(block, ctx);
  const rows = block.steps.map((step, i) => {
    const metric = metricOf(ctx, step.metric);
    const width = isNumber(step.value) && peak > 0 ? (Math.max(0, step.value) / peak) * 100 : 0;
    const bar =
      width > 0 ? `<i class="hm-b-c1" style="width:${Math.round(width * 10) / 10}%"></i>` : "";
    const note = notes[i];
    const text = note?.text
      ? `<span class="hm-fn-note${note.worst ? " hm-fn-worst" : ""}"${lang}>${esc(note.text)}</span>`
      : '<span class="hm-fn-note" aria-hidden="true"></span>';
    const value = formatValue(step.value, metric, ctx.data.locale, "compact");
    return `<li><span class="hm-fn-n">${esc(metric.label)}</span><span class="hm-fn-v${isNumber(step.value) ? "" : " hm-null"}"${lang}>${esc(value)}</span><span class="hm-fn-bar">${bar}</span>${text}</li>`;
  });
  const label = `${funnelHeading(block, ctx).title}, ${block.steps.length} steps`;
  const overall = funnelOverall(block, ctx);
  return `<div class="hm-funnel">${withheld ? `<p class="hm-fn-total">${esc(withheld)}</p>` : ""}<ol aria-label="${esc(label)}">${rows.join("")}</ol>${overall ? `<p class="hm-fn-total"${lang}>${esc(overall)}</p>` : ""}</div>`;
}

export function funnelStyles(theme: Theme): string {
  return [
    ".hm-funnel{display:flex;flex-direction:column;gap:12px}.hm-funnel-card .hm-card-head :is(h2,p){overflow-wrap:anywhere}",
    ".hm-funnel ol{display:flex;flex-direction:column;gap:6px;list-style:none;margin:0;padding:0}",
    `.hm-funnel li{display:grid;grid-template-columns:minmax(0,1fr) auto;column-gap:12px;row-gap:4px;${sizeCss(theme.type.body)}}`,
    ".hm-fn-n{font-weight:500;color:var(--hm-text);overflow-wrap:anywhere}.hm-fn-v{font-weight:500;color:var(--hm-text);text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}.hm-fn-v.hm-null{color:var(--hm-text-subtle)}",
    ".hm-fn-bar{grid-column:1/-1;height:13px;border-radius:2px;background:var(--hm-grid);overflow:hidden}.hm-fn-bar i{display:block;height:100%;min-width:1px}",
    `.hm-fn-note,.hm-fn-total{grid-column:1/-1;margin:0;min-height:1lh;${sizeCss(theme.type.caption)};color:var(--hm-text-muted);overflow-wrap:anywhere}.hm-fn-worst{color:var(--hm-bad)}.hm-funnel .hm-fn-total{margin-top:8px}`,
    ".hm-fn-empty{color:var(--hm-text-muted);padding:24px 0;text-align:center}",
  ].join("");
}
