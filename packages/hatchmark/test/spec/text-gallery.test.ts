import type { LineData, TextData } from "@hatchmark/render/compiler/dashboard-data.js";
import { describe, expect, it } from "vitest";
import { TEXTS } from "../../gallery/text.js";
import { checkReferences } from "../../src/spec/index.js";
import { textFits } from "../../src/spec/text-fit.js";
import { projectFrom } from "./helpers.js";

const PERIOD = { asOf: "latest_data", range: "last_12_months", compare: "previous_period" };

function spec(block: TextData | LineData) {
  if (block.type !== "text") {
    return { type: "line", metrics: ["revenue"], grain: "month", span: block.span };
  }
  return {
    type: "text",
    markdown: block.markdown,
    style: block.style,
    span: block.span,
    ...(block.title === undefined ? {} : { title: block.title }),
  };
}

describe("the text gallery's warning variants", () => {
  for (const variant of TEXTS) {
    const codes = /^text-warning-/.test(variant.variant)
      ? [...variant.title.matchAll(/HM\d{4}/g)].map((m) => m[0]).sort()
      : [];
    it(`${variant.variant} raises ${codes.join(" and ") || "no layout warning"}`, () => {
      const blocks = (variant.data.blocks as (TextData | LineData)[])
        .filter((b) => b.type === "text" || b.type === "line")
        .map(spec);
      const project = projectFrom({
        dashboards: { sales: { title: "Sales", period: PERIOD, blocks } },
      });
      const found = [
        ...checkReferences(project).map((d) => d.code),
        ...(textFits(variant.data, new Set()).length > 0 ? ["HM5051"] : []),
      ].filter((c) => /^HM(3020|505\d)$/.test(c));
      expect([...new Set(found)].sort()).toEqual(codes);
    });
  }
});
