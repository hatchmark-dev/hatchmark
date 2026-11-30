export type Schedule =
  | { kind: "every"; ms: number; text: string }
  | { kind: "daily"; times: { hour: number; minute: number; text: string }[]; timeZone: string };

const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

export function parseDuration(text: string): number | undefined {
  const match = /^(\d{1,6})(m|h|d)$/.exec(text.trim());
  if (match === null) return undefined;
  const ms = Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS];
  return ms >= UNIT_MS.m ? ms : undefined;
}

export function parseTimes(
  text: string,
): { hour: number; minute: number; text: string }[] | undefined {
  const times = [];
  for (const part of text.split(",")) {
    const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(part.trim());
    if (match === null) return undefined;
    times.push({ hour: Number(match[1]), minute: Number(match[2]), text: part.trim() });
  }
  return times.length > 0 ? times : undefined;
}

export function isTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

function wallClock(instant: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(instant));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    asUtc: Date.UTC(
      get("year"),
      get("month") - 1,
      get("day"),
      get("hour"),
      get("minute"),
      get("second"),
    ),
  };
}

function offsetAt(instant: number, timeZone: string): number {
  return wallClock(instant, timeZone).asUtc - Math.floor(instant / 1000) * 1000;
}

function instantOf(wall: number, timeZone: string): number {
  const first = wall - offsetAt(wall, timeZone);
  const second = wall - offsetAt(first, timeZone);
  return wallClock(second, timeZone).asUtc === wall ? second : Math.max(first, second);
}

export function nextAfter(schedule: Schedule, after: Date): Date {
  const t = after.getTime();
  if (schedule.kind === "every") return new Date(t + schedule.ms);
  const today = wallClock(t, schedule.timeZone);
  let best: number | undefined;
  for (let day = 0; day <= 2 && best === undefined; day++) {
    for (const { hour, minute } of schedule.times) {
      const wall = Date.UTC(today.year, today.month - 1, today.day + day, hour, minute);
      const at = instantOf(wall, schedule.timeZone);
      if (at > t && (best === undefined || at < best)) best = at;
    }
  }
  return new Date(best ?? t + UNIT_MS.d);
}

export function intervalOf(schedule: Schedule): number {
  if (schedule.kind === "every") return schedule.ms;
  const minutes = schedule.times.map((t) => t.hour * 60 + t.minute).sort((a, b) => a - b);
  const gaps = minutes.map((m, i) =>
    i === 0 ? m + 1440 - (minutes.at(-1) as number) : m - (minutes[i - 1] as number),
  );
  return Math.min(...gaps.map((g) => g || 1440)) * UNIT_MS.m;
}

export function describeSchedule(schedule: Schedule): string {
  return schedule.kind === "every"
    ? `every ${schedule.text}`
    : `daily at ${schedule.times.map((t) => t.text).join(", ")} ${schedule.timeZone}`;
}
