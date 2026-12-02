import type { MapScale } from "@hatchmark/render/compiler/dashboard-data.js";
import { tickStep } from "d3-array";

type AxisKey = string | number | boolean | null;

const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];
const ISO_DATE = /^\d{4}-\d{2}(-\d{2}([ T][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?)?$/;

function calendarIndex(names: readonly string[], text: string): number {
  const t = text.trim().toLowerCase().replace(/\.$/, "");
  return names.findIndex((n) => n === t || (t.length >= 3 && n.startsWith(t)));
}

/**
 * The natural order of an axis's values, when they have one: numbers ascending, false before
 * true, ISO dates in time, weekday names from Monday, month names from January; null last.
 * Undefined when the values are other text, which a heatmap orders by its cells instead.
 */
export function naturalOrder(
  keys: readonly AxisKey[],
): ((a: AxisKey, b: AxisKey) => number) | undefined {
  const present = keys.filter((k) => k !== null);
  if (present.length === 0) return undefined;
  const nullsLast = (rank: (k: Exclude<AxisKey, null>) => number) => (a: AxisKey, b: AxisKey) =>
    a === null ? (b === null ? 0 : 1) : b === null ? -1 : rank(a) - rank(b);
  if (present.every((k) => typeof k === "number")) return nullsLast((k) => k as number);
  if (present.every((k) => typeof k === "boolean")) return nullsLast((k) => (k ? 1 : 0));
  if (!present.every((k) => typeof k === "string")) return undefined;
  const texts = present as string[];
  if (texts.every((k) => ISO_DATE.test(k))) {
    return (a, b) =>
      a === null ? (b === null ? 0 : 1) : b === null ? -1 : a < b ? -1 : a > b ? 1 : 0;
  }
  for (const names of [WEEKDAYS, MONTHS]) {
    if (texts.every((k) => calendarIndex(names, k) >= 0)) {
      return nullsLast((k) => calendarIndex(names, k as string));
    }
  }
  return undefined;
}

/** Whether every value is a whole number from 1000 to 2999, which a min or max metric reads as a year. */
export function allYears(values: readonly number[]): boolean {
  return values.length > 0 && values.every((v) => Number.isInteger(v) && v >= 1000 && v <= 2999);
}

const MAX_CLASSES = 7;

/**
 * The classes of a heatmap's cell values: breaks a round step apart, from 3 to 7 classes where the
 * values allow, between the lowest and the highest value. Values on both sides of 0 get 0 as a
 * break and as the midpoint of a diverging scale. One class when every value is the same.
 */
export function heatmapScale(values: readonly number[]): MapScale {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const lo = sorted[0];
  const hi = sorted.at(-1);
  if (lo === undefined || hi === undefined) return { type: "linear", classes: 1, breaks: [] };
  const domain: [number, number] = [lo, hi];
  if (lo === hi) return { type: "linear", classes: 1, breaks: [], domain };
  const diverging = lo < 0 && hi > 0;
  const integers = sorted.every(Number.isInteger);
  const inside = (b: number) => b > lo && b < hi;
  const between = (step: number) => {
    const out: number[] = [];
    const first = Math.floor(lo / step) + 1;
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(Math.ceil(hi / step))) return out;
    for (let k = first; inside(k * step) && out.length <= MAX_CLASSES; k++) {
      const b = Number((k * step).toPrecision(12));
      if (inside(b) && b > (out.at(-1) ?? lo)) out.push(b);
    }
    return out;
  };
  let breaks: number[] = [];
  for (const n of [5, 4, 6, 3, 7, 2]) {
    const step = integers ? Math.max(1, tickStep(lo, hi, n)) : tickStep(lo, hi, n);
    if (!(step > 0) || !Number.isFinite(step) || (integers && !Number.isInteger(step))) continue;
    const found = between(step);
    if (found.length + 1 > MAX_CLASSES || found.length === 0) continue;
    if (diverging && !found.includes(0)) continue;
    if (diverging) {
      const below = found.filter((b) => b < 0).length + 1;
      const above = found.filter((b) => b > 0).length + 1;
      if (below > 3 || above > 3) continue;
    }
    breaks = found;
    if (found.length + 1 >= 3) break;
  }
  if (
    integers &&
    breaks.length < 2 &&
    hi - lo < MAX_CLASSES &&
    Number.isSafeInteger(lo) &&
    Number.isSafeInteger(hi)
  ) {
    breaks = Array.from({ length: hi - lo }, (_, i) => lo + i + 1);
  }
  if (breaks.length === 0 && diverging) breaks = [0];
  let k = 0;
  while (k < breaks.length) {
    const from = breaks[k] as number;
    const to = breaks[k + 1] ?? Number.POSITIVE_INFINITY;
    if (sorted.some((v) => v >= from && v < to)) k++;
    else if (from === 0 && diverging && k + 1 < breaks.length) breaks.splice(k + 1, 1);
    else breaks.splice(k, 1);
  }
  return {
    type: "linear",
    classes: breaks.length + 1,
    breaks,
    ...(diverging && breaks.includes(0) ? { midpoint: 0 } : {}),
    domain,
  };
}
