import {
  formatDate,
  formatKey,
  formatPreviousSpan,
  formatReadAt,
  formatSpan,
} from "@hatchmark/render/format.js";
import type { DateSpan } from "../compiler/index.js";
import type { QueryAnswer, RowValue, ValueAnswer } from "./answer.js";

export const ANSWER_TEXT_MAX_LINES = 50;
export const ANSWER_TEXT_MAX_CELL = 120;

const EMPTY = {
  no_complete_day: "no complete day yet",
  no_data: "no data",
} as const;

const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** Project and data text made safe to interpolate: no control or format characters, at most {@link ANSWER_TEXT_MAX_CELL} code points. */
function safe(text: string): string {
  const points = Array.from(text.replace(UNSAFE, " "));
  return points.length > ANSWER_TEXT_MAX_CELL
    ? `${points.slice(0, ANSWER_TEXT_MAX_CELL - 1).join("")}\u2026`
    : points.join("");
}

const cell = (text: string) => text.replaceAll("|", "\\|");

function key(value: string | number | boolean | null, locale: string): string {
  return typeof value === "number" ? String(value) : formatKey(value, locale);
}

function table(head: string[], body: string[][], omitted: number): string[] {
  const lines = [
    `| ${head.map(cell).join(" | ")} |`,
    `| ${head.map(() => "---").join(" | ")} |`,
    ...body.map((row) => `| ${row.map(cell).join(" | ")} |`),
  ];
  if (omitted > 0) lines.push(`${omitted} more rows in the structured answer.`);
  return lines;
}

function valueLine(v: ValueAnswer, answer: QueryAnswer, locale: string): string {
  const label = safe(answer.metrics[v.metric]?.label ?? v.metric);
  const span = v.current;
  const during =
    v.current_at !== undefined
      ? ` ${formatReadAt(span, v.current_at, locale).phrase}`
      : span === undefined
        ? ""
        : ` for ${formatSpan(span, locale)}`;
  if (v.empty !== undefined) return `${label}: ${EMPTY[v.empty]}${during}.`;
  const before = v.previous_window;
  const when =
    v.previous_at !== undefined
      ? ` ${formatReadAt(before, v.previous_at, locale, v.current_at).phrase}`
      : before === undefined
        ? ""
        : ` for ${formatPreviousSpan(before, span, locale)}`;
  const previous = v.previous_formatted === undefined ? "" : `${v.previous_formatted}${when}`;
  const compared =
    previous === ""
      ? ""
      : v.change_formatted === undefined
        ? `, against ${previous}`
        : `, ${v.change_formatted} vs ${previous}`;
  return `${label}: ${v.formatted}${during}${compared}.`;
}

function windowLine(span: DateSpan | undefined, locale: string): string[] {
  return span === undefined ? [] : [`Window: ${formatSpan(span, locale)}.`];
}

function rowCells(metrics: string[], values: Record<string, RowValue>): string[] {
  return metrics.map((m) => values[m]?.formatted ?? "");
}

/**
 * A short plain-text reading of an answer, built only from its formatted strings so a reader or a
 * model quotes exactly what the page shows: one line per value, or a Markdown table of at most
 * {@link ANSWER_TEXT_MAX_LINES} rows (the Other and Total rows always among them), then the
 * definitions, the as-of date, and the dashboard blocks that show the same numbers. Every label and
 * data value loses control and format characters and is cut to {@link ANSWER_TEXT_MAX_CELL} code points.
 */
export function answerText(answer: QueryAnswer): string {
  const { locale } = answer.provenance;
  const label = (m: string) => answer.metrics[m]?.label ?? m;
  const lines: string[] = [];
  if (answer.block !== undefined) {
    const { dashboard, id, type } = answer.block;
    lines.push(`Block ${safe(id)} (${type}) on dashboard ${safe(dashboard)}.`);
    if (answer.values === undefined && answer.series === undefined && answer.rows === undefined) {
      lines.push("Every number the block shows is in block.data.");
    }
  }
  if (answer.values !== undefined) {
    lines.push(...answer.values.map((v) => valueLine(v, answer, locale)));
  }
  if (answer.series !== undefined) {
    const { series } = answer;
    lines.push(...windowLine(series.window, locale));
    const partial = new Set(series.lines.flatMap((l) => (l.partial ?? []).map((p) => p.index)));
    const head = [
      "",
      ...series.lines.map((l) =>
        safe(l.split === undefined ? label(l.metric) : key(l.split, locale)),
      ),
    ];
    const body = series.labels.map((bucket, i) => [
      partial.has(i) ? `${bucket} (partial)` : bucket,
      ...series.lines.map((l) => l.formatted[i] ?? ""),
    ]);
    const kept = body.slice(0, ANSWER_TEXT_MAX_LINES);
    lines.push(...table(head, kept, body.length - kept.length));
  }
  if (answer.rows !== undefined) {
    const { rows } = answer;
    const metrics = Object.keys(answer.metrics);
    lines.push(...windowLine(rows.window, locale));
    if (rows.through !== undefined) lines.push(`Through ${formatDate(rows.through, locale)}.`);
    for (const [m, span] of Object.entries(rows.windows ?? {})) {
      lines.push(`Window for ${safe(label(m))}: ${formatSpan(span, locale)}.`);
    }
    for (const [m, day] of Object.entries(rows.throughs ?? {})) {
      lines.push(`${safe(label(m))} through ${formatDate(day, locale)}.`);
    }
    for (const m of rows.all_time ?? []) {
      lines.push(`${safe(label(m))} reads all rows, whatever the window.`);
    }
    for (const [m, reason] of Object.entries(rows.empty_metrics ?? {})) {
      lines.push(`${safe(label(m))}: ${EMPTY[reason]}.`);
    }
    for (const m of Object.keys(rows.shares_omitted ?? {})) {
      lines.push(
        `${safe(label(m))} has no shares of the total: some groups or the total are negative or zero.`,
      );
    }
    if (rows.empty !== undefined) {
      lines.push(`${EMPTY[rows.empty]}.`);
    } else {
      const body = rows.items.map((item) => [
        ...rows.columns.map((c) => safe(key(item.key[c] ?? null, locale))),
        ...rowCells(metrics, item.values),
      ]);
      const pad = rows.columns.slice(1).map(() => "");
      const summary = [
        ...(rows.other === undefined
          ? []
          : [
              [
                `Other (${rows.other.groups} groups)`,
                ...pad,
                ...rowCells(metrics, rows.other.values),
              ],
            ]),
        ...(rows.total === undefined
          ? []
          : [["Total", ...pad, ...rowCells(metrics, rows.total.values)]]),
      ];
      const kept = body.slice(0, ANSWER_TEXT_MAX_LINES - summary.length);
      lines.push(
        ...table(
          [...rows.columns, ...metrics.map(label)].map(safe),
          [...kept, ...summary],
          body.length - kept.length,
        ),
      );
    }
  }
  const asked = Object.keys(answer.metrics);
  const definitions = Object.entries(answer.provenance.definitions)
    .sort(([a], [b]) => (asked.indexOf(a) + 1 || Infinity) - (asked.indexOf(b) + 1 || Infinity))
    .map(([m, d]) => `${safe(label(m))} (${safe(d.file)})`);
  lines.push(`Definitions: ${definitions.join(", ")}.`);
  const sources = answer.provenance.sources.map((s) => safe(s.name)).join(", ");
  lines.push(
    `As of ${formatDate(answer.provenance.as_of, locale)}${sources === "" ? "" : ` (${sources})`}.`,
  );
  for (const match of answer.block === undefined ? answer.matches : []) {
    lines.push(`Same numbers as block ${safe(match.block)} on dashboard ${safe(match.dashboard)}.`);
  }
  return lines.join("\n");
}
