export const MIN_CHART_SPAN = 3;
export const MIN_TEXT_SPAN = 4;

/** The page widths a dashboard is drawn at: the grid ones lay blocks out in 12 columns. */
export const LAYOUTS = [
  { min: 1440, content: 1392, page: 24, grid: true, mobile: false },
  { min: 1280, content: 1232, page: 24, grid: true, mobile: false },
  { min: 1024, content: 976, page: 24, grid: true, mobile: false },
  { min: 768, content: 720, page: 24, grid: false, mobile: false },
  { min: 600, content: 552, page: 24, grid: false, mobile: false },
  { min: 390, content: 358, page: 16, grid: false, mobile: true },
  { min: 0, content: 328, page: 16, grid: false, mobile: true },
] as const;

export interface LayoutTier {
  readonly min: number;
  readonly content: number;
  readonly page: number;
  readonly grid: boolean;
  readonly mobile: boolean;
  /** A media query the tier holds under too, for a lone block whose phone layout follows the viewport. */
  readonly media?: string;
}

/** Viewport width from which the navigation is a sidebar: the 976 grid tier plus the sidebar. */
export const NAV_SIDEBAR_MIN = 1256;

/** The tier only pages beside the sidebar use: a 1440 viewport minus the sidebar. */
export const NAV_TIER: LayoutTier = {
  min: 1208,
  content: 1160,
  page: 24,
  grid: true,
  mobile: false,
};

/**
 * The tiers of a page beside the navigation sidebar: a 1160 tier replaces the 1232 one, so a 1440
 * viewport minus the sidebar still gets a grid wider than 976.
 */
export const NAV_LAYOUTS: readonly LayoutTier[] = LAYOUTS.map((layout) =>
  layout.min === 1280 ? NAV_TIER : layout,
);

export const HEIGHT_PRESETS = ["compact", "default", "tall"] as const;
export type HeightPreset = (typeof HEIGHT_PRESETS)[number];

export type GroupDirection = "row" | "column";

export function tallestPreset(presets: readonly (HeightPreset | undefined)[]): HeightPreset {
  return HEIGHT_PRESETS[
    Math.max(...presets.map((p) => HEIGHT_PRESETS.indexOf(p ?? "default")))
  ] as HeightPreset;
}

const CHART_TYPES = new Set(["line", "area", "bar", "pie", "donut", "scatter", "map", "waterfall"]);

export interface LayoutBlock {
  type: string;
  id?: string | undefined;
  title?: string | undefined;
  span?: number | undefined;
  height?: HeightPreset | undefined;
  direction?: GroupDirection | undefined;
  card?: boolean | undefined;
  blocks?: readonly LayoutBlock[] | undefined;
}

export interface LayoutItem {
  kind: "strip" | "chart" | "table" | "group" | "text";
  /** Leaf block positions the item covers, in document order. */
  blocks: number[];
  /** Grid columns at the top level; inside a row group, the share of the group's width. */
  span: number;
  row: number;
  alone: boolean;
  height: HeightPreset;
  /** Strips: each KPI's span, in order; the strip divides its width in these proportions. */
  spans?: number[];
  /** Strips and groups: the direction their parts follow. */
  direction?: GroupDirection;
  children?: LayoutItem[];
  card?: boolean;
  title?: string;
  /** Inside a group: the grid columns the item is drawn across. */
  share?: number;
}

/** A group block as the page draws it: its members are leaf block ids and nested groups. */
export interface GroupLayout {
  title?: string;
  span: number;
  direction: GroupDirection;
  card: boolean;
  blocks: (string | GroupLayout)[];
}

type Draft = Omit<LayoutItem, "row" | "alone" | "height" | "children"> & {
  own: HeightPreset;
  children?: Draft[];
};

/** Leaf blocks are numbered in document order, so a group covers the positions of its leaves. */
export function layoutItems(blocks: readonly LayoutBlock[]): LayoutItem[] {
  let next = 0;
  const build = (list: readonly LayoutBlock[], direction?: GroupDirection): Draft[] => {
    const items: Draft[] = [];
    for (const block of list) {
      if (block.type === "group") {
        const inner = block.direction ?? "row";
        const children = build(block.blocks ?? [], inner);
        if (children.length === 0) continue;
        items.push({
          kind: "group",
          blocks: children.flatMap((c) => c.blocks),
          span: Math.min(12, block.span ?? 12),
          direction: inner,
          card: block.card ?? direction === undefined,
          ...(block.title === undefined ? {} : { title: block.title }),
          children,
          own: "default",
        });
        continue;
      }
      const index = next++;
      const last = items.at(-1);
      const own = block.height ?? "default";
      if (block.type === "kpi") {
        if (last?.kind === "strip") {
          last.blocks.push(index);
          last.spans?.push(block.span ?? 3);
          last.span = last.span + (block.span ?? 3);
          if (direction === undefined) last.span = Math.min(12, last.span);
          last.own = tallestPreset([last.own, own]);
        } else {
          items.push({
            kind: "strip",
            blocks: [index],
            spans: [block.span ?? 3],
            span: Math.min(12, block.span ?? 3),
            direction: direction ?? "row",
            own,
          });
        }
      } else if (block.type === "table") {
        items.push({ kind: "table", blocks: [index], span: block.span ?? 12, own });
      } else if (block.type === "text") {
        items.push({
          kind: "text",
          blocks: [index],
          span:
            direction === undefined
              ? Math.max(MIN_TEXT_SPAN, block.span ?? 12)
              : Math.min(12, block.span ?? 12),
          own,
        });
      } else if (
        block.type === "bar_list" ||
        block.type === "cohort" ||
        block.type === "funnel" ||
        block.type === "heatmap"
      ) {
        items.push({
          kind: "table",
          blocks: [index],
          span:
            direction === undefined
              ? Math.max(MIN_CHART_SPAN, block.span ?? 12)
              : Math.min(12, block.span ?? 12),
          own,
        });
      } else if (CHART_TYPES.has(block.type)) {
        items.push({
          kind: "chart",
          blocks: [index],
          span:
            direction === undefined
              ? Math.max(MIN_CHART_SPAN, block.span ?? 12)
              : Math.min(12, block.span ?? 12),
          own,
        });
      }
    }
    return items;
  };
  const top = build(blocks);
  for (const item of top) {
    if (item.kind !== "group") continue;
    item.span = Math.min(12, Math.max(item.span, minSpan(item)));
    settle(item, item.span);
  }
  const rowCharts = (item: Draft): Draft[] =>
    item.kind === "chart"
      ? [item]
      : item.kind === "group" && item.direction === "row"
        ? (item.children ?? []).flatMap(rowCharts)
        : [];
  const tallestChart = (item: Draft) => tallestPreset(rowCharts(item).map((c) => c.own));
  const finish = (item: Draft, row: number, alone: boolean, shared?: HeightPreset): LayoutItem => {
    const { own, children, ...rest } = item;
    if (children === undefined) {
      return { ...rest, row, alone, height: item.kind === "chart" ? (shared ?? own) : own };
    }
    const inner = item.direction === "row" ? (shared ?? tallestChart(item)) : undefined;
    return {
      ...rest,
      row,
      alone,
      height: inner ?? "default",
      children: children.map((child) =>
        finish(
          child,
          row,
          false,
          inner ?? (child.kind === "group" ? tallestChart(child) : undefined),
        ),
      ),
    };
  };
  const rows = gridRows(top.map((item) => item.span));
  const byRow = new Map<number, Draft[]>();
  top.forEach((item, i) => {
    const row = rows[i] as number;
    const mates = byRow.get(row);
    if (mates === undefined) byRow.set(row, [item]);
    else mates.push(item);
  });
  return top.map((item, i) => {
    const row = rows[i] as number;
    const mates = byRow.get(row) ?? [];
    const shared =
      rowCharts(item).length > 0
        ? tallestPreset(mates.flatMap(rowCharts).map((c) => c.own))
        : undefined;
    return finish(item, row, mates.length === 1, shared);
  });
}

const KPI_MIN_SPAN = 2;

function minSpan(item: Draft): number {
  if (item.kind === "chart" || item.kind === "table") return MIN_CHART_SPAN;
  if (item.kind === "text") return MIN_TEXT_SPAN;
  if (item.kind === "strip") {
    return item.direction === "column" ? KPI_MIN_SPAN : KPI_MIN_SPAN * item.blocks.length;
  }
  return Math.max(0, ...(item.children ?? []).map(minSpan));
}

function settle(item: Draft, cols: number): void {
  const children = item.children;
  if (children === undefined) return;
  const total = children.reduce((sum, c) => sum + c.span, 0);
  for (const child of children) {
    child.share = item.direction === "row" ? (cols * child.span) / total : cols;
    settle(child, child.share);
  }
}

/** The page width a group is measured against: the grid's content width and the theme's density. */
export interface GroupMeasure {
  content: number;
  gap: number;
  kpiPadding: number;
  kpiSize: number;
}

/** The width of a number of grid columns at a measure, gaps between them included. */
export function columnsWidth(m: GroupMeasure, span: number): number {
  return Math.floor((span * (m.content - 11 * m.gap)) / 12 + (span - 1) * m.gap);
}

function kpiTile(m: GroupMeasure): number {
  return 2 * m.kpiPadding + 4 * m.kpiSize;
}

/** Whether a strip drawn at a width gives each KPI, weighted by its span, at least its tile; a strip that does not is drawn as a column there. */
export function stripFits(item: LayoutItem, width: number, m: GroupMeasure): boolean {
  if (item.direction === "column") return width - 2 >= kpiTile(m);
  const spans = item.spans ?? item.blocks.map(() => 1);
  const total = spans.reduce((sum, s) => sum + s, 0);
  return ((width - 2) * Math.min(...spans)) / total >= kpiTile(m);
}

/** The narrowest an item can be drawn: a chart keeps the inside of a card MIN_CHART_SPAN columns wide, a KPI its tile with its strip stacked, and a group its widest child once stacked. */
export function minWidth(item: LayoutItem, m: GroupMeasure): number {
  if (item.kind === "chart" || item.kind === "table") return columnsWidth(m, MIN_CHART_SPAN) - 2;
  if (item.kind === "text") return columnsWidth(m, MIN_TEXT_SPAN) - 2;
  if (item.kind === "strip") return kpiTile(m) + 2;
  const widest = Math.max(0, ...(item.children ?? []).map((c) => minWidth(c, m)));
  return widest + (item.card === true ? 2 : 0);
}

function sideBySide(item: LayoutItem, width: number, m: GroupMeasure): boolean {
  return item.kind === "strip" ? stripFits(item, width, m) : width >= minWidth(item, m);
}

/** The outer widths of a row group's children when the group is drawn at a width, or undefined when a child would fall below its minimum, so the row is drawn as a column there. */
export function rowWidths(
  item: LayoutItem,
  width: number,
  m: GroupMeasure,
  inCard: boolean,
): number[] | undefined {
  const children = item.children ?? [];
  if (item.direction !== "row") return undefined;
  const card = item.card === true;
  const gap = inCard || card ? 0 : m.gap;
  const inner = width - (card ? 2 : 0) - gap * (children.length - 1);
  const total = children.reduce((sum, c) => sum + (c.share ?? 0), 0);
  const widths = children.map((c) => Math.floor((inner * (c.share ?? 0)) / total));
  const fits = children.every((c, j) => {
    const w = widths[j] ?? 0;
    return w > 0 && sideBySide(c, w, m);
  });
  return fits ? widths : undefined;
}

export function layoutLeaves(items: readonly LayoutItem[]): LayoutItem[] {
  return items.flatMap((item) =>
    item.kind === "group" ? layoutLeaves(item.children ?? []) : [item],
  );
}

/** Rebuilds the block tree; a group keeps only the members present in blocks. */
export function nestBlocks<T extends LayoutBlock & { id: string }>(
  blocks: readonly T[],
  groups: readonly GroupLayout[] = [],
): LayoutBlock[] {
  const chains = new Map<string, GroupLayout[]>();
  const index = (group: GroupLayout, chain: GroupLayout[]) => {
    for (const member of group.blocks) {
      if (typeof member === "string") chains.set(member, [...chain, group]);
      else index(member, [...chain, group]);
    }
  };
  for (const group of groups) index(group, []);
  const out: LayoutBlock[] = [];
  const opened = new Map<GroupLayout, LayoutBlock[]>();
  for (const block of blocks) {
    let list = out;
    for (const group of chains.get(block.id) ?? []) {
      let members = opened.get(group);
      if (members === undefined) {
        members = [];
        opened.set(group, members);
        list.push({
          type: "group",
          span: group.span,
          direction: group.direction,
          card: group.card,
          ...(group.title === undefined ? {} : { title: group.title }),
          blocks: members,
        });
      }
      list = members;
    }
    list.push(block);
  }
  return out;
}

// Mirrors CSS Grid auto-placement: an item that does not fit in what is left of a row starts the
// next row.
function gridRows(spans: readonly number[]): number[] {
  let row = -1;
  let used = 12;
  return spans.map((span) => {
    const width = Math.min(12, Math.max(1, span));
    if (used + width > 12) {
      row += 1;
      used = 0;
    }
    used += width;
    return row;
  });
}
