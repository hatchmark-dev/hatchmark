import { describe, expect, it } from "vitest";
import { GALLERY, SALES } from "../../gallery/variants.js";
import {
  type PageLink,
  pageLinks,
  renderDashboardPage,
  renderFragment,
} from "../../src/render/index.js";
import type { DashboardFilter } from "../../src/spec/dashboard.js";

const ASSETS = { runtime: "../_hatchmark/hatchmark.js", fonts: {} };

describe("dashboard page", () => {
  it("is byte-identical for identical input and never shows the build time", () => {
    const a = renderDashboardPage(structuredClone(SALES), { assets: ASSETS });
    const b = renderDashboardPage(structuredClone(SALES), { assets: ASSETS });
    expect(a).toBe(b);
    expect(a).toContain("Data through Oct 31, 2026");
    expect(a).not.toMatch(/\b20\d\d-\d\d-\d\dT/);
  });

  it("pre-renders every chart for every layout and uses relative asset URLs only", () => {
    const page = renderDashboardPage(SALES, { assets: ASSETS });
    for (const layout of [0, 1, 2, 3, 4, 5, 6]) {
      expect(page.match(new RegExp(`class="hm-v [^"]*\\bhm-l${layout}\\b`, "g"))?.length).toBe(2);
    }
    expect(page).not.toMatch(/(src|href)="(https?:)?\/\//);
    expect(page).toContain('<script defer src="../_hatchmark/hatchmark.js"></script>');
  });

  it("never prints NaN, Infinity or undefined in any gallery variant", () => {
    for (const entry of GALLERY) {
      const html = renderFragment(entry.data);
      expect(html, entry.variant).not.toMatch(/NaN|Infinity|undefined|\[object/);
    }
  });

  it("gives every chart a text alternative and a data table", () => {
    const page = renderDashboardPage(SALES, { assets: ASSETS });
    expect(page).toContain(
      '<figcaption class="hm-sr" id="hm-revenue_by_month-d">Line chart of Revenue by month, Nov 2024 \u2013 Oct 2026.',
    );
    expect(page).toContain('aria-describedby="hm-revenue_by_month-d"');
    expect(page.match(/<div class="hm-sr"><table>/g)?.length).toBe(2);
    expect(page.match(/role="img" aria-label=/g)?.length).toBeGreaterThan(2);
  });

  it("names the currency in the caption only when the page shows money", () => {
    const caption = (data: typeof SALES) =>
      renderDashboardPage(data, { assets: ASSETS }).match(/data-hm-caption>([^<]*)</)?.[1];
    expect(caption(SALES)).toMatch(/ \u00B7 USD$/);

    const plain = structuredClone(SALES);
    for (const m of Object.values(plain.metrics)) {
      if (m.format.type === "currency") m.format = { type: "number" };
    }
    expect(caption(plain)).not.toContain("\u00B7");
    expect(caption(plain)).not.toContain("USD");

    const euros = structuredClone(SALES);
    for (const m of Object.values(euros.metrics)) {
      if (m.format.type === "currency") m.format = { ...m.format, currency: "EUR" };
    }
    expect(caption(euros)).toMatch(/ \u00B7 EUR$/);
  });

  it("escapes text from the data", () => {
    const evil = structuredClone(SALES);
    evil.title = '<img src=x onerror="alert(1)">';
    const line = evil.blocks[4];
    if (line?.type === "line" && line.series[0]) line.series[0].label = "</script><b>x</b>";
    const page = renderDashboardPage(evil, { assets: ASSETS });
    expect(page).not.toContain("<img src=x");
    expect(page).not.toContain("</script><b>");
  });
});

describe("links between pages", () => {
  const REGION: DashboardFilter = { type: "select", id: "region", column: "region" };
  const PERIOD: DashboardFilter = {
    type: "period",
    id: "period",
    options: ["last_30_days", "last_12_months"],
    default: "last_12_months",
  };
  const links = (current: string): PageLink[] => {
    const all = pageLinks([
      { name: current, spec: { filters: [PERIOD, REGION] } },
      { name: "same", spec: { filters: [REGION, PERIOD] } },
      {
        name: "other",
        spec: {
          filters: [
            { type: "select", id: "region", column: "country" },
            { type: "grain", id: "period", options: ["week", "month"], default: "month" },
          ],
        },
      },
      { name: "plain", spec: {} },
      { name: "broken" },
    ]);
    if (all === undefined) throw new Error("no links");
    return all;
  };
  const embedded = (html: string) => {
    const tag = html.match(
      /<script type="application\/json" data-hm-pages data-hm-base="([^"]*)">(.*?)<\/script>/,
    );
    return { root: tag?.[1], keep: JSON.parse(tag?.[2] ?? "null") };
  };

  it("lists every valid dashboard in name order, and none for a single dashboard", () => {
    expect(links("sales").map((l) => l.name)).toEqual(["other", "plain", "sales", "same"]);
    expect(pageLinks([{ name: "sales", spec: {} }])).toBeUndefined();
  });

  it("tells the runtime which filters each page shares, with the same type, id and column", () => {
    const page = renderDashboardPage(SALES, { assets: ASSETS, pages: links(SALES.name) });
    expect(embedded(page)).toEqual({
      root: "../",
      keep: {
        other: [],
        plain: [],
        same: ["region", "period"],
        [SALES.name]: ["period", "region"],
      },
    });
  });

  it("prefetches with speculation rules and opts into cross-document view transitions", () => {
    const page = renderDashboardPage(SALES, { assets: ASSETS, pages: links(SALES.name) });
    const rules = page.match(/<script type="speculationrules">(.*?)<\/script>/)?.[1];
    expect(JSON.parse(rules ?? "null")).toEqual({
      prefetch: [{ where: { selector_matches: "a[data-hm-page]" }, eagerness: "moderate" }],
      prerender: [{ where: { selector_matches: "a[data-hm-page]" }, eagerness: "moderate" }],
    });
    expect(page).toContain("@view-transition{navigation:auto}");
    expect(page).toContain(
      "@media (prefers-reduced-motion:reduce){@view-transition{navigation:none}}",
    );
  });

  it("leaves the page markup and a single dashboard's page as they were", () => {
    const single = renderDashboardPage(SALES, { assets: ASSETS });
    expect(single).not.toMatch(/speculationrules|view-transition|data-hm-page/);
    const linked = renderDashboardPage(SALES, { assets: ASSETS, pages: links(SALES.name) });
    const body = (html: string) =>
      html
        .slice(html.indexOf("<body>"))
        .replace(/<script type="application\/json" data-hm-pages[^>]*>.*?<\/script>/, "");
    expect(body(linked)).toBe(body(single));
  });
});
