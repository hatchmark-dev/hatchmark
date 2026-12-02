import type { Annotation, BarData, LineData } from "../compiler/dashboard-data.js";
import { CAPTION, LABEL_LINE, type RenderContext } from "./chart.js";
import { formatDay, formatRange, parseDate } from "./format.js";
import { textWidth, truncateEnd } from "./measure.js";
import { r, svgText } from "./svg.js";

export const NOTE_ROW = LABEL_LINE + 4;
const LABEL_GAP = 4;
const LABEL_SPACING = 8;
const MIN_CHARS = 4;
const FOOTNOTE_TOP = 8;
const STYLE = { size: CAPTION } as const;

/** An annotation on the axis it is drawn on: the buckets its first and last day fall in. */
export interface PlacedNote {
  note: Annotation;
  first: number;
  last: number;
  span: boolean;
}

export interface NoteRuntime {
  label: string;
  when: string;
  text?: string;
  at: [number, number];
}

export function placeNotes(
  axis: LineData["axis"] | BarData["axis"],
  notes: readonly Annotation[] | undefined,
): PlacedNote[] {
  if (axis.kind !== "time" || notes === undefined || axis.buckets.length === 0) return [];
  const { buckets, window } = axis;
  const bucketOf = (day: string) => {
    let i = 0;
    while (i + 1 < buckets.length && (buckets[i + 1] as string) <= day) i++;
    return i;
  };
  return notes
    .filter((note) => note.to >= window.start && note.from < window.end)
    .map((note) => ({
      note,
      first: bucketOf(note.from < window.start ? window.start : note.from),
      last: bucketOf(note.to),
      span: note.from !== note.to,
    }));
}

function noteWhen(note: Annotation, locale: string): string {
  const from = parseDate(note.from);
  if (note.from === note.to) return formatDay(from, locale);
  const to = parseDate(note.to);
  const months = from.getUTCDate() === 1 && new Date(to.getTime() + 86_400_000).getUTCDate() === 1;
  return formatRange(from, to, locale, { day: !months, year: true });
}

export function noteRuntime(placed: readonly PlacedNote[], ctx: RenderContext): NoteRuntime[] {
  return placed.map(({ note, first, last }) => ({
    label: note.label,
    when: noteWhen(note, ctx.data.locale),
    ...(note.description === undefined ? {} : { text: note.description }),
    at: [first, last],
  }));
}

export function describeNotes(placed: readonly PlacedNote[], ctx: RenderContext): string {
  if (placed.length === 0) return "";
  const items = placed.map(({ note }) => {
    const head = `${note.label}, ${noteWhen(note, ctx.data.locale)}`;
    return note.description === undefined ? head : `${head}: ${note.description}`;
  });
  return `Marked: ${items.join("; ")}.`;
}

/** Shaded bands for spans, drawn under the gridlines. */
export function noteBands(
  ctx: RenderContext,
  placed: readonly PlacedNote[],
  slot: (i: number) => [number, number],
  top: number,
  bottom: number,
): string {
  return placed
    .filter((p) => p.span)
    .map((p) => {
      const a = slot(p.first)[0];
      const b = slot(p.last)[1];
      return `<rect x="${r(a)}" y="${r(top)}" width="${r(b - a)}" height="${r(bottom - top)}"${ctx.paint.attrs("textSubtle", undefined, "hm-note")} fill-opacity="0.12"/>`;
    })
    .join("");
}

export interface NoteLabel {
  row: number;
  x: number;
  end: boolean;
  text: string;
}

/**
 * Where each mark's label goes, in up to rows rows above the plot, row 0 nearest it. A day's rule
 * runs up through every row to its label's, so a label never crosses the rule of another day in
 * its row. Each label goes beside its rule or band start, on the side with room, in the lowest row
 * where it fits whole; when none does it is cut to the most room. A label cut below four
 * characters is left out (the tooltip and the description still name it), and its rule stops at
 * row 0.
 */
export function layoutNotes(
  placed: readonly PlacedNote[],
  anchor: (p: PlacedNote) => number,
  left: number,
  right: number,
  rows: number,
  textOf: (p: PlacedNote) => string = (p) => p.note.label,
): Map<PlacedNote, NoteLabel | undefined> {
  const marks = placed
    .map((p) => ({ p, x: anchor(p) }))
    .sort((a, b) => a.x - b.x || a.p.first - b.p.first);
  const floors = Array.from({ length: rows }, () => left);
  const out = new Map<PlacedNote, NoteLabel | undefined>();
  marks.forEach(({ p, x }, j) => {
    const next = marks.slice(j + 1).find((m) => !m.p.span)?.x ?? Number.POSITIVE_INFINITY;
    const label = textOf(p);
    const full = textWidth(label, STYLE);
    const options = floors.map((floor, row) => {
      const after =
        x + LABEL_GAP >= floor
          ? Math.min(row === 0 ? next - LABEL_SPACING : right, right) - (x + LABEL_GAP)
          : Number.NEGATIVE_INFINITY;
      const before = x - LABEL_GAP - floor;
      return { row, after, before, room: Math.max(after, before) };
    });
    const whole = options.find((o) => o.after >= full || o.before >= full);
    const best = whole ?? options.reduce((a, b) => (b.room > a.room ? b : a));
    const end = best.after < full && best.before > best.after;
    const text = truncateEnd(label, end ? best.before : best.after, STYLE);
    const shown = text === label || Array.from(text).length >= MIN_CHARS;
    const row = shown ? best.row : 0;
    if (shown) {
      const start = end ? x - LABEL_GAP - textWidth(text, STYLE) : x + LABEL_GAP;
      floors[row] = Math.max(floors[row] as number, start + textWidth(text, STYLE) + LABEL_SPACING);
    }
    if (!p.span) {
      for (let r = 0; r <= row; r++) floors[r] = Math.max(floors[r] as number, x + LABEL_GAP);
    }
    out.set(p, shown ? { row, x: end ? x - LABEL_GAP : x + LABEL_GAP, end, text } : undefined);
  });
  return out;
}

/**
 * How the marks are labelled: rows is 0 without marks, else 1 or 2. When a label would be cut or
 * left out, every mark is numbered instead (numbered) and the key under the chart lists the full
 * labels with their dates, so no label is lost on a narrow card.
 */
export interface NotePlan {
  rows: number;
  numbered: boolean;
}

/** The numbers of numbered marks: in date order, from 1. */
export function noteNumbers(placed: readonly PlacedNote[]): Map<PlacedNote, string> {
  const order = [...placed].sort(
    (a, b) => a.first - b.first || a.last - b.last || a.note.from.localeCompare(b.note.from),
  );
  return new Map(order.map((p, k) => [p, String(k + 1)]));
}

export function planNotes(
  placed: readonly PlacedNote[],
  anchor: (p: PlacedNote) => number,
  left: number,
  right: number,
): NotePlan {
  if (placed.length === 0) return { rows: 0, numbered: false };
  const rowsOf = (layout: Map<PlacedNote, NoteLabel | undefined>) =>
    Math.max(1, ...[...layout.values()].map((l) => (l === undefined ? 1 : l.row + 1)));
  const labels = layoutNotes(placed, anchor, left, right, 2);
  if (placed.every((p) => labels.get(p)?.text === p.note.label)) {
    return { rows: rowsOf(labels), numbered: false };
  }
  const numbers = noteNumbers(placed);
  const textOf = (p: PlacedNote) => numbers.get(p) ?? "";
  return { rows: rowsOf(layoutNotes(placed, anchor, left, right, 2, textOf)), numbered: true };
}

/** Lines of text no wider than width: words wrap, and a word wider than a line breaks inside. */
export function wrapNote(text: string, width: number): string[] {
  const pieces = text.split(" ").flatMap((word) => {
    if (textWidth(word, STYLE) <= width) return [word];
    const parts: string[] = [];
    let part = "";
    for (const ch of Array.from(word)) {
      if (part !== "" && textWidth(part + ch, STYLE) > width) {
        parts.push(part);
        part = "";
      }
      part += ch;
    }
    return [...parts, part];
  });
  const lines: string[] = [];
  for (const piece of pieces) {
    const last = lines.at(-1);
    if (last !== undefined && textWidth(`${last} ${piece}`, STYLE) <= width) {
      lines[lines.length - 1] = `${last} ${piece}`;
    } else {
      lines.push(piece);
    }
  }
  return lines;
}

/**
 * The key of numbered marks: each number with the mark's full label and date, wrapped to width;
 * empty unless numbered.
 */
export function noteKey(
  ctx: RenderContext,
  placed: readonly PlacedNote[],
  numbered: boolean,
  width: number,
): { height: number; svg: (top: number) => string } {
  if (!numbered || placed.length === 0) return { height: 0, svg: () => "" };
  const numbers = noteNumbers(placed);
  const indent = textWidth(`${placed.length}`, { ...STYLE, weight: 500 }) + 6;
  const items = [...numbers].map(([p, n]) => ({
    n,
    lines: wrapNote(`${p.note.label} \u00B7 ${noteWhen(p.note, ctx.data.locale)}`, width - indent),
  }));
  const count = items.reduce((sum, item) => sum + item.lines.length, 0);
  return {
    height: FOOTNOTE_TOP + count * LABEL_LINE,
    svg: (top) => {
      let y = top + FOOTNOTE_TOP + LABEL_LINE / 2;
      return items
        .map((item) => {
          const out = [
            svgText(ctx.paint, 0, y, item.n, { ...STYLE, weight: 500, color: "textMuted" }),
            ...item.lines.map((line, k) =>
              svgText(ctx.paint, indent, y + k * LABEL_LINE, line, {
                ...STYLE,
                color: "textMuted",
                lang: ctx.data.locale,
              }),
            ),
          ];
          y += item.lines.length * LABEL_LINE;
          return out.join("");
        })
        .join("");
    },
  };
}

/**
 * Each day's dashed rule from its label down to bottom (the baseline, or above a bar and its value),
 * under the data, and the labels (or numbers) in the rows above the plot; labelled false draws the
 * rules up to row 0 and no labels.
 */
export function noteMarks(
  ctx: RenderContext,
  placed: readonly PlacedNote[],
  anchor: (p: PlacedNote) => number,
  frame: {
    top: number;
    bottom: number | ((p: PlacedNote) => number);
    left: number;
    right: number;
    plan: NotePlan;
  },
  labelled: boolean,
): string {
  if (placed.length === 0) return "";
  const numbers = frame.plan.numbered ? noteNumbers(placed) : undefined;
  const layout = labelled
    ? layoutNotes(placed, anchor, frame.left, frame.right, frame.plan.rows, (p) =>
        numbers === undefined ? p.note.label : (numbers.get(p) ?? ""),
      )
    : new Map<PlacedNote, NoteLabel | undefined>();
  const rowTop = (row: number) => frame.top - NOTE_ROW * (row + 1);
  return placed
    .map((p) => {
      const label = layout.get(p);
      const x = r(anchor(p));
      const rule = p.span
        ? ""
        : `<line x1="${x}" y1="${r(rowTop(label?.row ?? 0) + 2)}" x2="${x}" y2="${r(typeof frame.bottom === "number" ? frame.bottom : frame.bottom(p))}"${ctx.paint.attrs(undefined, "textMuted", "hm-note")} stroke-dasharray="3 3"/>`;
      if (label === undefined) return rule;
      return (
        rule +
        svgText(ctx.paint, label.x, rowTop(label.row) + LABEL_LINE / 2, label.text, {
          ...STYLE,
          ...(numbers === undefined ? {} : { weight: 500 as const }),
          color: "textMuted",
          ...(label.end ? { anchor: "end" as const } : {}),
          ...(label.text === p.note.label ? {} : { title: p.note.label }),
        })
      );
    })
    .join("");
}
