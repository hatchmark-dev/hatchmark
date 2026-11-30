import type {
  BlockData,
  DashboardData,
  MetricInfo,
  TextData,
  TextValue,
} from "../compiler/dashboard-data.js";
import { MIN_TEXT_SPAN } from "../spec/layout.js";
import {
  type InlineToken,
  inlineTokens,
  markdownBlocks,
  proseText,
  textReferences,
  titleText,
} from "../spec/text.js";
import { metricOf, type RenderContext, withheldLabels, withheldText } from "./chart.js";
import { formatChange, formatValue } from "./format.js";
import { type TextStyle, textWidth } from "./measure.js";
import { esc, langAttr } from "./svg.js";
import { sizeCss, type Theme } from "./theme.js";

type Inline = (raw: string) => string;

const DASH = "\u2014";

function inlineHtml(tokens: InlineToken[], reference: Inline): string {
  return tokens
    .map((t) => {
      if (t.kind === "text") return esc(t.text);
      if (t.kind === "ref") return reference(t.raw);
      const inner = inlineHtml(t.children, reference);
      return t.kind === "strong"
        ? `<strong>${inner}</strong>`
        : `<a href="${esc(t.href)}">${inner}</a>`;
    })
    .join("");
}

/**
 * The Markdown subset a text block supports, as HTML: paragraphs, - and 1. lists, **bold** and
 * [links](url). Everything else, raw HTML included, is text; reference renders each {{...}}.
 */
export function renderMarkdown(markdown: string, reference: Inline): string {
  const html = (text: string) => inlineHtml(inlineTokens(text), reference);
  return markdownBlocks(markdown)
    .map((block) => {
      if (block.kind === "p") return `<p>${html(block.text)}</p>`;
      if (block.kind === "h") {
        return `<h${block.level} class="hm-h${block.level}">${html(block.text)}</h${block.level}>`;
      }
      const start = block.kind === "ol" && block.start !== 1 ? ` start="${block.start}"` : "";
      const items = block.items.map((item) => `<li>${html(item)}</li>`).join("");
      return `<${block.kind}${start}>${items}</${block.kind}>`;
    })
    .join("");
}

/** Type of a text block, from the theme's body and page scales; MEASURE is its widest line in ch. */
export const TEXT_TYPE = {
  note: { size: 13, lineHeight: 18 },
  lede: { size: 20, lineHeight: 28 },
} as const;
/** Prose on a report page, where text runs as the body rather than as a note in a card. */
export const REPORT_TYPE = { size: 14, lineHeight: 22 } as const;
export const MEASURE = 70;
const PARAGRAPH_GAP = 8;
const ITEM_GAP = 4;
const LIST_INDENT = 22;
const TITLE = 20;
const HEAD_GAP = 14;

/** Stands in for a reference's value when the value is not known yet, as at check time. */
export function placeholder(raw: string): string {
  return textReferences(raw)[0]?.field === "change_pct" ? "+00.0%" : "$0,000.0";
}

const IDEOGRAPHIC = /([\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF])/u;

// CJK text draws in the platform's fallback font, which the bundled metrics do not cover. These
// are its advances in Chromium on macOS, in em: kana, CJK punctuation, and the rest.
function cjkAdvance(cp: number): number {
  if (cp >= 0x3040 && cp <= 0x30ff) return 0.865;
  if ((cp >= 0x3000 && cp <= 0x303f) || (cp >= 0xff01 && cp <= 0xff0f)) return 0.71;
  return 0.962;
}

function unitWidth(text: string, style: TextStyle): number {
  return IDEOGRAPHIC.test(text) && text.length === 1
    ? cjkAdvance(text.codePointAt(0) as number) * style.size
    : textWidth(text, style);
}

/**
 * Lines a paragraph takes at width, breaking as .hm-prose does: at spaces, between CJK
 * characters, and inside a word wider than the line (overflow-wrap: anywhere).
 */
export function proseLines(text: string, width: number, style: TextStyle): number {
  const space = textWidth(" ", style);
  const units = text.split(" ").flatMap((word, w) =>
    word
      .split(IDEOGRAPHIC)
      .filter((part) => part !== "")
      .map((part, k) => ({ text: part, space: w > 0 && k === 0 })),
  );
  let lines = 1;
  let used = 0;
  for (const unit of units) {
    const own = unitWidth(unit.text, style);
    const add = used === 0 ? own : own + (unit.space ? space : 0);
    if (used + add <= width) {
      used += add;
      continue;
    }
    if (used > 0) lines += 1;
    let rest = Array.from(unit.text);
    while (rest.length > 1 && textWidth(rest.join(""), style) > width) {
      let fit = 1;
      while (fit < rest.length && textWidth(rest.slice(0, fit + 1).join(""), style) <= width) fit++;
      rest = rest.slice(fit);
      lines += 1;
    }
    used = rest.length === Array.from(unit.text).length ? own : textWidth(rest.join(""), style);
  }
  return lines;
}

const TITLE_TYPE = { size: 14, lineHeight: TITLE, weight: 500 } as const;

/**
 * The height of a text card whose content box is width pixels wide, from the bundled font metrics:
 * its title, then every paragraph and list item wrapped at the card width or MEASURE, whichever is
 * narrower. Bold is measured at the regular weight.
 */
export function textCardHeight(
  markdown: string,
  style: "note" | "lede",
  width: number,
  title: string | undefined,
  padding: number,
): number {
  return 2 + 2 * padding + textContentHeight(markdown, style, width, title);
}

/** The height of a text card's title and prose, without the card's border and padding. */
export function textContentHeight(
  markdown: string,
  style: "note" | "lede",
  width: number,
  title: string | undefined,
  titleType: TextStyle & { lineHeight: number } = TITLE_TYPE,
): number {
  const type = TEXT_TYPE[style];
  const measure = Math.min(width, MEASURE * textWidth("0", type));
  const lines = (text: string, at: number) => proseLines(text, at, type);
  const plain = (text: string) => proseText(text, placeholder)[0] ?? "";
  const blocks = markdownBlocks(markdown).map((b) =>
    b.kind === "p" || b.kind === "h"
      ? lines(plain(b.text), measure) * type.lineHeight
      : b.items.reduce(
          (sum, item) => sum + lines(plain(item), measure - LIST_INDENT) * type.lineHeight,
          0,
        ) +
        ITEM_GAP * (b.items.length - 1),
  );
  const prose =
    blocks.reduce((sum, h) => sum + h, 0) + PARAGRAPH_GAP * Math.max(0, blocks.length - 1);
  return (
    (title === undefined
      ? 0
      : proseLines(title, width, titleType) * titleType.lineHeight + HEAD_GAP) + prose
  );
}

function signed(value: number, metric: MetricInfo, locale: string): string {
  const text = formatValue(value, metric, locale, "headline");
  return value > 0 ? `+${text}` : text;
}

/** The text a reference such as {{revenue.change_pct}} stands for; undefined when it names no value. */
export function referenceText(
  raw: string,
  values: Record<string, TextValue>,
  ctx: Pick<RenderContext, "data">,
): string | undefined {
  const [ref] = textReferences(raw);
  const value = ref?.name === undefined ? undefined : values[ref.name];
  if (ref?.name === undefined || value === undefined) return undefined;
  if (value.presetOnly === true) return DASH;
  const metric = metricOf(ctx, ref.name);
  const locale = ctx.data.locale;
  switch (ref.field ?? "value") {
    case "value":
      return formatValue(value.value, metric, locale, "headline");
    case "previous":
      return formatValue(value.previousValue ?? null, metric, locale, "headline");
    case "change": {
      const change = value.change ?? null;
      if (change === null || !Number.isFinite(change)) return DASH;
      return value.changeKind === "points"
        ? (formatChange(change, "points", locale) ?? DASH)
        : signed(change, metric, locale);
    }
    case "change_pct":
      return formatChange(value.changePct ?? null, value.changeKind ?? "relative", locale) ?? DASH;
    default:
      return undefined;
  }
}

/** A block whose title reads as it shows: each {{reference}} drawn from the block's title values. */
export function readTitle<T extends BlockData>(block: T, ctx: Pick<RenderContext, "data">): T {
  const { title, titleValues, ...rest } = block;
  if (title === undefined || titleValues === undefined) return block;
  return {
    ...rest,
    title: titleText(title, (raw) => referenceText(raw, titleValues, ctx) ?? raw),
  } as T;
}

/** A dashboard whose block titles read as they show (readTitle). */
export function readTitles(data: DashboardData): DashboardData {
  return data.blocks.some((b) => b.titleValues !== undefined)
    ? { ...data, blocks: data.blocks.map((b) => readTitle(b, { data })) }
    : data;
}

export function withheldNote(
  values: Record<string, TextValue>,
  ctx: RenderContext,
): string | undefined {
  const waiting = Object.entries(values).filter(([, v]) => v.presetOnly === true);
  if (waiting.length === 0) return undefined;
  return withheldText(
    waiting.find(([, v]) => v.singleOnly !== undefined)?.[1].singleOnly,
    withheldLabels(
      waiting.map(([name]) => name),
      ctx,
    ),
  );
}

export function renderText(block: TextData, ctx: RenderContext): string {
  const lang = langAttr(ctx.data.locale);
  const body = renderMarkdown(block.markdown, (raw) => {
    const text = referenceText(raw, block.values, ctx);
    return text === undefined ? esc(raw) : `<span class="hm-ref"${lang}>${esc(text)}</span>`;
  });
  const waiting = Object.entries(block.values).filter(([, v]) => v.presetOnly === true);
  const note =
    waiting.length === 0
      ? ""
      : `<p class="hm-text-preset">${esc(
          withheldText(
            waiting.find(([, v]) => v.singleOnly !== undefined)?.[1].singleOnly,
            withheldLabels(
              waiting.map(([name]) => name),
              ctx,
            ),
          ),
        )}</p>`;
  const id = `hm-${block.id}-t`;
  const head =
    block.title === undefined
      ? ""
      : `<header class="hm-card-head"><h2 id="${esc(id)}">${esc(block.title)}</h2></header>`;
  const labelled = block.title === undefined ? "" : ` aria-labelledby="${esc(id)}"`;
  return `<section class="hm-card hm-text hm-text-${block.style}" style="--span:${Math.max(MIN_TEXT_SPAN, block.span)}"${labelled}>${head}<div class="hm-prose">${body}</div>${note}</section>`;
}

export function textStyles(theme: Theme): string {
  const { note, lede } = TEXT_TYPE;
  return [
    `.hm-prose{display:flex;flex-direction:column;gap:${PARAGRAPH_GAP}px;max-width:${MEASURE}ch;font-size:${note.size}px;line-height:${note.lineHeight}px;color:var(--hm-text);overflow-wrap:anywhere}.hm-prose :is(p,li){margin:0;color:inherit}`,
    `.hm-prose :is(ul,ol){margin:0;padding:0 0 0 ${LIST_INDENT - 2}px;display:flex;flex-direction:column;gap:${ITEM_GAP}px}.hm-prose li{padding-left:2px}`,
    ".hm-prose strong{font-weight:600}.hm-prose a{color:inherit;text-decoration:underline;text-decoration-color:var(--hm-text-subtle);text-underline-offset:2px}.hm-prose a:hover{text-decoration-color:currentColor}.hm-prose a:focus-visible{outline:2px solid var(--hm-focus);outline-offset:1px;border-radius:2px}",
    `.hm-ref{white-space:nowrap}.hm-text-lede .hm-prose{font-size:${lede.size}px;line-height:${lede.lineHeight}px;letter-spacing:-0.01em}.hm-text-preset{${sizeCss(theme.type.caption)};color:var(--hm-text-subtle)}`,
  ].join("");
}
