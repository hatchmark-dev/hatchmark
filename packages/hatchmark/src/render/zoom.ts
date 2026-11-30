import type {
  BarData,
  BlockTarget,
  LineData,
  Series,
  SeriesTarget,
  TimeAxis,
  Value,
} from "../compiler/dashboard-data.js";

export type ZoomBlock = LineData | (BarData & { axis: TimeAxis });

/** A reader's zoom on a time chart: whole local days, first and last included. */
export interface ZoomRange {
  from: string;
  to: string;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

const shiftDay = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export function zoomable(block: { type: string; axis?: { kind: string }; orientation?: string }) {
  if (block.type === "line" || block.type === "area") return true;
  return block.type === "bar" && block.axis?.kind === "time" && block.orientation === "vertical";
}

export function parseZoom(text: string): ZoomRange | undefined {
  const [from = "", to = "", ...rest] = text.split("..");
  if (rest.length > 0 || !DAY.test(from) || !DAY.test(to) || from > to) return undefined;
  if (shiftDay(from, 0) !== from || shiftDay(to, 0) !== to) return undefined;
  return { from, to };
}

export const zoomText = (range: ZoomRange) => `${range.from}..${range.to}`;

const bucketStart = (axis: TimeAxis, i: number) =>
  i === 0 && (axis.buckets[0] ?? "") < axis.window.start
    ? axis.window.start
    : (axis.buckets[i] ?? "");

const bucketEnd = (axis: TimeAxis, i: number) => axis.buckets[i + 1] ?? axis.window.end;

/** The days buckets first to last cover, clipped to the axis window. */
export function bucketRange(axis: TimeAxis, first: number, last: number): ZoomRange {
  return { from: bucketStart(axis, first), to: shiftDay(bucketEnd(axis, last), -1) };
}

/**
 * The buckets a range touches, when they are at least two and not the whole axis. A range that cuts
 * a bucket takes all of it: the chart shows whole buckets, so their values stay as computed.
 */
export function zoomIndices(axis: TimeAxis, range: ZoomRange): [number, number] | undefined {
  const n = axis.buckets.length;
  let first = -1;
  let last = -1;
  for (let i = 0; i < n; i++) {
    if (bucketStart(axis, i) > range.to || bucketEnd(axis, i) <= range.from) continue;
    if (first < 0) first = i;
    last = i;
  }
  if (first < 0 || last - first < 1 || (first === 0 && last === n - 1)) return undefined;
  return [first, last];
}

const cut = (values: Value[] | undefined, first: number, last: number) =>
  values?.slice(first, last + 1);

function cutTarget<T extends SeriesTarget>(target: T, first: number, last: number): T {
  const out = { ...target, values: target.values.slice(first, last + 1) };
  for (const key of ["pace", "attainment", "actual"] as const) {
    const values = cut(target[key], first, last);
    if (values) out[key] = values;
  }
  return out;
}

function cutBlockTarget(target: BlockTarget, first: number, last: number): BlockTarget {
  const { window: _, ...rest } = target;
  const out: BlockTarget = { ...rest };
  for (const key of ["values", "pace", "attainment", "actual"] as const) {
    const values = cut(target[key], first, last);
    if (values) out[key] = values;
  }
  return out;
}

function cutSeries(series: Series, first: number, last: number): Series {
  const { partial, share, target, ...rest } = series;
  const kept = partial
    ?.filter((p) => p.index >= first && p.index <= last)
    .map((p) => ({ ...p, index: p.index - first }));
  return {
    ...rest,
    values: series.values.slice(first, last + 1),
    ...(kept?.length ? { partial: kept } : {}),
    ...(share ? { share: share.slice(first, last + 1) } : {}),
    ...(target ? { target: cutTarget(target, first, last) } : {}),
  };
}

function cutAxis(axis: TimeAxis, first: number, last: number): TimeAxis {
  const { start, end, startAt, endAt } = axis.window;
  const from = bucketStart(axis, first);
  const to = bucketEnd(axis, last);
  return {
    ...axis,
    buckets: axis.buckets.slice(first, last + 1),
    window: {
      start: from,
      end: to,
      ...(startAt !== undefined && from === start ? { startAt } : {}),
      ...(endAt !== undefined && to === end ? { endAt } : {}),
    },
  };
}

interface TimeParts {
  axis: TimeAxis;
  series: Series[];
  totals?: Value[];
  target?: BlockTarget;
}

function cutParts<T extends TimeParts>(parts: T, range: ZoomRange): T {
  const at = zoomIndices(parts.axis, range);
  if (at === undefined) return parts;
  const [first, last] = at;
  const { totals, target, ...rest } = parts;
  return {
    ...rest,
    axis: cutAxis(parts.axis, first, last),
    series: parts.series.map((s) => cutSeries(s, first, last)),
    ...(totals ? { totals: totals.slice(first, last + 1) } : {}),
    ...(target ? { target: cutBlockTarget(target, first, last) } : {}),
  } as T;
}

/**
 * The block over the buckets a range touches, every grain the block switches to included; undefined
 * when the range leaves the shown grain whole or under two buckets. Each kept value is the one the
 * query computed for its bucket, never re-added, so distinct counts, ratios and medians stay exact.
 */
export function zoomBlock<T extends ZoomBlock>(block: T, range: ZoomRange): T | undefined {
  const at = zoomIndices(block.axis, range);
  if (at === undefined) return undefined;
  const [first, last] = at;
  const zoomed = cutParts(block, range);
  if (block.facet) {
    zoomed.facet = {
      ...block.facet,
      panels: block.facet.panels.map(({ totals, ...panel }) => ({
        ...panel,
        series: panel.series.map((s) => cutSeries(s, first, last)),
        ...(totals ? { totals: totals.slice(first, last + 1) } : {}),
      })),
    };
  }
  if (!block.grains) return zoomed;
  return {
    ...zoomed,
    grains: {
      ...block.grains,
      options: block.grains.options.map((o) => cutParts(o, range)),
    },
  };
}
