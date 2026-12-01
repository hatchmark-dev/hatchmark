/// <reference lib="dom" />
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { type Browser, type BrowserType, chromium, type Page, webkit } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CHART = `<figure data-hm-chart="1"><svg data-hm-kind="line" data-hm-plot="0,0,100,80" data-hm-x="0,100" data-hm-y="0,5,80,0" width="100" height="80" viewBox="0 0 100 80" tabindex="0"><rect width="100" height="80"/></svg><script type="application/json">{"kind":"line","swatch":"line","headers":["A","B"],"series":[{"label":"Sales","color":1,"v":[3,4],"text":["3","4"],"short":["3","4"]}]}</script></figure>`;
const TABLE = `<section class="hm-table"><div class="hm-table-wrap"><table class="hm-table"><thead><tr><th aria-sort="none"><button class="hm-sort">Category</button></th></tr></thead><tbody><tr><td data-v="b">b</td></tr><tr><td data-v="a">a</td></tr></tbody></table></div></section>`;
const MAP = `<figure data-hm-map><div class="hm-map-frame"><svg width="80" height="60" data-hm-kind="map"><rect data-hm-r="us" width="80" height="60"/></svg></div><script type="application/json">{"label":"Sales","none":"No data","regions":{"us":{"n":"US","v":"4"}},"order":["us"]}</script></figure>`;
const COHORT = `<div data-hm-cohort><div class="hm-co-wrap"><table><tbody><tr><td tabindex="0" data-hm-h="Week one" data-hm-v="70%">70%</td></tr></tbody></table></div></div>`;
const KPI = `<section class="hm-kpi"><button class="hm-kpi-about" aria-expanded="false">About</button><p class="hm-kpi-desc">Metric definition</p></section>`;
const GRAIN = `<section data-hm-grains aria-labelledby="hm-sales-t"><h3 id="hm-sales-t">Sales</h3><div class="hm-seg"><button data-hm-grain="day" aria-checked="true">Day</button><button data-hm-grain="month" aria-checked="false">Month</button></div><div data-hm-grain="day">Daily</div><div data-hm-grain="month" hidden>Monthly</div></section>`;

let script = "";

beforeAll(async () => {
  const out = await build({
    stdin: {
      contents: 'import { mount, release } from "./mount.ts"; globalThis.hm = { mount, release };',
      resolveDir: new URL("../../runtime", import.meta.url).pathname,
      loader: "ts",
    },
    bundle: true,
    format: "iife",
    write: false,
  });
  script = out.outputFiles[0]?.text ?? "";
});

declare global {
  var hm: {
    mount(root: ParentNode): () => void;
    release(root: ParentNode): void;
  };
  var shadow: (html: string, inShadow?: boolean) => ShadowRoot | HTMLElement;
  interface Window {
    hatchmark?: { mount(root: ParentNode): void; release(root: ParentNode): void; refresh(): void };
  }
}

async function blank(browser: Browser): Promise<Page> {
  const page = await browser.newPage();
  await page.setContent('<body><button id="outside">Outside</button></body>');
  await page.addScriptTag({ content: script });
  await page.evaluate(() => {
    globalThis.shadow = (html, inShadow = true) => {
      const host = document.createElement("div");
      document.body.append(host);
      const root = inShadow ? host.attachShadow({ mode: "open" }) : host;
      root.innerHTML = html;
      return root;
    };
  });
  return page;
}

describe.each([
  ["Chromium", chromium],
  ["WebKit", webkit],
] as [string, BrowserType][])("mount in %s", (_, type) => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await type.launch();
  });
  afterAll(async () => {
    await browser.close();
  });

  it("wires a block once however often it is mounted", async () => {
    const page = await blank(browser);
    const found = await page.evaluate(
      ([chart, table]) => {
        const root = shadow(chart + table);
        hm.mount(root);
        hm.mount(root);
        root.querySelector<HTMLButtonElement>("button.hm-sort")?.click();
        const svg = root.querySelector("svg") as SVGSVGElement;
        svg.focus();
        svg.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, composed: true }),
        );
        return {
          sort: root.querySelector("th")?.getAttribute("aria-sort"),
          chart: [...root.querySelectorAll("figure [aria-live]")].map((l) => l.textContent),
          table: root.querySelectorAll("section.hm-table [aria-live]").length,
        };
      },
      [CHART, TABLE] as const,
    );
    expect(found).toEqual({ sort: "ascending", chart: ["A, Sales 3"], table: 1 });
    await page.close();
  });

  it("lets go of a chart on teardown, on release and once it leaves the document", async () => {
    const page = await blank(browser);
    const found = await page.evaluate((chart) => {
      const root = shadow(chart);
      const press = () => {
        const svg = root.querySelector("svg") as SVGSVGElement;
        svg.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, composed: true }),
        );
        return svg.querySelector(".hm-hover") !== null;
      };
      const teardown = hm.mount(root);
      teardown();
      const afterTeardown = [root.querySelectorAll("[aria-live]").length, press()];
      hm.mount(root);
      hm.release(root.querySelector("figure") as HTMLElement);
      const afterRelease = [root.querySelectorAll("[aria-live]").length, press()];
      hm.mount(root);
      const remounted = [root.querySelectorAll("[aria-live]").length, press()];
      const figure = root.querySelector("figure") as HTMLElement;
      root.innerHTML = "";
      window.dispatchEvent(new Event("beforeprint"));
      return {
        afterTeardown,
        afterRelease,
        remounted,
        detached: figure.querySelectorAll("[aria-live]").length,
      };
    }, CHART);
    expect(found).toEqual({
      afterTeardown: [0, false],
      afterRelease: [0, false],
      remounted: [1, true],
      detached: 0,
    });
    await page.close();
  });

  it("keeps a touched tooltip open inside a shadow root, as in the page", async () => {
    const page = await blank(browser);
    const found = await page.evaluate(
      ([chart, map, cohort]) => {
        const shown = (root: ParentNode) =>
          root.querySelector<HTMLElement>(".hm-tip")?.style.display ?? null;
        const touch = (target: Element) => {
          const box = target.getBoundingClientRect();
          target.dispatchEvent(
            new PointerEvent("pointerdown", {
              bubbles: true,
              composed: true,
              pointerType: "touch",
              clientX: box.x + box.width / 3,
              clientY: box.y + box.height / 3,
            }),
          );
        };
        const results: Record<string, (string | null)[]> = {};
        for (const inShadow of [false, true]) {
          const charts = shadow(chart, inShadow);
          hm.mount(charts);
          touch(charts.querySelector("rect") as Element);
          const chartTouched = shown(charts);
          const maps = shadow(map, inShadow);
          hm.mount(maps);
          touch(maps.querySelector("rect") as Element);
          const mapTouched = shown(maps);
          const cohorts = shadow(cohort, inShadow);
          hm.mount(cohorts);
          const cell = cohorts.querySelector("td") as HTMLElement;
          touch(cell);
          const touched = shown(cohorts);
          cell.focus();
          cohorts.querySelector(".hm-co-wrap")?.dispatchEvent(new Event("scroll"));
          results[inShadow ? "shadow" : "page"] = [
            chartTouched,
            mapTouched,
            touched,
            shown(cohorts),
          ];
        }
        return results;
      },
      [CHART, MAP, COHORT] as const,
    );
    expect(found.shadow).toEqual(found.page);
    expect(found.shadow?.every((display) => display !== null && display !== "none")).toBe(true);
    await page.close();
  });

  it("wires KPI descriptions in a shadow root once, through mount", async () => {
    const page = await blank(browser);
    const found = await page.evaluate((kpi) => {
      const root = shadow(kpi);
      const button = root.querySelector("button") as HTMLButtonElement;
      hm.mount(root);
      button.click();
      const first = button.getAttribute("aria-expanded");
      hm.mount(root);
      button.click();
      return [first, button.getAttribute("aria-expanded")];
    }, KPI);
    expect(found).toEqual(["true", "false"]);
    await page.close();
  });

  it("keeps grain choices and pick tags to the root they belong to", async () => {
    const page = await blank(browser);
    const found = await page.evaluate((grain) => {
      const first = shadow(grain);
      hm.mount(first);
      first.querySelector<HTMLButtonElement>("button[data-hm-grain=month]")?.click();
      const second = shadow(grain);
      hm.mount(second);
      const config = document.createElement("script");
      config.type = "application/json";
      config.dataset.hmSegments = "";
      config.textContent = JSON.stringify({
        crossfilter: [{ id: "region", label: "Region", blocks: ["sales"], options: [] }],
      });
      document.body.append(config);
      const picked = shadow(
        '<section aria-labelledby="hm-sales-t"><h3 id="hm-sales-t">Sales</h3><figure data-hm-chart="1"></figure></section>',
      );
      hm.mount(picked);
      return {
        first: first.querySelector<HTMLElement>("button[aria-checked=true]")?.dataset.hmGrain,
        second: second.querySelector<HTMLElement>("button[aria-checked=true]")?.dataset.hmGrain,
        tag: picked.querySelector<HTMLElement>("figure")?.dataset.hmPick ?? null,
      };
    }, GRAIN);
    expect(found).toEqual({ first: "month", second: "day", tag: null });
    await page.close();
  });

  it("tags a card the dev server replaces from the pick columns sent with it", async () => {
    const page = await browser.newPage();
    await page.setContent("<main></main>");
    await page.evaluate(() => {
      const config = document.createElement("script");
      config.type = "application/json";
      config.dataset.hmSegments = "";
      config.textContent = JSON.stringify({
        states: { "": { data: { blocks: [] } } },
        crossfilter: [{ id: "old", label: "Old", blocks: ["sales"], options: [] }],
      });
      document.body.append(config);
      document
        .querySelector("main")
        ?.insertAdjacentHTML(
          "beforeend",
          '<section aria-labelledby="hm-sales-t"><h2 id="hm-sales-t">Sales</h2><figure data-hm-chart="1"></figure></section>',
        );
    });
    const runtime = new URL("../../assets/runtime/hatchmark.js", import.meta.url);
    await page.addScriptTag({ content: await readFile(runtime, "utf8") });
    const found = await page.evaluate(() => {
      const old = document.querySelector("main section") as HTMLElement;
      const before = old.querySelector("figure")?.dataset.hmPick;
      const config = document.querySelector("script[data-hm-segments]") as HTMLScriptElement;
      config.textContent = config.textContent?.replaceAll('"old"', '"new"') ?? "";
      const next = old.cloneNode(true) as HTMLElement;
      next.querySelector("figure")?.removeAttribute("data-hm-pick");
      window.hatchmark?.release(old);
      old.replaceWith(next);
      window.hatchmark?.mount(next);
      window.hatchmark?.refresh();
      return [before, next.querySelector("figure")?.dataset.hmPick];
    });
    expect(found).toEqual(["old", "new"]);
    await page.close();
  });
});
