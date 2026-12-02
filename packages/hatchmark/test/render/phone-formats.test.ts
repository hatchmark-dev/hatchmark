import {
  formatDate,
  formatRelation,
  formatSpan,
  formatTrailingSpan,
} from "@hatchmark/render/index.js";
import { describe, expect, it } from "vitest";
import { resolveRange } from "../../src/compiler/windows.js";

const span = (start: string, end: string) => ({ start, end });

describe("formatTrailingSpan", () => {
  it("names whole trailing months and trailing days up to the as-of date", () => {
    expect(formatTrailingSpan(span("2025-10-31", "2026-10-31"), "2026-10-31", "en-US")).toBe(
      "12 months to Oct 30, 2026",
    );
    expect(formatTrailingSpan(span("2026-08-01", "2026-11-01"), "2026-10-31", "en-US")).toBe(
      "3 months to Oct 31, 2026",
    );
    expect(formatTrailingSpan(span("2026-09-30", "2026-10-30"), "2026-10-30", "en-US")).toBe(
      "30 days to Oct 29, 2026",
    );
  });

  it("keeps formatSpan for month to date, old spans and long day counts", () => {
    for (const [s, asOf] of [
      [span("2026-10-01", "2026-10-31"), "2026-10-31"],
      [span("2026-10-01", "2026-11-01"), "2026-11-01"],
      [span("2025-10-31", "2026-10-31"), "2026-12-15"],
      [span("2026-03-02", "2026-10-31"), "2026-10-31"],
      [span("2026-10-30", "2026-10-31"), "2026-10-31"],
    ] as const) {
      expect(formatTrailingSpan(s, asOf, "en-US")).toBe(formatSpan(s, "en-US"));
    }
  });

  it("formats the end date in the page locale", () => {
    for (const locale of ["de-DE", "ja-JP"]) {
      expect(formatTrailingSpan(span("2025-10-31", "2026-10-31"), "2026-10-31", locale)).toBe(
        `12 months to ${formatDate("2026-10-30", locale)}`,
      );
    }
  });
});

describe("formatRelation", () => {
  const relation = (p: [string, string], c: [string, string], locale = "en-US") =>
    formatRelation(span(...p), span(...c), locale);

  it("calls the compiler's previous-year window a year earlier across a leap day", () => {
    const anchors = { year: "01-01", quarter: "01-01", week: "monday" } as const;
    for (const current of [span("2024-02-29", "2024-03-02"), span("2024-02-01", "2024-03-01")]) {
      const previous = resolveRange(current, "previous_year", "2024-03-01", anchors);
      if (previous?.kind !== "bounded") throw new Error("no previous window");
      expect(formatRelation(previous, current, "en-US")).toEqual({
        text: "a year earlier",
        range: false,
      });
    }
  });

  it("names the comparison by how it relates to the current span", () => {
    expect(relation(["2024-10-31", "2025-10-31"], ["2025-10-31", "2026-10-31"])).toEqual({
      text: "a year earlier",
      range: false,
    });
    expect(relation(["2026-04-15", "2026-07-15"], ["2026-07-15", "2026-10-15"])).toEqual({
      text: "the 3 months before",
      range: false,
    });
    expect(relation(["2026-08-15", "2026-09-15"], ["2026-09-15", "2026-10-15"])).toEqual({
      text: "the month before",
      range: false,
    });
    expect(relation(["2026-09-02", "2026-10-02"], ["2026-10-02", "2026-11-01"])).toEqual({
      text: "the previous 30 days",
      range: false,
    });
    expect(relation(["2026-09-01", "2026-10-01"], ["2026-10-01", "2026-10-31"])).toEqual({
      text: "the same days of Sep",
      range: false,
    });
  });

  it("names the comparison span itself when no relation fits", () => {
    expect(relation(["2026-09-01", "2026-10-01"], ["2026-10-01", "2026-11-01"])).toEqual({
      text: "Sep",
      range: true,
    });
    expect(relation(["2026-01-05", "2026-02-20"], ["2026-10-01", "2026-11-01"])).toEqual({
      text: formatSpan(span("2026-01-05", "2026-02-20"), "en-US"),
      range: true,
    });
  });

  it("uses the page locale for month names", () => {
    expect(relation(["2026-09-01", "2026-10-01"], ["2026-10-01", "2026-10-31"], "de-DE").text).toBe(
      `the same days of ${new Intl.DateTimeFormat("de-DE", { month: "short", timeZone: "UTC" }).format(new Date(Date.UTC(2026, 8, 1)))}`,
    );
  });
});
