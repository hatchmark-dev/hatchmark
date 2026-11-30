import type { CohortCell, CohortData } from "../compiler/dashboard-data.js";
import { lowerFirst, metricOf, type RenderContext } from "./chart.js";
import { formatBucket, formatDate, formatSpan, formatValue } from "./format.js";
import { timeOf } from "./partial.js";
import { esc, langAttr } from "./svg.js";
import { cssVar, MAP_COLORS, type MapColor, type Mode, onMapColor, type Theme } from "./theme.js";

const SHADES = 7;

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
    subtitle: [block.title ? what : undefined, span, extra].filter(Boolean).join(", "),
  };
}

/**
 * The class of a share on the sequential ramp, 1 to 7 from the lowest to the highest share after
 * the first period; undefined leaves it unshaded.
 */
export function cohortShade(
  share: number | null,
  range: readonly [number, number],
): MapColor | undefined {
  if (share === null || !Number.isFinite(share)) return undefined;
  const [lo, hi] = range;
  const at = hi > lo ? (share - lo) / (hi - lo) : 0.5;
  const k = Math.min(SHADES, Math.max(1, Math.floor(at * SHADES) + 1));
  return `seq${SHADES}-${k}` as MapColor;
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
  const later = block.cohorts.flatMap((c) =>
    c.cells
      .slice(1)
      .flatMap((x) => (x.share === null || !Number.isFinite(x.share) ? [] : [x.share])),
  );
  const range: [number, number] =
    later.length === 0 ? [0, 1] : [Math.min(...later), Math.max(...later)];
  const short = (v: number | null) => formatValue(v, metric, locale, "compact");
  const exact = (v: number | null) => formatValue(v, metric, locale, "full");
  const period = (k: number) => (k === 0 ? `first ${block.grain}` : `${unit} ${k}`);
  const cell = (c: CohortCell | undefined, head: string, base: number | null): string => {
    if (c === undefined) return '<td class="hm-co-x"></td>';
    const color = cohortShade(c.share, range);
    const classes = [
      "hm-co-c",
      ...(color ? [`hm-co-${color}`] : []),
      ...(c.partial ? ["hm-co-p"] : []),
    ];
    const detail =
      block.measure === "active"
        ? `${exact(c.value)} of ${exact(base)} ${lowerFirst(metric.label)}`
        : `${exact(c.value)} against ${exact(base)} in the first ${block.grain}`;
    const note = c.partial
      ? c.partial.through
        ? `Partial ${block.grain}: data through ${throughText(c.partial.through, locale)}`
        : `Partial ${block.grain}`
      : undefined;
    const attrs = [
      `data-hm-h="${esc(head)}"`,
      `data-hm-v="${esc(c.share === null ? "\u2014" : percent(c.share, locale, 1))}"`,
      `data-hm-n="${esc(detail)}"`,
      ...(note ? [`data-hm-p="${esc(note)}"`] : []),
    ];
    const text = c.share === null ? "\u2014" : percent(c.share, locale, 0);
    const hidden = note ? `<span class="hm-sr">, ${esc(note)}</span>` : "";
    return `<td class="${classes.join(" ")}" ${attrs.join(" ")}${lang}>${esc(text)}${hidden}</td>`;
  };
  const head = [
    `<tr><th scope="col" class="hm-co-k">Cohort</th><th scope="col" class="hm-co-n">${esc(metric.label)}</th>`,
    ...Array.from(
      { length: columns },
      (_, k) =>
        `<th scope="col" class="hm-co-h"><span class="hm-co-hl">${esc(unit)} </span>${k}</th>`,
    ),
    "</tr>",
  ].join("");
  const body = block.cohorts
    .map((row) => {
      const size = row.cells[0]?.value ?? null;
      const name = formatBucket(row.start, block.grain, locale);
      const cells = Array.from({ length: columns }, (_, k) =>
        cell(row.cells[k], `${name} cohort, ${period(k)}`, size),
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
    ...(partial ? [`Hatched cells are ${block.grain}s the data does not fully cover yet.`] : []),
  ].join(" ");
  return [
    '<div class="hm-co" data-hm-cohort>',
    `<div class="hm-co-wrap hm-table-wrap" tabindex="0" role="region" aria-label="${esc(caption)}">`,
    `<table class="hm-co-t"><caption class="hm-sr">${esc(caption)}</caption><thead>${head}</thead><tbody>${body}</tbody>${foot}</table>`,
    "</div>",
    `<p class="hm-co-note"${lang}>${esc(note)}</p>`,
    "</div>",
  ].join("");
}

/** Cohort grid styles: cells shaded from the theme's sequential ramp with ink picked per mode, a sticky cohort column, and on a narrow card the size folded under the cohort name. */
export function cohortStyles(theme: Theme): string {
  const keys = MAP_COLORS.filter((k) => k.startsWith(`seq${SHADES}-`));
  const ink = (mode: Mode) =>
    keys.map((k) => `--hm-on-${k}:${onMapColor(theme, mode, k)}`).join(";");
  const radius = Math.min(theme.radius.control, 3);
  return [
    `:root{${ink("light")}}`,
    `@media (prefers-color-scheme:dark){:root:not([data-theme=light]){${ink("dark")}}}`,
    `:root[data-theme=dark]{${ink("dark")}}`,
    keys
      .map((k) => `.hm-co-c.hm-co-${k}{background-color:var(${cssVar(k)});color:var(--hm-on-${k})}`)
      .join(""),
    `.hm-cohort-card{container:hm-co/inline-size}.hm-co{position:relative;display:flex;flex-direction:column;gap:8px}.hm-co-wrap{position:relative;overflow-x:auto;scrollbar-width:thin;scrollbar-color:var(--hm-border-strong) transparent}`,
    `.hm-co-t{border-collapse:separate;border-spacing:2px;font-size:12px;line-height:16px}.hm-co-t th,.hm-co-t td{height:28px;padding:0 6px;white-space:nowrap;font-weight:400}.hm-co-t thead th{height:24px;color:var(--hm-text-muted);font-weight:500;vertical-align:bottom;text-align:center}`,
    `.hm-co-t .hm-co-k{position:sticky;left:0;z-index:1;background:var(--hm-card);text-align:left;padding:0 12px 0 0;color:var(--hm-text)}.hm-co-t thead .hm-co-k{color:var(--hm-text-muted)}.hm-co-s{display:none}.hm-co-t .hm-co-n{text-align:right;color:var(--hm-text-muted);padding-right:10px}`,
    `.hm-co-c{min-width:44px;text-align:center;border-radius:${radius}px;background:var(--hm-card-alt);color:var(--hm-text);cursor:default}.hm-co-c:hover,.hm-co-c.hm-on{box-shadow:inset 0 0 0 2px var(--hm-text)}.hm-co-x{min-width:44px}`,
    `.hm-co-p{background-image:repeating-linear-gradient(135deg,color-mix(in srgb,currentColor 30%,transparent) 0 1px,transparent 1px 4px);font-style:italic}`,
    `.hm-co-t tfoot th,.hm-co-t tfoot td{font-weight:600}.hm-co-note{font-size:12px;line-height:16px;color:var(--hm-text-subtle)}.hm-co-empty{color:var(--hm-text-muted);padding:24px 0;text-align:center}`,
    `@container hm-co (max-width:520px){.hm-co-t .hm-co-n{display:none}.hm-co-s{display:block;font-size:11px;line-height:14px;color:var(--hm-text-muted)}.hm-co-t tbody th,.hm-co-t tbody td{height:34px}.hm-co-c,.hm-co-x{min-width:38px;padding:0 4px}.hm-co-hl{display:none}.hm-co-t .hm-co-k{box-shadow:inset -1px 0 0 var(--hm-border);padding-right:8px}}`,
    `@media print{.hm-co-wrap{overflow:visible}.hm-co-c:hover{box-shadow:none}}`,
  ].join("\n");
}
