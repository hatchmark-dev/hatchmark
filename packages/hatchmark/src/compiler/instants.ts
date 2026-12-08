// Source horizons need the time column's own precision, down to nanoseconds for TIMESTAMP_NS
// (RFC 0001 section 6.1), which Date and Date.parse drop, so instants are bigint nanoseconds since
// 1970-01-01T00:00:00Z.
export const DAY_NS = 86_400_000_000_000n;
const SECOND_NS = 1_000_000_000n;

const floorDiv = (a: bigint, b: bigint) => (a >= 0n ? a / b : -((-a + b - 1n) / b));

function daysFromCivil(y: number, m: number, d: number): number {
  const yy = m <= 2 ? y - 1 : y;
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function civilFromDays(days: number): { y: number; m: number; d: number } {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365,
  );
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  return { y: yoe + era * 400 + (m <= 2 ? 1 : 0), m, d };
}

export function parseInstant(text: string): bigint {
  const match =
    /^(\d{4,5})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?)?Z?$/.exec(text);
  if (match === null) throw new RangeError(`not an instant: ${text}`);
  const [, y, mo, d, h = "0", mi = "0", s = "0", f = ""] = match;
  const seconds =
    BigInt(daysFromCivil(Number(y), Number(mo), Number(d))) * 86_400n +
    BigInt(Number(h) * 3600 + Number(mi) * 60 + Number(s));
  return seconds * SECOND_NS + BigInt(f.padEnd(9, "0"));
}

export function formatWall(ns: bigint): string {
  const seconds = floorDiv(ns, SECOND_NS);
  const nanos = ns - seconds * SECOND_NS;
  const fraction =
    nanos % 1000n === 0n ? String(nanos / 1000n).padStart(6, "0") : String(nanos).padStart(9, "0");
  const days = floorDiv(seconds, 86_400n);
  const rest = Number(seconds - days * 86_400n);
  const { y, m, d } = civilFromDays(Number(days));
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(y, 4)}-${p(m)}-${p(d)}T${p(Math.floor(rest / 3600))}:${p(Math.floor(rest / 60) % 60)}:${p(rest % 60)}.${fraction}`;
}

export const formatInstant = (ns: bigint) => `${formatWall(ns)}Z`;

const formatters = new Map<string, Intl.DateTimeFormat>();
const offsets = new Map<string, bigint>();

function offsetSeconds(ns: bigint, timezone: string): bigint {
  const key = `${timezone} ${floorDiv(ns, SECOND_NS)}`;
  const known = offsets.get(key);
  if (known !== undefined) return known;
  if (offsets.size >= 100_000) offsets.clear();
  const offset = zoneOffset(ns, timezone);
  offsets.set(key, offset);
  return offset;
}

function zoneOffset(ns: bigint, timezone: string): bigint {
  let format = formatters.get(timezone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hourCycle: "h23",
      era: "short",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(timezone, format);
  }
  const seconds = floorDiv(ns, SECOND_NS);
  const parts = Object.fromEntries(
    format.formatToParts(new Date(Number(seconds) * 1000)).map((p) => [p.type, p.value]),
  );
  const year =
    parts.era === "BC" || parts.era === "B" ? 1 - Number(parts.year) : Number(parts.year);
  const wall =
    BigInt(daysFromCivil(year, Number(parts.month), Number(parts.day))) * 86_400n +
    BigInt(Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second));
  return wall - seconds;
}

export function toLocal(ns: bigint, timezone: string): bigint {
  return ns + offsetSeconds(ns, timezone) * SECOND_NS;
}

function readings(wall: bigint, timezone: string): { before: bigint; shown: bigint[] } {
  const before = wall - offsetSeconds(wall - DAY_NS, timezone) * SECOND_NS;
  const after = wall - offsetSeconds(wall + DAY_NS, timezone) * SECOND_NS;
  const shown = [...new Set([before, after])].filter((ns) => toLocal(ns, timezone) === wall);
  return { before, shown };
}

export function fromLocal(wall: bigint, timezone: string): bigint {
  const { before, shown } = readings(wall, timezone);
  if (shown.length === 0) return before;
  return shown.reduce((a, b) => (a > b ? a : b));
}

/** The first instant whose wall time in the zone is at or after a wall time. */
export function firstAtWall(wall: bigint, timezone: string): bigint {
  const { before, shown } = readings(wall, timezone);
  if (shown.length > 0) return shown.reduce((a, b) => (a < b ? a : b));
  let low = before - DAY_NS;
  let high = before;
  while (high - low > 1n) {
    const middle = low + (high - low) / 2n;
    if (toLocal(middle, timezone) >= wall) high = middle;
    else low = middle;
  }
  return high;
}

/** Whether an instant is the first instant of its local date. */
export function startsLocalDay(ns: bigint, timezone: string): boolean {
  const wall = toLocal(ns, timezone);
  return firstAtWall(wall - (((wall % DAY_NS) + DAY_NS) % DAY_NS), timezone) === ns;
}

/** The local midnight (wall nanoseconds) of the first local date whose first instant is at or after an instant. */
export function dayAtOrAfter(ns: bigint, timezone: string): bigint {
  const local = toLocal(ns, timezone);
  let day = local - (((local % DAY_NS) + DAY_NS) % DAY_NS);
  while (firstAtWall(day, timezone) < ns) day += DAY_NS;
  return day;
}

/** Whether every instant before a local date's first instant has an earlier local date. */
export function datesSplitAt(midnight: bigint, timezone: string): boolean {
  return fromLocal(midnight - 1n, timezone) < firstAtWall(midnight, timezone);
}

export function isRepeated(wall: bigint, timezone: string): boolean {
  return readings(wall, timezone).shown.length > 1;
}

/**
 * The wall time of the last instant before an instant, or the start of the latest local date
 * begun before it when a clock change has gone back past that date's start.
 */
export function lastWallBefore(ns: bigint, timezone: string): bigint {
  const wall = toLocal(ns - 1n, timezone);
  const started = lastDayBefore(ns, timezone);
  return started > wall ? started : wall;
}

/** The local midnight (wall nanoseconds) of the latest local date whose first instant is before an instant. */
export function lastDayBefore(ns: bigint, timezone: string): bigint {
  let day = dayAtOrAfter(ns, timezone) - DAY_NS;
  while (firstAtWall(day, timezone) >= ns) day -= DAY_NS;
  return day;
}

export const describeInstant = (ns: bigint, timezone: string) =>
  formatWall(toLocal(ns, timezone)).slice(0, 16).replace("T", " ");
