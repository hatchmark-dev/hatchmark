import { type LayoutTier, NAV_SIDEBAR_MIN, NAV_TIER } from "../spec/layout.js";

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
): string {
  const layout = ladder[index] as LayoutTier;
  const upper = ladder[index - 1];
  const query = [
    ...(layout.min > 0 ? [`(min-width:${layout.min}px)`] : []),
    ...(upper ? [`(max-width:${upper.min - 0.02}px)`] : []),
  ].join(" and ");
  const tier = `${query ? `@container hm ${query}{${rules}}` : rules}${extra}`;
  if (layout === NAV_TIER) return `@media (min-width:${NAV_SIDEBAR_MIN}px){${tier}}`;
  if (upper !== NAV_TIER) return tier;
  return `${tier}@media (max-width:${NAV_SIDEBAR_MIN - 0.02}px){@container hm (min-width:${NAV_TIER.min}px){${rules}}}`;
}
