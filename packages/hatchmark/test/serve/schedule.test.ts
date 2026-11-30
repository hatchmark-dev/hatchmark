import { describe, expect, it } from "vitest";
import {
  describeSchedule,
  isTimeZone,
  nextAfter,
  parseDuration,
  parseTimes,
  type Schedule,
} from "../../src/serve/schedule.js";

const daily = (text: string, timeZone = "UTC"): Schedule => ({
  kind: "daily",
  times: parseTimes(text) ?? [],
  timeZone,
});

describe("serve schedules", () => {
  it("reads durations of at least a minute", () => {
    expect(parseDuration("30m")).toBe(30 * 60_000);
    expect(parseDuration("1h")).toBe(3_600_000);
    expect(parseDuration("2d")).toBe(2 * 86_400_000);
    for (const bad of ["0m", "1s", "1.5h", "h", "-1h", "1 h", "1H", ""]) {
      expect(parseDuration(bad), bad).toBeUndefined();
    }
  });

  it("reads times of day and IANA zones", () => {
    expect(parseTimes("06:00,18:30")).toEqual([
      { hour: 6, minute: 0, text: "06:00" },
      { hour: 18, minute: 30, text: "18:30" },
    ]);
    for (const bad of ["6:00", "24:00", "06:60", "06:00,", "noon"]) {
      expect(parseTimes(bad), bad).toBeUndefined();
    }
    expect(isTimeZone("America/New_York")).toBe(true);
    expect(isTimeZone("UTC")).toBe(true);
    expect(isTimeZone("Mars/Olympus")).toBe(false);
  });

  it("counts an interval from the given moment", () => {
    const every: Schedule = { kind: "every", ms: 3_600_000, text: "1h" };
    expect(nextAfter(every, new Date("2026-11-30T10:15:00Z")).toISOString()).toBe(
      "2026-11-30T11:15:00.000Z",
    );
    expect(describeSchedule(every)).toBe("every 1h");
  });

  it("picks the next time of day, strictly later", () => {
    const s = daily("06:00,18:00");
    const next = (iso: string) => nextAfter(s, new Date(iso)).toISOString();
    expect(next("2026-11-30T05:59:59Z")).toBe("2026-11-30T06:00:00.000Z");
    expect(next("2026-11-30T06:00:00Z")).toBe("2026-11-30T18:00:00.000Z");
    expect(next("2026-11-30T23:00:00Z")).toBe("2026-12-01T06:00:00.000Z");
    expect(next("2026-12-31T19:00:00Z")).toBe("2027-01-01T06:00:00.000Z");
    expect(describeSchedule(s)).toBe("daily at 06:00, 18:00 UTC");
  });

  it("keeps the wall-clock time across daylight saving changes", () => {
    const s = daily("06:00", "America/New_York");
    const next = (iso: string) => nextAfter(s, new Date(iso)).toISOString();
    expect(next("2026-03-07T12:00:00Z")).toBe("2026-03-08T10:00:00.000Z");
    expect(next("2026-03-08T12:00:00Z")).toBe("2026-03-09T10:00:00.000Z");
    expect(next("2026-10-31T12:00:00Z")).toBe("2026-11-01T11:00:00.000Z");
    expect(next("2026-11-30T10:59:00Z")).toBe("2026-11-30T11:00:00.000Z");
    const asia = daily("06:00", "Asia/Kolkata");
    expect(nextAfter(asia, new Date("2026-11-30T00:00:00Z")).toISOString()).toBe(
      "2026-11-30T00:30:00.000Z",
    );
  });

  it("moves a time that a spring-forward skips to just after the gap", () => {
    const s = daily("02:30", "America/New_York");
    const at = nextAfter(s, new Date("2026-03-08T05:00:00Z"));
    expect(at.toISOString()).toBe("2026-03-08T07:30:00.000Z");
  });
});
