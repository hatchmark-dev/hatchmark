import type { LayoutTier } from "../spec/layout.js";
import type { Geographies } from "./chart.js";
import { withRanges } from "./format.js";
import { blockFeatures, gridItems, PHONE_WIDTH, pageStyles } from "./page.js";
import { type BlockPayload, payloadDashboard } from "./payload.js";
import { cssPaint, themeFor } from "./theme.js";
import { BLOCK_EDGES } from "./tiers.js";

/** The narrowest width a block is drawn at: any narrower leaves a chart less room than its axes take. */
export const MIN_BLOCK_WIDTH = 120;

/** The viewports a block is drawn for phones in, as a dashboard page below the phone width is. */
export const PHONE_VIEWPORT = BLOCK_EDGES.phone.slice("@media ".length);

const ladder = (widths: readonly number[], mobile: boolean): LayoutTier[] =>
  widths.map((content, i) => ({
    min: i === widths.length - 1 ? 0 : content,
    content,
    page: 0,
    grid: false,
    mobile,
    media: mobile ? PHONE_VIEWPORT : `(not ${PHONE_VIEWPORT})`,
  }));

/**
 * The widths a block is drawn at before its element knows its own, for wider viewports and for
 * phones. Each tier holds from its width up to the next one's for its viewport, so the widest
 * drawing that fits shows, in the phone layout only on a phone, as on a dashboard page.
 */
export const BLOCK_TIERS: readonly LayoutTier[] = [
  ...ladder([1232, 976, 720, PHONE_WIDTH, 552, 358, 328, 280], false),
  ...ladder([552, 358, 328, 280], true),
];

/** A width in CSS pixels, or "tiers" for every block tier at once, as server rendering needs. */
export type BlockWidth = number | "tiers";

export interface BlockOptions {
  width: BlockWidth;
  /** Whether the viewport is a phone's, as PHONE_VIEWPORT tests, for a width in pixels. */
  phone?: boolean;
  /** Boundaries for a map block's geography. */
  geographies?: Geographies;
}

function blockTiers(width: BlockWidth, phone?: boolean): readonly LayoutTier[] {
  if (width === "tiers") return BLOCK_TIERS;
  if (!Number.isFinite(width))
    throw new RangeError(`a block width must be a finite number, not ${width}`);
  const content = Math.max(MIN_BLOCK_WIDTH, Math.floor(width));
  return [{ min: 0, content, page: 0, grid: false, mobile: phone ?? false }];
}

/**
 * Draws one block from its payload with the page's renderer, as a lone block of a page draws it,
 * with the server's range texts. Its styles come from blockStyles with the same width.
 */
export function renderBlock(
  payload: BlockPayload,
  { width, phone, geographies }: BlockOptions,
): string {
  const data = payloadDashboard(payload);
  const items = withRanges(payload.texts.ranges, () =>
    gridItems(data.blocks, {
      data,
      theme: themeFor(payload.look.palette),
      paint: cssPaint,
      layouts: blockTiers(width, phone),
      alone: true,
      ...(geographies ? { geographies } : {}),
    }),
  );
  return `<div class="hm-root">${items.map((item) => item.html).join("")}</div>`;
}

/**
 * The styles of a block drawn by renderBlock at a width, for a shadow root whose host carries the
 * theme. The card fills its host's height, as a dashboard card fills its grid cell.
 */
export function blockStyles(payload: BlockPayload, width: BlockWidth, phone?: boolean): string {
  const data = payloadDashboard(payload);
  return `${pageStyles(
    { runtime: "", fonts: {} },
    themeFor(payload.look.palette),
    { ...blockFeatures(data), picks: payload.block.pick !== undefined },
    { root: "host", tiers: blockTiers(width, phone) },
  )}.hm-root{height:100%;display:flex;flex-direction:column}.hm-root>*{flex:1 1 auto}`;
}
