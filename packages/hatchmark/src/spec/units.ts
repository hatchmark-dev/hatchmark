import type { Anchors, Grain, RangeSpec, ResolvedGrain, TimeGrain, Weekday } from "./common.js";
import type { Block, GroupBlock, LeafBlock, NestedGroupBlock } from "./dashboard.js";
import type { GroupLayout } from "./layout.js";

export const GROUP_MAX_SIZE = 3;
export const GROUP_MAX_COUNT = 3;

export const TIME_GRAINS = ["day", "week", "month", "quarter", "year"] as const;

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

export const WEEKDAYS = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
] as const;

export function grainUnit(grain: Grain): TimeGrain {
  return typeof grain === "string" ? grain : grain.unit;
}

export function resolveGrain(grain: Grain, anchors: Anchors): ResolvedGrain {
  const unit = grainUnit(grain);
  const own = typeof grain === "string" ? undefined : grain.anchor;
  if (unit === "day" || unit === "month") return { unit };
  if (unit === "week") return { unit, anchor: (own as Weekday | undefined) ?? anchors.week };
  return { unit, anchor: own ?? anchors[unit] };
}

export function grainKey(grain: Grain): string {
  const anchor = typeof grain === "string" ? undefined : grain.anchor;
  return anchor === undefined ? grainUnit(grain) : `${grainUnit(grain)}:${anchor}`;
}

export function blockId(block: { type: string; id?: string | undefined }, index: number): string {
  return block.id ?? `${block.type}_${index}`;
}

export function rangeKey(range: RangeSpec): string {
  if (typeof range === "string") return range;
  if ("start" in range) {
    const [y = 1, m = 1, d = 1] = range.end.split("-").map(Number);
    const last = new Date(0);
    last.setUTCFullYear(y, m - 1, d - 1);
    const pad = (n: number, w = 2) => String(n).padStart(w, "0");
    return `${range.start}..${pad(last.getUTCFullYear(), 4)}-${pad(last.getUTCMonth() + 1)}-${pad(last.getUTCDate())}`;
  }
  if ("last" in range) {
    return range.last === 1 ? `${range.unit}_to_date` : `last_${range.last}_${range.unit}s`;
  }
  if ("to_date" in range) return `${range.to_date}_to_date`;
  return `last_complete_${range.last_complete}`;
}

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
export const MAP_SCALE_TYPES = ["quantile", "threshold", "linear"] as const;
export const MAP_MIN_CLASSES = 3;
export const MAP_MAX_CLASSES = 7;
export const MAP_DEFAULT_CLASSES = 5;
/** Most metrics one map card switches between. */
export const MAP_MAX_VALUES = 4;

/** The metrics a map block draws, in the order its switch lists them. */
export function mapValues(block: {
  value?: string | undefined;
  values?: string[] | undefined;
}): string[] {
  return block.values ?? (block.value === undefined ? [] : [block.value]);
}

export const PIE_DEFAULT_LIMIT = 5;
export const BAR_LIST_DEFAULT_LIMIT = 10;
/** Most panels a faceted chart draws; past it the largest FACET_PANELS - 1 values show and the rest fold into Other. */
export const FACET_PANELS = 9;

export interface PlacedBlock {
  block: LeafBlock;
  /** Position among the dashboard's leaf blocks in document order; default ids count it. */
  index: number;
  /** JSON pointer to the block in the dashboard file. */
  pointer: string;
  grouped: boolean;
}

export function leafBlocks(blocks: readonly Block[]): PlacedBlock[] {
  const out: PlacedBlock[] = [];
  const visit = (list: readonly (Block | NestedGroupBlock)[], base: string) => {
    list.forEach((block, i) => {
      const pointer = `${base}/${i}`;
      if (block.type === "group") visit(block.blocks, `${pointer}/blocks`);
      else out.push({ block, index: out.length, pointer, grouped: base !== "/blocks" });
    });
  };
  visit(blocks, "/blocks");
  return out;
}

export function groupLayouts(blocks: readonly Block[]): GroupLayout[] {
  let next = 0;
  const group = (block: GroupBlock | NestedGroupBlock, nested: boolean): GroupLayout => ({
    ...("title" in block && block.title !== undefined ? { title: block.title } : {}),
    span: Math.min(12, block.span ?? 12),
    direction: block.direction ?? "row",
    card: !nested && ("card" in block ? block.card : undefined) !== false,
    blocks: block.blocks.map((b) => (b.type === "group" ? group(b, true) : blockId(b, next++))),
  });
  const out: GroupLayout[] = [];
  for (const block of blocks) {
    if (block.type === "group") out.push(group(block, false));
    else next++;
  }
  return out;
}
