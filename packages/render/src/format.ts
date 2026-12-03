import type { DashboardData, DateSpan, MetricInfo, Value } from "./compiler/dashboard-data.js";
import type { TimeGrain } from "./spec-types.js";

export type NumberStyle = "full" | "compact" | "axis" | "headline";

const formatters = new Map<string, Intl.NumberFormat>();

function numberFormat(locale: string, options: Intl.NumberFormatOptions): Intl.NumberFormat {
  const key = `${locale}|${JSON.stringify(options)}`;
  let format = formatters.get(key);
  if (format === undefined) {
    format = new Intl.NumberFormat(locale, options);
    formatters.set(key, format);
  }
  return format;
}

const minus = (text: string): string => text.replaceAll("-", "\u2212");

export function formatValue(
  value: Value,
  metric: Pick<MetricInfo, "format">,
  locale: string,
  style: NumberStyle,
): string {
  if (value === null || !Number.isFinite(value)) return "\u2014";
  const f = metric.format;
  const decimals = f.decimals;
  if (f.type === "percent") {
    const digits = decimals ?? 1;
    return minus(
      numberFormat(locale, {
        style: "percent",
        signDisplay: "negative",
        minimumFractionDigits: style === "axis" ? 0 : digits,
        maximumFractionDigits: digits,
      }).format(value),
    );
  }
  const currency = {
    signDisplay: "negative",
    ...(f.type === "currency" ? { style: "currency", currency: f.currency } : {}),
  };
  const threshold = f.type === "currency" ? 1e5 : 1e6;
  const compact =
    style === "compact" ||
    style === "axis" ||
    (style === "headline" && (f.compact ?? Math.abs(value) >= threshold)) ||
    (style === "full" && f.compact === true);
  if (compact) {
    const axisFraction = { minimumFractionDigits: 0, maximumFractionDigits: decimals ?? 1 };
    const parts = numberFormat(locale, {
      ...currency,
      notation: Math.abs(value) >= 1e15 ? "scientific" : "compact",
      ...(style === "axis" ? axisFraction : { maximumSignificantDigits: 3 }),
    } as Intl.NumberFormatOptions).formatToParts(value);
    if (parts.some((p) => p.type === "compact" || p.type === "exponentInteger")) {
      return minus(parts.map((p) => p.value).join(""));
    }
    if (style === "axis") {
      return minus(
        numberFormat(locale, { ...currency, ...axisFraction } as Intl.NumberFormatOptions).format(
          value,
        ),
      );
    }
  }
  const fraction =
    decimals !== undefined
      ? { minimumFractionDigits: decimals, maximumFractionDigits: decimals }
      : f.type === "currency"
        ? { maximumFractionDigits: 0 }
        : { maximumFractionDigits: Number.isInteger(value) ? 0 : 1 };
  return minus(
    numberFormat(locale, { ...currency, ...fraction } as Intl.NumberFormatOptions).format(value),
  );
}

/** A value in scientific notation with at most digits significant digits, in the metric's unit. */
export function formatScientific(
  value: number,
  metric: Pick<MetricInfo, "format">,
  locale: string,
  digits: number,
): string {
  const f = metric.format;
  const unit =
    f.type === "percent"
      ? { style: "percent" }
      : f.type === "currency"
        ? { style: "currency", currency: f.currency }
        : {};
  return minus(
    numberFormat(locale, {
      ...unit,
      signDisplay: "negative",
      notation: "scientific",
      maximumSignificantDigits: digits,
    } as Intl.NumberFormatOptions).format(value),
  );
}

export function formatTicks(
  ticks: number[],
  metric: Pick<MetricInfo, "format">,
  locale: string,
): string[] {
  const at = (decimals: number) =>
    ticks.map((t) => formatValue(t, { format: { ...metric.format, decimals } }, locale, "axis"));
  const step = Math.abs((ticks[1] ?? 0) - (ticks[0] ?? 0));
  const most = step > 0 ? Math.min(20, Math.max(3, Math.ceil(-Math.log10(step)) + 1)) : 3;
  for (let decimals = 0; decimals <= most; decimals++) {
    const labels = at(decimals);
    const exact = at(decimals + 1).every((label, i) => label === labels[i]);
    if (exact && new Set(labels).size === labels.length) return labels;
  }
  return ticks.map((t) => formatValue(t, metric, locale, "full"));
}

export function formatChange(
  change: Value | undefined,
  kind: "relative" | "points",
  locale: string,
): string | undefined {
  if (change === undefined || change === null || !Number.isFinite(change)) return undefined;
  if (kind === "points") {
    const text = numberFormat(locale, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
      signDisplay: "exceptZero",
    }).format(change * 100);
    return `${minus(text)} pp`;
  }
  return minus(
    numberFormat(locale, {
      style: "percent",
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
      signDisplay: "exceptZero",
    }).format(change),
  );
}

export function parseDate(date: string): Date {
  const [y, m, d] = date.split("-").map(Number);
  const out = new Date(0);
  out.setUTCFullYear(y as number, (m as number) - 1, d as number);
  return out;
}

const dateFormats = new Map<string, Intl.DateTimeFormat>();

function dateFormat(locale: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${locale}|${JSON.stringify(options)}`;
  let format = dateFormats.get(key);
  if (format === undefined) {
    const supported = Intl.DateTimeFormat.supportedLocalesOf(locale).length > 0 ? locale : "en-US";
    format = new Intl.DateTimeFormat(supported, {
      timeZone: "UTC",
      ...options,
      calendar: "gregory",
    });
    dateFormats.set(key, format);
  }
  return format;
}

export const formatMonth = (date: Date, locale: string, withYear: boolean): string =>
  dateFormat(locale, withYear ? { month: "short", year: "numeric" } : { month: "short" }).format(
    date,
  );

export const formatDay = (date: Date, locale: string, withYear = true): string =>
  dateFormat(
    locale,
    withYear
      ? { month: "short", day: "numeric", year: "numeric" }
      : { month: "short", day: "numeric" },
  ).format(date);

const rangeTexts = new Map<string, string>();
let recording = false;

export function formatRange(
  start: Date,
  last: Date,
  locale: string,
  fields: { day: boolean; year: boolean },
): string {
  const key = `${locale} ${start.toISOString().slice(0, 10)} ${last.toISOString().slice(0, 10)} ${fields.day ? "d" : ""}${fields.year ? "y" : ""}`;
  const known = rangeTexts.get(key);
  if (known !== undefined) return known;
  // ICU puts thin spaces around the range dash and Chromium prints plain spaces there.
  const text = dateFormat(locale, {
    month: "short",
    ...(fields.day ? { day: "numeric" } : {}),
    ...(fields.year ? { year: "numeric" } : {}),
  })
    .formatRange(start, last)
    .replaceAll("\u2009", " ");
  if (recording) rangeTexts.set(key, text);
  return text;
}

// Browsers ship different ICU data than the build, so the page embeds the range texts the build
// formatted.
export function recordRanges<T>(render: () => T): { result: T; ranges: Record<string, string> } {
  rangeTexts.clear();
  recording = true;
  try {
    const result = render();
    return { result, ranges: Object.fromEntries(rangeTexts) };
  } finally {
    recording = false;
    rangeTexts.clear();
  }
}

/**
 * Runs a synchronous render with the range texts a server formatted, then restores the texts in use
 * before, so renders for different requests never share them.
 */
export function withRanges<T>(ranges: Record<string, string>, render: () => T): T {
  const saved = [...rangeTexts];
  const wasRecording = recording;
  rangeTexts.clear();
  for (const [key, text] of Object.entries(ranges)) rangeTexts.set(key, text);
  recording = false;
  try {
    return render();
  } finally {
    recording = wasRecording;
    rangeTexts.clear();
    for (const [key, text] of saved) rangeTexts.set(key, text);
  }
}

export function useRanges(ranges: Record<string, string>): void {
  rangeTexts.clear();
  for (const [key, text] of Object.entries(ranges)) rangeTexts.set(key, text);
}

const quarter = (date: Date): string => `Q${Math.floor(date.getUTCMonth() / 3) + 1}`;

const calendarStart = (date: Date, grain: "quarter" | "year") =>
  date.getUTCDate() === 1 && date.getUTCMonth() % (grain === "year" ? 12 : 3) === 0;

export function formatBucket(bucket: string, grain: TimeGrain, locale: string): string {
  const date = parseDate(bucket);
  if ((grain === "quarter" || grain === "year") && !calendarStart(date, grain)) {
    return `${grain === "year" ? "Year" : "Quarter"} of ${formatDay(date, locale)}`;
  }
  switch (grain) {
    case "day":
      return formatDay(date, locale);
    case "week":
      return `Week of ${formatDay(date, locale)}`;
    case "month":
      return formatMonth(date, locale, true);
    case "quarter":
      return `${quarter(date)} ${date.getUTCFullYear()}`;
    case "year":
      return String(date.getUTCFullYear());
  }
}

export function formatBucketTick(
  bucket: string,
  grain: TimeGrain,
  locale: string,
  first: boolean,
): string {
  const date = parseDate(bucket);
  if ((grain === "quarter" || grain === "year") && !calendarStart(date, grain)) {
    return date.getUTCDate() === 1 ? formatMonth(date, locale, true) : formatDay(date, locale);
  }
  if (grain === "year") return String(date.getUTCFullYear());
  if (grain === "quarter") {
    return first || date.getUTCMonth() < 3
      ? `${quarter(date)} ${date.getUTCFullYear()}`
      : quarter(date);
  }
  return formatMonth(date, locale, first || date.getUTCMonth() === 0);
}

const addDays = (date: Date, days: number): Date => new Date(date.getTime() + days * 86_400_000);

export function formatSpan(span: DateSpan, locale: string): string {
  const start = parseDate(span.start);
  const end = parseDate(span.end);
  const months =
    (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + end.getUTCMonth() - start.getUTCMonth();
  const wholeMonths = start.getUTCDate() === 1 && end.getUTCDate() === 1 && months > 0;
  if (wholeMonths && months === 12 && start.getUTCMonth() === 0) {
    return String(start.getUTCFullYear());
  }
  if (wholeMonths && months === 3 && start.getUTCMonth() % 3 === 0) {
    return `${quarter(start)} ${start.getUTCFullYear()}`;
  }
  return formatRange(start, addDays(end, -1), locale, { day: !wholeMonths, year: true });
}

export function formatPreviousSpan(
  previous: DateSpan,
  current: DateSpan | undefined,
  locale: string,
): string {
  const start = parseDate(previous.start);
  const end = parseDate(previous.end);
  const oneMonth =
    start.getUTCDate() === 1 &&
    end.getUTCDate() === 1 &&
    (end.getUTCFullYear() - start.getUTCFullYear()) * 12 +
      end.getUTCMonth() -
      start.getUTCMonth() ===
      1;
  const sameYear =
    current !== undefined && parseDate(current.start).getUTCFullYear() === start.getUTCFullYear();
  if (oneMonth && sameYear) return formatMonth(start, locale, false);
  return formatSpan(previous, locale);
}

/**
 * The day a point-in-time value is read at, named at the window's own unit: its year when the
 * window runs in whole years from midnight to midnight ("2001"), its month when it runs in whole
 * months ("Sep 2026", or "Sep" in the year of `reference`), else the day itself, as for a window
 * with no start. at is the bare name, phrase the name with its preposition ("in 2001", "on Sep 29,
 * 2026").
 */
export function formatReadAt(
  window: DateSpan | undefined,
  day: string,
  locale: string,
  reference?: string,
): { at: string; phrase: string } {
  const read = parseDate(day);
  const start = window && parseDate(window.start);
  const end = window && parseDate(window.end);
  const whole = (months: number) =>
    start !== undefined &&
    end !== undefined &&
    window?.startAt === undefined &&
    window?.endAt === undefined &&
    start.getUTCDate() === 1 &&
    end.getUTCDate() === 1 &&
    start.getUTCMonth() % months === 0 &&
    end.getUTCMonth() % months === 0;
  if (whole(12)) {
    const at = String(read.getUTCFullYear());
    return { at, phrase: `in ${at}` };
  }
  if (whole(1)) {
    const sameYear = reference !== undefined && reference.slice(0, 4) === day.slice(0, 4);
    const at = formatMonth(read, locale, !sameYear);
    return { at, phrase: `in ${at}` };
  }
  const at = formatDay(read, locale);
  return { at, phrase: `on ${at}` };
}

const DAY = 86_400_000;
const daysFrom = (a: Date, b: Date): number => Math.round((b.getTime() - a.getTime()) / DAY);

function shiftMonths(date: Date, months: number): Date {
  const shifted = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months, 1));
  const last = new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, 0));
  return new Date(
    Date.UTC(
      shifted.getUTCFullYear(),
      shifted.getUTCMonth(),
      Math.min(date.getUTCDate(), last.getUTCDate()),
    ),
  );
}

function wholeMonths(span: DateSpan): number | undefined {
  const start = parseDate(span.start);
  const end = parseDate(span.end);
  const months =
    (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + end.getUTCMonth() - start.getUTCMonth();
  return months > 0 && start.getUTCDate() === end.getUTCDate() ? months : undefined;
}

const spanDays = (span: DateSpan): number => daysFrom(parseDate(span.start), parseDate(span.end));

function monthToDate(span: DateSpan): boolean {
  const start = parseDate(span.start);
  const last = addDays(parseDate(span.end), -1);
  return (
    start.getUTCDate() === 1 &&
    last.getUTCFullYear() === start.getUTCFullYear() &&
    last.getUTCMonth() === start.getUTCMonth()
  );
}

/**
 * A span as a phone shows it: "12 months to Oct 30, 2026" or "30 days to Oct 30, 2026" when it
 * trails the as-of date, otherwise as formatSpan.
 */
export function formatTrailingSpan(
  span: DateSpan,
  asOf: string | undefined,
  locale: string,
): string {
  if (asOf === undefined) return formatSpan(span, locale);
  const last = addDays(parseDate(span.end), -1);
  const lag = daysFrom(last, parseDate(asOf));
  if (lag !== 0 && lag !== 1) return formatSpan(span, locale);
  const months = wholeMonths(span);
  if (months !== undefined && months >= 2) return `${months} months to ${formatDay(last, locale)}`;
  const days = spanDays(span);
  if (days >= 2 && days <= 120 && !monthToDate(span)) {
    return `${days} days to ${formatDay(last, locale)}`;
  }
  return formatSpan(span, locale);
}

function yearEarlier(span: DateSpan): DateSpan {
  const start = parseDate(span.start);
  const end = parseDate(span.end);
  const whole = start.getUTCDate() === 1 && end.getUTCDate() === 1;
  return {
    start: isoDay(shiftMonths(start, -12)),
    end: isoDay(whole ? shiftMonths(end, -12) : addDays(shiftMonths(addDays(end, -1), -12), 1)),
  };
}
const isoDay = (date: Date): string => date.toISOString().slice(0, 10);

/**
 * How a comparison span relates to the current one, such as "a year earlier" or "the 3 months
 * before"; range is true when the text names the span itself, such as "Sep".
 */
export function formatRelation(
  previous: DateSpan,
  current: DateSpan,
  locale: string,
): { text: string; range: boolean } {
  const shifted = yearEarlier(current);
  if (previous.start === shifted.start && previous.end === shifted.end) {
    return { text: "a year earlier", range: false };
  }
  if (monthToDate(current) && wholeMonths(current) === undefined) {
    const start = parseDate(current.start);
    const last = addDays(parseDate(current.end), -1);
    if (
      previous.start === isoDay(shiftMonths(start, -1)) &&
      previous.end === isoDay(addDays(shiftMonths(last, -1), 1))
    ) {
      return {
        text: `the same days of ${formatMonth(shiftMonths(start, -1), locale, false)}`,
        range: false,
      };
    }
  }
  if (previous.end === current.start) {
    const months = wholeMonths(current);
    if (months !== undefined && months === wholeMonths(previous)) {
      if (months === 1 && parseDate(previous.start).getUTCDate() === 1) {
        return { text: formatPreviousSpan(previous, current, locale), range: true };
      }
      return {
        text: months === 1 ? "the month before" : `the ${months} months before`,
        range: false,
      };
    }
    const days = spanDays(current);
    if (days === spanDays(previous)) return { text: `the previous ${days} days`, range: false };
  }
  return { text: formatPreviousSpan(previous, current, locale), range: true };
}

export const formatDate = (date: string, locale: string): string =>
  formatDay(parseDate(date), locale);

/**
 * What a page's data runs through (RFC 0001 section 6.6): the as-of date, or the date the data
 * ends on when that is earlier, with the time in the project time zone when the data ends partway
 * through that day, such as "Oct 31, 2026, 6:54 PM EDT". Undefined for a page that reads no data.
 */
export function formatThrough(
  data: Pick<DashboardData, "asOf" | "asOfTime" | "locale" | "timezone">,
): string | undefined {
  const through = dataThrough(data);
  if (through === undefined) return undefined;
  const { day, at } = through;
  if (at === undefined) return formatDate(day, data.locale);
  const time = dateFormat(data.locale, {
    hour: "numeric",
    minute: "2-digit",
    timeZone: data.timezone,
    timeZoneName: "short",
  }).format(at);
  return `${formatDate(day, data.locale)}, ${time}`;
}

/**
 * The local day a page's data runs through, and the instant it stops at when that is partway
 * through the day. Undefined for a page that reads no data.
 */
export function dataThrough(data: Pick<DashboardData, "asOf" | "asOfTime" | "timezone">):
  | {
      day: string;
      at?: Date;
    }
  | undefined {
  if (data.asOf === undefined) return undefined;
  if (data.asOfTime === undefined) return { day: data.asOf };
  const at = new Date(`${data.asOfTime.slice(0, 19)}Z`);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    dateFormat("en-US", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      timeZone: data.timezone,
    })
      .formatToParts(at)
      .find((p) => p.type === type)?.value ?? "";
  const day = `${part("year").padStart(4, "0")}-${part("month")}-${part("day")}`;
  const midnight =
    `${part("hour")}${part("minute")}${part("second")}` === "000000" &&
    /\.0{6}Z$/.test(data.asOfTime);
  if (midnight) return { day: addDays(parseDate(day), -1).toISOString().slice(0, 10) };
  return { day, at };
}

export function formatKey(key: string | number | boolean | null, locale: string): string {
  if (key === null) return "(empty)";
  if (typeof key === "number") {
    return minus(numberFormat(locale, { useGrouping: false }).format(key));
  }
  return String(key);
}
