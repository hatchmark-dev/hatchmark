import { type LayoutTier, NAV_SIDEBAR_MIN, NAV_TIER } from "../spec/layout.js";

/** How container queries test a width edge: from it on, or below it. */
export interface Edges {
  from(width: number): string;
  below(width: number): string;
}

/** A page's edges, which end 0.02 px below the next width. */
export const PAGE_EDGES: Edges = {
  from: (width) => `(min-width:${width}px)`,
  below: (width) => `(max-width:${width - 0.02}px)`,
};

/** A lone block's edges: one query and its negation, so every fractional width is on exactly one side. */
export const BLOCK_EDGES: Edges = {
  from: (width) => `(not (width<${width}px))`,
  below: (width) => `(width<${width}px)`,
};

/**
 * Rules that hold while the hm container is within one tier of a ladder: from the tier's minimum
 * width up to the next tier's. A ladder of one tier holds at every width. Extra rules are written
 * after the tier's, outside its query.
 */
export function tierRule(
  ladder: readonly LayoutTier[],
  index: number,
  rules: string,
  extra = "",
  edges: Edges = PAGE_EDGES,
): string {
  const layout = ladder[index] as LayoutTier;
  const upper = ladder[index - 1];
  const query = [
    ...(layout.min > 0 ? [edges.from(layout.min)] : []),
    ...(upper ? [edges.below(upper.min)] : []),
  ].join(" and ");
  const tier = `${query ? `@container hm ${query}{${rules}}` : rules}${extra}`;
  if (layout === NAV_TIER) return `@media (min-width:${NAV_SIDEBAR_MIN}px){${tier}}`;
  if (upper !== NAV_TIER) return tier;
  return `${tier}@media (max-width:${NAV_SIDEBAR_MIN - 0.02}px){@container hm (min-width:${NAV_TIER.min}px){${rules}}}`;
}
