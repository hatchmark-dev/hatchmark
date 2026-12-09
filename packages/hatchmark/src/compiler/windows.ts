import type {
  Anchors,
  Comparison,
  PeriodRange,
  RangeSpec,
  ResolvedGrain,
  TimeGrain,
} from "../spec/index.js";
import { PERIOD_RANGES, TIME_GRAINS, WEEKDAYS } from "../spec/units.js";
import {
  DAY_NS,
  datesSplitAt,
  firstAtWall,
  formatInstant,
  formatWall,
  fromLocal,
  lastDayBefore,
  parseInstant,
  toLocal,
} from "./instants.js";
import type { ExecutionContext, PlannedParam, PlannedQuery } from "./plan.js";

/**
 * A window in the project time zone: start inclusive, end exclusive. Each bound is a local date
 * (YYYY-MM-DD, its midnight), or a UTC instant YYYY-MM-DDTHH:MM:SS.ffffffZ (nine fraction digits
 * when a TIMESTAMP_NS horizon puts it between microseconds) where a measure's
 * horizon cuts a day (RFC 0001 section 6.4). An unbounded window (all_time) may still end at the
 * horizon. The executor compares a row's local date with a date and its instant with an instant.
 */
/** until, with a date end, is a measured instant inside that date's fall-back return (Cutoff). */
export type WindowBounds =
  | { kind: "bounded"; start: string; end: string; until?: string }
  | { kind: "unbounded"; end?: string; until?: string };

interface Ymd {
  y: number;
  m: number;
  d: number;
}

function parse(date: string): Ymd {
  const [y = 0, m = 1, d = 1] = date.split("-").map(Number);
  return { y, m, d };
}

function format({ y, m, d }: Ymd): string {
  return `${y < 0 ? "-" : ""}${String(Math.abs(y)).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** A UTC instant for a date; unlike Date.UTC, years 0 to 99 stay themselves instead of 1900 to 1999. */
function utc(y: number, monthIndex: number, d: number): Date {
  const t = new Date(0);
  t.setUTCFullYear(y, monthIndex, d);
  return t;
}

function daysInMonth(y: number, m: number): number {
  return utc(y, m, 0).getUTCDate();
}

function addDays(date: Ymd, days: number): Ymd {
  const t = utc(date.y, date.m - 1, date.d + days);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

function addMonths(date: Ymd, months: number): Ymd {
  const index = date.y * 12 + (date.m - 1) + months;
  const y = Math.floor(index / 12);
  const m = index - y * 12 + 1;
  return { y, m, d: Math.min(date.d, daysInMonth(y, m)) };
}

const key = ({ y, m, d }: Ymd) => y * 10000 + m * 100 + d;
const before = (a: Ymd, b: Ymd) => key(a) < key(b);

function addUnits(date: Ymd, unit: TimeGrain, n: number): Ymd {
  switch (unit) {
    case "day":
      return addDays(date, n);
    case "week":
      return addDays(date, 7 * n);
    case "month":
      return addMonths(date, n);
    case "quarter":
      return addMonths(date, 3 * n);
    case "year":
      return addMonths(date, 12 * n);
  }
}

function startOf(date: Ymd, grain: ResolvedGrain): Ymd {
  switch (grain.unit) {
    case "day":
      return date;
    case "month":
      return { y: date.y, m: date.m, d: 1 };
    case "week": {
      const weekday = (utc(date.y, date.m - 1, date.d).getUTCDay() + 6) % 7;
      return addDays(date, -((weekday - WEEKDAYS.indexOf(grain.anchor) + 7) % 7));
    }
    default: {
      const anchor = parse(`2000-${grain.anchor}`);
      const step = grain.unit === "quarter" ? 3 : 12;
      let start: Ymd = { y: date.y, m: anchor.m, d: anchor.d };
      while (before(date, start)) start = addMonths(start, -12);
      while (!before(date, addMonths(start, step))) start = addMonths(start, step);
      return start;
    }
  }
}

/**
 * The dates a window may cover. Every bucket holding one of them starts and ends in years 0000 to
 * 9999, so its YYYY-MM-DD key sorts and formats the same in the core and in executors.
 */
export const SUPPORTED_DATES = { first: "0001-01-01", last: "9998-12-31" } as const;
const FIRST_DAY: Ymd = { y: 1, m: 1, d: 1 };
const PAST_LAST_DAY: Ymd = { y: 9999, m: 1, d: 1 };

export const NAMED: Record<Exclude<PeriodRange, "all_time">, Exclude<RangeSpec, PeriodRange>> = {
  last_7_days: { last: 7, unit: "day" },
  last_30_days: { last: 30, unit: "day" },
  last_90_days: { last: 90, unit: "day" },
  last_12_months: { last: 12, unit: "month" },
  month_to_date: { to_date: "month" },
  quarter_to_date: { to_date: "quarter" },
  year_to_date: { to_date: "year" },
  last_complete_month: { last_complete: "month" },
  last_complete_quarter: { last_complete: "quarter" },
  last_complete_year: { last_complete: "year" },
};

function anchored(unit: TimeGrain, anchors: Anchors): ResolvedGrain {
  if (unit === "day" || unit === "month") return { unit };
  if (unit === "week") return { unit, anchor: anchors.week };
  return { unit, anchor: anchors[unit] };
}

/**
 * The dates a range covers as of a date, and the dates its comparison covers: the one definition of
 * every range, which executors and assembly call rather than deriving their own. Named ranges are
 * aliases of the shorthands (last_30_days is {"last": 30, "unit": "day"}). Quarters and years start
 * at the project anchors.
 *
 * - {start, end} is those dates. previous_period is the same number of days just before.
 * - {last: N, unit: "day"} is the N days ending with asOf. previous_period is the N days before it.
 * - {last: N, unit} for coarser units is the N buckets ending with asOf's, cut after asOf.
 *   previous_period moves it back N units, ending at the same elapsed point (asOf moved back).
 * - {to_date: unit} runs from the start of asOf's bucket through asOf. previous_period is the
 *   previous bucket through the same elapsed day, clamped to its length.
 * - {last_complete: unit} is the last bucket that has ended by the end of asOf. previous_period is
 *   the bucket before it.
 * - {shift: {unit, by}} moves the range by whole units, and previous_year is {unit: "year", by: -1}.
 *   A window of whole months (start and end on the 1st) shifted by months, quarters or years moves
 *   both ends and stays whole months. Any other window moves its first and last day, each keeping
 *   its day of the month clamped to the target month (Mar 31 minus a month is Feb 28/29), so it is
 *   never empty, and a {shift} by months or quarters moves a first or last day at a month's end
 *   to the target month's end (Feb 29 minus a month is Jan 31); day and week shifts keep its day count
 *   exactly, and a to-date range covers the same elapsed days of its bucket.
 * - all_time is unbounded and has no comparison: undefined for any shift but "none".
 * - Throws a RangeError for a window that reaches outside SUPPORTED_DATES, current or shifted.
 */
export function resolveRange(
  range: RangeSpec,
  shift: Comparison,
  asOf: string,
  anchors: Anchors,
): WindowBounds | undefined {
  if (range === "all_time") return shift === "none" ? { kind: "unbounded" } : undefined;
  const spec = typeof range === "string" ? NAMED[range] : range;
  const day = parse(asOf);
  const result = (start: Ymd, end: Ymd): WindowBounds => {
    if (!(key(start) >= key(FIRST_DAY) && key(end) <= key(PAST_LAST_DAY))) {
      throw new RangeError(
        `the window ${format(start)} to ${format(end)} (exclusive) reaches outside the supported dates ${SUPPORTED_DATES.first} to ${SUPPORTED_DATES.last}`,
      );
    }
    return { kind: "bounded", start: format(start), end: format(end) };
  };
  const moved = (unit: TimeGrain, n: number) => ({ unit, n });
  const by =
    shift === "none"
      ? undefined
      : shift === "previous_year"
        ? moved("year", -1)
        : typeof shift === "object"
          ? moved(shift.shift.unit, shift.shift.by)
          : undefined;
  const monthEnds =
    typeof shift === "object" && (shift.shift.unit === "month" || shift.shift.unit === "quarter");
  const lastDay = (last: Ymd, s: { unit: TimeGrain; n: number }) => {
    const moved = addUnits(last, s.unit, s.n);
    return monthEnds && last.d === daysInMonth(last.y, last.m)
      ? { ...moved, d: daysInMonth(moved.y, moved.m) }
      : moved;
  };
  const move = (start: Ymd, end: Ymd, s: { unit: TimeGrain; n: number }) =>
    s.unit !== "day" && s.unit !== "week" && start.d === 1 && end.d === 1
      ? result(addUnits(start, s.unit, s.n), addUnits(end, s.unit, s.n))
      : result(lastDay(start, s), addDays(lastDay(addDays(end, -1), s), 1));

  if ("start" in spec) {
    const start = parse(spec.start);
    const end = parse(spec.end);
    if (shift === "none") return result(start, end);
    if (by === undefined) {
      const days = Math.round(
        (utc(end.y, end.m - 1, end.d).getTime() - utc(start.y, start.m - 1, start.d).getTime()) /
          86400000,
      );
      return result(addDays(start, -days), start);
    }
    return move(start, end, by);
  }

  if ("last_complete" in spec) {
    const grain = anchored(spec.last_complete, anchors);
    const unit = spec.last_complete;
    const next = addDays(day, 1);
    const own = startOf(day, grain);
    const current = format(addUnits(own, unit, 1)) === format(next) ? own : addUnits(own, unit, -1);
    if (shift === "none") return result(current, addUnits(current, unit, 1));
    if (by === undefined) return result(addUnits(current, unit, -1), current);
    return move(current, addUnits(current, unit, 1), by);
  }

  if ("last" in spec && spec.unit === "day") {
    const end = addDays(day, 1);
    const start = addDays(end, -spec.last);
    if (shift === "none") return result(start, end);
    if (by === undefined) return result(addDays(start, -spec.last), start);
    return move(start, end, by);
  }

  const unit = "last" in spec ? spec.unit : spec.to_date;
  const count = "last" in spec ? spec.last : 1;
  const start = addUnits(startOf(day, anchored(unit, anchors)), unit, -(count - 1));
  if (shift === "none") return result(start, addDays(day, 1));
  return move(start, addDays(day, 1), by ?? moved(unit, -count));
}

type BoundsContext = Pick<ExecutionContext, "asOf" | "bindings" | "anchors"> &
  Partial<
    Pick<
      ExecutionContext,
      "timezone" | "asOfInstant" | "asOfDate" | "horizons" | "pageThrough" | "pageDate"
    >
  >;

/**
 * Where reading stops: before the local date date when it is set, and before the instant at. A
 * calendar-day end sets date with at its first instant, and keeps the rows of earlier dates that a
 * fall-back brings back after that instant; a measured instant sets at alone. A date with at past
 * its first instant cuts that date's returning rows at a measured instant (RFC 0001 section 6.2).
 */
export interface Cutoff {
  at: bigint;
  date?: string;
}

const dayStart = (date: string, timezone: string) => firstAtWall(parseInstant(date), timezone);

/** The instant after which no local date before date comes back. */
const datesEnd = (date: string, timezone: string) =>
  fromLocal(parseInstant(date) - 1n, timezone) + 1n;

const capOf = (cutoff: Cutoff, timezone: string): bigint | undefined =>
  cutoff.date === undefined || cutoff.at > dayStart(cutoff.date, timezone) ? cutoff.at : undefined;

function cutoffOf(date: string | undefined, cap: bigint | undefined, timezone: string): Cutoff {
  if (date === undefined) return { at: cap as bigint };
  if (cap === undefined || cap >= datesEnd(date, timezone))
    return { at: dayStart(date, timezone), date };
  return cap <= dayStart(date, timezone) ? { at: cap } : { at: cap, date };
}

const sameCutoff = (a: Cutoff, b: Cutoff) => a.at === b.at && a.date === b.date;

/** The rows both cutoffs admit; a or b itself when it admits no more than the other. */
export function earlier(a: Cutoff, b: Cutoff, timezone: string): Cutoff {
  const [ca, cb] = [capOf(a, timezone), capOf(b, timezone)];
  const date =
    a.date === undefined || (b.date !== undefined && parseInstant(b.date) < parseInstant(a.date))
      ? b.date
      : a.date;
  const cap = ca === undefined || (cb !== undefined && cb < ca) ? cb : ca;
  const meet = cutoffOf(date, cap, timezone);
  return sameCutoff(meet, a) ? a : sameCutoff(meet, b) ? b : meet;
}

/** The cutoff that admits the other's rows, or the calendar-day end when neither does. */
export function later(a: Cutoff, b: Cutoff, timezone: string): Cutoff {
  const meet = earlier(a, b, timezone);
  return meet === a ? b : meet === b ? a : a.date !== undefined ? a : b;
}

const boundCutoff = (bound: string, until: string | undefined, timezone: string): Cutoff =>
  bound.endsWith("Z")
    ? { at: parseInstant(bound) }
    : cutoffOf(bound, until === undefined ? undefined : parseInstant(until), timezone);

/** A cutoff as a window end: its date or instant, and the instant that cuts its date. */
function cutoffEnd(cutoff: Cutoff, timezone: string): { end: string; until?: string } {
  if (cutoff.date === undefined) return { end: formatInstant(cutoff.at) };
  return capOf(cutoff, timezone) === undefined
    ? { end: cutoff.date }
    : { end: cutoff.date, until: formatInstant(cutoff.at) };
}

/** Whether a cutoff admits every row before a window bound, a date or an instant. */
function reaches(cutoff: Cutoff, bound: string, timezone: string): boolean {
  const own = boundCutoff(bound, undefined, timezone);
  return earlier(own, cutoff, timezone) === own;
}

/** The last local date a cutoff reads whole: none of its rows come back after the cutoff. */
function lastCompleteDay(cutoff: Cutoff, timezone: string): string {
  const day = cutoffDay(cutoff, timezone);
  const cap = capOf(cutoff, timezone);
  return previousDay(cap !== undefined && cap < datesEnd(day, timezone) ? previousDay(day) : day);
}

/** The local date a cutoff ends before: its date, else the latest date begun by its instant. */
const cutoffDay = (cutoff: Cutoff, timezone: string): string =>
  cutoff.date ?? startedDay(cutoff.at, timezone);

const cutoffFrom = (through: string, date: string | undefined): Cutoff => ({
  at: parseInstant(through),
  ...(date !== undefined ? { date } : {}),
});

/**
 * The window one execution of a planned query reads: its window's range, or the range a period
 * filter binds (its default when nothing is bound) when that filter windows the query's time
 * column, shifted by the window's comparison, and ended at the measure's horizon (measureHorizon).
 * Undefined when the shift has no window (all_time compared); unbounded for all_time and for
 * queries without a time column. Executors and assembly both call this, so the numbers and the
 * spans shown next to them always agree.
 */
export function queryBounds(query: PlannedQuery, context: BoundsContext): WindowBounds | undefined {
  return windowAt(query, context, measureCutoff(query, context));
}

/**
 * Where a measure's reading stops inside its window: its horizon, or for an explicit {start, end}
 * range, which names whole days, the start of the local day its horizon falls in when that
 * horizon is before the end of the query's own window as written.
 */
export function readHorizon(query: PlannedQuery, context: BoundsContext): bigint | undefined {
  return wholeDays(query, context, measureCutoff(query, context))?.at;
}

function wholeDays(
  query: PlannedQuery,
  context: BoundsContext,
  horizon: Cutoff | undefined,
): Cutoff | undefined {
  const tz = context.timezone;
  if (horizon === undefined || tz === undefined || query.window.column === undefined)
    return horizon;
  const range = queryRange(query, context);
  if (
    typeof range !== "object" ||
    !("start" in range) ||
    query.window.shift === "opening" ||
    query.window.shift === "before"
  )
    return horizon;
  const own = resolveRange(range, query.window.shift, context.asOf, context.anchors);
  if (own?.kind !== "bounded" || reaches(horizon, own.end, tz)) return horizon;
  return earlier(boundCutoff(cutoffDay(horizon, tz), undefined, tz), horizon, tz);
}

export function queryRange(query: PlannedQuery, context: BoundsContext): RangeSpec {
  const param = query.params.find(
    (p): p is PlannedParam & { kind: "period" } =>
      p.kind === "period" && p.column === query.window.column,
  );
  return effectiveRange(query.window.range, param, context.bindings);
}

/**
 * A measure's horizon as UTC nanoseconds (instants.ts): the earliest of the as-of instant T and
 * the horizons of the time columns its window lists. Undefined when the context carries no
 * horizons (a context built without measuring them).
 */
export function measureHorizon(query: PlannedQuery, context: BoundsContext): bigint | undefined {
  return measureCutoff(query, context)?.at;
}

/** A measure's horizon with its kind: the earliest of T and the horizons its window lists. */
export function measureCutoff(query: PlannedQuery, context: BoundsContext): Cutoff | undefined {
  const { asOfInstant, horizons, timezone } = context;
  if (asOfInstant === undefined || horizons === undefined || timezone === undefined)
    return undefined;
  let cutoff = cutoffFrom(asOfInstant, context.asOfDate);
  for (const { source, column } of query.window.horizons ?? []) {
    const h =
      horizons.find((x) => x.source === source && x.column === column) ??
      horizons.find((x) => x.source === source);
    if (h !== undefined) cutoff = earlier(cutoff, cutoffFrom(h.through, h.date), timezone);
  }
  return cutoff;
}

/**
 * A bound as UTC nanoseconds: a "...Z" bound is its instant, and a local date is the first instant
 * whose local date is that date (the first of two midnights that a fall-back repeats), so an
 * instant belongs to the window of its local date (RFC 0001 section 6.2).
 */
export function boundInstant(value: string, timezone: string): bigint {
  return value.endsWith("Z") ? parseInstant(value) : firstAtWall(parseInstant(value), timezone);
}

function daysBetween(from: string, to: string): number {
  return Math.round(Number(parseInstant(to) - parseInstant(from)) / Number(DAY_NS));
}

/**
 * A query's window ended at a horizon (UTC nanoseconds; none keeps the window as written), when
 * the horizon is before the end of the range as written (RFC 0001 section 6.4).
 *
 * The page decides the window once, from the page horizon, and every block reads that window. A
 * range keeps its start and reads through the page horizon, the partial current day included, and
 * all_time ends there too. A last complete unit is never partial: when the page horizon cuts it, it
 * is the last unit complete by that horizon instead. A comparison covers the same elapsed days and
 * time of day from its own start, never past its own end or its source's horizon. A bound inside a
 * day is a UTC instant "YYYY-MM-DDTHH:MM:SS.ffffffZ", so a cutoff inside a repeated hour stays
 * exact; every other bound is a local date.
 *
 * An explicit {start, end} range names whole days, so in every block it reads whole local days
 * ending at the last complete day (the local midnight at or before the horizon), and its
 * comparison covers the same number of days from its own start, never past its own end; once
 * complete, a range of whole months compares with whole months (section 6.2).
 *
 * A time series' window then starts at the start of the bucket its start falls in (section 6.5,
 * leading edge), so its first bucket is whole, unless the window clips (window.edges "clip") or is
 * empty. The snapped start is taken before the horizon ends the window, so a source that ends
 * before the range starts still reads the snapped bucket up to its horizon.
 */
export function windowAt(
  query: PlannedQuery,
  context: BoundsContext,
  horizon: Cutoff | undefined,
): WindowBounds | undefined {
  const page = horizon === undefined ? undefined : (pageCutoff(context) ?? horizon);
  const own = wholeDays(query, context, horizon);
  const bounds = endedWindow(query, context, page, own);
  const time = query.dimensions.find((d) => d.kind === "time");
  const snapped =
    time?.kind !== "time" ||
    query.window.edges === "clip" ||
    bounds?.kind !== "bounded" ||
    bounds.start === bounds.end ||
    bounds.start.endsWith("Z")
      ? bounds
      : { ...bounds, start: bucketStart(bounds.start, time.grain) };
  const tz = context.timezone;
  const read = wholeDays(query, context, page);
  return settled(
    snapped,
    context,
    own !== undefined && read !== undefined && tz !== undefined ? earlier(own, read, tz) : own,
  );
}

function settled(
  bounds: WindowBounds | undefined,
  context: BoundsContext,
  horizon: Cutoff | undefined,
): WindowBounds | undefined {
  const { timezone } = context;
  if (bounds === undefined || timezone === undefined) return bounds;
  const instant = (bound: string) => boundInstant(bound, timezone);
  const end = (bound: string, until: string | undefined) => {
    const own = boundCutoff(bound, until, timezone);
    const cut = horizon === undefined ? own : earlier(own, horizon, timezone);
    return cut === own
      ? { end: bound, ...(until !== undefined ? { until } : {}) }
      : cutoffEnd(cut, timezone);
  };
  if (bounds.kind === "unbounded") {
    return bounds.end === undefined
      ? bounds
      : { kind: "unbounded", ...end(bounds.end, bounds.until) };
  }
  const start = bounds.start;
  const stop = end(bounds.end, bounds.until);
  return instant(start) >= instant(stop.end)
    ? { kind: "bounded", start, end: start }
    : { kind: "bounded", start, ...stop };
}

function openingWindow(
  query: PlannedQuery,
  context: BoundsContext,
  horizon: Cutoff | undefined,
): WindowBounds | undefined {
  const own = endedWindow(
    { ...query, window: { ...query.window, shift: "none" } },
    context,
    horizon,
  );
  if (own?.kind !== "bounded") return undefined;
  const param = query.params.find(
    (p): p is PlannedParam & { kind: "period" } =>
      p.kind === "period" && p.column === query.window.column,
  );
  const range = effectiveRange(query.window.range, param, context.bindings);
  const spec = typeof range === "string" ? NAMED[range as keyof typeof NAMED] : range;
  const base =
    spec !== undefined && "last_complete" in spec
      ? own
      : resolveRange(range, "none", context.asOf, context.anchors);
  const days = base?.kind === "bounded" ? Math.max(1, daysBetween(base.start, base.end)) : 1;
  const start = own.start.slice(0, 10);
  return { kind: "bounded", start: format(addDays(parse(start), -days)), end: own.start };
}

/**
 * The horizon a page's windows take their dates from, as UTC nanoseconds: the page's horizon when
 * the context names one, else the earliest of the as-of instant T and the newest source horizon.
 */
export function pageHorizon(context: BoundsContext): bigint | undefined {
  return pageCutoff(context)?.at;
}

/** The page horizon with its kind (pageHorizon). */
export function pageCutoff(context: BoundsContext): Cutoff | undefined {
  const { asOfInstant, pageThrough, horizons, timezone } = context;
  if (pageThrough !== undefined) return cutoffFrom(pageThrough, context.pageDate);
  if (asOfInstant === undefined || timezone === undefined) return undefined;
  const through = cutoffFrom(asOfInstant, context.asOfDate);
  let newest: Cutoff | undefined;
  for (const h of horizons ?? []) {
    const at = cutoffFrom(h.through, h.date);
    newest = newest === undefined ? at : later(newest, at, timezone);
  }
  return newest === undefined ? through : earlier(newest, through, timezone);
}

/** The as-of instant T with its kind. */
export function asOfCutoff(context: BoundsContext): Cutoff | undefined {
  return context.asOfInstant === undefined
    ? undefined
    : cutoffFrom(context.asOfInstant, context.asOfDate);
}

function startedDay(horizon: bigint, timezone: string): string {
  return formatWall(lastDayBefore(horizon + 1n, timezone)).slice(0, 10);
}

/**
 * The as-of date a range resolves at so that a last complete unit is whole: the day before the
 * local day the horizon falls in, when that is before asOf, else asOf. A midnight that a fall-back
 * repeats starts its day at its first occurrence. Any other range resolves at asOf.
 */
export function completeAsOf(
  range: RangeSpec,
  asOf: string,
  horizon: Cutoff | undefined,
  timezone: string | undefined,
): string {
  if (range === "all_time" || horizon === undefined || timezone === undefined) return asOf;
  const spec = typeof range === "string" ? NAMED[range] : range;
  if (!("last_complete" in spec)) return asOf;
  const day = lastCompleteDay(horizon, timezone);
  return parseInstant(day) < parseInstant(asOf) ? day : asOf;
}

/**
 * The windows a dashboard's period names, ended at the page horizon by the rules every block
 * reads by (windowAt): the current window, and the comparison window when compare is not "none".
 */
export function periodWindows(
  range: RangeSpec,
  compare: Comparison,
  context: BoundsContext,
  horizon: Cutoff | undefined,
): { current: WindowBounds | undefined; previous: WindowBounds | undefined } {
  return {
    current: rangeWindow(range, "none", context, horizon),
    previous: compare === "none" ? undefined : rangeWindow(range, compare, context, horizon),
  };
}

function endedWindow(
  query: PlannedQuery,
  context: BoundsContext,
  horizon: Cutoff | undefined,
  own?: Cutoff,
): WindowBounds | undefined {
  const { window } = query;
  if (window.column === undefined) return { kind: "unbounded" };
  if (window.shift === "opening") return openingWindow(query, context, horizon);
  if (window.shift === "before") {
    const own = endedWindow({ ...query, window: { ...window, shift: "none" } }, context, horizon);
    return own?.kind === "bounded" ? { kind: "unbounded", end: own.start } : undefined;
  }
  const range = queryRange(query, context);
  const time = query.dimensions.find((d) => d.kind === "time");
  const grain = time?.kind === "time" && window.edges !== "clip" ? time.grain : undefined;
  const pick = query.evaluation?.pick;
  return rangeWindow(
    range,
    window.shift,
    context,
    horizon,
    grain,
    own,
    pick === "last" || pick === "first",
  );
}

function rangeWindow(
  range: RangeSpec,
  shift: Comparison,
  context: BoundsContext,
  pageCut: Cutoff | undefined,
  grain?: ResolvedGrain,
  own?: Cutoff,
  calendar = false,
): WindowBounds | undefined {
  const { anchors } = context;
  const target = resolveRange(range, shift, context.asOf, anchors);
  const tz = context.timezone;
  if (pageCut === undefined || tz === undefined || target === undefined) return target;
  const page = pageCut.at;
  const base = resolveRange(range, "none", context.asOf, anchors);
  const spec = range === "all_time" ? undefined : typeof range === "string" ? NAMED[range] : range;
  const ended = shift !== "none" && own !== undefined ? earlier(own, pageCut, tz) : pageCut;
  const horizon = ended.at;
  const months =
    typeof shift === "object" && (shift.shift.unit === "month" || shift.shift.unit === "quarter");
  const step = calendar || months ? shiftStep(shift, spec) : undefined;
  if (spec !== undefined && "last_complete" in spec && base?.kind === "bounded") {
    const asOf = reaches(pageCut, base.end, tz)
      ? context.asOf
      : completeAsOf(range, context.asOf, pageCut, tz);
    const unit = resolveRange(range, "none", asOf, anchors);
    const previous = resolveRange(range, shift, asOf, anchors);
    if (shift === "none" || unit?.kind !== "bounded" || previous?.kind !== "bounded")
      return previous;
    if (reaches(ended, unit.end, tz)) return previous;
    const elapsed = toLocal(horizon, tz) - parseInstant(unit.start);
    if (elapsed <= 0n) return { ...previous, end: previous.start };
    const cut = step
      ? shiftedWall(unit.start, previous.start, toLocal(horizon, tz), step)
      : parseInstant(previous.start) + elapsed;
    return cutAt(previous, cut, tz);
  }
  const hw = toLocal(horizon, tz);
  const day = cutoffDay(ended, tz);
  const exact = cutoffEnd(ended, tz);
  if (spec === undefined) return { kind: "unbounded", ...exact };
  if (base?.kind !== "bounded" || target.kind !== "bounded") return target;
  const complete = reaches(ended, base.end, tz);
  if (complete && (shift === "none" || ("start" in spec && wholeMonths(base)))) return target;
  const empty: WindowBounds = { kind: "bounded", start: base.start, end: base.start };

  if ("start" in spec) {
    const last = complete ? base.end : day;
    if (last <= base.start) return shift === "none" ? empty : { ...target, end: target.start };
    if (shift === "none") return { kind: "bounded", start: base.start, end: last };
    const end = step
      ? formatWall(shiftedWall(base.start, target.start, parseInstant(last), step)).slice(0, 10)
      : format(addDays(parse(target.start), daysBetween(base.start, last)));
    return end < target.end ? { kind: "bounded", start: target.start, end } : target;
  }

  if (shift === "none") {
    const first = grain === undefined ? base.start : bucketStart(base.start, grain);
    return horizon <= boundInstant(base.start, tz)
      ? empty
      : { kind: "bounded", start: first, ...exact };
  }
  const start = parseInstant(base.start);
  if (horizon <= boundInstant(base.start, tz)) return { ...target, end: target.start };
  const read = complete ? parseInstant(base.end) : hw;
  const cut = step
    ? shiftedWall(base.start, target.start, read, step)
    : parseInstant(target.start) + (read - start);
  return cutAt(target, cut, tz);
}

function shiftStep(
  shift: Comparison,
  spec: Exclude<RangeSpec, PeriodRange> | undefined,
): "month" | "day" {
  const unit =
    typeof shift === "object"
      ? shift.shift.unit
      : shift === "previous_year"
        ? "year"
        : spec === undefined || "start" in spec
          ? "day"
          : "last" in spec
            ? spec.unit
            : "to_date" in spec
              ? spec.to_date
              : spec.last_complete;
  return unit === "month" || unit === "quarter" || unit === "year" ? "month" : "day";
}

function shiftedWall(from: string, to: string, wall: bigint, step: "month" | "day"): bigint {
  const date = formatWall(wall).slice(0, 10);
  const time = wall - parseInstant(date);
  const day = parse(date);
  if (step === "day") return parseInstant(format(addDays(day, daysBetween(from, to)))) + time;
  const a = parse(from);
  const b = parse(to);
  const read = time === 0n ? addDays(day, -1) : day;
  const moved = addMonths(read, (b.y - a.y) * 12 + (b.m - a.m));
  const end = read.d === daysInMonth(read.y, read.m) ? daysInMonth(moved.y, moved.m) : moved.d;
  const last = { ...moved, d: end };
  return parseInstant(format(time === 0n ? addDays(last, 1) : last)) + time;
}

function wholeMonths(window: { start: string; end: string }): boolean {
  return window.start.endsWith("-01") && window.end.endsWith("-01");
}

function cutAt(window: WindowBounds & { kind: "bounded" }, cut: bigint, tz: string): WindowBounds {
  if (cut >= parseInstant(window.end)) return window;
  const text = formatWall(cut);
  const end = text.endsWith("T00:00:00.000000")
    ? text.slice(0, 10)
    : formatInstant(fromLocal(cut, tz));
  return { kind: "bounded", start: window.start, end };
}

/**
 * The range a period filter makes current: its bound range, else its default, else the base range
 * when there is no period filter. A dashboard has at most one period filter (check, HM3007), so
 * the dashboard's period and every query it windows resolve to the same range. A binding is any
 * range a spec can write: a named range, a shorthand, or {start, end} for a custom range. Throws on
 * a binding that is not one.
 */
export function effectiveRange(
  base: RangeSpec,
  param: { id: string; default: RangeSpec } | undefined,
  bindings: ExecutionContext["bindings"],
): RangeSpec {
  if (param === undefined) return base;
  const bound = bindings[param.id];
  if (bound === undefined) return param.default;
  if (isRange(bound)) return bound;
  throw new TypeError(
    `period filter "${param.id}" is bound to ${JSON.stringify(bound)}, not a period range`,
  );
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function isRange(value: unknown): value is RangeSpec {
  if (typeof value === "string") return (PERIOD_RANGES as readonly string[]).includes(value);
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  const unit = (u: unknown) => (TIME_GRAINS as readonly unknown[]).includes(u);
  const day = (d: unknown): d is string => {
    if (typeof d !== "string" || !DAY.test(d)) return false;
    const date = parse(d);
    const normal = addDays(date, 0);
    return normal.m === date.m && normal.d === date.d;
  };
  switch (Object.keys(r).sort().join(",")) {
    case "end,start":
      return day(r.start) && day(r.end) && r.start < r.end;
    case "last,unit":
      return (
        Number.isInteger(r.last) &&
        (r.last as number) >= 1 &&
        (r.last as number) <= 3660 &&
        unit(r.unit)
      );
    case "to_date":
      return unit(r.to_date);
    case "last_complete":
      return unit(r.last_complete);
    default:
      return false;
  }
}

/** The first day of the time bucket a date falls in. */
export function bucketStart(date: string, grain: ResolvedGrain): string {
  return format(startOf(parse(date), grain));
}

/**
 * Every bucket start of a span (start inclusive, end exclusive): a complete spine from the bucket
 * holding start through the bucket holding the last day, so empty buckets are listed too. The
 * first and last buckets may begin before or end after the span. Empty when the span is empty.
 */
export function timeBuckets(start: string, end: string, grain: ResolvedGrain): string[] {
  if (start >= end) return [];
  const last = bucketStart(format(addDays(parse(end), -1)), grain);
  const out: string[] = [];
  for (let bucket = startOf(parse(start), grain); format(bucket) <= last; ) {
    out.push(format(bucket));
    bucket = addUnits(bucket, grain.unit, 1);
  }
  return out;
}

/** The exclusive end of the bucket that starts on a date: the next bucket's start. */
export function bucketEnd(start: string, grain: ResolvedGrain): string {
  return format(addUnits(parse(start), grain.unit, 1));
}

/** The day before a date. */
export function previousDay(date: string): string {
  return format(addDays(parse(date), -1));
}

/** The day after a date: the exclusive end of a span that ends with it. */
export function nextDay(date: string): string {
  return format(addDays(parse(date), 1));
}
