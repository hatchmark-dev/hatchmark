import { facetStyles } from "@hatchmark/render/facet.js";
import { LAYOUTS, NAV_LAYOUTS, NAV_TIER } from "@hatchmark/render/spec/layout.js";
import { expect, it } from "vitest";

it("switches facet grid columns at the tiers of the page the chart sits on", () => {
  const plain = facetStyles(LAYOUTS);
  const nav = facetStyles(NAV_LAYOUTS);
  const tier = NAV_LAYOUTS.indexOf(NAV_TIER);
  expect(tier).toBeGreaterThan(-1);
  expect(nav).toContain(`(min-width:${NAV_TIER.min}px)`);
  expect(plain).not.toContain(`(min-width:${NAV_TIER.min}px)`);
  expect(nav).toContain(`.hm-fg${tier}-1{`);
});
