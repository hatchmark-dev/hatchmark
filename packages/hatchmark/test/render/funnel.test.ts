import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";
import type { FunnelData } from "../../src/compiler/dashboard-data.js";
import { funnelNotes, funnelWorstStep, renderFunnel } from "../../src/render/funnel.js";
import { cssPaint, DEFAULT_THEME, type RenderContext } from "../../src/render/index.js";

function variant(name: string): { block: FunnelData; ctx: RenderContext } {
  const found = GALLERY.find((v) => v.variant === name);
  if (found === undefined) throw new Error(`no variant ${name}`);
  return {
    block: found.data.blocks[0] as FunnelData,
    ctx: { data: found.data, theme: DEFAULT_THEME, paint: cssPaint, geographies: {} },
  };
}

const text = (html: string) => html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");

describe("funnel rendering", () => {
  it("writes each step's share of the one before and calls out the largest drop", () => {
    const { block, ctx } = variant("funnel-checkout");
    expect(funnelWorstStep(block)).toBe(2);
    expect(funnelNotes(block, ctx)).toEqual([
      { step: "", worst: false, overall: "" },
      { step: "53.7% of sessions", worst: false, overall: "" },
      { step: "23.6% of product viewers \u00B7 76.4% drop off here", worst: true, overall: "" },
      { step: "40.7% of carts", worst: false, overall: "" },
      { step: "56.3% of checkouts", worst: false, overall: "2.90% of sessions overall" },
    ]);
    const html = renderFunnel(block, ctx);
    expect(html.match(/hm-fn-worst/g)).toHaveLength(1);
    expect(text(html)).toContain("|Orders|71.4K|");
    expect(html).toContain('style="width:100%"');
  });

  it("has nothing to compare with two steps, and no overall share that repeats the step's", () => {
    const { block, ctx } = variant("funnel-two-steps");
    expect(funnelWorstStep(block)).toBeUndefined();
    expect(funnelNotes(block, ctx)[1]).toEqual({
      step: "40.5% of trials",
      worst: false,
      overall: "",
    });
  });

  it("shows a share above 100% and scales bars to the largest step", () => {
    const { block, ctx } = variant("funnel-rise");
    expect(funnelNotes(block, ctx)[2]?.step).toBe("137.5% of carts");
    expect(renderFunnel(block, ctx)).toContain('style="width:100%"');
  });

  it("leaves out the shares next to a step without a value", () => {
    const { block, ctx } = variant("funnel-missing");
    const notes = funnelNotes(block, ctx);
    expect(notes[3]).toEqual({ step: "", worst: false, overall: "" });
    expect(notes[4]).toEqual({ step: "", worst: false, overall: "2.90% of sessions overall" });
    expect(text(renderFunnel(block, ctx))).toContain("|Checkouts|\u2014|");
  });

  it("says why there is nothing to draw", () => {
    const empty = variant("funnel-empty");
    expect(text(renderFunnel(empty.block, empty.ctx))).toContain("|No sessions in this period|");
    const zero = {
      ...empty.block,
      empty: undefined,
      steps: empty.block.steps.map((s) => ({ ...s, value: 0 })),
    } as FunnelData;
    expect(text(renderFunnel(zero, empty.ctx))).toContain("|No sessions in this period|");
    const withheld = variant("funnel-withheld");
    expect(text(renderFunnel(withheld.block, withheld.ctx))).toContain(
      "|Pick a preset to see Users|",
    );
  });
});
