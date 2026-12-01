import type { LayoutTier } from "../spec/layout.js";
import type { Geographies } from "./chart.js";
import { withRanges } from "./format.js";
import { blockFeatures, gridItems, PHONE_WIDTH, pageStyles } from "./page.js";
import { type BlockPayload, payloadDashboard } from "./payload.js";
import { cssPaint, themeFor } from "./theme.js";

/** The narrowest width a block is drawn at: any narrower leaves a chart less room than its axes take. */
export const MIN_BLOCK_WIDTH = 120;

/**
 * The widths a block is drawn at before its element knows its own. Each tier holds from its width up
 * to the next one's, so the widest drawing that fits shows; the phone width is a tier edge, so a
 * drawing and the phone styles always agree.
 */
export const BLOCK_TIERS: readonly LayoutTier[] = [
  1232,
  976,
  720,
  PHONE_WIDTH,
  552,
  358,
  328,
  280,
].map((content, i, all) => ({
  min: i === all.length - 1 ? 0 : content,
  content,
  page: 0,
  grid: false,
  mobile: content < PHONE_WIDTH,
}));

/** A width in CSS pixels, or "tiers" for every block tier at once, as server rendering needs. */
export type BlockWidth = number | "tiers";

export interface BlockOptions {
  width: BlockWidth;
  /** Boundaries for a map block's geography. */
  geographies?: Geographies;
}

function blockTiers(width: BlockWidth): readonly LayoutTier[] {
  if (width === "tiers") return BLOCK_TIERS;
  if (!Number.isFinite(width))
    throw new RangeError(`a block width must be a finite number, not ${width}`);
  const content = Math.max(MIN_BLOCK_WIDTH, Math.floor(width));
  return [{ min: 0, content, page: 0, grid: false, mobile: content < PHONE_WIDTH }];
}

/**
 * Draws one block from its payload with the page's renderer, as a lone block of a page draws it,
 * with the server's range texts. Its styles come from blockStyles with the same width.
 */
export function renderBlock(payload: BlockPayload, { width, geographies }: BlockOptions): string {
  const data = payloadDashboard(payload);
  const items = withRanges(payload.texts.ranges, () =>
    gridItems(data.blocks, {
      data,
      theme: themeFor(payload.look.palette),
      paint: cssPaint,
      layouts: blockTiers(width),
      alone: true,
      ...(geographies ? { geographies } : {}),
    }),
  );
  return `<div class="hm-root">${items.map((item) => item.html).join("")}</div>`;
}

/** The styles of a block drawn by renderBlock at a width, for a shadow root whose host carries the theme. */
export function blockStyles(payload: BlockPayload, width: BlockWidth): string {
  const data = payloadDashboard(payload);
  return pageStyles(
    { runtime: "", fonts: {} },
    themeFor(payload.look.palette),
    { ...blockFeatures(data), picks: payload.block.pick !== undefined },
    { root: "host", tiers: blockTiers(width) },
  );
}
