import { cssPaint, DEFAULT_THEME, renderBlocks } from "@hatchmark/render/index.js";
import { holdButtons } from "@hatchmark/render/restricted.js";
import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";

const html = (variant: string) => {
  const found = GALLERY.find((v) => v.variant === variant);
  if (found === undefined) throw new Error(`gallery variant ${variant} missing`);
  return renderBlocks(found.data.blocks, {
    data: found.data,
    theme: DEFAULT_THEME,
    paint: cssPaint,
  });
};
const tile = (markup: string, id: string) => {
  const at = markup.indexOf(`data-hm-restricted="${id}"`);
  expect(at).toBeGreaterThan(-1);
  const start = markup.lastIndexOf("<", at);
  const close = markup.startsWith("<section", start) ? "</section>" : "</div></div>";
  return markup.slice(start, markup.indexOf(close, at) + close.length);
};
const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

describe("restricted tiles", () => {
  it("draws a KPI's tile inside its strip with the metric's label", () => {
    const markup = html("restricted-kpi");
    const strip = /<section class="hm-strip[^"]*"[\s\S]*?<\/section>/.exec(markup)?.[0] ?? "";
    expect(strip).toContain('data-hm-restricted="gross_margin"');
    expect(text(tile(markup, "gross_margin"))).toBe(
      "Gross margin Restricted You don't have access to this metric",
    );
  });

  it("names the metrics a chart uses, and keeps its title", () => {
    expect(text(tile(html("restricted-chart"), "margin_by_month"))).toBe(
      "Gross margin by month This chart uses Gross margin You don't have access to this chart.",
    );
    expect(text(tile(html("restricted-ratio"), "margin_share"))).toContain(
      "This chart uses Gross margin, Cost of goods and Revenue You don't have access to this chart.",
    );
  });

  it("calls each block type by its kind", () => {
    expect(text(tile(html("restricted-table"), "cost_by_country"))).toContain("This table uses");
    expect(text(tile(html("restricted-list-map"), "margin_list"))).toContain("This list uses");
    expect(text(tile(html("restricted-list-map"), "margin_map"))).toContain("This map uses");
    const summary = tile(html("restricted-text"), "summary");
    expect(text(summary)).toContain("This text uses Gross margin");
  });

  it("holds the chart height of its preset on desktop and phone", () => {
    const min = (variant: string, id: string, name: string) =>
      Number(new RegExp(`--${name}:(\\d+)px`).exec(tile(html(variant), id))?.[1]);
    for (const [variant, id, preset] of [
      ["restricted-tall", "cost_trend", "tall"],
      ["restricted-chart", "margin_by_month", "default"],
    ] as const) {
      expect(min(variant, id, "hm-restricted-h")).toBe(DEFAULT_THEME.height[preset].desktop.chart);
      expect(min(variant, id, "hm-restricted-phone-h")).toBe(
        DEFAULT_THEME.height[preset].phone.chart,
      );
    }
  });
});

describe("pending tiles", () => {
  const pending = (variant: string) => {
    const found = GALLERY.find((v) => v.variant === variant);
    if (found === undefined) throw new Error(`gallery variant ${variant} missing`);
    const blocks = found.data.blocks.map((b) =>
      (b as { restricted?: boolean }).restricted ? { ...b, pending: true } : b,
    );
    return renderBlocks(blocks, { data: found.data, theme: DEFAULT_THEME, paint: cssPaint });
  };
  const at = (markup: string, id: string) => {
    const start = markup.lastIndexOf("<", markup.indexOf(`data-hm-pending="${id}"`));
    expect(start).toBeGreaterThan(-1);
    const close = markup.startsWith("<section", start) ? "</section>" : "</div></div>";
    return markup.slice(start, markup.indexOf(close, start) + close.length);
  };

  it("draws a busy placeholder with the block's title and no access notice", () => {
    const kpi = at(pending("restricted-kpi"), "gross_margin");
    expect(kpi).toContain('aria-busy="true"');
    expect(text(kpi)).toBe("Gross margin");
    const chart = at(pending("restricted-chart"), "margin_by_month");
    expect(chart).toContain('aria-busy="true"');
    expect(chart).toContain('aria-labelledby="hm-margin_by_month-p"');
    expect(text(chart)).toBe("Gross margin by month");
    expect(pending("restricted-chart")).not.toContain("hm-lock");
  });

  it("holds the chart height of its preset on desktop and phone", () => {
    for (const [variant, id, preset] of [
      ["restricted-tall", "cost_trend", "tall"],
      ["restricted-chart", "margin_by_month", "default"],
    ] as const) {
      const tile = at(pending(variant), id);
      const min = (name: string) => Number(new RegExp(`--${name}:(\\d+)px`).exec(tile)?.[1]);
      expect(min("hm-restricted-h")).toBe(DEFAULT_THEME.height[preset].desktop.chart);
      expect(min("hm-restricted-phone-h")).toBe(DEFAULT_THEME.height[preset].phone.chart);
    }
  });
});

describe("held controls", () => {
  it("marks every button by its real attributes, not by text inside attribute values", () => {
    const markup = [
      '<button type="button" role="radio" aria-checked="true" data-hm-all>All</button>',
      '<button type="button" role="radio" data-hm-option="aria-disabled">aria-disabled</button>',
      '<button type="button" aria-label="aria-disabled=&quot;true&quot;">x</button>',
      '<button type="button" aria-disabled="false">kept</button>',
      "<button>bare</button>",
    ].join("");
    expect(holdButtons(markup)).toBe(
      [
        '<button aria-disabled="true" data-hm-held type="button" role="radio" aria-checked="true" data-hm-all>All</button>',
        '<button aria-disabled="true" data-hm-held type="button" role="radio" data-hm-option="aria-disabled">aria-disabled</button>',
        '<button aria-disabled="true" data-hm-held type="button" aria-label="aria-disabled=&quot;true&quot;">x</button>',
        '<button type="button" aria-disabled="false">kept</button>',
        '<button aria-disabled="true" data-hm-held>bare</button>',
      ].join(""),
    );
  });
});
