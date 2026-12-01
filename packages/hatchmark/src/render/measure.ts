import { FONT_METRICS, UNITS_PER_EM } from "./text-metrics.js";

export type FontWeight = 400 | 500 | 600;

export interface TextStyle {
  size: number;
  weight?: FontWeight;
}

interface Table {
  advances: Map<number, number>;
  kerning: Map<string, number>;
}

const tables = new Map<FontWeight, Table>();

function table(weight: FontWeight): Table {
  let found = tables.get(weight);
  if (found !== undefined) return found;
  const metrics = FONT_METRICS[weight];
  const advances = new Map<number, number>();
  for (let i = 0; i < metrics.advances.length; i += 2) {
    advances.set(metrics.advances[i] as number, metrics.advances[i + 1] as number);
  }
  const kerning = new Map<string, number>();
  for (const entry of metrics.kerning.split("\t")) {
    if (entry !== "") kerning.set(entry.slice(0, 2), Number(entry.slice(2)));
  }
  found = { advances, kerning };
  tables.set(weight, found);
  return found;
}

// Browsers draw code points outside the bundled subsets with a fallback font, so this is an
// estimate.
function fallbackAdvance(cp: number): number {
  if (cp >= 0x0300 && cp <= 0x036f) return 0;
  if (cp >= 0x1100 && (cp <= 0x115f || (cp >= 0x2e80 && cp <= 0xa4cf) || cp >= 0xac00)) {
    return UNITS_PER_EM;
  }
  return 560;
}

export function textWidth(text: string, style: TextStyle): number {
  const { advances, kerning } = table(style.weight ?? 400);
  let units = 0;
  let previous = "";
  for (const char of text) {
    const cp = char.codePointAt(0) as number;
    units += advances.get(cp) ?? fallbackAdvance(cp);
    if (previous !== "") units += kerning.get(previous + char) ?? 0;
    previous = char;
  }
  return (units * style.size) / UNITS_PER_EM;
}

export function truncateEnd(text: string, maxWidth: number, style: TextStyle): string {
  if (textWidth(text, style) <= maxWidth) return text;
  const chars = Array.from(text);
  let keep = chars.length - 1;
  const build = () => `${chars.slice(0, keep).join("").trimEnd()}\u2026`;
  while (keep > 1 && textWidth(build(), style) > maxWidth) keep--;
  const result = build();
  return textWidth(result, style) <= maxWidth ? result : "\u2026";
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const UNMEASURED = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u{fe0f}|\u{20e3}/u;

function graphemes(text: string): string[] {
  return Array.from(segmenter.segment(text), (s) => s.segment);
}

function sharedStart(a: readonly string[], b: readonly string[]): number {
  let n = 0;
  while (n < a.length && a[n] === b[n]) n++;
  return n;
}

/**
 * Each text cut to the width as truncateEnd cuts it, except that texts which would look the same
 * once cut keep the part where they differ, after a shorter head: "Merchants in the…West". A
 * rewritten text fits, holds no emoji, pictograph or flag, and is never what truncateEnd makes of
 * any text in the key. Rewrites are assigned to as many clashing texts as possible at once; a text
 * left without one stays cut as truncateEnd cuts it.
 */
export function truncateDistinct(
  texts: readonly string[],
  maxWidth: number,
  style: TextStyle,
): string[] {
  const cut = texts.map((t) => truncateEnd(t, maxWidth, style));
  const clashes = (i: number) => cut.some((shown, j) => shown === cut[i] && texts[j] !== texts[i]);
  const cuts = new Set(cut);
  const usable = (t: string) =>
    !cuts.has(t) && !UNMEASURED.test(t) && textWidth(t, style) <= maxWidth;
  const clashing = new Map<string, string[]>();
  cut.forEach((shown, i) => {
    const text = texts[i] as string;
    if (clashes(i) && !clashing.has(text)) clashing.set(text, candidatesFor(text, shown));
  });
  const owner = new Map<string, string>();
  const assign = (text: string, seen: Set<string>): boolean =>
    (clashing.get(text) ?? []).some((candidate) => {
      if (seen.has(candidate)) return false;
      seen.add(candidate);
      const holder = owner.get(candidate);
      if (holder !== undefined && !assign(holder, seen)) return false;
      owner.set(candidate, text);
      return true;
    });
  for (const text of clashing.keys()) assign(text, new Set());
  const chosen = new Map(Array.from(owner, ([candidate, text]) => [text, candidate]));
  return cut.map((shown, i) => chosen.get(texts[i] as string) ?? shown);

  function candidatesFor(text: string, shown: string): string[] {
    const chars = graphemes(text);
    const starts = texts
      .filter((t, j) => cut[j] === shown && t !== text)
      .map((t) => sharedStart(chars, graphemes(t)));
    const wordOf = (at: number) => {
      let word = at;
      while (word > 0 && chars[word - 1] !== " ") word--;
      return word;
    };
    const differ = [Math.min(...starts), Math.max(...starts)];
    const froms = [...new Set(differ.flatMap((at) => [wordOf(at), at]))];
    const candidates = froms.flatMap((from) => {
      const rest = chars.slice(from);
      const heads = Array.from(
        { length: Math.max(0, from - 1) },
        (_, k) =>
          `${chars
            .slice(0, from - 1 - k)
            .join("")
            .trimEnd()}\u2026${rest.join("")}`,
      );
      const tails = Array.from(
        { length: rest.length - 1 },
        (_, k) =>
          `\u2026${rest
            .slice(0, rest.length - 1 - k)
            .join("")
            .trimEnd()}\u2026`,
      );
      return [...heads, `\u2026${rest.join("")}`, ...(differ.includes(from) ? tails : [])];
    });
    return [...new Set(candidates)].filter(usable);
  }
}

export function wrapLines(
  text: string,
  maxWidth: number,
  style: TextStyle,
  maxLines: number,
): { lines: string[]; cut: boolean } {
  const words = text.split(" ");
  const lines: string[] = [];
  while (words.length > 0 && lines.length < maxLines - 1) {
    let count = 1;
    while (
      count < words.length &&
      textWidth(words.slice(0, count + 1).join(" "), style) <= maxWidth
    ) {
      count++;
    }
    const line = words.slice(0, count).join(" ");
    if (textWidth(line, style) > maxWidth) break;
    lines.push(line);
    words.splice(0, count);
  }
  if (words.length === 0) return { lines, cut: false };
  const rest = words.join(" ");
  lines.push(truncateEnd(rest, maxWidth, style));
  return { lines, cut: textWidth(rest, style) > maxWidth };
}

/**
 * Breaks text at spaces and after hyphens into lines no wider than maxWidth, splitting a word
 * between characters only when it is wider than a line by itself, so no text is lost.
 */
export function wrapWhole(text: string, maxWidth: number, style: TextStyle): string[] {
  const pieces = text.split(/(?<=[ -])/).flatMap((piece) => {
    if (textWidth(piece.trimEnd(), style) <= maxWidth) return [piece];
    const chunks: string[] = [];
    let chunk = "";
    for (const char of piece) {
      if (chunk !== "" && textWidth((chunk + char).trimEnd(), style) > maxWidth) {
        chunks.push(chunk);
        chunk = "";
      }
      chunk += char;
    }
    return [...chunks, chunk];
  });
  const lines: string[] = [];
  let line = "";
  for (const piece of pieces) {
    if (line !== "" && textWidth((line + piece).trimEnd(), style) > maxWidth) {
      lines.push(line.trimEnd());
      line = "";
    }
    line += piece;
  }
  lines.push(line.trimEnd());
  return lines;
}

/**
 * Breaks text at spaces and after hyphens into at most maxLines lines no wider than maxWidth, or
 * returns undefined when a word or the line count does not fit.
 */
export function breakLines(
  text: string,
  maxWidth: number,
  style: TextStyle,
  maxLines: number,
): string[] | undefined {
  const lines: string[] = [];
  let line = "";
  for (const piece of text.split(/(?<=[ -])/)) {
    if (textWidth(piece.trimEnd(), style) > maxWidth) return undefined;
    if (line !== "" && textWidth((line + piece).trimEnd(), style) > maxWidth) {
      lines.push(line.trimEnd());
      line = "";
    }
    line += piece;
  }
  lines.push(line.trimEnd());
  return lines.length <= maxLines ? lines : undefined;
}
