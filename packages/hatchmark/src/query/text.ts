import type { DateSpan } from "../compiler/index.js";
import { formatDate, formatKey, formatPreviousSpan, formatSpan } from "../render/format.js";
import type { QueryAnswer, RowValue, ValueAnswer } from "./answer.js";

export const ANSWER_TEXT_MAX_LINES = 50;
export const ANSWER_TEXT_MAX_CELL = 120;

const EMPTY = {
  no_complete_day: "no complete day yet",
  no_data: "no data",
} as const;

const UNSAFE = /[\p{Cc}\p{Cf}]/gu;

function cell(text: string): string {
  const clean = text.replace(UNSAFE, " ");
  const cut =
    clean.length > ANSWER_TEXT_MAX_CELL
      ? `${clean.slice(0, ANSWER_TEXT_MAX_CELL - 1)}\u2026`
      : clean;
  return cut.replaceAll("|", "\\|");
}

function table(head: string[], body: string[][], total: number): string[] {
  const shown = body.slice(0, ANSWER_TEXT_MAX_LINES);
  const lines = [
    `| ${head.map(cell).join(" | ")} |`,
    `| ${head.map(() => "---").join(" | ")} |`,
    ...shown.map((row) => `| ${row.map(cell).join(" | ")} |`),
  ];
  if (total > shown.length)
    lines.push(`${total - shown.length} more rows in the structured answer.`);
  return lines;
}

function valueLine(v: ValueAnswer, answer: QueryAnswer, locale: string): string {
  const label = answer.metrics[v.metric]?.label ?? v.metric;
  const span = v.current ?? answer.window.current;
  const during = span === undefined ? "" : ` for ${formatSpan(span, locale)}`;
  if (v.empty !== undefined) return `${label}: ${EMPTY[v.empty]}${during}.`;
  const before = v.previous_window ?? answer.window.previous;
  const compared =
    v.previous_formatted === undefined
      ? ""
      : `, ${v.change_formatted ?? "no change"} vs ${v.previous_formatted}${
          before === undefined ? "" : ` for ${formatPreviousSpan(before, span, locale)}`
        }`;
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
 * {@link ANSWER_TEXT_MAX_LINES} rows, then the definitions, the as-of date, and the dashboard
 * blocks that show the same numbers.
 */
export function answerText(answer: QueryAnswer): string {
  const { locale } = answer.provenance;
  const label = (m: string) => answer.metrics[m]?.label ?? m;
  const lines: string[] = [];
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
        l.split === undefined ? label(l.metric) : formatKey(l.split, locale),
      ),
    ];
    const body = series.labels.map((bucket, i) => [
      partial.has(i) ? `${bucket} (partial)` : bucket,
      ...series.lines.map((l) => l.formatted[i] ?? ""),
    ]);
    lines.push(...table(head, body, body.length));
  }
  if (answer.rows !== undefined) {
    const { rows } = answer;
    const metrics = Object.keys(answer.metrics);
    lines.push(...windowLine(rows.window ?? answer.window.current, locale));
    if (rows.empty !== undefined) {
      lines.push(`${EMPTY[rows.empty]}.`);
    } else {
      const body = rows.items.map((item) => [
        ...rows.columns.map((c) => formatKey(item.key[c] ?? null, locale)),
        ...rowCells(metrics, item.values),
      ]);
      const pad = rows.columns.slice(1).map(() => "");
      const tail = [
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
      const kept = body.slice(0, ANSWER_TEXT_MAX_LINES);
      const more = body.length - kept.length;
      lines.push(
        ...table(
          [...rows.columns, ...metrics.map(label)],
          [...kept, ...tail],
          kept.length + tail.length,
        ),
      );
      if (more > 0) lines.push(`${more} more rows in the structured answer.`);
    }
  }
  const asked = Object.keys(answer.metrics);
  const definitions = Object.entries(answer.provenance.definitions)
    .sort(([a], [b]) => (asked.indexOf(a) + 1 || Infinity) - (asked.indexOf(b) + 1 || Infinity))
    .map(([m, d]) => `${label(m)} (${d.file})`);
  lines.push(`Definitions: ${definitions.join(", ")}.`);
  const sources = answer.provenance.sources.map((s) => s.name).join(", ");
  lines.push(
    `As of ${formatDate(answer.provenance.as_of, locale)}${sources === "" ? "" : ` (${sources})`}.`,
  );
  for (const match of answer.matches) {
    lines.push(`Same numbers as block ${match.block} on dashboard ${match.dashboard}.`);
  }
  return lines.join("\n");
}
