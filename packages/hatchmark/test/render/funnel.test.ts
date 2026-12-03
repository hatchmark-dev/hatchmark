import type { FunnelData } from "@hatchmark/render/compiler/dashboard-data.js";
import {
  funnelHeading,
  funnelNotes,
  funnelOverall,
  funnelWorstStep,
  renderFunnel,
} from "@hatchmark/render/funnel.js";
import { cssPaint, DEFAULT_THEME, type RenderContext } from "@hatchmark/render/index.js";
import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";

function variant(name: string): { block: FunnelData; ctx: RenderContext } {
  const found = GALLERY.find((v) => v.variant === name);
  if (found === undefined) throw new Error(`no variant ${name}`);
  return {
    block: found.data.blocks[0] as FunnelData,
    ctx: { data: found.data, theme: DEFAULT_THEME, paint: cssPaint, geographies: {} },
  };
}

const text = (html: string) => html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
const none = { text: "", worst: false };

describe("funnel rendering", () => {
  it("writes each step's share of the one before and calls out the largest drop", () => {
    const { block, ctx } = variant("funnel-checkout");
    expect(funnelWorstStep(block)).toBe(2);
    expect(funnelNotes(block, ctx)).toEqual([
      none,
      { text: "53.7% of Sessions", worst: false },
      { text: "23.6% of Product viewers \u00B7 76% drop off here", worst: true },
      { text: "40.7% of Carts", worst: false },
      { text: "56.3% of Checkouts", worst: false },
    ]);
    expect(funnelOverall(block, ctx)).toBe("2.90% of Sessions overall");
    const html = renderFunnel(block, ctx);
    expect(html.match(/hm-fn-worst/g)).toHaveLength(1);
    expect(text(html)).toContain("|Orders|71.4K|56.3% of Checkouts|2.90% of Sessions overall|");
    expect(html).toContain('style="width:100%"');
  });

  it("writes a real loss that rounds to zero as under 1%", () => {
    const { block, ctx } = variant("funnel-checkout");
    const steps = block.steps.slice(0, 3).map((s, i) => ({
      ...s,
      value: [1000, 999, 995][i] ?? null,
      ...(i === 0 ? {} : { fromPrevious: [1, 999 / 1000, 995 / 999][i] ?? null }),
    }));
    expect(funnelNotes({ ...block, steps, overall: 0.995 }, ctx)[2]).toEqual({
      text: "99.6% of Product viewers \u00B7 <1% drop off here",
      worst: true,
    });
  });

  it("has nothing to compare with two steps, and no overall share that repeats the step's", () => {
    const { block, ctx } = variant("funnel-two-steps");
    expect(funnelWorstStep(block)).toBeUndefined();
    expect(funnelNotes(block, ctx)[1]).toEqual({ text: "40.5% of Trials", worst: false });
    expect(funnelOverall(block, ctx)).toBe("");
  });

  it("shows a share above 100% and scales bars to the largest step", () => {
    const rise = variant("funnel-rise");
    expect(funnelNotes(rise.block, rise.ctx)[2]?.text).toBe("137.5% of Carts");
    const above = variant("funnel-above-first");
    const html = renderFunnel(above.block, above.ctx);
    expect(html.match(/style="width:([\d.]+)%"/g)).toEqual([
      'style="width:35.3%"',
      'style="width:100%"',
      'style="width:26.5%"',
    ]);
  });

  it("leaves out the shares next to a step without a value", () => {
    const { block, ctx } = variant("funnel-missing");
    const notes = funnelNotes(block, ctx);
    expect(notes[3]).toEqual(none);
    expect(notes[4]).toEqual(none);
    expect(funnelOverall(block, ctx)).toBe("2.90% of Sessions overall");
    expect(text(renderFunnel(block, ctx))).toContain("|Checkouts|\u2014|");
  });

  it("says why there is nothing to draw", () => {
    const empty = variant("funnel-empty");
    expect(text(renderFunnel(empty.block, empty.ctx))).toContain("|No Sessions in this period|");
    const { empty: _, ...rest } = empty.block;
    const zero: FunnelData = { ...rest, steps: rest.steps.map((s) => ({ ...s, value: 0 })) };
    expect(text(renderFunnel(zero, empty.ctx))).toContain("|No Sessions in this period|");
    const late: FunnelData = { ...empty.block, lagging: "orders" };
    expect(text(renderFunnel(late, empty.ctx))).toContain("|No Orders data for this period yet|");
    const withheld = variant("funnel-withheld");
    expect(text(renderFunnel(withheld.block, withheld.ctx))).toContain(
      "|Pick a preset to see Users|",
    );
  });

  it("never reads a withheld step as zero", () => {
    const { block, ctx } = variant("funnel-checkout");
    const partly: FunnelData = {
      ...block,
      steps: block.steps.map((s, i) => (i < 2 ? { ...s, value: null } : s)),
      withheld: { metrics: ["sessions", "product_viewers"] },
    };
    const html = text(renderFunnel(partly, ctx));
    expect(html).not.toContain("in this period");
    expect(html).toContain("|Pick a preset to see Sessions, Product viewers|");
    expect(html).toContain("|Carts|312K|");
  });

  it("says when the last day is in progress", () => {
    const { block, ctx } = variant("funnel-checkout");
    const window = { start: "2026-10-01", end: "2026-11-01", endAt: "2026-10-31T14:30:00" };
    expect(funnelHeading({ ...block, window }, ctx).subtitle).toMatch(
      / \u00B7 in progress \(through /,
    );
  });
});
