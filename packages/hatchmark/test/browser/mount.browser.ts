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
      contents: [
        'import { mount, release } from "./mount.ts";',
        'import { wirePicks } from "./picks.ts";',
        'import { readZooms } from "./zoom.ts";',
        "globalThis.hm = { mount, release, wirePicks, readZooms };",
      ].join("\n"),
      resolveDir: new URL("../../../render/src/interact", import.meta.url).pathname,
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
    mount(root: ParentNode, parent?: AbortSignal): () => void;
    release(root: ParentNode): void;
    wirePicks(
      wiring: {
        columns: { id: string; label: string; blocks: string[]; options: { key: string }[] }[];
        has(): boolean;
        choose(): void;
      },
      root: ShadowRoot,
    ): void;
    readZooms(params: URLSearchParams): void;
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

  it("never mounts under a parent that has already let go", async () => {
    const page = await blank(browser);
    const live = await page.evaluate((chart) => {
      const root = shadow(chart);
      const parent = new AbortController();
      parent.abort();
      hm.mount(root, parent.signal);
      return root.querySelectorAll("[aria-live]").length;
    }, CHART);
    expect(live).toBe(0);
    await page.close();
  });

  it("keeps KPI help working in a subtree when a sibling subtree is disposed", async () => {
    const page = await blank(browser);
    const found = await page.evaluate((kpi) => {
      const root = shadow(`<div>${kpi}</div><div>${kpi}</div><div>${kpi}</div>`);
      const [first, second, third] = [...root.children] as HTMLElement[];
      const button = (part: HTMLElement | undefined) =>
        part?.querySelector("button") as HTMLButtonElement;
      const expanded = (part: HTMLElement | undefined) =>
        button(part).getAttribute("aria-expanded");
      const offFirst = hm.mount(first as HTMLElement);
      const offSecond = hm.mount(second as HTMLElement);
      hm.mount(third as HTMLElement);
      offFirst();
      button(second).click();
      const sibling = expanded(second);
      button(first).click();
      const disposedClick = [expanded(first), expanded(second)];
      hm.release(third as HTMLElement);
      button(third).click();
      const released = expanded(third);
      offSecond();
      const disposed = expanded(second);
      hm.mount(second as HTMLElement);
      button(second).click();
      return { sibling, disposedClick, released, disposed, remounted: expanded(second) };
    }, KPI);
    expect(found).toEqual({
      sibling: "true",
      disposedClick: ["false", "true"],
      released: "false",
      disposed: "false",
      remounted: "true",
    });
    await page.close();
  });

  it("drops a table badge's queued placement once disposed or released", async () => {
    const page = await blank(browser);
    const found = await page.evaluate(async () => {
      const result: Record<string, number[]> = {};
      for (const mode of ["dispose", "release"]) {
        const section = document.body.appendChild(document.createElement("section"));
        section.className = "hm-table";
        section.innerHTML =
          '<div class="hm-table-wrap"><table class="hm-table"><thead><tr><th><span><button class="hm-win">Window</button><i class="hm-win-tip">Definition</i></span></th></tr></thead></table></div>';
        const wrap = section.querySelector(".hm-table-wrap") as HTMLElement;
        const measure = wrap.getBoundingClientRect.bind(wrap);
        let calls = 0;
        wrap.getBoundingClientRect = () => {
          calls++;
          return measure();
        };
        const dispose = hm.mount(section);
        section.querySelector("button")?.click();
        const clicked = calls;
        if (mode === "dispose") dispose();
        else hm.release(section);
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        result[mode] = [clicked, calls];
        section.remove();
      }
      return result;
    });
    expect(found.dispose?.[1]).toBe(found.dispose?.[0]);
    expect(found.release?.[1]).toBe(found.release?.[0]);
    await page.close();
  });

  it("stops reading a root's KPIs once the root leaves the document", async () => {
    const page = await blank(browser);
    const reads = await page.evaluate((kpi) => {
      const root = shadow(kpi) as ShadowRoot;
      hm.mount(root);
      let count = 0;
      const query = root.querySelectorAll.bind(root);
      root.querySelectorAll = ((selector: string) => {
        count++;
        return query(selector);
      }) as typeof root.querySelectorAll;
      root.host.remove();
      window.dispatchEvent(new Event("resize"));
      window.dispatchEvent(new Event("resize"));
      return count;
    }, KPI);
    expect(reads).toBe(0);
    await page.close();
  });

  it("stops picks and canvas redraws once disposed or released", async () => {
    const page = await blank(browser);
    const found = await page.evaluate(
      ([chart, table]) => {
        const rows = table.replace(
          '<tr><td data-v="b">b</td></tr>',
          '<tr data-hm-k="b"><th scope="row"><span>b</span></th></tr>',
        );
        const root = shadow(
          `<section aria-labelledby="hm-sales-t">${rows}</section>`,
        ) as ShadowRoot;
        let picks = 0;
        hm.wirePicks(
          {
            columns: [
              { id: "region", label: "Region", blocks: ["sales"], options: [{ key: "b" }] },
            ],
            has: () => true,
            choose: () => picks++,
          },
          root,
        );
        const off = hm.mount(root);
        const button = root.querySelector("button.hm-pick-b") as HTMLButtonElement;
        const counts: number[] = [];
        button.click();
        counts.push(picks);
        off();
        button.click();
        counts.push(picks);
        hm.mount(root);
        button.click();
        counts.push(picks);
        hm.release(root);
        button.click();
        counts.push(picks);

        const marks = shadow(chart.replace("</svg>", '</svg><canvas class="hm-marks"></canvas>'));
        const svg = marks.querySelector("svg") as SVGSVGElement;
        const canvas = marks.querySelector("canvas") as HTMLCanvasElement;
        const dispose = hm.mount(marks);
        const drawn = canvas.width;
        dispose();
        svg.setAttribute("width", "160");
        window.dispatchEvent(new Event("beforeprint"));
        window.dispatchEvent(new Event("afterprint"));
        return { counts, redrawn: canvas.width !== drawn };
      },
      [CHART, TABLE] as const,
    );
    expect(found).toEqual({ counts: [1, 1, 2, 2], redrawn: false });
    await page.close();
  });

  it("cancels a zoom in flight and its reset button when disposed", async () => {
    const page = await browser.newPage();
    const range = "2026-01-01..2026-01-02";
    let allow = () => {};
    const gate = new Promise<void>((resolve) => {
      allow = resolve;
    });
    await page.route("http://hatchmark.test/**", async (route) => {
      if (route.request().url().endsWith("/engine.js")) {
        await gate;
        const html = JSON.stringify(`<section id="replaced">${CHART}</section>`);
        await route.fulfill({
          contentType: "application/javascript",
          body: `window.zoomCalls=0;window.hatchmarkPeriods={zoom:()=>{window.zoomCalls++;return ${html};}};`,
        });
      } else {
        await route.fulfill({
          contentType: "text/html",
          body: '<main data-hm-engine="/engine.js"></main>',
        });
      }
    });
    await page.goto(`http://hatchmark.test/?zoom.sales=${range}`);
    await page.addScriptTag({ content: script });
    const buttons = await page.evaluate(
      ([chart, range]) => {
        hm.readZooms(new URLSearchParams(location.search));
        const card = document.createElement("section");
        card.dataset.hmZoom = "sales";
        card.dataset.hmZoomed = range;
        const head = '<header class="hm-card-head"><h2>Chart</h2><p>Time</p></header>';
        const payload =
          '<script type="application/json" data-hm-zoom>{"block":{"id":"sales","axis":{"window":"Jan 2026"}},"data":{"locale":"en-US"}}</script>';
        card.innerHTML = head + payload + chart;
        document.querySelector("main")?.append(card);
        const dispose = hm.mount(card);
        card.querySelector<HTMLButtonElement>(".hm-zoom-reset")?.click();
        dispose();
        const disposed = card.querySelectorAll(".hm-zoom-reset").length;
        hm.mount(card);
        return [disposed, card.querySelectorAll(".hm-zoom-reset").length];
      },
      [CHART, range] as const,
    );
    allow();
    await page.waitForTimeout(500);
    const after = await page.evaluate(() => ({
      calls: (window as unknown as { zoomCalls: number }).zoomCalls,
      replaced: document.querySelector("#replaced") !== null,
      zoom: new URL(location.href).searchParams.get("zoom.sales"),
    }));
    expect({ buttons, ...after }).toEqual({
      buttons: [0, 1],
      calls: 0,
      replaced: false,
      zoom: range,
    });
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
