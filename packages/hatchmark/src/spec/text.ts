export const TEXT_REFERENCE_FIELDS = ["value", "previous", "change", "change_pct"] as const;
export type TextReferenceField = (typeof TEXT_REFERENCE_FIELDS)[number];

const TEXT_REFERENCE_BODY = /^([a-z][a-z0-9_]*)(?:\.([a-z_]+))?$/;

export interface TextReference {
  /** Offset of the opening braces in the markdown; -1 when line breaks inside it were joined. */
  index: number;
  /** The reference as written, braces included. */
  raw: string;
  /** Set when the body is a metric name with an optional field. */
  name?: string;
  /** The field as written; valid only when it is one of TEXT_REFERENCE_FIELDS. */
  field?: string;
}

/**
 * The {{metric}} and {{metric.field}} references a text block draws, in order: the ones
 * inlineTokens finds in each paragraph and list item, as the renderer does. index is the offset of
 * each in the markdown, or -1 when line breaks inside it were joined.
 */
export function textReferences(markdown: string): TextReference[] {
  const raws = markdownBlocks(markdown).flatMap((b) =>
    ("items" in b ? b.items : [b.text]).flatMap((part) => refsIn(inlineTokens(part))),
  );
  let from = 0;
  return raws.map((raw) => {
    const index = markdown.indexOf(raw, from);
    if (index >= 0) from = index + raw.length;
    return parseReference(raw, index);
  });
}

/** A {{...}} reference as written, read: its metric name and field when the body is valid. */
export function parseReference(raw: string, index: number): TextReference {
  const parsed = TEXT_REFERENCE_BODY.exec(raw.slice(2, -2).trim());
  return {
    index,
    raw,
    ...(parsed?.[1] === undefined ? {} : { name: parsed[1] }),
    ...(parsed?.[2] === undefined ? {} : { field: parsed[2] }),
  };
}

export type TitlePart =
  | { kind: "text"; text: string; literal?: true }
  | { kind: "ref"; raw: string; index: number };

/**
 * A card title as text and the {{metric}} and {{metric.field}} references a text block takes;
 * \{ shows a brace. Everything else, Markdown included, is text.
 */
export function titleParts(title: string): TitlePart[] {
  const out: TitlePart[] = [];
  const push = (text: string) => {
    const last = out.at(-1);
    if (last?.kind === "text" && !last.literal) last.text += text;
    else out.push({ kind: "text", text });
  };
  let i = 0;
  while (i < title.length) {
    if (title.startsWith("\\{", i)) {
      out.push({ kind: "text", text: "{", literal: true });
      i += 2;
      continue;
    }
    if (title.startsWith("{{", i)) {
      const end = title.indexOf("}}", i + 2);
      if (end >= 0 && !/[{}]/.test(title.slice(i + 2, end))) {
        out.push({ kind: "ref", raw: title.slice(i, end + 2), index: i });
        i = end + 2;
        continue;
      }
    }
    push(title[i] as string);
    i += 1;
  }
  return out;
}

/** The references a card title draws, in order, with each one's offset in the title. */
export function titleReferences(title: string | undefined): TextReference[] {
  return title === undefined
    ? []
    : titleParts(title).flatMap((p) => (p.kind === "ref" ? [parseReference(p.raw, p.index)] : []));
}

/** The metrics a card title references, each once, in order of first use. */
export function titleMetrics(title: string | undefined): string[] {
  return [
    ...new Set(titleReferences(title).flatMap((r) => (r.name === undefined ? [] : [r.name]))),
  ];
}

/** Whether a card title draws a {{ as text: one that opens no reference. */
export function titleUnclosed(title: string): boolean {
  return titleParts(title).some((p) => p.kind === "text" && !p.literal && p.text.includes("{{"));
}

/** A card title as it reads, with each reference drawn by reference. */
export function titleText(title: string, reference: (raw: string) => string): string {
  return titleParts(title)
    .map((p) => (p.kind === "text" ? p.text : reference(p.raw)))
    .join("");
}

function refsIn(tokens: InlineToken[]): string[] {
  return tokens.flatMap((t) =>
    t.kind === "ref" ? [t.raw] : t.kind === "text" ? [] : refsIn(t.children),
  );
}

function textIn(tokens: InlineToken[]): string[] {
  return tokens.flatMap((t) =>
    t.kind === "text" ? (t.literal ? [] : [t.text]) : t.kind === "ref" ? [] : textIn(t.children),
  );
}

/** Paragraphs and list items that draw a {{ as text: one that opens no reference. */
export function unclosedReferences(markdown: string): number {
  return markdownBlocks(markdown)
    .flatMap((b) => ("items" in b ? b.items : [b.text]))
    .filter((part) => textIn(inlineTokens(part)).some((t) => t.includes("{{"))).length;
}

/** The metrics a text block's markdown references, each once, in order of first use. */
export function textMetrics(markdown: string): string[] {
  return [
    ...new Set(textReferences(markdown).flatMap((r) => (r.name === undefined ? [] : [r.name]))),
  ];
}

export interface MarkdownList {
  kind: "ul" | "ol";
  start: number;
  items: string[];
}

export type MarkdownBlock =
  | { kind: "p"; text: string }
  | { kind: "h"; level: 2 | 3; text: string }
  | MarkdownList;

const BULLET = /^ {0,3}[-*+][ \t]+(.*)$/;
const NUMBERED = /^ {0,3}(\d{1,9})[.)][ \t]+(.*)$/;
const HEADING = /^ {0,3}(#{2,3})[ \t](.*)$/;
const ESCAPABLE = /[\\`*_{}[\]()#+\-.!<>|~]/;

function headingText(raw: string): string {
  const text = raw.trim();
  let end = text.length;
  while (end > 0 && text[end - 1] === "#") end--;
  const closed = end > 0 && end < text.length && /[ \t]/.test(text[end - 1] ?? "");
  return (closed ? text.slice(0, end) : text).trim();
}

/** Paragraphs, lists, and the ## and ### headings a report draws, of the Markdown subset. */
export function markdownBlocks(markdown: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  let paragraph: string[] = [];
  let list: MarkdownList | undefined;
  let gap = false;
  const flush = () => {
    if (paragraph.length > 0) blocks.push({ kind: "p", text: paragraph.join(" ") });
    paragraph = [];
  };
  for (const raw of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    if (line === "") {
      flush();
      gap = true;
      continue;
    }
    const heading = HEADING.exec(raw);
    if (heading) {
      flush();
      list = undefined;
      gap = false;
      blocks.push({
        kind: "h",
        level: heading[1] === "##" ? 2 : 3,
        text: headingText(heading[2] ?? ""),
      });
      continue;
    }
    const bullet = BULLET.exec(raw);
    const numbered = bullet ? null : NUMBERED.exec(raw);
    if (bullet || numbered) {
      flush();
      const kind = bullet ? "ul" : "ol";
      const text = ((bullet ? bullet[1] : numbered?.[2]) ?? "").trim();
      if (list?.kind !== kind || blocks.at(-1) !== list) {
        list = { kind, start: Number(numbered?.[1] ?? 1), items: [] };
        blocks.push(list);
      }
      list.items.push(text);
      gap = false;
      continue;
    }
    if (list !== undefined && blocks.at(-1) === list && !gap) {
      const last = list.items.length - 1;
      list.items[last] = `${list.items[last]} ${line}`;
      continue;
    }
    list = undefined;
    gap = false;
    paragraph.push(line);
  }
  flush();
  return blocks;
}

export type InlineToken =
  | { kind: "text"; text: string; literal?: true }
  | { kind: "ref"; raw: string }
  | { kind: "strong"; children: InlineToken[] }
  | { kind: "link"; href: string; children: InlineToken[] };

/** A link target a page may follow: http(s), mailto, or a path or fragment on the same site. */
export function safeHref(url: string): boolean {
  if (url === "" || /[\s<>"\\]/.test(url)) return false;
  if ([...url].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)) return false;
  if (/^(https?:\/\/|mailto:)/i.test(url)) return true;
  return !/^[^/?#]*:/.test(url) && !url.startsWith("//");
}

function closing(text: string, open: number, pair: "[]" | "()"): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "\\") i += 1;
    else if (text[i] === pair[0]) depth += 1;
    else if (text[i] === pair[1]) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * One paragraph or list item as text, {{references}}, **bold** and [links](url). A link whose
 * target is not safeHref keeps only its text; anything else, raw HTML included, is text.
 */
export function inlineTokens(text: string): InlineToken[] {
  const out: InlineToken[] = [];
  const push = (chars: string) => {
    const last = out.at(-1);
    if (last?.kind === "text" && !last.literal) last.text += chars;
    else out.push({ kind: "text", text: chars });
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch === "\\" && ESCAPABLE.test(text[i + 1] ?? "")) {
      out.push({ kind: "text", text: text[i + 1] as string, literal: true });
      i += 2;
      continue;
    }
    if (text.startsWith("{{", i)) {
      const end = text.indexOf("}}", i + 2);
      if (end >= 0 && !/[{}]/.test(text.slice(i + 2, end))) {
        out.push({ kind: "ref", raw: text.slice(i, end + 2) });
        i = end + 2;
        continue;
      }
    }
    if (text.startsWith("**", i)) {
      const end = text.indexOf("**", i + 2);
      if (end > i + 2) {
        out.push({ kind: "strong", children: inlineTokens(text.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }
    if (ch === "[") {
      const close = closing(text, i, "[]");
      const end = close < 0 || text[close + 1] !== "(" ? -1 : closing(text, close + 1, "()");
      if (end >= 0) {
        const children = inlineTokens(text.slice(i + 1, close));
        const href = text.slice(close + 2, end).trim();
        if (safeHref(href)) out.push({ kind: "link", href, children });
        else for (const child of children) out.push(child);
        i = end + 1;
        continue;
      }
    }
    push(ch);
    i += 1;
  }
  return out;
}

/** The visible text of inline tokens, with each reference drawn by reference. */
export function plainText(tokens: InlineToken[], reference: (raw: string) => string): string {
  return tokens
    .map((t) =>
      t.kind === "text"
        ? t.text
        : t.kind === "ref"
          ? reference(t.raw)
          : plainText(t.children, reference),
    )
    .join("");
}

export interface MarkdownProblem {
  kind: "heading" | "image" | "table" | "html";
  /** Offset in the markdown. */
  index: number;
  length: number;
}

const UNSUPPORTED: { kind: MarkdownProblem["kind"]; pattern: RegExp }[] = [
  { kind: "heading", pattern: /^ {0,3}#{1,6}(?=[ \t]|$)/gm },
  { kind: "image", pattern: /(?<!\\)!\[[^\]\n]*\]\([^)\n]*\)/g },
  {
    kind: "table",
    pattern: /^ {0,3}\|?[ \t]*:?-{3,}:?[ \t]*(\|[ \t]*:?-{3,}:?[ \t]*)+\|?[ \t]*$/gm,
  },
  { kind: "html", pattern: /(?<!\\)<\/?[a-zA-Z][a-zA-Z0-9-]*(\s[^<>]*)?\/?>|(?<!\\)<!--/g },
];

/** Headings, images, tables and raw HTML: Markdown a text block does not draw. */
export function unsupportedMarkdown(markdown: string): MarkdownProblem[] {
  return UNSUPPORTED.flatMap(({ kind, pattern }) =>
    [...markdown.matchAll(pattern)].map((m) => ({ kind, index: m.index, length: m[0].length })),
  ).sort((a, b) => a.index - b.index);
}

/** The visible text of every paragraph and list item, with references drawn by reference. */
export function proseText(markdown: string, reference: (raw: string) => string): string[] {
  return markdownBlocks(markdown).flatMap((b) =>
    ("items" in b ? b.items : [b.text]).map((t) => plainText(inlineTokens(t), reference)),
  );
}

/** Sentences in a piece of prose: runs ending in . ! or ? followed by a space or the end. */
export function sentenceCount(text: string): number {
  return text
    .trim()
    .split(/(?<=[.!?])\s+(?=\S)/)
    .filter((s) => /\p{L}/u.test(s)).length;
}

/** Currency amounts and percentages written as literal numbers, such as $1.2M or 12%. */
export const LITERAL_AMOUNT =
  /(?:[$\u20AC\u00A3\u00A5]\s?\d[\d,]*(?:\.\d+)?\s?[KMBT]?|\b\d[\d,]*(?:\.\d+)?\s?(?:%|pp\b))/g;

const PLAIN_NUMBER =
  /(?<![\w.,\-/:$\u20AC\u00A3\u00A5])(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+\.\d+|\d{3,})\s?([KMB])?(?![\w\-/:%]|[.,]\d|\s?pp\b)/g;
const MONTH_BEFORE =
  /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(?:\d{1,2}(?:st|nd|rd|th)?,?\s+)?$/i;
const SCALE = { K: 1e3, M: 1e6, B: 1e9 } as const;

/**
 * Plain numbers written in prose that a reader would take for a metric's value: 100 or more, or
 * with decimals or a K, M or B suffix. Years from 1900 to 2100, dates, times, list numbers and
 * the currency amounts and percentages LITERAL_AMOUNT finds are not listed.
 */
export function plainNumbers(text: string): { text: string; value: number; step: number }[] {
  return [...text.matchAll(PLAIN_NUMBER)].flatMap((m) => {
    const digits = (m[1] ?? "").replaceAll(",", "");
    const scale = m[2] === undefined ? 1 : SCALE[m[2] as keyof typeof SCALE];
    const value = Number(digits) * scale;
    const year =
      m[2] === undefined &&
      /^\d{4}$/.test(digits) &&
      ((value >= 1900 && value <= 2100) || MONTH_BEFORE.test(text.slice(0, m.index)));
    if (year || !Number.isFinite(value)) return [];
    const decimals = digits.split(".")[1]?.length ?? 0;
    return [{ text: m[0], value, step: 10 ** -decimals * scale }];
  });
}
