import { tickStep } from "d3-array";
import { lowerFirst, metricOf, type RenderContext, resolveSubtitle } from "./chart.js";
import type { CohortCell, CohortData, MapScale } from "./compiler/dashboard-data.js";
import { classOf } from "./compiler/map-scale.js";
import { formatBucket, formatDate, formatSpan, formatValue } from "./format.js";
import { classColors } from "./map.js";
import { timeOf } from "./partial.js";
import { esc, langAttr } from "./svg.js";
import {
  cssVar,
  MAP_COLORS,
  type Mode,
  modeRules,
  onMapColor,
  type Theme,
  type ThemeRoot,
} from "./theme.js";

const MAX_CLASSES = 5;

const count = (n: number, ctx: RenderContext) => new Intl.NumberFormat(ctx.data.locale).format(n);

function percent(share: number, locale: string, digits: number): string {
  return new Intl.NumberFormat(locale, {
    style: "percent",
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })
    .format(share)
    .replaceAll("-", "\u2212");
}

const unitName = (grain: CohortData["grain"]) => grain.charAt(0).toUpperCase() + grain.slice(1);

/** The card heading of a cohort grid: its title (else what it follows by which period), the window and how many cohorts it shows. */
export function cohortHeading(
  block: CohortData,
  ctx: RenderContext,
): { title: string; subtitle: string } {
  const what = `${metricOf(ctx, block.metric).label} retention by ${block.grain} cohort`;
  const span = block.window && !block.empty ? formatSpan(block.window, ctx.data.locale) : undefined;
  const extra =
    block.omitted !== undefined
      ? `latest ${count(block.cohorts.length, ctx)} of ${count(block.cohorts.length + block.omitted, ctx)} cohorts`
      : undefined;
  return {
    title: block.title ?? what,
    subtitle: resolveSubtitle(
      block.subtitle,
      [block.title ? what : undefined, span, extra].filter(Boolean).join(", "),
    ),
  };
}

/**
 * The classes of the shares after the first period: at most 5, between round breaks a nice step
 * apart from the lowest to the highest share.
 */
export function cohortScale(shares: readonly number[]): MapScale {
  const sorted = shares.filter(Number.isFinite).sort((a, b) => a - b);
  const lo = sorted[0];
  const hi = sorted.at(-1);
  if (lo === undefined || hi === undefined) return { type: "linear", classes: 1, breaks: [] };
  let breaks: number[] = [];
  for (let n = MAX_CLASSES; n >= 2 && lo < hi; n--) {
    const step = tickStep(lo, hi, n);
    if (!(step > 0) || !Number.isFinite(step)) break;
    const base = Math.floor(lo / step);
    breaks = [];
    for (let i = 1; i <= MAX_CLASSES; i++) {
      const b = Number(((base + i) * step).toPrecision(12));
      if (b >= hi) break;
      breaks.push(b);
    }
    if (breaks.length < MAX_CLASSES) break;
  }
  const representable = breaks.every((b, i) => b > (i === 0 ? lo : (breaks[i - 1] as number)));
  if (breaks.length >= MAX_CLASSES || !representable) breaks = [];
  return { type: "linear", classes: breaks.length + 1, breaks, domain: [lo, hi] };
}

function breakTexts(breaks: readonly number[], locale: string): string[] {
  for (let digits = 0; digits < 4; digits++) {
    const texts = breaks.map((b) => percent(b, locale, digits));
    if (texts.every((t, i) => i === 0 || t !== texts[i - 1])) return texts;
  }
  return breaks.map((b) => percent(b, locale, 4));
}

const DAY_MS = 86_400_000;
const daysBetween = (a: string, b: string) =>
  Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
const nextDate = (day: string) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);

function shortSpan(start: string, last: string, asOf: string | undefined, locale: string): string {
  const day = (d: string) => new Date(`${d}T00:00:00Z`);
  const month = new Intl.DateTimeFormat(locale, { month: "short", timeZone: "UTC" });
  const date = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", timeZone: "UTC" });
  const year = last.slice(0, 4) === asOf?.slice(0, 4) ? "" : `, ${last.slice(0, 4)}`;
  if (start === last) return `${date.format(day(start))}${year}`;
  if (start.slice(0, 7) === last.slice(0, 7))
    return `${month.format(day(start))} ${Number(start.slice(8))}\u2013${Number(last.slice(8))}${year}`;
  return `${date.format(day(start))} \u2013 ${date.format(day(last))}${year}`;
}

function progressText(
  partial: NonNullable<CohortCell["partial"]>,
  grain: CohortData["grain"],
  locale: string,
  asOf: string | undefined,
): string {
  const { through, period } = partial;
  if (through === undefined || period === undefined) return "in progress";
  if (grain === "day") return `${throughText(through, locale)} \u00b7 in progress`;
  const day = through.slice(0, 10);
  const covered = through.slice(11, 19) === "00:00:00" ? day : nextDate(day);
  const days = daysBetween(period.start, covered);
  const total = daysBetween(period.start, period.end);
  if (days <= 0) return "in progress";
  const last = new Date(Date.parse(`${covered}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);
  return `${shortSpan(period.start, last, asOf, locale)} \u00b7 in progress (${days} of ${total} days)`;
}

function throughText(through: string, locale: string): string {
  const day = through.slice(0, 10);
  if (through.slice(11, 19) !== "00:00:00")
    return `${formatDate(day, locale)}, ${timeOf(through, locale)}`;
  const before = new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  return formatDate(before, locale);
}

export function renderCohort(block: CohortData, ctx: RenderContext): string {
  const metric = metricOf(ctx, block.metric);
  const locale = ctx.data.locale;
  const lang = langAttr(locale);
  const unit = unitName(block.grain);
  if (block.cohorts.length === 0) {
    const why =
      block.empty === "no_complete_day"
        ? "No complete day yet"
        : `No ${lowerFirst(metric.label)} in this period`;
    return `<div class="hm-co"><p class="hm-co-empty">${esc(why)}</p></div>`;
  }
  const columns = Math.max(...block.cohorts.map((c) => c.cells.length));
  const scale = cohortScale(
    block.cohorts.flatMap((c) =>
      c.cells
        .slice(1)
        .flatMap((x) =>
          x.partial || x.share === null || !Number.isFinite(x.share) ? [] : [x.share],
        ),
    ),
  );
  const colors = classColors(scale);
  const short = (v: number | null) => formatValue(v, metric, locale, "compact");
  const exact = (v: number | null) => formatValue(v, metric, locale, "full");
  const period = (k: number) => (k === 0 ? `first ${block.grain}` : `${unit} ${k}`);
  let roving = 0;
  const cell = (
    c: CohortCell | undefined,
    k: number,
    head: string,
    base: number | null,
  ): string => {
    if (c === undefined) return '<td class="hm-co-x"></td>';
    const tabindex = roving++ === 0 ? 0 : -1;
    const shaded = k > 0 && !c.partial && c.share !== null && Number.isFinite(c.share);
    const classes = [
      "hm-co-c",
      ...(k === 0 ? ["hm-co-0"] : []),
      ...(shaded ? [`hm-co-${colors[classOf(c.share as number, scale.breaks)]}`] : []),
      ...(c.partial ? ["hm-co-p"] : []),
    ];
    const detail =
      block.measure === "active"
        ? `${exact(c.value)} of ${exact(base)} ${lowerFirst(metric.label)}`
        : `${exact(c.value)} against ${exact(base)} in the first ${block.grain}`;
    const note = c.partial
      ? progressText(c.partial, block.grain, locale, ctx.data.asOf)
      : undefined;
    const share = c.share === null ? "\u2014" : percent(c.share, locale, 1);
    const attrs = [
      `tabindex="${tabindex}"`,
      `data-hm-h="${esc(head)}"`,
      `data-hm-v="${esc(share)}"`,
      `data-hm-n="${esc(detail)}"`,
      ...(note ? [`data-hm-p="${esc(note)}"`] : []),
    ];
    const text = c.share === null ? "\u2014" : percent(c.share, locale, 0);
    const hidden = `<span class="hm-sr">, ${esc([share, detail, ...(note ? [note] : [])].join(", "))}</span>`;
    return `<td class="${classes.join(" ")}" ${attrs.join(" ")}${lang}>${esc(text)}${hidden}</td>`;
  };
  const head = [
    `<tr><th scope="col" class="hm-co-k">Cohort</th><th scope="col" class="hm-co-n">${esc(metric.label)}</th>`,
    ...Array.from(
      { length: columns },
      (_, k) =>
        `<th scope="col" class="hm-co-h"><span class="${k === 0 ? "hm-co-hl" : "hm-sr"}">${esc(unit)} </span>${k}</th>`,
    ),
    "</tr>",
  ].join("");
  const body = block.cohorts
    .map((row) => {
      const size = row.cells[0]?.value ?? null;
      const name = formatBucket(row.start, block.grain, locale);
      const cells = Array.from({ length: columns }, (_, k) =>
        cell(row.cells[k], k, `${name} cohort, ${period(k)}`, size),
      );
      return `<tr><th scope="row" class="hm-co-k"><span class="hm-co-l">${esc(name)}</span><span class="hm-co-s"${lang}>${esc(short(size))}</span></th><td class="hm-co-n"${lang}>${esc(short(size))}</td>${cells.join("")}</tr>`;
    })
    .join("");
  const complete = (k: number) =>
    block.cohorts.filter((c) => c.cells[k] !== undefined && c.cells[k]?.partial === undefined);
  const averages = Array.from({ length: columns }, (_, k) => {
    const avg = block.average[k];
    if (avg === undefined) return '<td class="hm-co-x"></td>';
    const rows = complete(k);
    const whole = rows.reduce((s, c) => s + (c.cells[0]?.value ?? 0), 0);
    const of = `${count(rows.length, ctx)} ${rows.length === 1 ? "cohort" : "cohorts"}`;
    return cell(
      { value: avg.value, share: avg.share },
      k,
      `Weighted average of ${of}, ${period(k)}`,
      whole,
    );
  });
  const foot =
    block.average.length < 2
      ? ""
      : `<tfoot><tr><th scope="row" class="hm-co-k"><span class="hm-co-l">Average</span></th><td class="hm-co-n"></td>${averages.join("")}</tr></tfoot>`;
  const partial = block.cohorts.some((c) => c.cells.some((x) => x.partial !== undefined));
  const label = lowerFirst(metric.label);
  const caption = `${metric.label} retention by ${block.grain} cohort: each row is one cohort's ${label} in its first ${block.grain} and every ${block.grain} after it, as a share of the first`;
  const note = [
    block.measure === "active"
      ? `Share of each cohort counted in ${label} in each ${block.grain} after its first.`
      : `Each ${block.grain}'s ${label} as a share of the cohort's first ${block.grain}.`,
    ...(block.average.length >= 2 ? ["The weighted average counts complete periods only."] : []),
  ].join(" ");
  const labels = breakTexts(scale.breaks, locale);
  const boxes = colors
    .map((color, i) => {
      const edge = labels[i] === undefined ? "" : `<i${lang}>${esc(labels[i] as string)}</i>`;
      return `<span class="hm-co-lb hm-co-${color}">${edge}</span>`;
    })
    .join("");
  const legend = [
    '<div class="hm-co-legend" aria-hidden="true">',
    scale.breaks.length > 0 ? `<span class="hm-co-scale">${boxes}</span>` : "",
    partial ? '<span class="hm-co-ip"><i class="hm-co-sw"></i>In progress</span>' : "",
    "</div>",
  ].join("");
  return [
    '<div class="hm-co" data-hm-cohort>',
    '<div class="hm-co-ro" aria-hidden="true"></div>',
    `<div class="hm-co-wrap hm-table-wrap" tabindex="0" role="region" aria-label="${esc(caption)}">`,
    `<table class="hm-co-t"><caption class="hm-sr">${esc(caption)}</caption><thead>${head}</thead><tbody>${body}</tbody>${foot}</table>`,
    "</div>",
    legend,
    `<p class="hm-co-note"${lang}>${esc(note)}</p>`,
    "</div>",
  ].join("");
}

/** Cohort grid styles: cells shaded from the theme's sequential ramp with ink picked per mode, a sticky cohort column, and on a narrow card the size folded under the cohort name. */
export function cohortStyles(theme: Theme, root: ThemeRoot): string {
  const keys = MAP_COLORS.filter((k) => k.startsWith("seq"));
  const ink = (mode: Mode) =>
    keys.map((k) => `--hm-on-${k}:${onMapColor(theme, mode, k)}`).join(";");
  const hatch = (spacing: number, ink: string) =>
    `repeating-linear-gradient(135deg,${ink} 0 1px,transparent 1px ${spacing}px)`;
  const rule = "inset 0 -1px 0 var(--hm-border-strong)";
  const edge = "inset -1px 0 0 var(--hm-border)";
  return [
    ...modeRules(root, ink("light"), ink("dark")),
    keys
      .map(
        (k) =>
          `.hm-co-c.hm-co-${k}{background-color:var(${cssVar(k)});color:var(--hm-on-${k})}.hm-co-lb.hm-co-${k}{background-color:var(${cssVar(k)})}`,
      )
      .join(""),
    `.hm-cohort-card{container:hm-co/inline-size}.hm-co{position:relative;display:flex;flex-direction:column;gap:8px}.hm-co-wrap{position:relative;overflow:auto;max-height:min(560px,75vh);scrollbar-width:thin;scrollbar-color:var(--hm-border-strong) transparent}`,
    `.hm-co-t{border-collapse:separate;border-spacing:2px;font-size:13px;line-height:18px;font-variant-numeric:tabular-nums}.hm-co-t th,.hm-co-t td{height:28px;padding:0 6px;white-space:nowrap;font-weight:400}.hm-co-t thead th{position:sticky;top:0;z-index:2;height:24px;background:var(--hm-card);box-shadow:${rule};color:var(--hm-text-muted);font-weight:500;vertical-align:bottom;text-align:center}`,
    `.hm-co-t .hm-co-k{position:sticky;left:0;z-index:1;background:var(--hm-card);text-align:left;padding:0 12px 0 0;color:var(--hm-text)}.hm-co-t thead .hm-co-k{z-index:3;color:var(--hm-text-muted);text-align:left}.hm-co-s{display:none}.hm-co-t .hm-co-n{text-align:right;color:var(--hm-text-muted);padding-right:10px}`,
    `.hm-co-sx .hm-co-t .hm-co-k{box-shadow:${edge}}.hm-co-sx .hm-co-t thead .hm-co-k{box-shadow:${edge},${rule}}`,
    `.hm-co-c{min-width:44px;text-align:center;background:var(--hm-card-alt);color:var(--hm-text);cursor:default}.hm-co-c.hm-co-0{background:var(--hm-card)}.hm-co-c:hover,.hm-co-c.hm-on,.hm-co-c:focus-visible{outline:2px solid var(--hm-text);outline-offset:0}.hm-co-x{min-width:44px}`,
    `.hm-co-c.hm-co-p{background-color:var(--hm-card-alt);background-image:${hatch(4, "color-mix(in srgb,var(--hm-text-subtle) calc(var(--hm-partial-region) * 100%),transparent)")};color:var(--hm-text-muted)}`,
    `.hm-co-t tfoot th,.hm-co-t tfoot td{position:sticky;bottom:0;z-index:2;font-weight:600;box-shadow:inset 0 1px 0 var(--hm-border-strong)}.hm-co-t tfoot th,.hm-co-t tfoot td:not(.hm-co-c),.hm-co-t tfoot .hm-co-0{background:var(--hm-card)}.hm-co-t tfoot .hm-co-k{z-index:3}.hm-co-sx .hm-co-t tfoot .hm-co-k{box-shadow:${edge},inset 0 1px 0 var(--hm-border-strong)}.hm-co-note{font-size:12px;line-height:16px;color:var(--hm-text-subtle)}.hm-co-empty{color:var(--hm-text-muted);padding:24px 0;text-align:center}`,
    `.hm-co-legend{display:flex;flex-wrap:wrap;align-items:flex-start;gap:6px 16px;font-size:12px;line-height:16px;color:var(--hm-text-muted)}.hm-co-legend:empty{display:none}.hm-co-scale{display:inline-flex;padding:0 16px 18px 0}.hm-co-lb{position:relative;width:44px;height:10px}.hm-co-lb i{position:absolute;top:14px;right:0;transform:translateX(50%);font-style:normal;white-space:nowrap}.hm-co-ip{display:inline-flex;align-items:center;gap:6px}.hm-co-sw{width:10px;height:10px;box-sizing:border-box;color:var(--hm-text-subtle);border:1px solid currentColor;background:${hatch(3, "color-mix(in srgb,currentColor 75%,transparent)")},color-mix(in srgb,currentColor 10%,transparent)}`,
    `.hm-co-ro{display:none}.hm-co-ro .hm-tip{position:static;display:flex;width:100%;max-width:none;padding:0;border:0;background:none;box-shadow:none}`,
    `@container hm-co (max-width:520px){.hm-co-ro{display:flex;flex-direction:column;justify-content:center;min-height:72px;padding:0 0 4px}.hm-co-t .hm-co-n{display:none}.hm-co-s{display:block;font-size:12px;line-height:16px;color:var(--hm-text-muted)}.hm-co-t tbody th,.hm-co-t tbody td{height:34px}.hm-co-c,.hm-co-x{min-width:38px;padding:0 4px}.hm-co-t .hm-co-k{box-shadow:${edge};padding-right:8px}.hm-co-t thead .hm-co-k{box-shadow:${edge},${rule}}.hm-co-t tfoot .hm-co-k{box-shadow:${edge},inset 0 1px 0 var(--hm-border-strong)}}`,
    `@media (pointer:coarse){.hm-co-c,.hm-co-x{min-width:44px}.hm-co-t tbody th,.hm-co-t tbody td,.hm-co-t tfoot th,.hm-co-t tfoot td{height:44px}}`,
    `@media print{.hm-co-wrap{overflow:visible;max-height:none}.hm-co-c:hover{outline:none}.hm-co-ro{display:none!important}}`,
  ].join("\n");
}
