import type { PaletteName } from "../spec/config.js";
import type { HeightPreset } from "../spec/layout.js";
import type { FontWeight } from "./measure.js";
import eastCoastTokens from "./themes/east-coast.json" with { type: "json" };
import paletteTokens from "./themes/palettes.json" with { type: "json" };
import westCoastTokens from "./themes/west-coast.json" with { type: "json" };

export const THEME_NAMES = ["west-coast", "east-coast"] as const;
export type ThemeName = (typeof THEME_NAMES)[number];

export const CHROME_COLORS = [
  "page",
  "card",
  "cardAlt",
  "border",
  "borderStrong",
  "grid",
  "baseline",
  "text",
  "textMuted",
  "textSubtle",
  "accent",
  "accentContrast",
  "good",
  "bad",
  "context",
  "focus",
] as const;
export type ChromeColor = (typeof CHROME_COLORS)[number];

type Slot = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

export type ColorKey =
  | ChromeColor
  | `c${Slot}`
  | `f${Slot}`
  | `cg${number}-${number}`
  | `fg${number}-${number}`
  | MapColor;

type ClassIndex = 1 | 2 | 3 | 4 | 5 | 6 | 7;

/**
 * A colour only maps paint with: land under regions without data, and the fill of class k (1 for
 * the lowest) of a classed map scale with n classes, sequential for 3 to 7 classes and diverging
 * around a midpoint for 4 to 7.
 */
export type MapColor =
  | "land"
  | `seq${3 | 4 | 5 | 6 | 7}-${ClassIndex}`
  | `div${4 | 5 | 6 | 7}-${ClassIndex}`;

/** Every map colour: land, then the class colours in the order the theme lists them. */
export const MAP_COLORS: MapColor[] = [
  "land",
  ...([3, 4, 5, 6, 7] as const).flatMap((n) =>
    Array.from({ length: n }, (_, k) => `seq${n}-${k + 1}` as MapColor),
  ),
  ...([4, 5, 6, 7] as const).flatMap((n) =>
    Array.from({ length: n }, (_, k) => `div${n}-${k + 1}` as MapColor),
  ),
];

export type Mode = "light" | "dark";

export interface Density {
  tableRow: number;
  cardPadding: number;
  gap: number;
  page: number;
  kpiPadding: number;
  barRow: number;
  chartHeight: number;
  kpiSize: number;
  kpiLineHeight: number;
}

export type Device = "desktop" | "phone";

export interface BlockHeight {
  chart: number;
  pie: number;
  kpiSize: number;
  kpiLineHeight: number;
  sparkline: number;
  tableRows: number;
  barRow: number;
  barRowMax: number;
}

export interface TypeStyle {
  size: number;
  lineHeight: number;
  weight: FontWeight;
  /** Set in the theme's display face instead of its text face. */
  display: boolean;
  /** Size and line height on phone layouts, when they differ. */
  phone?: { size: number; lineHeight: number };
}

/**
 * Type roles of the page chrome: captions, labels, body text, card titles and the page title, plus
 * whether KPI figures use the display face (their sizes come from the block height presets).
 */
export type TypeScale = Record<"caption" | "label" | "body" | "title" | "page", TypeStyle> & {
  kpi: { display: boolean };
};

/** A rule across the top of each block in place of the card's surface, border and radius. */
export interface RuleFrame {
  width: number;
  color: ChromeColor;
  paddingTop: number;
  /** Space between rows of blocks, in px; columns are density.gap apart. */
  rowGap: Record<Device, number>;
  /** KPI cells: padding beside the divider between cells on desktop, and the grid gaps on phone. */
  kpi: { dividerPadding: number; phoneColumnGap: number; phoneRowGap: number };
}

export interface Theme {
  id: ThemeName;
  name: string;
  version: string;
  palette: PaletteName;
  font: { family: string; fallback: string; display?: { family: string; fallback: string } };
  type: TypeScale;
  /** Blocks framed by a top rule; without it they sit on cards. */
  frame?: RuleFrame;
  color: Record<Mode, Record<ChromeColor | "land" | "scrim", string>>;
  categorical: Record<Mode, string[]>;
  categoricalFill?: Record<Mode, string[]>;
  groups?: GroupTheme;
  /** Classed map fills by number of classes, lowest class first. */
  mapClasses: Record<
    Mode,
    { sequential: Record<string, string[]>; diverging: Record<string, string[]> }
  >;
  /** The no-data crosshatch on land: tile size in px, line width and line opacity per mode. */
  noData: { spacing: number; strokeWidth: number; opacity: Record<Mode, number> };
  /** Leader lines to labels for regions too small to label in place, in px. */
  leader: { size: number; lineWidth: number; dot: number; gap: number };
  /** Region borders and inset frames, in px at any scale; symbol circles in px. */
  map: {
    regionStroke: number;
    denseRegionStroke: Record<Device, number> & { noData: number };
    parentStroke: Record<Device, number>;
    insetStroke: number;
    /** Countries around a focused map's region: no data, no borders between them. */
    contextLand: Record<Mode, string>;
    countryDot: { radius: number };
    symbol: {
      stroke: number;
      fillOpacity: number;
      maxRadius: { desktop: number; mobile: number };
      minRadius: number;
      dot: number;
      halo: number;
    };
  };
  density: Density;
  height: Record<HeightPreset, Record<Device, BlockHeight>>;
  radius: { card: number; control: number; tooltip: number; bar: number };
  /** The partial-bucket treatment (RFC 0001 section 6.6, option B): hatch, hollow point, partial bars. */
  partial: {
    spacing: number;
    regionOpacity: Record<Mode, number>;
    areaHatchOpacity: number;
    barTint: number;
    barHatchOpacity: number;
    barHatchMin: number;
    pointRadius: number;
    pointRing: number;
  };
  /** Targets (RFC 0001 section 7): the target line, the tick across a bar, the pace marker, the KPI meter. */
  target: {
    line: { color: ChromeColor; width: number; dash: string };
    tick: {
      color: ChromeColor;
      width: number;
      overhang: number;
      halo: ChromeColor;
      haloWidth: number;
    };
    pace: { size: number; ring: number };
    meterHeight: number;
  };
}

export interface GroupTheme {
  dash: string | null;
  families: {
    name: string;
    slots: number[];
    stroke: Record<Mode, string[]>;
    fill: Record<Mode, string[]>;
  }[];
}

interface GroupTokens {
  secondary: { dash: string | null };
  families: {
    name: string;
    slots: number[];
    light: { stroke: string[]; fill: string[] };
    dark: { stroke: string[]; fill: string[] };
  }[];
}

function groupTheme(tokens: GroupTokens | undefined): GroupTheme | undefined {
  if (tokens === undefined) return undefined;
  return {
    dash: tokens.secondary.dash,
    families: tokens.families.map((f) => ({
      name: f.name,
      slots: f.slots,
      stroke: { light: f.light.stroke, dark: f.dark.stroke },
      fill: { light: f.light.fill, dark: f.dark.fill },
    })),
  };
}

interface TypeTokens {
  size: number;
  lineHeight: number;
  weight: number;
  font?: string;
  phone?: { size: number; lineHeight: number };
}

interface FrameTokens {
  style: string;
  width: number;
  color: string;
  paddingTop: number;
  gap: { desktop: number; phone: number };
  columnGap: number;
  kpi: {
    desktop: { dividerPadding: number };
    phone: { columnGap: number; rowGap: number };
  };
}

type ThemeTokens = Omit<typeof westCoastTokens, "changelog" | "finalized" | "checks"> & {
  font: { display?: { family: string; fallback: string } };
  type: Record<
    "page" | "title" | "kpi",
    { font?: string; phone?: NonNullable<TypeTokens["phone"]> }
  >;
  card: { frame?: FrameTokens };
};

function fontWeight(weight: number): FontWeight {
  if (weight === 400 || weight === 500 || weight === 600) return weight;
  throw new Error(`type tokens use font weight ${weight}, but only 400, 500 and 600 are bundled`);
}

function typeStyle({ size, lineHeight, weight, font, phone }: TypeTokens): TypeStyle {
  return {
    size,
    lineHeight,
    weight: fontWeight(weight),
    display: font === "display",
    ...(phone ? { phone } : {}),
  };
}

function ruleFrame(frame: FrameTokens | undefined): { frame?: RuleFrame } {
  if (frame?.style !== "rule") return {};
  return {
    frame: {
      width: frame.width,
      color: frame.color as ChromeColor,
      paddingTop: frame.paddingTop,
      rowGap: frame.gap,
      kpi: {
        dividerPadding: frame.kpi.desktop.dividerPadding,
        phoneColumnGap: frame.kpi.phone.columnGap,
        phoneRowGap: frame.kpi.phone.rowGap,
      },
    },
  };
}

function tokenTheme(id: ThemeName, tokens: ThemeTokens): Theme {
  return {
    id,
    name: tokens.name,
    version: tokens.version,
    palette: "bluebell",
    font: {
      family: tokens.font.sans.family,
      fallback: tokens.font.sans.fallback,
      ...(tokens.font.display
        ? {
            display: { family: tokens.font.display.family, fallback: tokens.font.display.fallback },
          }
        : {}),
    },
    ...ruleFrame(tokens.card.frame),
    type: {
      caption: typeStyle(tokens.type.caption),
      label: typeStyle(tokens.type.label),
      body: typeStyle(tokens.type.body),
      title: typeStyle(tokens.type.title),
      page: typeStyle(tokens.type.page),
      kpi: { display: tokens.type.kpi.font === "display" },
    },
    color: tokens.color,
    categorical: {
      light: tokens.data.light.categorical,
      dark: tokens.data.dark.categorical,
    },
    categoricalFill: {
      light: tokens.data.light.categoricalFill,
      dark: tokens.data.dark.categoricalFill,
    },
    ...optionalGroups(groupTheme(tokens.data.groups)),
    mapClasses: {
      light: {
        sequential: tokens.data.light.sequentialClasses,
        diverging: tokens.data.light.divergingClasses,
      },
      dark: {
        sequential: tokens.data.dark.sequentialClasses,
        diverging: tokens.data.dark.divergingClasses,
      },
    },
    noData: {
      spacing: tokens.map.noData.light.spacing,
      strokeWidth: tokens.map.noData.light.strokeWidth,
      opacity: {
        light: tokens.map.noData.light.opacity,
        dark: tokens.map.noData.dark.opacity,
      },
    },
    leader: {
      size: tokens.map.leader.size,
      lineWidth: tokens.map.leader.lineWidth,
      dot: tokens.map.leader.dot,
      gap: tokens.map.leader.gap,
    },
    map: {
      regionStroke: tokens.map.regionStroke.width,
      denseRegionStroke: {
        desktop: tokens.map.regionStroke.dense.width.desktop,
        phone: tokens.map.regionStroke.dense.width.mobile,
        noData: tokens.map.regionStroke.dense.noData,
      },
      parentStroke: {
        desktop: tokens.map.parentStroke.width.desktop,
        phone: tokens.map.parentStroke.width.mobile,
      },
      insetStroke: tokens.map.inset.width,
      contextLand: tokens.map.contextLand,
      countryDot: tokens.map.countryDot,
      symbol: {
        stroke: tokens.map.symbols.stroke.width,
        fillOpacity: tokens.map.symbols.fillOpacity,
        maxRadius: tokens.map.symbols.maxRadius,
        minRadius: tokens.map.symbols.minRadius,
        dot: tokens.map.symbols.dot,
        halo: tokens.map.symbols.halo.width,
      },
    },
    density: {
      ...tokens.density.compact,
      gap: tokens.card.frame?.columnGap ?? tokens.density.compact.gap,
    },
    height: {
      compact: tokens.blockHeight.compact,
      default: tokens.blockHeight.default,
      tall: tokens.blockHeight.tall,
    },
    radius: tokens.radius,
    partial: {
      spacing: tokens.chart.partial.region.pattern.spacing,
      regionOpacity: tokens.chart.partial.region.opacity,
      areaHatchOpacity: tokens.chart.partial.area.patternOpacity.light,
      barTint: tokens.chart.partial.bar.tint.opacity,
      barHatchOpacity: tokens.chart.partial.bar.patternOpacity.light,
      barHatchMin: 6,
      pointRadius: tokens.chart.partial.point.radius,
      pointRing: tokens.chart.partial.point.ring,
    },
    target: {
      line: {
        color: tokens.chart.target.line.color as ChromeColor,
        width: tokens.chart.target.line.width,
        dash: tokens.chart.target.line.dash,
      },
      tick: {
        color: tokens.chart.target.tick.color as ChromeColor,
        width: tokens.chart.target.tick.width,
        overhang: tokens.chart.target.tick.overhang,
        halo: tokens.chart.target.tick.halo as ChromeColor,
        haloWidth: tokens.chart.target.tick.haloWidth,
      },
      pace: {
        size: tokens.chart.target.pace.size,
        ring: tokens.chart.target.pace.ring,
      },
      meterHeight: tokens.chart.target.meter.height,
    },
  };
}

const THEMES: Record<ThemeName, Theme> = {
  "west-coast": tokenTheme("west-coast", westCoastTokens),
  "east-coast": tokenTheme("east-coast", eastCoastTokens),
};

export const DEFAULT_THEME: Theme = THEMES["west-coast"];

/**
 * A theme with one of the curated palettes: its series strokes and fills, group families,
 * sequential map classes and the accent. Type, radius, density and every other colour stay the theme's.
 */
export function themeFor(name: ThemeName, palette: PaletteName = "bluebell"): Theme {
  const base = THEMES[name];
  if (palette === "bluebell") return base;
  const p = paletteTokens.palettes[palette];
  const color = (mode: Mode) => ({
    ...base.color[mode],
    accent: p.color[mode].accent,
    accentContrast: p.color[mode].accentContrast,
  });
  const classes = (mode: Mode) => ({
    ...base.mapClasses[mode],
    sequential: p.data[mode].sequentialClasses,
  });
  return {
    ...base,
    palette,
    color: { light: color("light"), dark: color("dark") },
    categorical: { light: p.data.light.categorical, dark: p.data.dark.categorical },
    categoricalFill: { light: p.data.light.categoricalFill, dark: p.data.dark.categoricalFill },
    ...optionalGroups(groupTheme(p.data.groups)),
    mapClasses: { light: classes("light"), dark: classes("dark") },
  };
}

/** Font size and line height of a type role, as CSS declarations. */
export function sizeCss(style: TypeStyle): string {
  return `font-size:${style.size}px;line-height:${style.lineHeight}px`;
}

/** Font size, line height and weight of a type role, as CSS declarations. */
export function typeCss(style: TypeStyle): string {
  return `${sizeCss(style)};font-weight:${style.weight}${style.display ? ";font-family:var(--hm-font-display)" : ""}`;
}

function optionalGroups(groups: GroupTheme | undefined): { groups?: GroupTheme } {
  return groups === undefined ? {} : { groups };
}

export function colorValue(theme: Theme, mode: Mode, key: ColorKey): string {
  const group = /^([cf])g(\d+)-(\d+)$/.exec(key);
  if (group) {
    const family = theme.groups?.families[Number(group[2]) - 1];
    const steps = family?.[group[1] === "f" ? "fill" : "stroke"][mode] ?? [];
    return steps[Number(group[3]) - 1] ?? theme.color[mode].context;
  }
  const map = /^(seq|div)(\d)-(\d)$/.exec(key);
  if (map) {
    const classes = theme.mapClasses[mode][map[1] === "seq" ? "sequential" : "diverging"];
    return classes[map[2] as string]?.[Number(map[3]) - 1] as string;
  }
  if (/^[cf]\d$/.test(key)) {
    const palette = (
      key[0] === "f" ? (theme.categoricalFill ?? theme.categorical) : theme.categorical
    )[mode];
    return palette[(Number(key.slice(1)) - 1) % palette.length] as string;
  }
  return theme.color[mode][key as ChromeColor | "land"];
}

export function seriesColor(i: number): ColorKey {
  return `c${(i % 8) + 1}` as ColorKey;
}

export function seriesFill(i: number): ColorKey {
  return `f${(i % 8) + 1}` as ColorKey;
}

export interface SeriesPaint {
  stroke: ColorKey;
  fill: ColorKey;
  secondary: boolean;
}

export function seriesPaints(
  theme: Theme,
  series: readonly {
    key?: string;
    label?: string;
    splitValue?: unknown;
    group?: { index: number; step: number };
    colorRank?: number;
  }[],
  declaredGroups = 0,
): SeriesPaint[] {
  const families = theme.groups?.families ?? [];
  const held = Math.min(
    families.length,
    Math.max(declaredGroups, ...series.map((s) => (s.group === undefined ? 0 : s.group.index + 1))),
  );
  if (held === 0) {
    return series.map((_, k) => ({
      stroke: seriesColor(k),
      fill: seriesFill(k),
      secondary: false,
    }));
  }
  const taken = new Set(families.slice(0, held).flatMap((f) => f.slots));
  const free = SLOTS.filter((slot) => !taken.has(slot));
  const slots = free.length > 0 ? free : [...SLOTS];
  const ungrouped = series
    .map((s, k) => ({ s, k }))
    .filter(({ s }) => s.group === undefined || s.group.index >= held);
  const slotOf = new Map(
    ungrouped.map(({ s, k }, i) => [k, slots[(s.colorRank ?? i) % slots.length] as Slot]),
  );
  return series.map((s, k) => {
    const family = s.group === undefined ? undefined : families[s.group.index];
    if (family === undefined || s.group === undefined || s.group.index >= held) {
      const slot = slotOf.get(k) as Slot;
      return { stroke: `c${slot}`, fill: `f${slot}`, secondary: false };
    }
    const id = `g${s.group.index + 1}-${Math.min(s.group.step, family.stroke.light.length - 1) + 1}`;
    return {
      stroke: `c${id}` as ColorKey,
      fill: `f${id}` as ColorKey,
      secondary: s.group.step > 0,
    };
  });
}

export function groupColorKeys(theme: Theme): ColorKey[] {
  return (theme.groups?.families ?? []).flatMap((family, f) =>
    family.stroke.light.flatMap((_, s) => [
      `cg${f + 1}-${s + 1}` as ColorKey,
      `fg${f + 1}-${s + 1}` as ColorKey,
    ]),
  );
}

export function cssVar(key: ColorKey): string {
  return `--hm-${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
}

const SLOTS = [1, 2, 3, 4, 5, 6, 7, 8] as const;

export const COLOR_KEYS: ColorKey[] = [
  ...CHROME_COLORS,
  ...SLOTS.map((i) => `c${i}` as const),
  ...SLOTS.map((i) => `f${i}` as const),
];

// Rasterisers such as resvg do not read CSS custom properties, so a standalone SVG bakes hex
// literals.
export interface Paint {
  attrs(fill?: ColorKey | "none", stroke?: ColorKey, className?: string): string;
  mode?: Mode;
}

export const cssPaint: Paint = {
  attrs(fill, stroke, className) {
    const classes = [
      ...(className ? [className] : []),
      ...(fill && fill !== "none" ? [`hm-f-${fill}`] : []),
      ...(stroke ? [`hm-s-${stroke}`] : []),
    ];
    return `${fill === "none" ? ' fill="none"' : ""}${classes.length > 0 ? ` class="${classes.join(" ")}"` : ""}`;
  },
};

export function hexPaint(theme: Theme, mode: Mode): Paint {
  return {
    mode,
    attrs(fill, stroke, className) {
      return [
        className ? ` class="${className}"` : "",
        fill ? ` fill="${fill === "none" ? "none" : colorValue(theme, mode, fill)}"` : "",
        stroke ? ` stroke="${colorValue(theme, mode, stroke)}"` : "",
      ].join("");
    },
  };
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

export function onMapColor(theme: Theme, mode: Mode, key: MapColor): string {
  const fill = colorValue(theme, mode, key);
  const [a, b] = [theme.color.light.accentContrast, theme.color.dark.accentContrast];
  return contrastRatio(fill, a) >= contrastRatio(fill, b) ? a : b;
}
