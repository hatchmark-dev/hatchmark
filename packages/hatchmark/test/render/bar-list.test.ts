import { renderDashboardPage, renderFragment } from "@hatchmark/render/index.js";
import { describe, expect, it } from "vitest";
import { BAR_LISTS } from "../../gallery/bar-lists.js";
import { SALES } from "../../gallery/variants.js";

const html = (variant: string) => {
  const found = BAR_LISTS.find((v) => v.variant === variant);
  if (found === undefined) throw new Error(`no variant ${variant}`);
  return renderFragment(found.data);
};

describe("bar list", () => {
  it("says how many it shows in the subtitle and how many more under the list", () => {
    const top = html("bar-list-top");
    expect(top).toContain("<p>Revenue by industry, Oct 2026, top 10 of 14</p>");
    expect(top).toContain('<p class="hm-bl-note">4 more categories not shown.</p>');
    expect(top.match(/<li>/g)).toHaveLength(10);
    expect(html("bar-list-lowest")).toContain("bottom 5 of 8");
    expect(html("bar-list-countries")).not.toContain("hm-bl-note");
  });

  it("draws bars to the largest absolute value shown, negative values included", () => {
    const cash = html("bar-list-negative");
    expect(cash).toContain('style="width:100%"');
    expect(cash).toContain('style="width:22.7%"');
    expect(cash).toContain("\u2212$41.4K");
  });

  it("shares ranks between ties and leaves a missing value unranked and barless", () => {
    const ties = html("bar-list-ties-empty");
    const ranks = [...ties.matchAll(/<span class="hm-ml-k">(\d*)<\/span>/g)].map((m) => m[1]);
    expect(ranks).toEqual(["1", "2", "2", "4", "5", ""]);
    expect(ties).toContain('title="(empty)"');
    expect(ties).toContain('<span class="hm-ml-bar"></span><span class="hm-ml-v hm-null">');
  });

  it("draws no bar for a zero value", () => {
    const found = BAR_LISTS.find((v) => v.variant === "bar-list-top");
    if (found === undefined) throw new Error("no variant bar-list-top");
    const data = {
      ...found.data,
      blocks: found.data.blocks.map((b) =>
        b.type === "bar_list"
          ? { ...b, rows: b.rows.map((r, i) => (i === 1 ? { ...r, value: 0 } : r)) }
          : b,
      ),
    };
    const rows = renderFragment(data).match(/<li>.*?<\/li>/g) ?? [];
    expect(rows[1]).toContain('<span class="hm-ml-bar"></span>');
    expect(rows[0]).toContain("<i ");
  });

  it("says why it is empty", () => {
    expect(html("bar-list-empty")).toContain(
      '<p class="hm-bl-empty">No revenue in this period</p>',
    );
  });

  it("adds its styles only to pages that have a bar list", () => {
    const assets = { runtime: "hatchmark.js", fonts: {} };
    expect(renderDashboardPage(SALES, { assets })).not.toContain(".hm-bar-list{");
    const page = BAR_LISTS[0]?.data;
    if (page === undefined) throw new Error("no gallery page");
    expect(renderDashboardPage(page, { assets })).toContain(".hm-bar-list{");
  });
});
