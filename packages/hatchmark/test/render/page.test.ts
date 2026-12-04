import type { DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import {
  type PageLink,
  pageLinks,
  renderDashboardPage,
  renderFragment,
} from "@hatchmark/render/index.js";
import { describe, expect, it } from "vitest";
import { GALLERY, SALES } from "../../gallery/variants.js";
import type { DashboardFilter } from "../../src/spec/dashboard.js";
import TRENDS from "../fixtures/global-sales/trends.data.json" with { type: "json" };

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

  it("reads the header as title, description, then controls and the data-through line", () => {
    const page = renderDashboardPage(TRENDS as unknown as DashboardData, { assets: ASSETS });
    const header = page.slice(
      page.indexOf('<header class="hm-header">'),
      page.indexOf("</header>"),
    );
    const at = (needle: string) => header.indexOf(needle);
    expect(at("<h1>")).toBeGreaterThan(-1);
    expect(at("<h1>")).toBeLessThan(at('class="hm-description"'));
    expect(at('class="hm-description"')).toBeLessThan(at('class="hm-header-side"'));
    expect(at('class="hm-description"')).toBeLessThan(at('class="hm-asof"'));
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

  it("starts each table's CSV button name with its visible label and labels every outer key header", () => {
    let outer = 0;
    for (const entry of GALLERY.filter((g) => g.data.blocks.some((b) => b.type === "table"))) {
      const html = renderFragment(entry.data);
      for (const [, label, text] of html.matchAll(
        /class="hm-csv"[^>]*aria-label="([^"]*)"[^>]*>([^<]*)</g,
      )) {
        expect(label?.startsWith(`${text} `), `${entry.variant}: ${label}`).toBe(true);
      }
      for (const [th] of html.matchAll(/<th scope="col" class="[^"]*\bhm-outer\b.*?<\/th>/g)) {
        expect(th, entry.variant).toMatch(/<span class="hm-ohead">[^<]+<\/span><\/th>$/);
        outer++;
      }
    }
    expect(outer).toBeGreaterThan(0);
  });

  it("names the currency in the caption only when the page shows money", () => {
    const caption = (data: typeof SALES) =>
      renderDashboardPage(data, { assets: ASSETS }).match(/data-hm-caption>([^<]*)</)?.[1];
    expect(caption(SALES)).toBe("Oct 2026 compared with Sep 2026 \u00B7 USD");
    const { currencies: _, ...plain } = SALES;
    expect(caption(plain)).toBe("Oct 2026 compared with Sep 2026");
    expect(caption({ ...SALES, currencies: ["GBP", "EUR"] })).toBe(
      "Oct 2026 compared with Sep 2026 \u00B7 GBP, EUR",
    );
  });

  it("names a gallery map page's currency from the metric its map shows", () => {
    const caption = (variant: string) => {
      const entry = GALLERY.find((g) => g.variant === variant);
      if (entry === undefined) throw new Error(`no ${variant} variant`);
      return renderDashboardPage(entry.data, { assets: ASSETS }).match(
        /data-hm-caption>([^<]*)</,
      )?.[1];
    };
    expect(caption("map-world-rate")).toBe("Oct 2026 compared with Sep 2026");
    expect(caption("map-australia-states")).toBe("Oct 2026 compared with Sep 2026 \u00B7 AUD");
    expect(caption("map-world-switch")).toBe("Oct 2026 compared with Sep 2026 \u00B7 USD");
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

describe("page navigation", () => {
  const nav = {
    current: "sales",
    groups: [
      {
        links: [
          { name: "sales", label: "Sales overview" },
          { name: "trends", label: "Trends" },
        ],
      },
    ],
  };
  const LOGO =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';
  const sidebar = (html: string) => html.match(/<nav class="hm-nav"[^>]*>.*?<\/nav>/)?.[0] ?? "";
  const pushRight = ".hm-nav-menu[data-hm-find]{margin-left:auto}";

  it("links the project name to the first page", () => {
    const page = renderDashboardPage(SALES, { assets: ASSETS, nav });
    expect(sidebar(page)).toContain('<a class="hm-nav-project" href="../sales/">');
    expect(page).not.toContain(pushRight);
  });

  it("drops the project link and pushes the bar's buttons right without a name", () => {
    const page = renderDashboardPage({ ...SALES, project: "" }, { assets: ASSETS, nav });
    expect(page).not.toContain('class="hm-nav-project"');
    expect(page).not.toContain('class="hm-brand"');
    expect(page).toContain(pushRight);
  });

  it("keeps a logo without a name decorative, never as a link without a name", () => {
    const page = renderDashboardPage(
      { ...SALES, project: "" },
      { assets: ASSETS, nav, logo: LOGO },
    );
    const bar = sidebar(page);
    expect(bar).not.toContain('<a class="hm-nav-project"');
    expect(bar).toMatch(/^<nav[^>]*><div class="hm-nav-project"><img class="hm-logo" [^>]*alt="">/);
    for (const link of bar.match(/<a [^>]*>.*?<\/a>/g) ?? [])
      expect(
        link.replace(/<[^>]*aria-hidden="true"[^>]*>.*?<\/[^>]+>|<[^>]*>/g, "").trim(),
        link,
      ).not.toBe("");
  });
});
