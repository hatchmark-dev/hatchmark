import { rankedListStyles, rankedRow } from "./bar-list.js";
import {
  CAPTION,
  isNumber,
  lowerFirst,
  metricOf,
  type RenderContext,
  resolveSubtitle,
  SHARE,
} from "./chart.js";
import type { MapData, MapMatch, MapRegion, MapScale, Value } from "./compiler/dashboard-data.js";
import {
  formatKey,
  formatScientific,
  formatSpan,
  formatValue,
  type NumberStyle,
} from "./format.js";
import type { Geography, GeoRegion } from "./geo/types.js";
import { textWidth } from "./measure.js";
import type { Format } from "./spec-types.js";
import { esc, langAttr, r, scriptJson, svgText } from "./svg.js";
import {
  CATEGORY_MAP_COLORS,
  cssVar,
  type MapColor,
  modeRules,
  onTileColor,
  sizeCss,
  type Theme,
  type ThemeRoot,
} from "./theme.js";

/** At or above this card width the bar list sits beside the map, else below it. */
export const MAP_SIDE_MIN = 640;
export const MAP_LIST_WIDTH = 260;
export const MAP_LIST_GAP = 24;
const MAX_HEIGHT = 520;
const LEADER_SWATCH = 8;
const LEADER_LINES = 3;
const INSET_CAPTION = { size: 12, pad: 6 };
const TILE_LABEL_MIN = 8;
const TILE_LABEL_SHARE = 0.5;
const TILE_LABEL_PAD = 2;
const SYMBOL_NARROW = 400;
const SYMBOL_LABEL_GAP = 4;
const SYMBOL_KEY_GAP = 8;
const DENSE_REGIONS = 500;
const DOT_HIT = 24;
const DENSE_LIST_ROWS = 10;
const DENSE_LIST_MIN_POPULATION = 20_000;

const NOUNS: Record<MapData["geo"], { one: string; many: string; column: string }> = {
  "us-states": { one: "state", many: "US states", column: "State" },
  "us-counties": { one: "county", many: "US counties", column: "County" },
  "world-countries": { one: "country", many: "countries", column: "Country" },
  "canada-provinces": {
    one: "province",
    many: "Canadian provinces and territories",
    column: "Province or territory",
  },
  "uk-nations": { one: "nation", many: "UK nations", column: "Nation" },
  "uk-regions": { one: "region", many: "UK regions", column: "Region" },
  "germany-states": { one: "state", many: "German states", column: "State" },
  "france-regions": { one: "region", many: "French regions", column: "Region" },
  "australia-states": {
    one: "state",
    many: "Australian states and territories",
    column: "State or territory",
  },
  "india-states": {
    one: "state",
    many: "Indian states and union territories",
    column: "State or union territory",
  },
  "brazil-states": { one: "state", many: "Brazilian states", column: "State" },
  "mexico-states": { one: "state", many: "Mexican states", column: "State" },
  "japan-prefectures": { one: "prefecture", many: "Japanese prefectures", column: "Prefecture" },
};

/**
 * The fill of each class, lowest first. Sequential scales take the theme's ramp for their number
 * of classes (a scale whose breaks collapsed below 3 classes takes the ends or the middle of the
 * 3-class ramp). Diverging scales take the diverging ramp with arms as long as the longer side of
 * the midpoint, each side's classes aligned to the arm's inner end, and the neutral for a class
 * that straddles the midpoint. For a metric where lower is better the diverging ramp is mirrored,
 * so the side below the midpoint takes the good colour.
 */
export function classColors(scale: MapScale, lowerIsBetter = false): MapColor[] {
  const n = scale.breaks.length + 1;
  const mid = scale.midpoint;
  if (mid === undefined) {
    if (n >= 3)
      return Array.from({ length: n }, (_, k) => `seq${Math.min(n, 7)}-${k + 1}` as MapColor);
    return n === 2 ? ["seq3-1", "seq3-3"] : ["seq3-2"];
  }
  const side = Array.from({ length: n }, (_, k) => {
    const lo = k === 0 ? Number.NEGATIVE_INFINITY : (scale.breaks[k - 1] as number);
    const hi = k === n - 1 ? Number.POSITIVE_INFINITY : (scale.breaks[k] as number);
    return hi <= mid ? -1 : lo >= mid ? 1 : 0;
  });
  const below = side.filter((s) => s < 0).length;
  const above = side.filter((s) => s > 0).length;
  const neutral = side.includes(0) ? 1 : 0;
  const arm = Math.min(3, Math.max(2, below, above));
  const count = 2 * arm + neutral;
  let b = 0;
  let a = 0;
  return side.map((s) => {
    const index = s < 0 ? arm - below + 1 + b++ : s > 0 ? arm + neutral + 1 + a++ : arm + 1;
    return `div${count}-${lowerIsBetter ? count + 1 - index : index}` as MapColor;
  });
}

function mapColors(block: MapData, ctx: RenderContext): MapColor[] {
  if (block.categories) return block.categories.map((c) => categoryColor(c.slot));
  return classColors(block.scale, metricOf(ctx, block.metric).better === "down");
}

/** A category's fill: the categorical fill of its palette slot, or the context grey for Other. */
export function categoryColor(slot: number): MapColor {
  return slot === 0 ? "context" : (`f${slot}` as MapColor);
}

/** What the map colours by: the metric's label, or the category column's name as words. */
export function mapValueLabel(block: MapData, ctx: RenderContext): string {
  if (!block.categories) return metricOf(ctx, block.metric).label;
  const words = block.metric.replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The fill of a region: its category's or class's colour, or undefined for no data. */
export function regionColor(
  region: MapRegion | undefined,
  colors: MapColor[],
): MapColor | undefined {
  const index = region?.category ?? region?.class;
  return index === undefined ? undefined : colors[index];
}

/**
 * The fill of a region: on a symbol map, land for a region with a value (its circle carries the
 * value) and undefined for no data; otherwise its class colour.
 */
function regionFill(
  block: MapData,
  region: MapRegion | undefined,
  colors: MapColor[],
): MapColor | undefined {
  if (block.shape !== "symbols") return regionColor(region, colors);
  return block.regions.length === 0 || isNumber(region?.value) ? "land" : undefined;
}

/** The largest positive region value: the value a symbol of the largest radius stands for. */
export function symbolPeak(block: MapData): number {
  return Math.max(0, ...block.regions.map((g) => (isNumber(g.value) && g.value > 0 ? g.value : 0)));
}

/**
 * The radius in px of a value's symbol on a map drawn mapWidth px wide: its area proportional to
 * the value, the peak at the theme's largest radius. Zero, negative and missing values, and values
 * whose circle would be under the theme's smallest radius, get no symbol (0).
 */
export function symbolRadius(
  value: Value,
  peak: number,
  theme: Theme,
  mapWidth: number,
  format: Format,
): number {
  if (!isNumber(value) || value <= 0 || peak <= 0) return 0;
  if (value < symbolDotLimit(peak, theme, mapWidth, format)) return 0;
  const { maxRadius } = theme.map.symbol;
  return maxRadius[mapWidth < SYMBOL_NARROW ? "mobile" : "desktop"] * Math.sqrt(value / peak);
}

/**
 * The value under which a region gets a dot instead of a circle: the value whose circle has the
 * theme's minimum radius, rounded up to two significant digits and to at least the format's
 * smallest step, so the key can name it exactly and no circle is drawn under the minimum.
 */
export function symbolDotLimit(
  peak: number,
  theme: Theme,
  mapWidth: number,
  format: Format,
): number {
  const { maxRadius, minRadius } = theme.map.symbol;
  if (!(peak > 0) || !Number.isFinite(peak)) return 0;
  const raw = peak * (minRadius / maxRadius[mapWidth < SYMBOL_NARROW ? "mobile" : "desktop"]) ** 2;
  if (!(raw > 0)) return formatStep(format);
  const near = Number(raw.toPrecision(2));
  const up =
    near >= raw ? near : Number((near + 10 ** (Math.floor(Math.log10(near)) - 1)).toPrecision(2));
  return Math.max(up, formatStep(format));
}

function formatStep(format: Format): number {
  if (format.type === "percent")
    return Number((10 ** -(format.decimals ?? 1) / 100).toPrecision(1));
  return Number((10 ** -(format.decimals ?? 2)).toPrecision(1));
}

/** The values the symbol key shows: round numbers near the peak, a quarter and a sixteenth of it. */
export function symbolKeyValues(peak: number): number[] {
  if (!(peak > 0) || !Number.isFinite(peak)) return [];
  const nice = (v: number) => {
    const p = 10 ** Math.floor(Math.log10(v));
    const m = v / p;
    return (m >= 5 ? 5 : m >= 2 ? 2 : 1) * p;
  };
  return [...new Set([peak, peak / 4, peak / 16].map(nice))];
}

/** Where the map and its list go at a card width. */
export function mapLayout(block: MapData, width: number) {
  const side = block.pair === "bars" && width >= MAP_SIDE_MIN;
  const mapWidth = side ? width - MAP_LIST_WIDTH - MAP_LIST_GAP : width;
  return { side, mapWidth };
}

function mapScaleAt(geography: Geography, width: number): number {
  return Math.min(width / geography.width, MAX_HEIGHT / geography.height);
}

function insetRegion(geography: Geography, inset: string): GeoRegion | undefined {
  const inside = geography.regions.filter((g) => g.inset === inset);
  return inside.length === 1 ? inside[0] : undefined;
}

/**
 * A choropleth's regions, drawn once in the geography's own coordinates and scaled to the plot by
 * its viewBox: each region filled with its value's class colour, or left open over the no-data
 * layer underneath. Borders and inset frames keep their width in pixels at any scale.
 */
export function renderMapSvg(block: MapData, ctx: RenderContext, geography: Geography): string {
  const { paint } = ctx;
  const byId = new Map(block.regions.map((g) => [g.id, g]));
  const colors = mapColors(block, ctx);
  const dense = geography.regions.length > DENSE_REGIONS;
  const width = dense ? ctx.theme.map.denseRegionStroke.desktop : ctx.theme.map.regionStroke;
  const noDataWidth = dense ? ctx.theme.map.denseRegionStroke.noData : width;
  const stroke = ` vector-effect="non-scaling-stroke"`;
  const filled: string[] = [];
  const open: string[] = [];
  for (const g of geography.regions) {
    if (g.dot || g.remote) continue;
    const fill = regionFill(block, byId.get(g.id), colors);
    const id = `hm-${esc(block.id)}-${esc(g.id)}`;
    if (fill)
      filled.push(
        `<path id="${id}" d="${g.d}" data-hm-r="${esc(g.id)}"${paint.attrs(fill, "card", "hm-region")}${stroke}/>`,
      );
    else
      open.push(
        `<path id="${id}" d="${g.d}" data-hm-r="${esc(g.id)}"${paint.attrs(undefined, "card", "hm-region hm-nodata")}${stroke}/>`,
      );
  }
  const frames = geography.insets.map((f) => {
    const target = insetRegion(geography, f.id);
    const hit =
      target === undefined
        ? ""
        : `<rect class="hm-inset-hit" x="${f.x}" y="${f.y}" width="${f.width}" height="${f.height}" data-hm-r="${esc(target.id)}" fill="transparent"/>`;
    return `${hit}<rect x="${f.x}" y="${f.y}" width="${f.width}" height="${f.height}"${paint.attrs("none", "borderStrong")} stroke-width="${ctx.theme.map.insetStroke}" vector-effect="non-scaling-stroke" pointer-events="none"/>`;
  });
  const outlines =
    geography.outlines === undefined
      ? ""
      : `<path d="${geography.outlines}"${paint.attrs("none", "card", "hm-parent")} stroke-width="${ctx.theme.map.parentStroke.desktop}" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke" pointer-events="none"/>`;
  const context =
    geography.context === undefined
      ? ""
      : `<g pointer-events="none"${contextPaint(ctx)} stroke-width="${ctx.theme.map.regionStroke}" vector-effect="non-scaling-stroke">${geography.context.map((d) => `<path d="${d}"/>`).join("")}</g>`;
  const label = block.title ?? `${mapValueLabel(block, ctx)} by ${NOUNS[block.geo].one}`;
  return `<svg class="hm-map-svg${dense ? " hm-dense" : ""}" viewBox="0 0 ${geography.width} ${geography.height}" role="img" aria-label="${esc(label)}" aria-describedby="hm-${esc(block.id)}-d" data-hm-kind="map">${context}<g class="hm-regions" stroke-linejoin="round" stroke-width="${width}">${filled.join("")}<g fill="none" pointer-events="all"><g id="hm-${esc(block.id)}-nd" stroke-width="${noDataWidth}">${open.join("")}</g></g></g>${outlines}${frames.join("")}<g class="hm-hover"/></svg>`;
}

/**
 * The layers a map needs per plot width, in the geography's coordinates like the regions: under
 * them, the no-data crosshatch, whose tile is a fixed size in pixels; over them, on us-states, the
 * labels of the small north-eastern states and DC in the column the geography leaves for them,
 * with leader lines, at the theme's text size.
 */
export function mapLayers(
  block: MapData,
  ctx: RenderContext,
  geography: Geography,
  width: number,
  variant: string,
): { under: string; over: string } {
  const { paint } = ctx;
  const s = mapScaleAt(geography, width);
  const u = (px: number) => Math.round((px / s) * 1e3) / 1e3;
  const byId = new Map(block.regions.map((g) => [g.id, g]));
  const colors = mapColors(block, ctx);
  const hatch = `hm-nd-${esc(block.id)}-${variant}`;
  const box = `viewBox="0 0 ${geography.width} ${geography.height}" aria-hidden="true"`;
  const symbols = block.shape === "symbols";
  const holes = geography.regions.some(
    (g) => !g.dot && regionFill(block, byId.get(g.id), colors) === undefined,
  );
  const under = holes
    ? `<svg class="hm-map-layer" ${box}><defs>${noDataPattern(ctx, hatch, s)}</defs><g fill="url(#${hatch})"><use href="#hm-${esc(block.id)}-nd"/></g></svg>`
    : "";
  const { leader } = ctx.theme;
  const rows = geography.regions
    .flatMap((g) => (g.leader === undefined ? [] : [g.leader.y]))
    .sort((a, b) => a - b);
  const pitch = Math.min(...rows.slice(1).map((y, i) => y - (rows[i] as number))) * s;
  const dropped = pitch < leader.size || s < (geography.leaderScale ?? 0);
  const leaderStyle = { size: leader.size } as const;
  const margin = geography.context === undefined ? (width - geography.width * s) / 2 : 0;
  const lineHeight = Math.round(leader.size * 1.25);
  const leaderLines = (g: GeoRegion): string[] => {
    const text = g.id.includes("-") ? g.name : g.id;
    const room =
      (g.leader?.side === "left" ? g.leader.x : geography.width - (g.leader?.x ?? 0)) * s +
      margin -
      LEADER_SWATCH -
      leader.gap;
    const wrapped: string[] = [];
    for (const word of text.split(" ")) {
      const line = wrapped.length === 0 ? word : `${wrapped.at(-1)} ${word}`;
      if (wrapped.length > 0 && textWidth(line, leaderStyle) <= room)
        wrapped[wrapped.length - 1] = line;
      else wrapped.push(word);
    }
    return wrapped.length <= LEADER_LINES && wrapped.every((l) => textWidth(l, leaderStyle) <= room)
      ? wrapped
      : [];
  };
  const lines = new Map(
    geography.regions.flatMap((g) =>
      g.leader === undefined ? [] : [[g.id, leaderLines(g)] as const],
    ),
  );
  const span = (g: GeoRegion) => {
    const top = (g.leader?.y ?? 0) * s - lineHeight / 2;
    return [top, top + (lines.get(g.id)?.length || 1) * lineHeight] as const;
  };
  const crowds = (g: GeoRegion) =>
    geography.regions.some((o) => {
      if (o === g || o.leader === undefined || g.leader === undefined) return false;
      if ((o.leader.side === "left") !== (g.leader.side === "left")) return false;
      const [a0, a1] = span(g);
      const [b0, b1] = span(o);
      return a0 < b1 && b0 < a1;
    });
  const labels = geography.regions.flatMap((g) => {
    if (symbols || g.leader === undefined) return [];
    const text = lines.get(g.id) ?? [];
    if (dropped || text.length === 0 || (text.length > 1 && crowds(g))) {
      return [
        `<g class="hm-dot hm-hit" data-hm-r="${esc(g.id)}" stroke-linecap="round"><path class="hm-dot-h" d="M${g.label[0]} ${g.label[1]}h0" stroke="transparent" stroke-width="${DOT_HIT}" pointer-events="stroke" vector-effect="non-scaling-stroke"/></g>`,
      ];
    }
    const fill = regionColor(byId.get(g.id), colors);
    const sw = u(LEADER_SWATCH);
    const { x, y } = g.leader;
    const left = g.leader.side === "left";
    const sx = left ? r(x - sw) : x;
    const swatch = fill
      ? `<rect x="${sx}" y="${r(y - sw / 2)}" width="${sw}" height="${sw}" rx="${u(1)}"${paint.attrs(fill)}/>`
      : `<rect x="${sx}" y="${r(y - sw / 2)}" width="${sw}" height="${sw}" rx="${u(1)}" fill="url(#${hatch}-k)"${paint.attrs(undefined, "textSubtle")} stroke-width="0.5" vector-effect="non-scaling-stroke"/>`;
    const end = left ? r(x + u(leader.gap)) : r(x - u(leader.gap));
    const tx = left ? r(x - sw - u(leader.gap)) : r(x + sw + u(leader.gap));
    const label = text
      .map((line, i) =>
        svgText(paint, tx, r(y + u(i * lineHeight)), line, {
          size: u(leader.size),
          color: "textMuted",
          lang: ctx.data.locale,
          ...(left ? { anchor: "end" } : {}),
        }),
      )
      .join("");
    return [
      `<g class="hm-leader" data-hm-r="${esc(g.id)}"><path d="M${g.label[0]},${g.label[1]}L${end},${y}"${paint.attrs("none", "textSubtle")} stroke-width="${leader.lineWidth}" vector-effect="non-scaling-stroke"/><circle cx="${g.label[0]}" cy="${g.label[1]}" r="${u(leader.dot)}"${paint.attrs("textSubtle")}/>${swatch}${label}</g>`,
    ];
  });
  const captions = geography.insets.flatMap((f) => {
    const name = geography.regions.find((g) => g.inset === f.id)?.name;
    if (f.caption === undefined || name === undefined) return [];
    const style = {
      size: u(INSET_CAPTION.size),
      color: "textMuted",
      lang: ctx.data.locale,
    } as const;
    if (f.caption === "inside")
      return [
        svgText(
          paint,
          r(f.x + u(INSET_CAPTION.pad)),
          r(f.y + u(INSET_CAPTION.pad + INSET_CAPTION.size / 2)),
          name,
          style,
        ),
      ];
    const bottom = f.y + f.height;
    const room = Math.min(
      geography.height - bottom,
      ...geography.insets.filter((o) => o.y >= bottom).map((o) => o.y - bottom),
    );
    if (room * s < INSET_CAPTION.size + INSET_CAPTION.pad) return [];
    return [
      svgText(
        paint,
        f.x,
        r(bottom + u(INSET_CAPTION.pad / 2 + INSET_CAPTION.size / 2)),
        name,
        style,
      ),
    ];
  });
  const named =
    captions.length === 0
      ? ""
      : `<svg class="hm-map-layer hm-map-insets" ${box}>${captions.join("")}</svg>`;
  const over =
    geography.labels === "inside"
      ? tileLabels(
          ctx,
          geography,
          new Map(geography.regions.map((g) => [g.id, regionColor(byId.get(g.id), colors)])),
          s,
          box,
        )
      : symbols
        ? `<svg class="hm-map-layer hm-map-symbols" ${box}>${symbolMarks(block, ctx, geography, width)}</svg>`
        : (labels.length === 0
            ? ""
            : dropped
              ? `<svg class="hm-map-layer hm-map-hits" ${box}>${labels.join("")}</svg>`
              : `<svg class="hm-map-layer hm-map-labels" ${box}><defs>${noDataPattern(ctx, `${hatch}-k`, s)}</defs>${labels.join("")}</svg>`) +
          countryDots(block, ctx, geography, box);
  return { under, over: over + named };
}

/**
 * Countries too small to draw at the geography's scale, as a dot at their location in their
 * value's class colour, or hollow without a value; only those with rows. Each dot keeps its size
 * in pixels and takes the pointer over a wider circle, so it can be tapped.
 */
function countryDots(
  block: MapData,
  ctx: RenderContext,
  geography: Geography,
  box: string,
): string {
  const { paint, theme } = ctx;
  const size = 2 * theme.map.countryDot.radius;
  const byId = new Map(block.regions.map((g) => [g.id, g]));
  const colors = mapColors(block, ctx);
  const dots = geography.regions.flatMap((g) => {
    const row = byId.get(g.id);
    if (!g.dot || g.remote || row === undefined) return [];
    const fill = regionColor(row, colors);
    const mark = (className: string, color: MapColor | "card" | "textMuted", width: number) =>
      `<path d="M${g.label[0]} ${g.label[1]}h0"${paint.attrs("none", color, className)} stroke-width="${width}" vector-effect="non-scaling-stroke"/>`;
    return [
      `<g class="hm-dot" data-hm-r="${esc(g.id)}" stroke-linecap="round"><path class="hm-dot-h" d="M${g.label[0]} ${g.label[1]}h0" stroke="transparent" stroke-width="${DOT_HIT}" pointer-events="stroke" vector-effect="non-scaling-stroke"/>${
        fill
          ? mark("hm-dot-o", "card", size + 2 * theme.map.symbol.halo) +
            mark("hm-dot-v", fill, size)
          : mark("hm-dot-o", "textMuted", size + 2) + mark("hm-dot-v hm-nodata", "card", size)
      }</g>`,
    ];
  });
  return dots.length === 0
    ? ""
    : `<svg class="hm-map-layer hm-map-dots" ${box}>${dots.join("")}</svg>`;
}

/**
 * A symbol map's circles at one map width, largest first so smaller ones sit on top, each at its
 * region's label point; then name and value labels for the largest few, each placed in the first
 * free spot around its circle (right, left, upper right, upper left, above, below) or left out.
 */
function symbolMarks(
  block: MapData,
  ctx: RenderContext,
  geography: Geography,
  width: number,
): string {
  const { paint, theme } = ctx;
  const s = mapScaleAt(geography, width);
  const u = (px: number) => Math.round((px / s) * 1e3) / 1e3;
  const peak = symbolPeak(block);
  const { format } = metricOf(ctx, block.metric);
  const at = new Map(geography.regions.map((g) => [g.id, g]));
  const { symbol } = theme.map;
  const drawn = block.regions
    .flatMap((g) => {
      const region = at.get(g.id);
      if (region === undefined || region.remote || !isNumber(g.value) || g.value <= 0) return [];
      const radius = symbolRadius(g.value, peak, theme, width, format);
      return [
        {
          g,
          x: region.label[0] * s,
          y: region.label[1] * s,
          radius: radius === 0 ? symbol.dot : radius,
          dot: radius === 0,
          name: region.name,
        },
      ];
    })
    .sort((a, b) => b.radius - a.radius || (a.g.id < b.g.id ? -1 : 1));
  if (drawn.length === 0) return "";
  const placed = drawn.filter((p) => !p.dot);
  const circles = drawn.map((p) => {
    const geom = `cx="${r(p.x / s)}" cy="${r(p.y / s)}" r="${u(p.radius)}"`;
    if (p.dot)
      return `<circle ${geom} data-hm-r="${esc(p.g.id)}"${paint.attrs("c1", undefined, "hm-sym hm-sym-dot")}/>`;
    return `<circle ${geom}${paint.attrs("none", "card")} stroke-width="${symbol.stroke + 2 * symbol.halo}" vector-effect="non-scaling-stroke"/><circle ${geom} data-hm-r="${esc(p.g.id)}"${paint.attrs("c1", "c1", "hm-sym")} fill-opacity="${symbol.fillOpacity}" stroke-width="${symbol.stroke}" vector-effect="non-scaling-stroke"/>`;
  });
  const frames = geography.insets.map((f) => ({
    x: f.x * s,
    y: f.y * s,
    w: f.width * s,
    h: f.height * s,
  }));
  const crosses = (b: { x: number; y: number; w: number; h: number }) =>
    frames.some((f) => {
      const overlaps = b.x < f.x + f.w && f.x < b.x + b.w && b.y < f.y + f.h && f.y < b.y + b.h;
      const inside = b.x >= f.x && b.y >= f.y && b.x + b.w <= f.x + f.w && b.y + b.h <= f.y + f.h;
      return overlaps && !inside;
    });
  const size = theme.leader.size;
  const height = size + 4;
  const bounds = { width: geography.width * s, height: geography.height * s };
  const boxes: { x: number; y: number; w: number; h: number }[] = [];
  const free = (b: { x: number; y: number; w: number; h: number }) =>
    b.x >= 0 &&
    b.y >= 0 &&
    b.x + b.w <= bounds.width &&
    b.y + b.h <= bounds.height &&
    boxes.every(
      (o) => b.x >= o.x + o.w || o.x >= b.x + b.w || b.y >= o.y + o.h || o.y >= b.y + b.h,
    ) &&
    !crosses(b) &&
    drawn.every(
      (c) =>
        Math.hypot(
          c.x - Math.max(b.x, Math.min(c.x, b.x + b.w)),
          c.y - Math.max(b.y, Math.min(c.y, b.y + b.h)),
        ) >= c.radius,
    );
  const texts = regionTexts(block, ctx);
  const labels = placed.slice(0, width < SYMBOL_NARROW ? 3 : 5).flatMap((p) => {
    const value = texts(p.g).short;
    const w =
      textWidth(p.name, { size, weight: 500 }) + SYMBOL_LABEL_GAP + textWidth(value, { size });
    const gap = SYMBOL_LABEL_GAP;
    const d = p.radius * Math.SQRT1_2;
    const spot = [
      { x: p.x + p.radius + gap, y: p.y - height / 2 },
      { x: p.x - p.radius - gap - w, y: p.y - height / 2 },
      { x: p.x + d + gap, y: p.y - d - height },
      { x: p.x - d - gap - w, y: p.y - d - height },
      { x: p.x - w / 2, y: p.y - p.radius - gap - height },
      { x: p.x - w / 2, y: p.y + p.radius + gap },
    ]
      .map((c) => ({ ...c, w, h: height }))
      .find(free);
    if (spot === undefined) return [];
    boxes.push(spot);
    return [
      `<text x="${u(spot.x)}" y="${u(spot.y + height / 2)}" dy="0.35em" font-size="${u(size)}" stroke-width="${u(3)}" stroke-linejoin="round" paint-order="stroke"${paint.attrs("text", "card", "hm-sym-label")}${langAttr(ctx.data.locale)}><tspan font-weight="500">${esc(p.name)}</tspan><tspan dx="${u(SYMBOL_LABEL_GAP)}"${paint.attrs("textMuted")}>${esc(value)}</tspan></text>`,
    ];
  });
  return circles.join("") + labels.join("");
}

function tileLabels(
  ctx: RenderContext,
  geography: Geography,
  fills: Map<string, MapColor | undefined>,
  scale: number,
  box: string,
): string {
  const pitch = Math.sqrt(geography.regions[0]?.area ?? 0) * scale;
  const full = ctx.theme.leader.size;
  const widest = Math.max(
    ...geography.regions.map((g) => textWidth(g.id, { size: full, weight: 500 })),
  );
  const size =
    widest + 2 * TILE_LABEL_PAD <= pitch
      ? full
      : Math.min(full, Math.floor(pitch * TILE_LABEL_SHARE));
  if (size < TILE_LABEL_MIN) return "";
  const u = (px: number) => Math.round((px / scale) * 1e3) / 1e3;
  const texts = geography.regions.map(
    (g) =>
      `<text x="${g.label[0]}" y="${g.label[1]}" dy="0.35em" text-anchor="middle" font-size="${u(size)}" font-weight="500"${tileLabelPaint(ctx, fills.get(g.id))}>${esc(g.id)}</text>`,
  );
  return `<svg class="hm-map-layer hm-map-tiles" ${box}>${texts.join("")}</svg>`;
}

function tileLabelPaint(ctx: RenderContext, fill: MapColor | undefined): string {
  if (fill === undefined) return ctx.paint.attrs("text");
  if (ctx.paint.mode === undefined) return ` class="hm-tile-on-${fill}"`;
  return ` fill="${onTileColor(ctx.theme, ctx.paint.mode, fill)}"`;
}

/**
 * The no-data crosshatch on land: lines at 45 and 135 degrees on a square tile, so it never reads as
 * the single hatch of a partial period. scale is the drawing's scale, so the tile stays the theme's
 * size in pixels.
 */
export function noDataPattern(ctx: RenderContext, id: string, scale: number): string {
  const { paint, theme } = ctx;
  const t = theme.noData.spacing;
  const opacity =
    paint.mode === undefined ? "" : ` stroke-opacity="${theme.noData.opacity[paint.mode]}"`;
  const transform =
    scale === 1 ? "" : ` patternTransform="scale(${Math.round((1 / scale) * 1e5) / 1e5})"`;
  return `<pattern id="${id}" patternUnits="userSpaceOnUse" width="${t}" height="${t}"${transform}><rect width="${t}" height="${t}"${paint.attrs("land")}/><path d="M0,0L${t},${t}M${t},0L0,${t}"${paint.attrs("none", "textSubtle", "hm-nd-line")} stroke-width="${theme.noData.strokeWidth}"${opacity}/></pattern>`;
}

/** A block's region texts for the list, tooltip and table, one region at a time. */
export function regionTexts(block: MapData, ctx: RenderContext) {
  const { categories } = block;
  if (categories) {
    return (region: MapRegion) => {
      const label =
        region.category === undefined
          ? ""
          : (region.label ?? categories[region.category]?.label ?? "");
      return { value: label || "No data", short: label || "No data", rank: "", share: "" };
    };
  }
  const metric = metricOf(ctx, block.metric);
  const { locale } = ctx.data;
  const ranked = block.regions.filter((g) => isNumber(g.value)).length;
  return (region: MapRegion) => ({
    value: formatValue(region.value, metric, locale, "full"),
    short: formatValue(region.value, metric, locale, "compact"),
    rank: region.rank === undefined ? "" : `#${region.rank} of ${ranked}`,
    share: region.share === undefined ? "" : formatValue(region.share, SHARE, locale, "full"),
  });
}

/** The legend's class edges as text: every break, in the metric's format. */
export function breakLabels(block: MapData, ctx: RenderContext): string[] {
  const metric = metricOf(ctx, block.metric);
  const labels = (style: NumberStyle, format: Format) =>
    block.scale.breaks.map((b) => formatValue(b, { format }, ctx.data.locale, style));
  const distinct = (texts: string[]) => texts.every((t, i) => i === 0 || t !== texts[i - 1]);
  const compact = labels("compact", metric.format);
  if (distinct(compact)) return compact;
  for (let decimals = 0; decimals <= 6; decimals++) {
    const full = labels("full", { ...metric.format, decimals } as Format);
    if (distinct(full)) return full;
  }
  for (let digits = 1; digits <= 17; digits++) {
    const scientific = block.scale.breaks.map((b) =>
      formatScientific(b, metric, ctx.data.locale, digits),
    );
    if (distinct(scientific)) return scientific;
  }
  return labels("full", metric.format);
}

/**
 * Map styles: the list beside the map comes from the layout rules (hm-ms<i>); otherwise the list
 * sits under the map and scrolls past 320 px. A hovered region gets a card-coloured halo and a
 * text-coloured outline above every other region; its row gets the outline on its bar.
 */
export function denseMapPhoneStyles(theme: Theme): string {
  return `.hm-dense .hm-regions{stroke-width:${theme.map.denseRegionStroke.phone}px}.hm-dense .hm-parent{stroke-width:${theme.map.parentStroke.phone}px}`;
}

export function mapStyles(theme: Theme): string {
  const [list, item] = rankedListStyles(theme);
  return [
    `.hm-map{display:flex;flex-direction:column;gap:12px}.hm-map-legend{display:flex;flex-wrap:wrap;align-items:flex-start;gap:6px 16px;${sizeCss(theme.type.caption)};color:var(--hm-text-muted)}.hm-map-classes{box-sizing:border-box;max-width:100%;min-width:0;container-type:inline-size}.hm-map-strip{display:flex;gap:1px;height:10px;margin-right:1px}.hm-map-strip i{flex:1}.hm-map-ticks{position:relative;height:16px;margin-top:4px;line-height:16px}.hm-map-ticks span{position:absolute;top:0;transform:translateX(-50%);white-space:nowrap}.hm-map-none{display:inline-flex;align-items:center;gap:6px;padding-top:0}.hm-nd-line{stroke-opacity:var(--hm-nodata)}`,
    `.hm-map-body{display:grid;grid-template-columns:minmax(0,1fr);gap:16px ${MAP_LIST_GAP}px}.hm-map-plot{position:relative;min-width:0}.hm-map-frame{position:relative;margin:0 auto}.hm-map-svg{display:block;width:100%;height:auto;overflow:visible}.hm-map-svg:focus{outline:none}.hm-map-svg:focus-visible{outline:2px solid var(--hm-focus);outline-offset:2px}.hm-map-layers{position:absolute;inset:0;pointer-events:none}.hm-map-layers svg{display:block;width:100%;height:100%;overflow:visible}.hm-map-layers .hm-map-insets{position:absolute;inset:0}.hm-map-labels .hm-leader,.hm-map-hits .hm-dot{pointer-events:auto}.hm-map-empty{position:absolute;left:0;right:0;top:45%;text-align:center;color:var(--hm-text-muted)}`,
    `.hm-map .hm-region,.hm-map .hm-leader{cursor:default}.hm-map .hm-hover path{fill:none;pointer-events:none}.hm-hover .hm-halo{stroke:var(--hm-card)}.hm-hover .hm-outline{stroke:var(--hm-text)}`,
    `.hm-map-side{min-width:0}.hm-map-side-in{display:flex;flex-direction:column;gap:8px}${list}`,
    item,
    `.hm-map-list li.hm-on .hm-ml-n{color:var(--hm-text);font-weight:500}.hm-map-list li.hm-on .hm-ml-bar i{outline:1.5px solid var(--hm-text);outline-offset:-0.75px}.hm-map-note{${sizeCss(theme.type.caption)};color:var(--hm-text-subtle)}`,
    `.hm-map .hm-tip-k{color:var(--hm-text-muted)}`,
  ].join("");
}

/** Category map styles: the key's swatches and counts, and the list grouped by value. */
export function categoryMapStyles(theme: Theme, root: ThemeRoot): string {
  const vars = (mode: "light" | "dark") =>
    CATEGORY_MAP_COLORS.map((k) => `--hm-tile-on-${k}:${onTileColor(theme, mode, k)}`).join(";");
  return [
    ...modeRules(root, vars("light"), vars("dark")),
    CATEGORY_MAP_COLORS.map((k) => `.hm-tile-on-${k}{fill:var(--hm-tile-on-${k})}`).join(""),
    `.hm-map-cat{display:inline-flex;align-items:center;gap:6px}.hm-map-cat i,.hm-ml-gn i{width:10px;height:10px;border-radius:2px;flex:none}.hm-map-cat-n{color:var(--hm-text-subtle)}`,
    `.hm-map-cats li.hm-ml-g{margin-top:6px;font-weight:500;color:var(--hm-text)}.hm-map-cats li.hm-ml-g:first-child{margin-top:0}.hm-ml-gn{grid-column:1/4;display:flex;align-items:center;gap:6px;min-width:0}.hm-map-cats .hm-ml-v{grid-column:4;color:var(--hm-text-subtle);font-weight:400}.hm-map-cats .hm-ml-in{grid-column:1/-1;padding-left:16px}.hm-ml-gn i.hm-ml-nd{box-sizing:border-box;border:1px solid var(--hm-border-strong);background:repeating-linear-gradient(135deg,var(--hm-text-subtle) 0 1px,transparent 1px 3px)}`,
  ].join("");
}

function contextPaint({ paint, theme }: RenderContext): string {
  if (paint.mode === undefined) return ` class="hm-map-context"`;
  const color = theme.map.contextLand[paint.mode];
  return ` fill="${color}" stroke="${color}"`;
}

/** The context land of focused maps, in each mode, and a focus ring drawn inside their crop. */
export function focusStyles(theme: Theme, root: ThemeRoot): string {
  const { light, dark } = theme.map.contextLand;
  return [
    ...modeRules(root, `--hm-context-land:${light}`, `--hm-context-land:${dark}`),
    ".hm-map-context{fill:var(--hm-context-land);stroke:var(--hm-context-land)}",
    ".hm-map-crop .hm-map-svg:focus-visible{outline-offset:-2px}",
  ].join("\n");
}

/**
 * Symbol map styles, only on pages with a symbol map: circles take the pointer over the regions, a
 * selected circle thickens, and the plot is a size container so the key scales with the map.
 */
export function countryDotStyles(): string {
  return ".hm-map-dots .hm-dot{pointer-events:auto;cursor:default}.hm-map-dots .hm-dot.hm-on .hm-dot-o{stroke:var(--hm-text);stroke-width:12px}";
}

export function symbolStyles(): string {
  return `.hm-map-symbols .hm-sym{pointer-events:auto;cursor:default}.hm-map-symbols .hm-sym.hm-on{stroke-width:2.5px}.hm-map-sized{container-type:inline-size}.hm-map-sized>.hm-map-legend{margin-bottom:12px}.hm-map-key{display:block;height:auto}.hm-map-keys{display:flex;flex-wrap:wrap;align-items:flex-start;gap:6px 16px}.hm-map-keyset{display:flex;align-items:stretch;padding-top:4px}.hm-map-keylabels{position:relative;flex:none}.hm-map-keylabels span{position:absolute;left:4px;transform:translateY(-50%);font-size:${CAPTION}px;line-height:14px;color:var(--hm-text-muted);white-space:nowrap}`;
}

/** The card heading of a map: its title (else what it measures by region) and the window. */
export function mapHeading(
  block: MapData,
  ctx: RenderContext,
): { title: string; subtitle: string } {
  const what = `${mapValueLabel(block, ctx)} by ${NOUNS[block.geo].one}`;
  const window = block.categories ? undefined : (block.window ?? ctx.data.period.current);
  const span = window ? formatSpan(window, ctx.data.locale) : "";
  return {
    title: block.title ?? what,
    subtitle: resolveSubtitle(
      block.subtitle,
      block.title ? [what, span].filter(Boolean).join(", ") : span,
    ),
  };
}

const SWATCH_MIN = 36;
const SWATCH_MAX = 64;
const LEGEND_LABEL_GAP = 6;

/** The geometry of a map's legend: swatch width, the indent for half a label, and strip width. */
export interface LegendFrame {
  swatch: number;
  pad: number;
  width: number;
  /** Whether to show the No data key, when legends switched in place must agree. */
  noData?: boolean;
}

export function legendFrame(block: MapData, ctx: RenderContext): LegendFrame {
  const labels = breakLabels(block, ctx);
  const style = { size: CAPTION } as const;
  const swatch = Math.min(
    SWATCH_MAX,
    Math.max(SWATCH_MIN, ...labels.map((l) => Math.ceil(textWidth(l, style)) + 8)),
  );
  const pad = Math.ceil(Math.max(0, ...labels.map((l) => textWidth(l, style))) / 2);
  return { swatch, pad, width: mapColors(block, ctx).length * swatch };
}

/** One frame that holds every frame given, so legends switched in place keep their position. */
export function sharedLegendFrame(frames: LegendFrame[]): LegendFrame {
  const swatch = Math.max(...frames.map((f) => f.swatch));
  return {
    swatch,
    pad: Math.max(...frames.map((f) => f.pad)),
    width: Math.max(...frames.map((f) => (f.width / f.swatch) * swatch)),
  };
}

function legend(
  block: MapData,
  ctx: RenderContext,
  geography: Geography,
  frame = legendFrame(block, ctx),
): string {
  if (block.categories) return categoryLegend(block, ctx, geography);
  const colors = mapColors(block, ctx);
  const labels = breakLabels(block, ctx);
  const style = { size: CAPTION } as const;
  const { swatch, pad, width } = frame;
  const boxes = colors.map((c) => `<i style="background:var(${cssVar(c)})"></i>`);
  const widths = labels.map((l) => textWidth(l, style));
  const clear = (i: number, j: number) =>
    Math.abs(i - j) * swatch >=
    ((widths[i] as number) + (widths[j] as number)) / 2 + LEGEND_LABEL_GAP;
  const last = labels.length - 1;
  const crowded = widths.some((_, k) => k > 0 && !clear(k - 1, k));
  const shown = new Set<number>();
  for (const k of crowded ? [0, last, Math.round(last / 2)] : labels.keys())
    if ([...shown].every((j) => clear(j, k))) shown.add(k);
  const order = [...shown].sort((a, b) => a - b);
  const needs = (set: number[]) =>
    colors.length *
    Math.max(
      0,
      ...set.slice(1).map((k, i) => {
        const j = set[i] as number;
        return (((widths[j] as number) + (widths[k] as number)) / 2 + LEGEND_LABEL_GAP) / (k - j);
      }),
    );
  const first = order[0];
  const final = order.at(-1);
  const middle = order[Math.floor(order.length / 2)];
  const trio = [...new Set([first, middle, final])].filter((k) => k !== undefined);
  const tiers = [
    { tier: "a", width: needs(order), drops: order.filter((k) => !trio.includes(k)) },
    { tier: "b", width: needs(trio), drops: trio.slice(1, -1) },
  ].filter((t) => t.drops.length > 0);
  const tierOf = new Map(tiers.flatMap((t) => t.drops.map((k) => [k, t.tier] as const)));
  const ticks = order.map((k) => {
    const tier = tierOf.get(k);
    return `<span${tier ? ` class="hm-lg-${tier}"` : ""} style="left:calc(${r(((k + 1) * 100) / colors.length)}% - 0.5px)">${esc(labels[k] as string)}</span>`;
  });
  const scope = `#hm-${esc(block.id)}-cl`;
  const thinning =
    tiers.length === 0
      ? ""
      : `<style>${tiers.map((t) => `@container (width < ${r(t.width)}px){${scope} .hm-lg-${t.tier}${t.tier === "b" ? `,${scope} .hm-lg-a` : ""}{display:none}}`).join("")}</style>`;
  const classes = `<div class="hm-map-classes" id="hm-${esc(block.id)}-cl" style="width:${width + 2 * pad}px;padding:0 ${pad}px"><div class="hm-map-strip">${boxes.join("")}</div><div class="hm-map-ticks"${langAttr(ctx.data.locale)}>${ticks.join("")}</div></div>${thinning}`;
  const dots = new Set(geography.regions.filter((g) => g.dot && !g.remote).map((g) => g.id));
  const hollow = block.regions.some((g) => dots.has(g.id) && g.class === undefined);
  return `<div class="hm-map-legend" aria-hidden="true">${classes}${(frame.noData ?? lacksData(block, ctx, geography)) ? noDataKey(block, ctx, hollow) : ""}</div>`;
}

/** A category map's key: a swatch, the value and its count of regions per colour, then No data. */
function categoryLegend(block: MapData, ctx: RenderContext, geography: Geography): string {
  const lang = langAttr(ctx.data.locale);
  const items = (block.categories ?? []).map(
    (c) =>
      `<span class="hm-map-cat"><i style="background:var(${cssVar(categoryColor(c.slot))})"></i><span${lang}>${esc(c.label)}</span><span class="hm-map-cat-n">${c.regions.toLocaleString("en-US")}</span></span>`,
  );
  const dots = new Set(geography.regions.filter((g) => g.dot && !g.remote).map((g) => g.id));
  const hollow = block.regions.some((g) => dots.has(g.id) && g.category === undefined);
  return `<div class="hm-map-legend" aria-hidden="true">${items.join("")}${lacksData(block, ctx, geography) ? noDataKey(block, ctx, hollow) : ""}</div>`;
}

/** Whether a region the map draws has no data, so its legend shows the No data key. */
export function lacksData(block: MapData, ctx: RenderContext, geography: Geography): boolean {
  const byId = new Map(block.regions.map((g) => [g.id, g]));
  const colors = mapColors(block, ctx);
  return geography.regions.some((g) => {
    if (g.remote) return false;
    const row = byId.get(g.id);
    if (!g.dot) return regionFill(block, row, colors) === undefined;
    return block.shape !== "symbols" && row !== undefined && regionColor(row, colors) === undefined;
  });
}

function noDataKey(block: MapData, ctx: RenderContext, hollowDot = false): string {
  const id = `hm-nd-${esc(block.id)}-lg`;
  const { paint, theme } = ctx;
  const r = theme.map.countryDot.radius;
  const dot = hollowDot
    ? `<svg width="${2 * r + 2}" height="14" viewBox="0 0 ${2 * r + 2} 14" aria-hidden="true"><circle cx="${r + 1}" cy="7" r="${r + 0.5}"${paint.attrs("card", "textMuted")} stroke-width="1"/></svg>`
    : "";
  return `<span class="hm-map-none"><svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><defs>${noDataPattern(ctx, id, 1)}</defs><rect x="0.5" y="0.5" width="13" height="13" fill="url(#${id})"${paint.attrs(undefined, "borderStrong")}/></svg>${dot}No data</span>`;
}

/**
 * A symbol map's key at one map width: nested circles for round values near the peak, a quarter
 * and a sixteenth of it, bottom-aligned, each with a leader to its value. A value whose label would
 * crowd the one above it, or whose circle is too small to draw, is left out.
 */
function symbolKey(
  block: MapData,
  ctx: RenderContext,
  geography: Geography,
  mapWidth: number,
): string {
  const { paint, theme } = ctx;
  const metric = metricOf(ctx, block.metric);
  const peak = symbolPeak(block);
  const style = { size: CAPTION } as const;
  const top = CAPTION / 2;
  const keys = symbolKeyValues(peak).flatMap((v) => {
    const radius = symbolRadius(v, peak, theme, mapWidth, metric.format);
    return radius === 0
      ? []
      : [{ radius, label: symbolKeyLabel(v, metric.format, ctx.data.locale) }];
  });
  const { symbol } = theme.map;
  const under = symbolDotLimit(peak, theme, mapWidth, metric.format);
  const small = block.regions.some((g) => isNumber(g.value) && g.value > 0 && g.value < under);
  const dot = small
    ? `<span class="hm-map-none"><svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="${symbol.dot}"${paint.attrs("c1")}/></svg>Under ${esc(symbolKeyLabel(under, metric.format, ctx.data.locale))}</span>`
    : "";
  const first = keys[0];
  if (first === undefined) return dot ? `<div class="hm-map-keys">${dot}</div>` : "";
  const base = top + 2 * first.radius;
  const cx = first.radius + 1;
  const lineEnd = 2 * first.radius + 2 + SYMBOL_KEY_GAP;
  const pitch = CAPTION + 2;
  const ys: number[] = [];
  for (const k of keys) ys.push(Math.max(base - 2 * k.radius, (ys.at(-1) ?? -pitch) + pitch));
  const width = Math.ceil(lineEnd + 1);
  const labelWidth = Math.ceil(4 + Math.max(...keys.map((k) => textWidth(k.label, style))) + 1);
  const height = Math.ceil(Math.max(base, (ys.at(-1) ?? 0) + CAPTION / 2) + 1);
  const marks = keys.map((k, i) => {
    const y = base - 2 * k.radius;
    const at = ys[i] as number;
    const fill =
      i === 0
        ? `${paint.attrs("c1", "c1")} fill-opacity="${symbol.fillOpacity}"`
        : paint.attrs("none", "c1");
    return `<circle cx="${r(cx)}" cy="${r(base - k.radius)}" r="${r(k.radius)}"${fill} stroke-width="${symbol.stroke}"/><path d="M${r(cx)},${r(y)}L${r(lineEnd - 4)},${r(at)}H${r(lineEnd)}"${paint.attrs("none", "textSubtle")} stroke-width="${theme.leader.lineWidth}"/>`;
  });
  const labels = keys.map(
    (k, i) => `<span style="top:${r(((ys[i] as number) / height) * 100)}%">${esc(k.label)}</span>`,
  );
  const frame = Math.ceil((geography.width * MAX_HEIGHT) / geography.height);
  const scale =
    Math.round((width / (mapScaleAt(geography, mapWidth) * geography.width)) * 1e6) / 1e6;
  const svg = `<div class="hm-map-keyset"><svg class="hm-map-key" viewBox="0 0 ${width} ${height}" style="width:calc(min(100cqw,${frame}px)*${scale})" aria-hidden="true">${marks.join("")}</svg><span class="hm-map-keylabels" style="width:${labelWidth}px"${langAttr(ctx.data.locale)}>${labels.join("")}</span></div>`;
  return `<div class="hm-map-keys">${svg}${dot}</div>`;
}

/**
 * A key value of at most three significant digits as text, exactly: just enough decimals to show
 * it, and compact from a thousand units up. Key values are never under the format's smallest step,
 * so the decimals stay within the 20 Intl allows.
 */
export function symbolKeyLabel(value: number, format: Format, locale: string): string {
  const shown = format.type === "percent" ? value * 100 : value;
  if (!(shown > 0) || !Number.isFinite(shown))
    return formatValue(value, { format }, locale, "compact");
  const mantissa = Number(shown.toPrecision(3)).toExponential().split("e")[0] ?? "";
  const digits = mantissa.replace(/\D/g, "").length;
  const decimals = Math.max(0, digits - 1 - Math.floor(Math.log10(shown) + 1e-9));
  if (decimals === 0 && (format.type === "percent" || shown >= 1000 || Number.isInteger(shown)))
    return formatValue(value, { format }, locale, "compact");
  return formatValue(
    value,
    { format: { ...format, decimals: Math.min(decimals, 20) } as Format },
    locale,
    "full",
  );
}

function matchNote(
  block: MapData,
  ctx: RenderContext,
  geography: Geography,
  names: Map<string, string>,
): string {
  const left = block.match.filter((m) => m.region === null && m.rows > 0);
  const note = (lead: string, matches: MapMatch[]) => {
    if (matches.length === 0) return "";
    const rows = matches.reduce((n, m) => n + m.rows, 0);
    const names = [...matches]
      .sort((a, b) => b.rows - a.rows)
      .slice(0, 3)
      .map((m) => formatKey(m.key, ctx.data.locale));
    const more = matches.length - names.length;
    return `<p class="hm-map-note">${esc(lead)}: ${rows === 1 ? "1 row" : `${rows.toLocaleString("en-US")} rows`} with ${esc(names.join(", "))}${more > 0 ? ` and ${more} more` : ""}.</p>`;
  };
  return (
    note(
      `Outside ${block.focus?.name ?? "the region"}`,
      left.filter((m) => m.outside),
    ) +
    note(
      "Not on the map",
      left.filter((m) => !m.outside),
    ) +
    remoteNote(block, geography, names)
  );
}

/** The focus countries with rows that the focus map leaves out because they lie too far away. */
function remoteNote(block: MapData, geography: Geography, named: Map<string, string>): string {
  if (block.focus === undefined) return "";
  const remote = new Set(geography.regions.filter((g) => g.remote).map((g) => g.id));
  const names = block.regions.filter((g) => remote.has(g.id)).map((g) => named.get(g.id) ?? g.id);
  if (names.length === 0) return "";
  return `<p class="hm-map-note">Not drawn, outside the frame: ${esc(names.join(", "))}.</p>`;
}

function barList(
  block: MapData,
  ctx: RenderContext,
  names: Map<string, string>,
  geography: Geography,
): string {
  if (block.categories) return categoryList(block, ctx, names);
  const dense = geography.regions.length > DENSE_REGIONS;
  const population = new Map(geography.regions.map((g) => [g.id, g.population]));
  const based =
    dense && !block.additive && geography.regions.some((g) => g.population !== undefined);
  const pool = block.regions.filter(
    (g) =>
      isNumber(g.value) && (!based || (population.get(g.id) ?? 0) >= DENSE_LIST_MIN_POPULATION),
  );
  const poolRank = new Map<number | undefined, number>();
  pool.forEach((g, i) => {
    if (!poolRank.has(g.rank)) poolRank.set(g.rank, i + 1);
  });
  const colors = mapColors(block, ctx);
  const symbols = block.shape === "symbols";
  const lang = langAttr(ctx.data.locale);
  const shown = dense ? pool.slice(0, DENSE_LIST_ROWS) : block.regions;
  const peak = Math.max(0, ...shown.map((g) => Math.abs(g.value ?? 0)));
  const texts = regionTexts(block, ctx);
  const rows = shown.map((g) => {
    const color = symbols ? (isNumber(g.value) ? "f1" : undefined) : regionColor(g, colors);
    const share = peak === 0 || !isNumber(g.value) ? 0 : (Math.abs(g.value) / peak) * 100;
    return rankedRow(
      {
        attrs: ` data-hm-r="${esc(g.id)}"`,
        rank: dense ? poolRank.get(g.rank) : g.rank,
        name: names.get(g.id) ?? g.id,
        value: texts(g).short,
        missing: !isNumber(g.value),
        ...(color
          ? { bar: { color: symbols ? `hm-b-${color}` : `hm-bg-${color}`, width: share } }
          : {}),
      },
      lang,
    );
  });
  const list = `<ol class="hm-map-list" aria-label="${esc(metricOf(ctx, block.metric).label)}, ranked">${rows.join("")}</ol>`;
  const noun = NOUNS[block.geo].many.replace(/^US /, "");
  const counted = based
    ? `${noun} with ${DENSE_LIST_MIN_POPULATION.toLocaleString("en-US")}+ people`
    : noun;
  if (!dense) return list;
  if (pool.length === 0) return `<p class="hm-map-note">No ${counted} have a value</p>`;
  return `${list}<p class="hm-map-note">Highest ${shown.length} of ${pool.length.toLocaleString("en-US")} ${counted}</p>`;
}

/**
 * A category map's list: the regions under a heading per colour, in the key's order, each group
 * by name; regions without a category last, under No data.
 */
function categoryList(block: MapData, ctx: RenderContext, names: Map<string, string>): string {
  const lang = langAttr(ctx.data.locale);
  const categories = block.categories ?? [];
  const name = (id: string) => names.get(id) ?? id;
  const groups = [...categories.map((c, i) => ({ c, i })), { c: undefined, i: undefined }].map(
    ({ c, i }) => ({
      c,
      members: block.regions
        .filter((g) => g.category === i)
        .sort((a, b) => name(a.id).localeCompare(name(b.id), ctx.data.locale)),
    }),
  );
  const rows = groups.flatMap(({ c, members }) => {
    if (members.length === 0) return [];
    const swatch =
      c === undefined
        ? `<i class="hm-ml-nd"></i>`
        : `<i style="background:var(${cssVar(categoryColor(c.slot))})"></i>`;
    return [
      `<li class="hm-ml-g"><span class="hm-ml-gn"${lang}>${swatch}${esc(c?.label ?? "No data")}</span><span class="hm-ml-v">${members.length.toLocaleString("en-US")}</span></li>`,
      ...members.map(
        (g) =>
          `<li data-hm-r="${esc(g.id)}"><span class="hm-ml-n hm-ml-in" title="${esc(name(g.id))}"${lang}>${esc(name(g.id))}</span></li>`,
      ),
    ];
  });
  return `<ol class="hm-map-list hm-map-cats" aria-label="${esc(mapValueLabel(block, ctx))}, by value">${rows.join("")}</ol>`;
}

/** One sentence for screen readers: what the map shows and its top and bottom regions. */
export function describeMap(
  block: MapData,
  ctx: RenderContext,
  names: Map<string, string>,
): string {
  const kind = NOUNS[block.geo].many;
  if (block.categories) {
    const label = lowerFirst(mapValueLabel(block, ctx));
    if (block.categories.length === 0) return `Map of ${kind}: no ${label}.`;
    const parts = block.categories.map((c) => `${c.label} (${c.regions})`);
    return `Map of ${kind} by ${label}: ${parts.join(", ")}.`;
  }
  const metric = metricOf(ctx, block.metric);
  const ranked = block.regions.filter((g) => isNumber(g.value));
  if (ranked.length === 0) return `Map of ${kind}: no ${lowerFirst(metric.label)} in this period.`;
  const first = ranked[0] as MapRegion;
  const last = ranked.at(-1) as MapRegion;
  const value = (g: MapRegion) => formatValue(g.value, metric, ctx.data.locale, "full");
  return `Map of ${metric.label.toLowerCase() === metric.label ? metric.label : lowerFirst(metric.label)} for ${ranked.length} ${kind}, from ${names.get(first.id) ?? first.id} (${value(first)}) to ${names.get(last.id) ?? last.id} (${value(last)}).`;
}

function mapTable(
  block: MapData,
  ctx: RenderContext,
  caption: string,
  names: Map<string, string>,
  noData: string[],
): string {
  const lang = langAttr(ctx.data.locale);
  if (block.categories) {
    const head = `<tr><th scope="col">${NOUNS[block.geo].column}</th><th scope="col">${esc(mapValueLabel(block, ctx))}</th></tr>`;
    const texts = regionTexts(block, ctx);
    const rows = [
      ...block.regions.map((g) => [g.id, texts(g).value] as const),
      ...noData.map((id) => [id, "No data"] as const),
    ]
      .map(
        ([id, text]) =>
          `<tr><th scope="row">${esc(names.get(id) ?? id)}</th><td${lang}>${esc(text)}</td></tr>`,
      )
      .join("");
    return `<div class="hm-sr"><table><caption>${esc(caption)}</caption><thead>${head}</thead><tbody>${rows}</tbody></table></div>`;
  }
  const metric = metricOf(ctx, block.metric);
  const shares = block.additive && block.regions.some((g) => g.share !== undefined);
  const head = `<tr><th scope="col">${NOUNS[block.geo].column}</th><th scope="col">${esc(metric.label)}</th><th scope="col">Rank</th>${shares ? '<th scope="col">Share of total</th>' : ""}</tr>`;
  const texts = regionTexts(block, ctx);
  const rows = block.regions
    .map((g) => {
      const t = texts(g);
      return `<tr><th scope="row">${esc(names.get(g.id) ?? g.id)}</th><td${lang}>${esc(t.value)}</td><td>${esc(t.rank)}</td>${shares ? `<td${lang}>${esc(t.share)}</td>` : ""}</tr>`;
    })
    .concat(
      noData.map(
        (id) =>
          `<tr><th scope="row">${esc(names.get(id) ?? id)}</th><td>No data</td><td></td>${shares ? "<td></td>" : ""}</tr>`,
      ),
    )
    .join("");
  const total = block.additive
    ? `<tfoot><tr><th scope="row">Total</th><td${lang}>${esc(formatValue(block.total, metric, ctx.data.locale, "full"))}</td><td></td>${shares ? "<td></td>" : ""}</tr></tfoot>`
    : "";
  return `<div class="hm-sr"><table><caption>${esc(caption)}</caption><thead>${head}</thead><tbody>${rows}</tbody>${total}</table></div>`;
}

function runtimeData(
  block: MapData,
  ctx: RenderContext,
  names: Map<string, string>,
  noData: string[],
) {
  const regions: Record<string, { n: string; v?: string; k?: string; s?: string }> = {};
  for (const [id, n] of names) regions[id] = { n };
  const texts = regionTexts(block, ctx);
  for (const g of block.regions) {
    const t = texts(g);
    regions[g.id] = {
      n: names.get(g.id) ?? g.id,
      v: t.value,
      ...(t.rank ? { k: t.rank } : {}),
      ...(t.share ? { s: `${t.share} of total` } : {}),
    };
  }
  const keys = block.pick?.keys;
  return {
    label: mapValueLabel(block, ctx),
    regions,
    none: "No data",
    order: [...block.regions.map((g) => g.id), ...noData],
    ...(keys
      ? {
          keys: Object.fromEntries(
            block.regions.flatMap((g, i) => (keys[i] ? [[g.id, keys[i]]] : [])),
          ),
        }
      : {}),
  };
}

/**
 * A map card's body: the legend, the map drawn once per distinct width the layouts give it, the
 * ranked bar list (beside the map where the card is wide enough, under it otherwise), the note on
 * rows that are not on the map, and a screen-reader description and table.
 */
export function mapBody(
  block: MapData,
  ctx: RenderContext,
  caption: string,
  widths: number[],
  geography: Geography | undefined,
  frame?: LegendFrame,
): string {
  if (geography === undefined) {
    return `<p class="hm-map-note">The ${esc(block.geo)} boundaries are not loaded on this page.</p>`;
  }
  const names = new Map(geography.regions.map((g) => [g.id, g.name]));
  const dense = geography.regions.length > DENSE_REGIONS;
  const withRows = new Set(block.regions.map((g) => g.id));
  const reachable = (g: GeoRegion) =>
    dense ||
    g.leader !== undefined ||
    (g.inset !== undefined && insetRegion(geography, g.inset) === g);
  const noData = geography.regions.flatMap((g) =>
    withRows.has(g.id) || g.remote || !reachable(g) ? [] : [g.id],
  );
  const variants = new Map<
    number,
    { under: string; over: string; key: string; layouts: number[] }
  >();
  const side: number[] = [];
  const narrowest = new Map<number, number>();
  for (const width of widths) {
    const { mapWidth } = mapLayout(block, width);
    const s = mapScaleAt(geography, mapWidth);
    narrowest.set(s, Math.min(narrowest.get(s) ?? mapWidth, mapWidth));
  }
  widths.forEach((width, index) => {
    const layout = mapLayout(block, width);
    if (layout.side) side.push(index);
    const s = mapScaleAt(geography, layout.mapWidth);
    const found = variants.get(s);
    if (found) {
      found.layouts.push(index);
      return;
    }
    variants.set(s, {
      ...mapLayers(block, ctx, geography, narrowest.get(s) ?? layout.mapWidth, String(index)),
      key: block.shape === "symbols" ? symbolKey(block, ctx, geography, layout.mapWidth) : "",
      layouts: [index],
    });
  });
  const keys = [...variants.values()]
    .filter((v) => v.key !== "")
    .map((v) => `<div class="hm-v ${v.layouts.map((l) => `hm-l${l}`).join(" ")}">${v.key}</div>`)
    .join("");
  const symbols = block.shape === "symbols";
  const unsized = block.regions.filter((g) => isNumber(g.value) && g.value <= 0).length;
  const none =
    unsized === 0
      ? ""
      : `<span class="hm-map-none">No circle: zero or negative (${unsized})</span>`;
  const key =
    symbols && block.regions.length > 0
      ? `<div class="hm-map-legend" aria-hidden="true">${keys}${none}${(frame?.noData ?? lacksData(block, ctx, geography)) ? noDataKey(block, ctx) : ""}</div>`
      : "";
  const layer = (part: "under" | "over") =>
    [...variants.values()]
      .filter((v) => v[part] !== "")
      .map(
        (v) =>
          `<div class="hm-v hm-map-layers ${v.layouts.map((l) => `hm-l${l}`).join(" ")}">${v[part]}</div>`,
      )
      .join("");
  const cropped = geography.context !== undefined;
  const crop = cropped ? ";overflow:hidden" : "";
  const plot = `<div class="hm-map-frame${cropped ? " hm-map-crop" : ""}" style="max-width:${Math.ceil((geography.width * MAX_HEIGHT) / geography.height)}px${crop}">${layer("under")}${renderMapSvg(block, ctx, geography)}${layer("over")}</div>`;
  const tiles = block.shape === "tiles";
  const empty =
    block.regions.length === 0
      ? `<p class="hm-map-empty"${tiles ? ' style="position:static;margin-bottom:12px"' : ""}>${block.empty === "no_complete_day" ? "No complete day yet" : block.categories ? "No data" : `No ${esc(lowerFirst(metricOf(ctx, block.metric).label))} in this period`}</p>`
      : "";
  const list = block.pair === "bars" ? barList(block, ctx, names, geography) : "";
  const note = matchNote(block, ctx, geography, names);
  const sideClass = side.map((i) => ` hm-ms${i}`).join("");
  return [
    `<figure class="hm-chart hm-map" data-hm-map="${esc(block.id)}">`,
    `<script type="application/json">${scriptJson(runtimeData(block, ctx, names, noData))}</script>`,
    symbols ? "" : legend(block, ctx, geography, frame),
    `<div class="hm-map-body${block.pair === "bars" ? sideClass : ""}"><div class="hm-map-plot${symbols ? " hm-map-sized" : ""}">${key}${tiles ? empty + plot : plot + empty}</div>`,
    list || note
      ? `<div class="hm-map-side"><div class="hm-map-side-in">${list}${note}</div></div>`
      : "",
    "</div>",
    `<figcaption class="hm-sr" id="hm-${esc(block.id)}-d">${esc(describeMap(block, ctx, names))}</figcaption>`,
    mapTable(block, ctx, caption, names, noData),
    "</figure>",
  ].join("");
}
