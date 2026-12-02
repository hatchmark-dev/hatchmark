import { cohortScale, cssPaint, DEFAULT_THEME, renderBlocks } from "@hatchmark/render/index.js";
import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";

const number = (text: string) => Number(text.replace(/[%,$\s]/g, "").replace("\u2212", "-"));

describe("cohort classes", () => {
  it("breaks a spread of shares at round values, at most five classes", () => {
    expect(cohortScale([0.35, 0.47, 0.61, 0.83]).breaks).toEqual([0.4, 0.6, 0.8]);
    expect(cohortScale([0.43, 0.83]).breaks).toEqual([0.5, 0.6, 0.7, 0.8]);
    expect(cohortScale([0.93, 1.1]).classes).toBeLessThanOrEqual(5);
  });

  it("falls back to one class when the shares are too close for distinct breaks", () => {
    for (const shares of [[1, 1 + Number.EPSILON], [0.5, 0.5], [1e300, 1.0000000000001e300], []]) {
      const scale = cohortScale(shares);
      expect(scale.classes).toBe(1);
      expect(scale.breaks).toEqual([]);
    }
  });
});

describe("cohort cell text, tooltip and screen-reader parity", () => {
  for (const entry of GALLERY.filter((g) => g.component === "cohort")) {
    it(entry.variant, () => {
      const html = renderBlocks(entry.data.blocks, {
        data: entry.data,
        theme: DEFAULT_THEME,
        paint: cssPaint,
        geographies: {},
      });
      const cells = [
        ...html.matchAll(
          /<td class="([^"]*)"([^>]*)>([^<]*)<span class="hm-sr">, ([^<]*)<\/span><\/td>/g,
        ),
      ];
      if (entry.data.blocks.some((b) => b.type === "cohort" && b.cohorts.length > 0))
        expect(cells.length).toBeGreaterThan(0);
      for (const [, classes, attrs, text, spoken] of cells) {
        const attr = (name: string) =>
          new RegExp(`data-hm-${name}="([^"]*)"`)
            .exec(attrs as string)?.[1]
            ?.replaceAll("&amp;", "&");
        const tip = attr("v") as string;
        expect(spoken).toContain(tip);
        expect(spoken).toContain(attr("n"));
        expect((classes as string).includes("hm-co-p")).toBe(attr("p") !== undefined);
        if (attr("p")) expect(spoken).toContain(attr("p"));
        if (tip === "\u2014") {
          expect(text).toBe("\u2014");
          continue;
        }
        expect(Math.abs(number(tip) - number(text as string))).toBeLessThanOrEqual(0.5 + 1e-9);
      }
    });
  }
});
