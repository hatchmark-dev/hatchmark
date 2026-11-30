import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";
import { cssPaint, DEFAULT_THEME, renderBlocks } from "../../src/render/index.js";

const number = (text: string) => Number(text.replace(/[%,$\s]/g, "").replace("\u2212", "-"));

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
