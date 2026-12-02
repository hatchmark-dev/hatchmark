/** Spec values the render model carries, as plain types the spec's schemas are checked against. */

export const TIME_GRAINS = ["day", "week", "month", "quarter", "year"] as const;
export type TimeGrain = (typeof TIME_GRAINS)[number];

export const PERIOD_RANGES = [
  "last_7_days",
  "last_30_days",
  "last_90_days",
  "last_12_months",
  "month_to_date",
  "quarter_to_date",
  "year_to_date",
  "last_complete_month",
  "last_complete_quarter",
  "last_complete_year",
  "all_time",
] as const;
export type PeriodRange = (typeof PERIOD_RANGES)[number];

export const WEEKDAYS = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
] as const;
export type Weekday = (typeof WEEKDAYS)[number];

export const GEOGRAPHIES = [
  "us-states",
  "us-counties",
  "world-countries",
  "canada-provinces",
  "uk-nations",
  "uk-regions",
  "germany-states",
  "france-regions",
  "australia-states",
  "india-states",
  "brazil-states",
  "mexico-states",
  "japan-prefectures",
] as const;
export type GeographyId = (typeof GEOGRAPHIES)[number];

export const MAP_DEFAULT_CLASSES = 5;

/** The icon files a project gives its pages by placing them next to hatchmark.yaml. */
export const FAVICON_FILES = [
  "favicon.ico",
  "favicon.png",
  "favicon.svg",
  "apple-touch-icon.png",
] as const;
export type FaviconFile = (typeof FAVICON_FILES)[number];

/** Where week, quarter and year buckets begin. */
export interface Anchors {
  week: Weekday;
  quarter: string;
  year: string;
}

/** A grain with its anchor resolved: weeks by a weekday, quarters and years by a month-day. */
export type ResolvedGrain =
  | { unit: "day" | "month" }
  | { unit: "week"; anchor: Weekday }
  | { unit: "quarter" | "year"; anchor: string };

/** A date range [start, end) in the project time zone, or a shorthand resolved at the as-of date. */
export type RangeSpec =
  | PeriodRange
  | { start: string; end: string }
  | { last: number; unit: TimeGrain }
  | { to_date: TimeGrain }
  | { last_complete: TimeGrain };

export type Comparison =
  | "previous_period"
  | "previous_year"
  | "none"
  | { shift: { unit: TimeGrain; by: number } };

/** How values of a metric are shown. */
export type Format =
  | { type: "number"; decimals?: number | undefined; compact?: boolean | undefined }
  | {
      type: "currency";
      currency?: string | undefined;
      decimals?: number | undefined;
      compact?: boolean | undefined;
    }
  | { type: "percent"; decimals?: number | undefined };

type NavPageEntry = string | { page: string; label?: string | undefined };

/** Order, groups and names of the pages in the navigation. */
export type NavConfig = (NavPageEntry | { group: string; pages: NavPageEntry[] })[];

/** A value a select filter binds. */
export type SelectValue = string | number | boolean;
