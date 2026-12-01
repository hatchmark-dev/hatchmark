import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { entries, head } from "../src/entries.js";
import { buildLabel, PREVIEW_PALETTES, renderSite, type SiteInput } from "../src/page.js";

const build = { pr: 12, sha: "1a5224b64c0ffee0000000000000000000000000" };
const empty: SiteInput = { entries: [], head: "", build };
const kpi = (variant: string, title = variant) => ({
  component: "kpi",
  variant,
  title,
  html: `<div class="kpi">${variant}</div>`,
});

describe("preview site", () => {
  it("registers the renderer's gallery entries", () => {
    expect(new Set(entries.map((e) => e.component))).toEqual(
      new Set([
        "kpi",
        "line",
        "bar",
        "stacked",
        "pie",
        "bar-list",
        "cohort",
        "scatter",
        "table",
        "groups",
        "facet",
        "height",
        "map",
        "text",
        "card-title",
        "waterfall",
        "annotation",
      ]),
    );
    expect(renderSite({ entries, head, build }).get("components/kpi/index.html")).toContain(
      'class="hm-root"',
    );
  });

  it("shows an empty state with the build info", () => {
    const gallery = renderSite(empty).get("components/index.html") ?? "";
    expect(gallery).toContain("No components yet");
    expect(gallery).toContain("PR #12 · 1a5224b");
    expect(gallery).toContain(build.sha);
  });

  it("writes the shell, the gallery and a 404 page", () => {
    expect([...renderSite(empty).keys()]).toEqual([
      "index.html",
      "components/index.html",
      "404.html",
    ]);
  });

  it("is deterministic for the same input", () => {
    const input = { ...empty, entries: [kpi("plain"), kpi("with-delta")] };
    expect(renderSite(input)).toEqual(renderSite(input));
  });

  it("writes one page per component in registration order and an index of them", () => {
    const line = { component: "line", variant: "plain", title: "Plain", html: "<svg></svg>" };
    const site = renderSite({ ...empty, entries: [kpi("b"), line, kpi("a")] });
    expect([...site.keys()]).toEqual([
      "index.html",
      "components/index.html",
      "components/kpi/index.html",
      "components/line/index.html",
      "404.html",
    ]);
    const kpis = site.get("components/kpi/index.html") ?? "";
    expect(kpis.indexOf('id="kpi--b"')).toBeLessThan(kpis.indexOf('id="kpi--a"'));
    expect(kpis).not.toContain("line--plain");
    const index = site.get("components/index.html") ?? "";
    expect(index).not.toContain("No components yet");
    expect(index).toContain("3 entries in 2 components.");
    expect(index).toContain('<a href="kpi/#kpi--a" data-route="kpi/a">a</a>');
    expect(index.indexOf('href="kpi/"')).toBeLessThan(index.indexOf('href="line/"'));
  });

  it("escapes titles and inserts entry html as is", () => {
    const gallery =
      renderSite({ ...empty, entries: [kpi("plain", "<b>Revenue</b>")] }).get(
        "components/kpi/index.html",
      ) ?? "";
    expect(gallery).toContain("&lt;b&gt;Revenue&lt;/b&gt;");
    expect(gallery).toContain('<div class="kpi">plain</div>');
  });

  it("rejects duplicate and malformed ids", () => {
    expect(() => renderSite({ ...empty, entries: [kpi("a"), kpi("a")] })).toThrow(/twice/);
    expect(() => renderSite({ ...empty, entries: [kpi("Bad Id")] })).toThrow(/lowercase/);
    expect(() =>
      renderSite({ ...empty, entries: [{ ...kpi("a"), component: "dashboard" }] }),
    ).toThrow(/preview page/);
  });

  it("writes the gallery again under each other theme and offers a theme select", () => {
    const site = renderSite({
      ...empty,
      entries: [kpi("plain")],
      themes: [
        {
          name: "east-coast",
          label: "East Coast",
          entries: [kpi("plain", "East Coast plain")],
          head: "<style>e</style>",
        },
      ],
    });
    expect([...site.keys()]).toEqual([
      "index.html",
      "components/index.html",
      "components/kpi/index.html",
      "east-coast/components/index.html",
      "east-coast/components/kpi/index.html",
      "404.html",
    ]);
    expect(site.get("east-coast/components/kpi/index.html")).toContain("East Coast plain");
    expect(site.get("east-coast/components/kpi/index.html")).toContain("<style>e</style>");
    expect(site.get("components/kpi/index.html")).not.toContain("<style>e</style>");
    const shell = site.get("index.html") ?? "";
    expect(shell).toContain('<select id="look" aria-label="Theme" hidden>');
    expect(shell).toContain('<option value="east-coast">East Coast</option>');
    expect(shell).toContain('const LOOKS = ["east-coast"];');
    expect(renderSite(empty).get("index.html")).toContain("const LOOKS = [];");
  });

  it("frames the gallery and offers the theme, width and locale controls", () => {
    const shell = renderSite(empty).get("index.html") ?? "";
    expect(shell).toContain('<iframe id="frame" title="Preview" src="components/">');
    expect(shell).toContain('id="theme" aria-label="Dark theme"');
    expect(shell).toContain('data-width="mobile"');
    expect(shell).toContain('aria-label="Dashboard locale"');
    expect(shell).toContain("<option>ja-JP</option>");
    expect(shell).toContain('aria-label="Dashboard palette"');
    for (const palette of PREVIEW_PALETTES) expect(shell).toContain(`<option value="${palette}">`);
    expect(shell).toContain('"dashboard-palette-" + palette');
    expect(shell).toContain('id="copy" aria-label="Copy link"');
  });

  it.each([
    ["#/dashboard?palette=default", "dashboard-palette-bluebell/sales/"],
    ["#/period?palette=default", "dashboard-palette-bluebell/explorer/"],
    ["#/dashboard?palette=bluebell", "dashboard-palette-bluebell/sales/"],
    ["#/dashboard?palette=constructor", "dashboard/sales/"],
  ])("opens %s at %s", (hash, src) => {
    const shell = renderSite(empty).get("index.html") ?? "";
    const script = [...shell.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)?.[1] ?? "";
    const dom: object = new Proxy(() => {}, {
      get: (_, key) => (key === Symbol.iterator ? function* () {} : dom),
      apply: () => dom,
      construct: () => dom,
      set: () => true,
    });
    const page = {
      ...{ document: dom, window: dom, history: dom, navigator: dom, localStorage: dom, CSS: dom },
      ...{ IntersectionObserver: dom, ResizeObserver: dom, MutationObserver: dom, fetch: dom },
      ...{
        URL,
        URLSearchParams,
        addEventListener() {},
        setTimeout() {},
        requestAnimationFrame() {},
      },
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      location: {
        hash,
        search: "",
        origin: "https://preview.test",
        href: `https://preview.test/${hash}`,
      },
    };
    expect(runInNewContext(`${script}\n;read(); frameSrc();`, page)).toBe(src);
  });

  it("lists every entry and page in the navigation with its own link", () => {
    const line = { component: "line", variant: "plain", title: "Plain & <simple>", html: "" };
    const site = renderSite({ ...empty, entries: [kpi("a"), kpi("b"), line] });
    const shell = site.get("index.html") ?? "";
    expect(shell).toContain('placeholder="Search 3 entries"');
    expect(shell).toContain('<a href="#/" data-route="">All components</a>');
    expect(shell).toContain('<a href="#/kpi" data-route="kpi">kpi</a><code>2</code>');
    expect(shell).toContain('<a href="#/kpi/b" data-route="kpi/b" title="b">b</a>');
    expect(shell).toContain('data-route="line/plain" title="Plain &amp; &lt;simple&gt;"');
    expect(shell).toContain('<a href="#/period" data-route="period">Date range picker</a>');
    expect(site.get("components/line/index.html")).toContain(
      'data-copy="line/plain" aria-label="Copy link to Plain &amp; &lt;simple&gt;"',
    );
    expect(renderSite(empty).get("index.html")).not.toContain("<h2>Components</h2>");
  });

  it("puts the head markup into the gallery", () => {
    const gallery = renderSite({ ...empty, head: '<link rel="stylesheet" href="theme.css">' }).get(
      "components/index.html",
    );
    expect(gallery).toContain('<link rel="stylesheet" href="theme.css">');
  });

  it("links the favicons on every page and shows the mark in the shell header", () => {
    for (const [path, html] of renderSite(empty)) {
      expect(html, path).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml"');
      expect(html, path).toContain('<link rel="icon" href="/favicon.ico" sizes="32x32">');
      expect(html, path).toContain(
        '<link rel="apple-touch-icon" href="/apple-touch-icon-180.png">',
      );
    }
    const shell = renderSite(empty).get("index.html") ?? "";
    expect(shell).toContain('src="/_brand/hatchmark-mark-light.svg" alt="Hatchmark"');
    expect(shell).toContain('src="/_brand/hatchmark-mark-dark.svg" alt="Hatchmark"');
    expect(shell).not.toContain("lockup");
  });

  it("labels main and local builds", () => {
    expect(buildLabel({ sha: build.sha })).toBe("main · 1a5224b");
    expect(buildLabel({})).toBe("local build");
  });
});
