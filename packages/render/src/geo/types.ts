import type { GeographyId } from "../render/spec-types.js";

/** One drawable region of a geography, pre-projected into the geography's viewBox. */
export interface GeoRegion {
  /** us-states: USPS code ("CA"); us-counties: 5-digit FIPS code ("06037"); world-countries: ISO 3166-1 alpha-3 ("USA"), or the Natural Earth ADM0_A3 code for regions without one (KOS, CYN, SOL); uk-regions: ITL1 code ("TLI"); other country geographies: ISO 3166-2 code ("CA-ON", "JP-13"). */
  id: string;
  /** English display name. */
  name: string;
  /** SVG path data in viewBox units, one subpath per ring; holes wind opposite to their outer ring. */
  d: string;
  /** A point inside the region's largest polygon, for a label or a leader-line anchor. */
  label: [number, number];
  /** Resident population, where the geography carries it (us-counties: the Census Bureau estimate for July 1, 2024). */
  population?: number;
  /** Projected area in viewBox units squared. */
  area: number;
  /** The inset frame the region is drawn in, when it is not drawn on the main map. */
  inset?: string;
  /** Where the label of a region too small to label in place sits, outside the map: it starts at x, or ends there when side is "left". */
  leader?: { x: number; y: number; side?: "left" };
  /** Drawn as a dot at its label point, too small to have a boundary at the geography's scale; its d is empty. */
  dot?: true;
  /** On a focus map, a dot too far from the focus to fit its frame: a region with no mark. */
  remote?: true;
}

/** A boxed inset frame of a composite projection. */
export interface GeoInset {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Where the name of the region drawn in the frame goes: inside its top-left corner, or under the frame. */
  caption?: "inside" | "below";
}

/** A set of regions drawn together in one viewBox. */
export interface Geography {
  id: GeographyId;
  version: string;
  source: string;
  projection: string;
  width: number;
  height: number;
  /** Sorted by id. */
  regions: GeoRegion[];
  insets: GeoInset[];
  /** Regions that rows can name but this geography does not draw, sorted by id. */
  notDrawn: { id: string; name: string }[];
  /** Land drawn around the regions for context, as SVG path data: no data, no interaction. */
  context?: string[];
  /** "inside": every region is large enough to carry its id as a label at its label point. */
  labels?: "inside";
  /** SVG path data, open lines in viewBox units: the borders between groups of regions, such as the state lines of us-counties. */
  outlines?: string;
  /** The smallest drawing scale, in pixels per viewBox unit, at which the leader labels stay clear of the regions. */
  leaderScale?: number;
}
