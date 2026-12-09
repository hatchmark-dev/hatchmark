import { barHeight, renderBar } from "./bar.js";
import {
  type ChartSize,
  isNumber,
  metricOf,
  type RenderContext,
  resolveSubtitle,
} from "./chart.js";
import type {
  BarData,
  BlockData,
  DashboardData,
  KpiData,
  LineData,
  TableData,
  TextData,
  Value,
} from "./compiler/dashboard-data.js";
import { type ChartRuntimeData, chartRuntimeData } from "./describe.js";
import { formatValue } from "./format.js";
import { KPI_SPARK_COLUMN, kpiDelta, renderKpi, stripPeriod } from "./kpi.js";
import { lineHeight, renderLine } from "./line.js";
import { textWidth, truncateEnd, wrapLines } from "./measure.js";
import { blockHeading } from "./page.js";
import { layoutItems, layoutLeaves, nestBlocks } from "./spec/layout.js";
import { type NavPage, projectNav } from "./spec/nav.js";
import { type InlineToken, inlineTokens, markdownBlocks } from "./spec/text.js";
import type { NavConfig } from "./spec-types.js";
import { renderTable } from "./table.js";
import {
  REPORT_TYPE,
  readTitle,
  readTitles,
  referenceText,
  TEXT_TYPE,
  withheldNote,
} from "./text.js";
import {
  type ColorKey,
  colorValue,
  DEFAULT_THEME,
  type Device,
  type Mode,
  type Paint,
  type Theme,
} from "./theme.js";

/** Version of the draw-list format; it changes only when a reader must change. */
export const DRAW_LIST_VERSION = 1;

export type DrawFill = ColorKey | { pattern: string };

/** How a shape is painted; colours are theme keys resolved through the document's palette. */
export interface DrawPaint {
  fill?: DrawFill;
  stroke?: ColorKey;
  strokeWidth?: number;
  dash?: number[];
  cap?: "butt" | "round" | "square";
  join?: "miter" | "round" | "bevel";
  opacity?: number | string;
  fillOpacity?: number;
  clip?: string;
  /** Names a primitive that a hit region rewrites or toggles while the reader scrubs. */
  key?: string;
}

/**
 * One drawing primitive in block coordinates (points, origin top left). Text y is the baseline;
 * anchor says which end of the run sits at x.
 */
export type DrawItem =
  | ({ type: "path"; d: string } & DrawPaint)
  | ({ type: "rect"; x: number; y: number; width: number; height: number; rx?: number } & DrawPaint)
  | ({ type: "line"; x1: number; y1: number; x2: number; y2: number } & DrawPaint)
  | ({ type: "circle"; cx: number; cy: number; r: number } & DrawPaint)
  | ({
      type: "text";
      x: number;
      y: number;
      text: string;
      size: number;
      weight: 400 | 500 | 600;
      anchor: "start" | "middle" | "end";
      tracking?: number;
      title?: string;
    } & DrawPaint)
  | {
      type: "group";
      x?: number;
      y?: number;
      hidden?: boolean;
      opacity?: number;
      key?: string;
      items: DrawItem[];
    };

export interface DrawPattern {
  x: number;
  y: number;
  width: number;
  height: number;
  items: DrawItem[];
}

export type TooltipSwatch = { shape: "line" | "square" | "hatch" | "dash"; color: ColorKey };

export type TooltipRow =
  | { kind: "heading"; text: string }
  | { kind: "value"; label: string; value: string; extra?: string; swatch?: TooltipSwatch }
  | { kind: "total"; label: string; value: string; hatch?: boolean }
  | { kind: "detail"; label: string; value: string }
  | { kind: "note"; text: string };

export interface Tooltip {
  title: string;
  status?: string;
  statusHatch?: boolean;
  rows: TooltipRow[];
}

/** A place a reader can point at: one bucket of a chart, with what it shows while selected. */
export interface HitRegion {
  index: number;
  /** [x, y, width, height]: pointing inside selects the region. */
  rect: [number, number, number, number];
  /** Where a tooltip attaches, before it is kept inside the block. */
  anchor: [number, number];
  /** Drawn while selected; below goes under the block's items, above over them. */
  below: DrawItem[];
  above: DrawItem[];
  tooltip?: Tooltip;
  /** Readout primitives to rewrite (text by key) and to show or hide (by key) while selected. */
  set?: Record<string, string>;
  show?: Record<string, boolean>;
  /** Spoken summary of the region, for assistive technology. */
  label: string;
}

/** Plotted values for an audio graph or another non-visual reading of the block. */
export interface DrawSeriesData {
  name: string;
  color: ColorKey;
  /** What the chart plots against the domain: each value's share of its position on a 100% chart. */
  values: (number | null)[];
  /** The tooltip's text for each value, which on a 100% chart is the underlying amount. */
  text: string[];
  /** Buckets that are still in progress. */
  partial?: number[];
}

export interface DrawData {
  categories: string[];
  series: DrawSeriesData[];
  /** Value axis domain as the chart draws it. */
  domain?: [number, number];
}

export interface ChartDrawList {
  type: "line" | "bar" | "kpi";
  width: number;
  height: number;
  label: string;
  items: DrawItem[];
  patterns?: Record<string, DrawPattern>;
  clips?: Record<string, [number, number, number, number][]>;
  /** Selection behaviour: nearest region along x (scrub), or the region under the pointer. */
  select?: "x" | "point";
  regions?: HitRegion[];
  data?: DrawData;
}

export interface TableCell {
  text: string;
  sub?: string;
  numeric: boolean;
  muted?: boolean;
  /** In-cell bar as fractions of the track: left edge, width, and the zero line when signed. */
  bar?: { left: number; width: number; zero?: number };
}

export interface TableDrawList {
  type: "table";
  columns: {
    label: string;
    numeric: boolean;
    sorted?: "ascending" | "descending";
    note?: string;
  }[];
  rows: { kind: "row" | "subtotal" | "other" | "total"; level?: number; cells: TableCell[] }[];
  note?: string;
}

/** A run of prose with one style; href is set inside a link. */
export interface TextRun {
  text: string;
  strong?: true;
  href?: string;
}

export type TextDrawBlock =
  | { kind: "p"; runs: TextRun[] }
  | { kind: "h"; level: 2 | 3; runs: TextRun[] }
  | { kind: "ul" | "ol"; start: number; items: TextRun[][] };

/** Prose with its references resolved to the text the web page shows; the client lays it out. */
export interface TextDrawList {
  type: "text";
  style: "note" | "lede";
  size: number;
  lineHeight: number;
  blocks: TextDrawBlock[];
  note?: string;
}

export type BlockDrawList = ChartDrawList | TableDrawList | TextDrawList;

interface DrawBlockHeading {
  id: string;
  /** The dashboard block type, such as "kpi", "line" or "pie". */
  blockType: BlockData["type"];
  title: string;
  subtitle: string;
  /**
   * KPIs: the strip the KPI is drawn in. KPIs in one strip share the id; period is the line the
   * strip shows above its KPIs on phones when they share a span and a comparison.
   */
  strip?: { id: string; period?: string };
}

/**
 * A dashboard block: drawn, or unsupported with only its headings because the block type has no
 * draw list.
 */
export type DrawBlock =
  | (DrawBlockHeading & { status: "drawn"; list: BlockDrawList })
  | (DrawBlockHeading & { status: "unsupported"; reason: "type" });

export interface DrawPalette {
  colors: Record<string, string>;
  opacities: Record<string, number>;
}

export interface DashboardDrawList {
  version: typeof DRAW_LIST_VERSION;
  name: string;
  title: string;
  description?: string;
  asOf?: string;
  locale: string;
  font: { family: string; weights: number[] };
  palette: Record<Mode, DrawPalette>;
  blocks: DrawBlock[];
}

interface Node {
  name: string;
  attrs: Record<string, string>;
  children: (Node | string)[];
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

const decode = (text: string) =>
  text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole, name: string) => {
    if (name[0] !== "#") return ENTITIES[name] ?? whole;
    const code = name[1] === "x" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
    return String.fromCodePoint(code);
  });

const RAW = new Set(["script", "style"]);

/** Parses the markup the renderers write; it is not a general HTML or XML parser. */
export function parseMarkup(markup: string): Node {
  const root: Node = { name: "#root", attrs: {}, children: [] };
  const stack = [root];
  const token =
    /<!--[\s\S]*?-->|<\/([\w:-]+)\s*>|<([\w:-]+)((?:\s+[^\s=>/]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/g;
  for (const m of markup.matchAll(token)) {
    const top = stack.at(-1) as Node;
    if (m[1] !== undefined) {
      const at = stack.findLastIndex((n) => n.name === m[1]);
      if (at > 0) stack.length = at;
      continue;
    }
    if (m[2] !== undefined) {
      const attrs: Record<string, string> = {};
      for (const a of (m[3] ?? "").matchAll(/([^\s=]+)(?:="([^"]*)")?/g)) {
        attrs[a[1] as string] = decode(a[2] ?? "");
      }
      const node: Node = { name: m[2], attrs, children: [] };
      top.children.push(node);
      if (m[4] === "/") continue;
      if (RAW.has(m[2])) {
        const close = markup.indexOf(`</${m[2]}`, (m.index ?? 0) + m[0].length);
        node.children.push(markup.slice((m.index ?? 0) + m[0].length, close));
        token.lastIndex = close;
        continue;
      }
      stack.push(node);
      continue;
    }
    if (m[5] !== undefined && !RAW.has(top.name)) top.children.push(decode(m[5]));
  }
  return root;
}

const elements = (node: Node) => node.children.filter((c): c is Node => typeof c !== "string");

function textOf(node: Node | string, skip: (n: Node) => boolean = () => false): string {
  if (typeof node === "string") return node;
  if (skip(node)) return "";
  return node.children.map((c) => textOf(c, skip)).join("");
}

function find(node: Node, test: (n: Node) => boolean): Node | undefined {
  for (const child of elements(node)) {
    if (test(child)) return child;
    const found = find(child, test);
    if (found) return found;
  }
  return undefined;
}

function findAll(node: Node, test: (n: Node) => boolean, out: Node[] = []): Node[] {
  for (const child of elements(node)) {
    if (test(child)) out.push(child);
    else findAll(child, test, out);
  }
  return out;
}

const classes = (node: Node) => (node.attrs.class ?? "").split(/\s+/).filter(Boolean);
const num = (value: string | undefined, fallback = 0) =>
  value === undefined || value === "" ? fallback : Number(value);
const nums = (value: string | undefined) => (value ?? "").split(",").map(Number);

const keyPaint: Paint = {
  attrs(fill, stroke, className) {
    return [
      className ? ` class="${className}"` : "",
      fill ? ` fill="${fill === "none" ? "none" : `hm:${fill}`}"` : "",
      stroke ? ` stroke="hm:${stroke}"` : "",
    ].join("");
  },
};

const OPACITY_CLASSES: Record<string, string> = { "hm-pr": "partialRegion" };

function readoutKey(node: Node): string | undefined {
  const names = classes(node).filter((c) => /^hm-r[a-z]*(-\d+)?$/.test(c));
  return (names.find((c) => /-\d+$/.test(c)) ?? names[0])?.slice(3);
}

function paintOf(node: Node): DrawPaint {
  const a = node.attrs;
  const out: DrawPaint = {};
  const fill = a.fill;
  if (fill === undefined) {
    if (node.name !== "line") out.fill = "text";
  } else if (fill.startsWith("hm:")) out.fill = fill.slice(3) as ColorKey;
  else if (fill.startsWith("url(#")) out.fill = { pattern: fill.slice(5, -1) };
  if (a.stroke?.startsWith("hm:")) out.stroke = a.stroke.slice(3) as ColorKey;
  if (a["stroke-width"] !== undefined) out.strokeWidth = num(a["stroke-width"]);
  else if (out.stroke) out.strokeWidth = 1;
  if (a["stroke-dasharray"] !== undefined)
    out.dash = a["stroke-dasharray"].split(/[\s,]+/).map(Number);
  if (a["stroke-linecap"]) out.cap = a["stroke-linecap"] as NonNullable<DrawPaint["cap"]>;
  if (a["stroke-linejoin"]) out.join = a["stroke-linejoin"] as NonNullable<DrawPaint["join"]>;
  if (a.opacity !== undefined) out.opacity = num(a.opacity);
  const token = classes(node).find((c) => OPACITY_CLASSES[c]);
  if (token) out.opacity = OPACITY_CLASSES[token] as string;
  if (a["fill-opacity"] !== undefined) out.fillOpacity = num(a["fill-opacity"]);
  if (a["clip-path"]?.startsWith("url(#")) out.clip = a["clip-path"].slice(5, -1);
  const key = readoutKey(node);
  if (key) out.key = key;
  return out;
}

interface Defs {
  patterns: Record<string, DrawPattern>;
  clips: Record<string, [number, number, number, number][]>;
}

function primitives(node: Node, defs: Defs): DrawItem[] {
  const out: DrawItem[] = [];
  for (const child of elements(node)) {
    const a = child.attrs;
    switch (child.name) {
      case "defs":
        for (const def of elements(child)) {
          if (def.name === "pattern" && def.attrs.id) {
            defs.patterns[def.attrs.id] = {
              x: num(def.attrs.x),
              y: num(def.attrs.y),
              width: num(def.attrs.width),
              height: num(def.attrs.height),
              items: primitives(def, defs),
            };
          }
          if (def.name === "clipPath" && def.attrs.id) {
            defs.clips[def.attrs.id] = elements(def).map((r) => [
              num(r.attrs.x),
              num(r.attrs.y),
              num(r.attrs.width),
              num(r.attrs.height),
            ]);
          }
        }
        break;
      case "g": {
        const move = /translate\(([-\d.]+)[ ,]+([-\d.]+)\)/.exec(a.transform ?? "");
        const key = readoutKey(child);
        out.push({
          type: "group",
          ...(move ? { x: Number(move[1]), y: Number(move[2]) } : {}),
          ...(a.visibility === "hidden" ? { hidden: true } : {}),
          ...(a.opacity !== undefined ? { opacity: num(a.opacity) } : {}),
          ...(key ? { key } : {}),
          items: primitives(child, defs),
        });
        break;
      }
      case "path":
        out.push({ type: "path", d: a.d ?? "", ...paintOf(child) });
        break;
      case "polyline":
        out.push({
          type: "path",
          d: `M${(a.points ?? "").trim().split(/\s+/).join("L")}`,
          ...paintOf(child),
        });
        break;
      case "rect":
        out.push({
          type: "rect",
          x: num(a.x),
          y: num(a.y),
          width: num(a.width),
          height: num(a.height),
          ...(a.rx !== undefined ? { rx: num(a.rx) } : {}),
          ...paintOf(child),
        });
        break;
      case "line":
        out.push({
          type: "line",
          x1: num(a.x1),
          y1: num(a.y1),
          x2: num(a.x2),
          y2: num(a.y2),
          ...paintOf(child),
        });
        break;
      case "circle": {
        const circle: DrawItem = {
          type: "circle",
          cx: num(a.cx),
          cy: num(a.cy),
          r: num(a.r),
          ...paintOf(child),
        };
        out.push(
          a.visibility === "hidden"
            ? {
                type: "group",
                hidden: true,
                ...(circle.key ? { key: circle.key } : {}),
                items: [circle],
              }
            : circle,
        );
        break;
      }
      case "text": {
        const title = elements(child).find((t) => t.name === "title");
        out.push({
          type: "text",
          x: num(a.x),
          y: num(a.y),
          text: textOf(child, (n) => n.name === "title"),
          size: num(a["font-size"], 13),
          weight: num(a["font-weight"], 400) as 400 | 500 | 600,
          anchor: (a["text-anchor"] ?? "start") as "start" | "middle" | "end",
          ...(title ? { title: textOf(title) } : {}),
          ...paintOf(child),
        });
        break;
      }
    }
  }
  return out;
}

function svgList(
  svg: Node,
): Pick<ChartDrawList, "width" | "height" | "label" | "items" | "patterns" | "clips"> {
  const defs: Defs = { patterns: {}, clips: {} };
  const items = primitives(svg, defs);
  return {
    width: num(svg.attrs.width),
    height: num(svg.attrs.height),
    label: svg.attrs["aria-label"] ?? "",
    items,
    ...(Object.keys(defs.patterns).length > 0 ? { patterns: defs.patterns } : {}),
    ...(Object.keys(defs.clips).length > 0 ? { clips: defs.clips } : {}),
  };
}

function swatchOf(
  chart: ChartRuntimeData,
  k: number,
  index: number,
  many: boolean,
): TooltipSwatch | undefined {
  const s = chart.series[k];
  if (s === undefined) return undefined;
  const slot = chart.colors ? chart.colors[index] : s.color;
  if (s.partial?.includes(index)) return { shape: "hatch", color: `f${slot}` as ColorKey };
  if (!many) return undefined;
  const key = (slot === 0 ? "context" : (chart.swatch === "square" ? "f" : "c") + slot) as ColorKey;
  return { shape: chart.swatch, color: key };
}

/** The tooltip the web runtime shows for one bucket, as rows. */
export function tooltipOf(chart: ChartRuntimeData, index: number): Tooltip {
  const status = chart.status?.[index];
  const hatched = chart.series.some((s) => s.partial?.includes(index));
  const rows = chart.series.map((s, k) => ({ s, k, v: s.v[index] ?? null }));
  if (rows.length > 1 && !chart.groups && !chart.ordered) {
    rows.sort(
      (a, b) => (b.v ?? Number.NEGATIVE_INFINITY) - (a.v ?? Number.NEGATIVE_INFINITY) || a.k - b.k,
    );
  }
  const out: TooltipRow[] = [];
  for (const { s, k } of rows) {
    if (s.group !== undefined && chart.series[k - 1]?.group !== s.group) {
      out.push({ kind: "heading", text: chart.groups?.[s.group] ?? "" });
    }
    const swatch = swatchOf(chart, k, index, rows.length > 1);
    out.push({
      kind: "value",
      label: s.label,
      value: s.text[index] ?? "",
      ...(s.pct ? { extra: s.pct[index] ?? "" } : {}),
      ...(swatch ? { swatch } : {}),
    });
  }
  if (chart.total) {
    const totalStatus = chart.totalStatus?.[index];
    out.push({
      kind: "total",
      label: "Total",
      value: chart.total[index] ?? "",
      ...(totalStatus && hatched ? { hatch: true } : {}),
    });
    if (totalStatus) out.push({ kind: "note", text: totalStatus });
  }
  for (const target of chart.targets ?? []) {
    const text = target.text[index];
    if (!text) continue;
    out.push({
      kind: "value",
      label: target.label,
      value: text,
      swatch: { shape: "dash", color: "textMuted" },
    });
    const pace = target.pace?.[index];
    if (pace) out.push({ kind: "detail", label: "Pace to date", value: pace });
    const att = target.att?.[index];
    if (att) out.push({ kind: "detail", label: "Attained", value: att });
  }
  return {
    title: chart.headers[index] ?? "",
    ...(status ? { status, ...(hatched ? { statusHatch: true } : {}) } : {}),
    rows: out,
  };
}

function readoutOf(chart: ChartRuntimeData, index: number) {
  const set: Record<string, string> = {
    rh: (chart.heads ?? chart.headers)[index] ?? "",
    rs: chart.status?.[index] ?? "",
  };
  const hatched = chart.series.some((s) => s.partial?.includes(index));
  const show: Record<string, boolean> = { rsw: hatched && Boolean(chart.status?.[index]) };
  chart.series.forEach((s, k) => {
    set[`rv-${k}`] = s.short[index] ?? "";
    const partial = Boolean(s.partial?.includes(index));
    show[`rq-${k}`] = partial;
    show[`rd-${k}`] = !partial;
  });
  chart.targets?.forEach((target, j) => {
    set[`rtv-${j}`] = target.text[index] ?? "";
    set[`rtp-${j}`] = target.pace?.[index] ?? "";
    set[`rta-${j}`] = target.att?.[index] ?? "";
  });
  return { set, show };
}

function spoken(tip: Tooltip): string {
  const parts = [tip.title, tip.status ?? ""];
  for (const row of tip.rows) {
    if (row.kind === "heading" || row.kind === "note") parts.push(row.text);
    else
      parts.push(`${row.label} ${row.value}${"extra" in row && row.extra ? ` ${row.extra}` : ""}`);
  }
  return parts.filter(Boolean).join(", ");
}

function regionsOf(svg: Node, chart: ChartRuntimeData): HitRegion[] {
  const n = chart.headers.length;
  const [left = 0, top = 0, right = 0, bottom = 0] = nums(svg.attrs["data-hm-plot"]);
  const readout = svg.attrs["data-hm-readout"] !== undefined;
  const finish = (index: number, region: Omit<HitRegion, "index" | "label">): HitRegion => {
    const tooltip = tooltipOf(chart, index);
    return {
      index,
      ...region,
      ...(readout ? readoutOf(chart, index) : { tooltip }),
      label: spoken(tooltip),
    };
  };
  if (chart.kind === "line") {
    const [a = 0, b = 0] = nums(svg.attrs["data-hm-x"]);
    const step = n > 1 ? (b - a) / (n - 1) : 0;
    const [d0 = 0, d1 = 1, r0 = 0, r1 = 0] = nums(svg.attrs["data-hm-y"]);
    const y = (v: number) => r0 + ((v / 2 - d0 / 2) / (d1 / 2 - d0 / 2)) * (r1 - r0);
    return Array.from({ length: n }, (_, index) => {
      const x = a + index * step;
      const from = index === 0 ? left : x - step / 2;
      const to = index === n - 1 ? right : x + step / 2;
      let highest = bottom;
      const dots: DrawItem[] = [];
      for (const s of chart.series) {
        const v = (s.y ?? s.v)[index];
        if (v === null || v === undefined) continue;
        highest = Math.min(highest, y(v));
        for (const [width, color] of [
          [9, "card"],
          [5, `c${s.color}`],
        ] as const) {
          dots.push({
            type: "line",
            x1: x,
            y1: y(v),
            x2: x,
            y2: y(v),
            stroke: color as ColorKey,
            strokeWidth: width,
            cap: "round",
          });
        }
      }
      return finish(index, {
        rect: [from, top, Math.max(0, to - from), bottom - top],
        anchor: [x, highest + 12],
        below: [],
        above: [
          {
            type: "line",
            x1: x,
            y1: top,
            x2: x,
            y2: bottom,
            stroke: "borderStrong",
            strokeWidth: 1,
          },
          ...dots,
        ],
      });
    });
  }
  const [start = 0, end = 0] = nums(svg.attrs["data-hm-band"]);
  const step = n > 0 ? (end - start) / n : 0;
  const vertical = svg.attrs["data-hm-o"] === "v";
  return Array.from({ length: n }, (_, index) => {
    const from = start + index * step;
    const rect: [number, number, number, number] = vertical
      ? [from, top, step, bottom - top]
      : [left, from, right - left, step];
    return finish(index, {
      rect,
      anchor: vertical ? [from + step, top] : [Math.min(right, (left + right) / 2), from + step],
      below: [
        {
          type: "rect",
          x: rect[0],
          y: rect[1],
          width: rect[2],
          height: rect[3],
          fill: "text",
          fillOpacity: 0.05,
        },
      ],
      above: [],
    });
  });
}

function dataOf(svg: Node, chart: ChartRuntimeData, plotted?: Value[][]): DrawData {
  const [d0, d1] = nums(svg.attrs["data-hm-y"]);
  return {
    categories: chart.headers,
    series: chart.series.map((s, k) => ({
      name: s.name ?? s.label,
      color: (s.color === 0
        ? "context"
        : `${chart.swatch === "square" ? "f" : "c"}${s.color}`) as ColorKey,
      values: plotted?.[k] ?? s.v,
      text: s.text,
      ...(s.partial && s.partial.length > 0 ? { partial: s.partial } : {}),
    })),
    ...(chart.kind === "line" && d0 !== undefined && d1 !== undefined ? { domain: [d0, d1] } : {}),
  };
}

function svgRootOf(markup: string): Node {
  const svg = find(parseMarkup(markup), (n) => n.name === "svg");
  if (svg === undefined) throw new Error("renderer returned no svg");
  return svg;
}

function chartDrawList(
  block: LineData | BarData,
  ctx: RenderContext,
  size: ChartSize,
): ChartDrawList {
  const markup = block.type === "bar" ? renderBar(block, ctx, size) : renderLine(block, ctx, size);
  const svg = svgRootOf(markup);
  const chart = chartRuntimeData(block, ctx);
  const empty = chart.series.every((s) => s.v.every((v) => v === null));
  return {
    type: block.type === "bar" ? "bar" : "line",
    ...svgList(svg),
    ...(empty
      ? {}
      : {
          select: block.type === "bar" ? "point" : "x",
          regions: regionsOf(svg, chart),
          data: dataOf(
            svg,
            chart,
            block.percent ? block.series.map((s) => s.share ?? s.values) : undefined,
          ),
        }),
  };
}

function scalePath(d: string, sx: number, sy: number, dx: number, dy: number): string {
  return d.replace(/([MLHVhv])([^MLHVhvZz]*)/g, (_, cmd: string, args: string) => {
    const values = args
      .split(/[\s,]+/)
      .filter(Boolean)
      .map(Number);
    const scaled = values.map((v, i) => {
      if (cmd === "H") return round(v * sx + dx);
      if (cmd === "h") return round(v * sx);
      if (cmd === "V") return round(v * sy + dy);
      if (cmd === "v") return round(v * sy);
      return i % 2 === 0 ? round(v * sx + dx) : round(v * sy + dy);
    });
    return cmd + scaled.join(",");
  });
}

const round = (v: number) => Math.round(v * 10) / 10;
const SPARK_ROW_GAP = 12;

function kpiFigureFit(block: KpiData, ctx: RenderContext, device: Device) {
  const metric = metricOf(ctx, block.metric);
  const sizes = ctx.theme.height[block.height ?? "default"][device];
  const value = formatValue(block.value, metric, ctx.data.locale, "headline");
  const valueSize = device === "phone" ? Math.min(sizes.kpiSize, 20) : sizes.kpiSize;
  const tracking = device === "phone" ? -0.01 : -0.02;
  const change = kpiDelta(block, metric, ctx.data.locale);
  const arrow =
    change?.direction === "up"
      ? "\u25B2\u2009"
      : change?.direction === "down"
        ? "\u25BC\u2009"
        : "";
  const deltaText = change === undefined ? undefined : arrow + change.text;
  const valueWidth = textWidth(value, { size: valueSize }) * (1 + tracking);
  const gap = device === "phone" ? 8 : 10;
  const inlineWidth =
    deltaText === undefined
      ? valueWidth
      : valueWidth + gap + textWidth(deltaText, { size: 14, weight: 500 });
  return { change, deltaText, value, valueSize, tracking, valueWidth, gap, inlineWidth };
}

function kpiTextWidth(block: KpiData, ctx: RenderContext, width: number, device: Device): number {
  const spark =
    device === "phone" && (block.sparkline?.values.filter(isNumber).length ?? 0) > 1
      ? KPI_SPARK_COLUMN
      : 0;
  return width - 2 * ctx.theme.density.kpiPadding - spark;
}

function deltaFits(block: KpiData, ctx: RenderContext, width: number, device: Device): boolean {
  const fit = kpiFigureFit(block, ctx, device);
  return fit.deltaText === undefined || fit.inlineWidth <= kpiTextWidth(block, ctx, width, device);
}

function kpiStrips(data: DashboardData): KpiData[][] {
  const breaks = new Set(data.report?.breaks ?? []);
  const sections: BlockData[][] = [];
  for (const block of data.blocks) {
    const last = sections.at(-1);
    if (last === undefined || breaks.has(block.id)) sections.push([block]);
    else last.push(block);
  }
  return sections.flatMap((blocks) =>
    layoutLeaves(layoutItems(nestBlocks(blocks, data.layoutGroups)))
      .filter((item) => item.kind === "strip")
      .map((item) => item.blocks.map((i) => blocks[i] as KpiData)),
  );
}

function kpiDrawList(
  block: KpiData,
  ctx: RenderContext,
  width: number,
  device: Device,
  strip: readonly KpiData[] = [block],
  inStrip = false,
): ChartDrawList {
  const { theme } = ctx;
  const sizes = theme.height[block.height ?? "default"][device];
  const phone = device === "phone";
  const pad = theme.density.kpiPadding;
  const padY = phone ? 12 : pad;
  const inner = width - 2 * pad;
  const room = kpiTextWidth(block, ctx, width, device);
  const right = pad + room;
  const root = parseMarkup(renderKpi(block, ctx, inStrip));
  const tile = find(root, (n) => classes(n).includes("hm-kpi")) as Node;
  const part = (name: string) => find(tile, (n) => classes(n).includes(name));
  const visible = (n: Node) => textOf(n, (c) => classes(c).includes("hm-sr"));
  const items: DrawItem[] = [];
  const text = (
    x: number,
    centre: number,
    content: string,
    size: number,
    color: ColorKey,
    weight: 400 | 500 | 600 = 400,
    tracking?: number,
  ) => {
    const fitted = truncateEnd(content, right - x, { size, weight });
    items.push({
      type: "text",
      x,
      y: round(centre + size * 0.375),
      text: fitted,
      size,
      weight,
      anchor: "start",
      fill: color,
      ...(tracking ? { tracking } : {}),
      ...(fitted === content ? {} : { title: content }),
    });
  };
  const rowGap = phone ? 2 : 4;
  let y = padY;
  const label = visible(part("hm-kpi-label") as Node);
  const labelLines = wrapLines(label, room, { size: 12 }, 2);
  for (const line of labelLines.lines) {
    items.push({
      type: "text",
      x: pad,
      y: round(y + 8 + 12 * 0.375),
      text: line,
      size: 12,
      weight: 400,
      anchor: "start",
      fill: "textMuted",
      ...(labelLines.cut ? { title: label } : {}),
    });
    y += 16;
  }
  y += rowGap;
  const figureTop = y;
  const { change, deltaText, value, valueSize, tracking, valueWidth, gap } = kpiFigureFit(
    block,
    ctx,
    device,
  );
  const valueLine = device === "phone" ? Math.min(sizes.kpiLineHeight, 28) : sizes.kpiLineHeight;
  text(
    pad,
    y + valueLine / 2,
    value,
    valueSize,
    block.value === null ? "textSubtle" : "text",
    400,
    tracking,
  );
  if (change !== undefined && deltaText !== undefined) {
    const color: ColorKey =
      change.judged === "good" ? "good" : change.judged === "bad" ? "bad" : "textMuted";
    if (strip.every((k) => deltaFits(k, ctx, width, device))) {
      const baseline = y + valueLine / 2 + valueSize * 0.375;
      items.push({
        type: "text",
        x: round(pad + valueWidth + gap),
        y: round(baseline),
        text: deltaText,
        size: 14,
        weight: 500,
        anchor: "start",
        fill: color,
      });
      y += valueLine;
    } else {
      y += valueLine;
      text(pad, y + 10, deltaText, 14, color, 500);
      y += 20;
    }
  } else y += valueLine;
  y += rowGap;
  const segments =
    device === "phone"
      ? elements(part("hm-kpi-note-m") as Node).map((n) => elements(n).map((p) => textOf(p)))
      : [[visible(part("hm-kpi-note") as Node)]];
  const fits = (line: string) => textWidth(line, { size: 12 }) <= room;
  const lines: string[] = [];
  if (phone) {
    segments.forEach((parts, i) => {
      const piece = parts.join(" ") + (i < segments.length - 1 ? "\u00A0\u00B7" : "");
      const last = lines.at(-1);
      if (last !== undefined && fits(`${last} ${piece}`))
        lines[lines.length - 1] = `${last} ${piece}`;
      else if (fits(piece)) lines.push(piece);
      else lines.push(...wrapLines(piece, room, { size: 12 }, Infinity).lines);
    });
  } else lines.push(...wrapLines(segments[0]?.[0] ?? "", inner, { size: 12 }, 2).lines);
  for (const line of lines) {
    text(pad, y + 8, line, 12, "textSubtle");
    y += 16;
  }
  const spark = find(tile, (n) => n.name === "svg" && classes(n).includes("hm-spark"));
  let regions: HitRegion[] | undefined;
  let drawData: DrawData | undefined;
  if (spark) {
    const h = sizes.sparkline;
    const w = phone ? KPI_SPARK_COLUMN - SPARK_ROW_GAP : inner;
    const left = pad + inner - w;
    const top = phone ? round((figureTop + y) / 2 - h / 2) : y + 4 + 8;
    const sx = w / 100;
    const sy = h / 24;
    for (const path of elements(spark).filter((n) => n.name === "path")) {
      const { fill: _none, ...paint } = paintOf(path);
      items.push({ ...paint, type: "path", d: scalePath(path.attrs.d ?? "", sx, sy, left, top) });
    }
    const script = find(tile, (n) => n.name === "script");
    const chart = JSON.parse(textOf(script as Node)) as ChartRuntimeData;
    chart.swatch = "line";
    const [d0 = 0, d1 = 1, r0 = 0, r1 = 0] = nums(spark.attrs["data-hm-y"]);
    const scaled: Node = {
      name: "svg",
      children: [],
      attrs: {
        "data-hm-x": `${left},${left + w}`,
        "data-hm-y": [d0, d1, top + r0 * sy, top + r1 * sy].join(","),
        "data-hm-plot": [left, top, left + w, top + h].join(","),
      },
    };
    regions = regionsOf(scaled, chart);
    drawData = dataOf(scaled, chart);
    y = phone ? Math.max(y, top + h) : top + h;
  }
  const kt = part("hm-kt");
  let spoken = "";
  if (kt) {
    const { meterHeight, tick } = theme.target;
    const state = kt.attrs["data-hm-t"] ?? "none";
    const tone: ColorKey =
      state === "behind" ? "bad" : state === "ahead" || state === "even" ? "good" : "c1";
    const sentence = find(kt, (n) => classes(n).includes("hm-sr"));
    spoken = sentence
      ? textOf(sentence)
      : elements(kt)
          .map((n) => visible(n).trim())
          .filter(Boolean)
          .join(", ");
    const wrapped = (content: string, color: ColorKey, limit = room) => {
      for (const line of wrapLines(content, limit, { size: 12 }, Infinity).lines) {
        text(pad, y + 8, line, 12, color);
        y += 16;
      }
    };
    y += 8;
    const lead = find(kt, (n) => classes(n).includes("hm-kt-lead")) as Node;
    const att = find(lead, (n) => classes(n).includes("hm-kt-att"));
    const muted = findAll(lead, (n) => classes(n).includes("hm-kt-muted"))
      .map((n) => textOf(n, (c) => !phone && classes(c).includes("hm-kt-pv")))
      .join(" ");
    const goal = phone ? find(kt, (n) => classes(n).includes("hm-kt-gm")) : undefined;
    const leadWidth = att
      ? textWidth(textOf(att), { size: 12, weight: 500 }) + textWidth(` ${muted}`, { size: 12 })
      : textWidth(muted, { size: 12 });
    const goalRight =
      goal && leadWidth + 16 + textWidth(textOf(goal), { size: 12 }) <= room ? goal : undefined;
    const end = goalRight
      ? pad + room - textWidth(textOf(goalRight), { size: 12 }) - 16
      : pad + room;
    const leadY = y;
    if (att) {
      const attText = textOf(att);
      const attColor: ColorKey = classes(att).includes("hm-bad")
        ? "bad"
        : classes(att).includes("hm-good")
          ? "good"
          : "text";
      text(pad, y + 8, attText, 12, attColor, 500);
      const x = pad + textWidth(attText, { size: 12, weight: 500 }) + textWidth(" ", { size: 12 });
      if (x + textWidth(muted, { size: 12 }) <= end) {
        text(x, y + 8, muted, 12, "textMuted");
        y += 16;
      } else {
        y += 16;
        wrapped(muted, "textMuted");
      }
    } else wrapped(muted, "textMuted", end - pad);
    if (goalRight) {
      items.push({
        type: "text",
        x: pad + room,
        y: round(leadY + 8 + 12 * 0.375),
        text: textOf(goalRight),
        size: 12,
        weight: 400,
        anchor: "end",
        fill: "textSubtle",
      });
    }
    const bar = find(kt, (n) => classes(n).includes("hm-kt-bar")) as Node;
    const marks = elements(bar);
    const percent = (n: Node | undefined, key: string) =>
      Number(
        new RegExp(String.raw`(?:^|;)${key}:([-\d.]+)%`).exec(n?.attrs.style ?? "")?.[1] ?? 0,
      ) / 100;
    y += 4;
    if (marks.length > 0) {
      const radius = meterHeight / 2;
      items.push({
        type: "rect",
        x: pad,
        y,
        width: room,
        height: meterHeight,
        rx: radius,
        fill: "grid",
      });
      const fill = marks.find((n) => classes(n).includes("hm-kt-fill"));
      const plus = marks.find((n) => classes(n).includes("hm-kt-plus"));
      const mark = marks.find((n) => classes(n).includes("hm-kt-tick"));
      if (fill) {
        items.push({
          type: "rect",
          x: pad,
          y,
          width: round(percent(fill, "width") * room),
          height: meterHeight,
          rx: radius,
          fill: tone,
        });
      }
      if (plus) {
        const surplus = {
          type: "rect" as const,
          x: round(pad + percent(plus, "left") * room),
          y,
          width: round(percent(plus, "width") * room),
          height: meterHeight,
          rx: radius,
        };
        items.push({ ...surplus, fill: "card" }, { ...surplus, fill: tone, fillOpacity: 0.45 });
      }
      if (mark) {
        const x = pad + percent(mark, "left") * room - tick.width / 2;
        const top = y - tick.overhang;
        const height = meterHeight + 2 * tick.overhang;
        for (const side of [x - tick.haloWidth, x + tick.width]) {
          items.push({
            type: "rect",
            x: round(side),
            y: top,
            width: tick.haloWidth,
            height,
            fill: tick.halo,
          });
        }
        items.push({
          type: "rect",
          x: round(x),
          y: top,
          width: tick.width,
          height,
          fill: tick.color,
        });
      }
      y += meterHeight + 4;
    }
    const note = find(kt, (n) => classes(n).includes("hm-kt-note")) as Node;
    const hidden = (n: Node) =>
      classes(n).includes("hm-kt-sep") ||
      (phone && classes(n).includes("hm-kt-p")) ||
      (goalRight !== undefined && classes(n).includes("hm-kt-g"));
    for (const goal of elements(note).filter((n) => !hidden(n))) {
      wrapped(textOf(goal), "textSubtle");
    }
  }
  const height = round(y + padY);
  const anchored = phone
    ? regions?.map((region): HitRegion => ({ ...region, anchor: [region.anchor[0], height] }))
    : regions;
  return {
    type: "kpi",
    width,
    height,
    label: [
      visible(part("hm-kpi-label") as Node),
      value,
      change?.text ?? "",
      segments.map((parts) => parts.join(" ")).join(", "),
      spoken,
    ]
      .filter(Boolean)
      .join(", "),
    items,
    ...(anchored && drawData ? { select: "x" as const, regions: anchored, data: drawData } : {}),
  };
}

function tableDrawList(block: TableData, ctx: RenderContext): TableDrawList {
  const root = parseMarkup(renderTable(block, ctx));
  const hiddenText = (n: Node) =>
    n.name === "svg" ||
    classes(n).some((c) =>
      ["hm-sr", "hm-m", "hm-win-tip", "hm-winw", "hm-win-print", "hm-track"].includes(c),
    );
  const head = find(root, (n) => n.name === "thead");
  const columns = head
    ? findAll(head, (n) => n.name === "th").map((th): TableDrawList["columns"][number] => {
        const sort = th.attrs["aria-sort"];
        const note = find(th, (n) => classes(n).includes("hm-win-print"));
        return {
          label: textOf(th, hiddenText).trim(),
          numeric: th.attrs["data-hm-num"] === "1",
          ...(sort === "ascending" || sort === "descending" ? { sorted: sort } : {}),
          ...(note ? { note: textOf(note) } : {}),
        };
      })
    : [];
  const percent = (style: string | undefined, name: string) => {
    const m = new RegExp(`${name}:([-\\d.]+)%`).exec(style ?? "");
    return m ? Number(m[1]) / 100 : 0;
  };
  const rows: TableDrawList["rows"] = [];
  for (const section of ["tbody", "tfoot"]) {
    const body = find(root, (n) => n.name === section);
    if (body === undefined) continue;
    for (const tr of findAll(body, (n) => n.name === "tr")) {
      if (tr.attrs["data-hm-solo"] !== undefined) continue;
      const kind =
        section === "tfoot"
          ? "total"
          : ((tr.attrs["data-hm-kind"] ?? "row") as "row" | "subtotal" | "other");
      const cells = elements(tr)
        .filter((c) => c.name === "th" || c.name === "td")
        .map((c): TableCell => {
          const sub = find(c, (n) => classes(n).includes("hm-m"));
          const track = find(c, (n) => classes(n).includes("hm-track"));
          const fillBar = track ? elements(track).find((n) => n.name === "span") : undefined;
          const zero = track
            ? elements(track).find((n) => classes(n).includes("hm-zero"))
            : undefined;
          const numeric = c.name === "td" && !classes(c).some((k) => k.startsWith("hm-key"));
          const cell: TableCell = {
            text: textOf(c, hiddenText).trim(),
            numeric,
          };
          if (sub) cell.sub = textOf(sub).trim();
          if (classes(c).includes("hm-null") || classes(c).includes("hm-other")) cell.muted = true;
          if (fillBar) {
            cell.bar = {
              left: percent(fillBar.attrs.style, "margin-left"),
              width: percent(fillBar.attrs.style, "width"),
              ...(zero ? { zero: percent(zero.attrs.style, "left") } : {}),
            };
          }
          return cell;
        });
      const span = Number(elements(tr)[0]?.attrs.colspan ?? 1);
      const padded =
        span > 1
          ? [
              cells[0] as TableCell,
              ...Array.from({ length: span - 1 }, () => ({ text: "", numeric: false })),
              ...cells.slice(1),
            ]
          : cells;
      const level = tr.attrs["data-hm-level"];
      rows.push({ kind, ...(level ? { level: Number(level) } : {}), cells: padded });
    }
  }
  const notes = findAll(
    root,
    (n) => classes(n).includes("hm-table-note") && n.attrs.hidden === undefined,
  ).map((n) => textOf(n));
  return { type: "table", columns, rows, ...(notes.length > 0 ? { note: notes.join(" ") } : {}) };
}

function textDrawList(block: TextData, ctx: RenderContext): TextDrawList {
  const runs = (tokens: InlineToken[], style: Omit<TextRun, "text"> = {}): TextRun[] =>
    tokens.flatMap((t): TextRun[] => {
      if (t.kind === "text") return [{ text: t.text, ...style }];
      if (t.kind === "ref")
        return [{ text: referenceText(t.raw, block.values, ctx) ?? t.raw, ...style }];
      if (t.kind === "strong") return runs(t.children, { ...style, strong: true });
      return runs(t.children, { ...style, href: t.href });
    });
  const prose = (text: string) => runs(inlineTokens(text));
  const note = withheldNote(block.values, ctx);
  return {
    type: "text",
    style: block.style,
    ...(ctx.data.report === undefined ? TEXT_TYPE[block.style] : REPORT_TYPE),
    blocks: markdownBlocks(block.markdown).map((b): TextDrawBlock => {
      if (b.kind === "p") return { kind: "p", runs: prose(b.text) };
      if (b.kind === "h") return { kind: "h", level: b.level, runs: prose(b.text) };
      return { kind: b.kind, start: b.start, items: b.items.map(prose) };
    }),
    ...(note === undefined ? {} : { note }),
  };
}

export interface DrawNavPage {
  name: string;
  title: string;
  /** The name navigation shows: the nav label, or the page title. */
  label: string;
  kind: "dashboard" | "report";
}

/** A navigation group; group is null for pages outside a group and for the automatic order. */
export interface DrawNavGroup {
  group: string | null;
  pages: DrawNavPage[];
}

/** The project's navigation as the web page resolves it, for a client that lists the pages. */
export function drawNav(config: NavConfig | undefined, pages: readonly NavPage[]): DrawNavGroup[] {
  const byName = new Map(pages.map((p) => [p.name, p]));
  const sorted = [...pages].sort((a, b) => (a.name < b.name ? -1 : 1));
  const groups = projectNav(config, sorted).map((g) => ({
    group: config === undefined ? null : (g.label ?? null),
    pages: g.links.map((link): DrawNavPage => {
      const page = byName.get(link.name) as NavPage;
      return {
        name: link.name,
        title: page.title,
        label: link.label,
        kind: page.report ? "report" : "dashboard",
      };
    }),
  }));
  return config === undefined && groups.length > 0
    ? [{ group: null, pages: groups.flatMap((g) => g.pages) }]
    : groups;
}

export interface DrawOptions {
  width: number;
  device?: Device;
  theme?: Theme;
}

/**
 * The draw list of one block at a width: the primitives its renderer draws and the regions a
 * reader can select. KPI, line, area, bar, table and text blocks are supported; others return
 * undefined.
 */
export function blockDrawList(
  shown: BlockData,
  data: DashboardData,
  options: DrawOptions,
): BlockDrawList | undefined {
  const theme = options.theme ?? DEFAULT_THEME;
  const device = options.device ?? "phone";
  const ctx: RenderContext = { data, theme, paint: keyPaint };
  const block = readTitle(shown, ctx);
  if (block.type === "kpi") {
    return kpiDrawList(block, ctx, options.width, device);
  }
  if (block.type === "table") return tableDrawList(block, ctx);
  if (block.type === "text") return textDrawList(block, ctx);
  const sizes = theme.height[block.height ?? "default"][device];
  if (block.type === "line" || block.type === "area") {
    const height = lineHeight(block, ctx, options.width, sizes.chart);
    return chartDrawList(block, ctx, { width: options.width, height });
  }
  if (block.type === "bar" && !("slices" in block)) {
    const phone = device === "phone";
    const height = barHeight(block, ctx, options.width, sizes.chart, sizes, phone);
    return chartDrawList(block, ctx, {
      width: options.width,
      height,
      ...(phone ? { phoneChart: sizes.chart } : {}),
    });
  }
  return undefined;
}

function colorKeys(value: unknown, out: Set<string>): Set<string> {
  if (Array.isArray(value)) for (const v of value) colorKeys(v, out);
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if ((k === "fill" || k === "stroke" || k === "color") && typeof v === "string") out.add(v);
      else colorKeys(v, out);
    }
  }
  return out;
}

const TABLE_COLORS = [
  "text",
  "textMuted",
  "textSubtle",
  "border",
  "borderStrong",
  "cardAlt",
  "context",
  "baseline",
];
const CARD_COLORS = ["page", "card", "border", "text", "textMuted", "textSubtle", "accent"];

/** A block's title and subtitle as its card shows them, for a block whose title is already read. */
export function cardHeading(
  block: BlockData,
  ctx: RenderContext,
): { title: string; subtitle: string } {
  if (block.type === "kpi")
    return { title: block.title ?? metricOf(ctx, block.metric).label, subtitle: "" };
  if (
    block.type === "line" ||
    block.type === "area" ||
    block.type === "bar" ||
    block.type === "table"
  )
    return blockHeading(block, ctx);
  return {
    title: block.title ?? (block.type === "text" ? "" : block.id),
    subtitle: block.type === "text" ? "" : resolveSubtitle(block.subtitle, ""),
  };
}

/**
 * Draw lists for every block of a dashboard. Blocks are laid out for the given content width; a
 * KPI on a phone is a row of its strip card, which spans the content width and the card's padding.
 */
export function dashboardDrawList(shown: DashboardData, options: DrawOptions): DashboardDrawList {
  const data = readTitles(shown);
  const theme = options.theme ?? DEFAULT_THEME;
  const device = options.device ?? "phone";
  const ctx: RenderContext = { data, theme, paint: keyPaint };
  const row = device === "phone" ? options.width + 2 * theme.density.kpiPadding : options.width;
  const all = kpiStrips(data);
  const strips = new Map(all.flatMap((strip) => strip.map((k) => [k.id, strip])));
  const periods = new Map(
    all.map((strip) => [strip, device === "phone" ? stripPeriod(strip, data) : undefined]),
  );
  const blocks = data.blocks.map((block, i): DrawBlock => {
    const heading = cardHeading(block, ctx);
    const strip = block.type === "kpi" ? strips.get(block.id) : undefined;
    const period =
      block.type !== "kpi" || device !== "phone"
        ? undefined
        : strip
          ? periods.get(strip)
          : stripPeriod([block], data);
    const list =
      block.type === "kpi"
        ? kpiDrawList(block, ctx, row, device, strips.get(block.id), period !== undefined)
        : blockDrawList(shown.blocks[i] ?? block, shown, { ...options, device, theme });
    const base = {
      id: block.id,
      blockType: block.type,
      ...heading,
      ...(strip?.[0] ? { strip: { id: strip[0].id, ...(period ? { period } : {}) } } : {}),
    };
    if (list) return { ...base, status: "drawn", list };
    return { ...base, status: "unsupported", reason: "type" };
  });
  const used = colorKeys(blocks, new Set([...TABLE_COLORS, ...CARD_COLORS, "good", "bad"]));
  const palette = Object.fromEntries(
    (["light", "dark"] as const).map((mode) => [
      mode,
      {
        colors: Object.fromEntries(
          [...used].sort().map((k) => [k, colorValue(theme, mode, k as ColorKey)]),
        ),
        opacities: { partialRegion: theme.partial.regionOpacity[mode] },
      },
    ]),
  ) as unknown as Record<Mode, DrawPalette>;
  return {
    version: DRAW_LIST_VERSION,
    name: data.name,
    title: data.title,
    ...(data.description ? { description: data.description } : {}),
    ...(data.asOf === undefined ? {} : { asOf: data.asOf }),
    locale: data.locale,
    font: { family: theme.font.family, weights: [400, 500, 600] },
    palette,
    blocks,
  };
}
