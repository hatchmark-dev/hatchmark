/// <reference lib="dom" />
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DashboardData, ScatterData } from "@hatchmark/render/compiler/dashboard-data.js";
import { FONT_FILES, renderDashboardPage } from "@hatchmark/render/index.js";
import { CANVAS_FROM } from "@hatchmark/render/scatter.js";
import { colorValue, DEFAULT_THEME } from "@hatchmark/render/theme.js";
import { type Browser, type BrowserType, chromium, type Page, webkit } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";
import { run } from "../../src/cli/main.js";
import { buildProject, removeProjects, writeExample } from "../node/fixture.js";

const RUNTIME = fileURLToPath(new URL("../../assets/runtime/hatchmark.js", import.meta.url));

const counties = GALLERY.find((v) => v.variant === "scatter-counties");
if (counties === undefined) throw new Error("scatter-counties gallery variant missing");

interface Probe {
  label: string;
  x: number;
  y: number;
  rgba: number[];
  expected: string;
}

async function open(type: BrowserType, browsers: Browser[]): Promise<Page> {
  const browser = await type.launch();
  browsers.push(browser);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.setContent(
    renderDashboardPage(counties?.data as DashboardData, {
      assets: { runtime: "data:text/javascript,", fonts: {} },
      sources: [],
    }),
  );
  await page.addScriptTag({ path: RUNTIME });
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => done(null))));
  return page;
}

function probe(page: Page, count: number): Promise<{ marks: Probe[]; gaps: number[][] }> {
  return page.evaluate((count) => {
    const layers = [...document.querySelectorAll<HTMLElement>(".hm-layers")].find(
      (l) => l.offsetWidth > 0,
    );
    if (!layers) throw new Error("no visible canvas layers");
    const svg = layers.querySelector("svg[data-hm-kind]") as SVGSVGElement;
    const canvas = layers.querySelector("canvas") as HTMLCanvasElement;
    const figure = layers.closest("figure") as HTMLElement;
    const chart = JSON.parse(figure.querySelector("script")?.textContent ?? "{}");
    const pts = (svg.getAttribute("data-hm-pts") ?? "")
      .split(",")
      .map((p) => p.split(" ").map(Number));
    const view = svg.viewBox.baseVal;
    const sx = canvas.width / view.width;
    const sy = canvas.height / view.height;
    const g = canvas.getContext("2d") as CanvasRenderingContext2D;
    const pixel = (x: number, y: number) => [
      ...g.getImageData(Math.round(x * sx), Math.round(y * sy), 1, 1).data,
    ];
    const box = svg.getBoundingClientRect();
    const style = getComputedStyle(svg);
    const near = (x: number, y: number, reach: number) =>
      pts.some(([cx = 0, cy = 0, r = 0]) => Math.hypot(cx - x, cy - y) < r + reach);
    const marks = pts
      .map(([cx = 0, cy = 0], k) => ({ cx, cy, k }))
      .filter(
        ({ cx, cy }, _, all) =>
          all.filter((o) => Math.hypot(o.cx - cx, o.cy - cy) < 12).length === 1,
      )
      .slice(0, count)
      .map(({ cx, cy, k }) => {
        const slot = chart.colors?.[k] ?? 1;
        return {
          label: chart.headers[k],
          x: box.left + (cx * box.width) / view.width,
          y: box.top + (cy * box.height) / view.height,
          rgba: pixel(cx, cy),
          expected: style.getPropertyValue(slot === 0 ? "--hm-context" : `--hm-c${slot}`).trim(),
        };
      });
    const [left = 0, top = 0, right = 0, bottom = 0] = (svg.getAttribute("data-hm-plot") ?? "")
      .split(",")
      .map(Number);
    const gaps: number[][] = [];
    for (let x = left + 10; x < right && gaps.length < count; x += 37) {
      for (let y = top + 10; y < bottom && gaps.length < count; y += 23) {
        if (!near(x, y, 8)) gaps.push(pixel(x, y));
      }
    }
    return { marks, gaps };
  }, count);
}

const rgb = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));

function expectPainted(marks: Probe[]) {
  expect(marks.length).toBeGreaterThanOrEqual(10);
  for (const m of marks) {
    expect(m.rgba[3], m.label).toBeGreaterThan(150);
    const want = rgb(m.expected);
    m.rgba.slice(0, 3).forEach((c, i) => {
      expect(Math.abs(c - (want[i] ?? 0)), `${m.label} channel ${i}`).toBeLessThanOrEqual(12);
    });
  }
}

describe("scatter marks on a canvas", () => {
  const browsers: Browser[] = [];
  afterAll(async () => {
    await Promise.all(browsers.map((b) => b.close()));
  });

  it("the counties sample crosses the canvas threshold", () => {
    const block = counties.data.blocks[0] as ScatterData;
    expect(block.points.length).toBeGreaterThanOrEqual(CANVAS_FROM);
  });

  for (const [name, type] of [
    ["Chromium", chromium],
    ["WebKit", webkit],
  ] as const) {
    it(`${name}: paints every isolated point in its colour, nothing between, and redraws for dark`, async () => {
      const page = await open(type, browsers);
      const light = await probe(page, 40);
      expectPainted(light.marks);
      expect(light.gaps.length).toBeGreaterThan(10);
      for (const gap of light.gaps) expect(gap[3]).toBe(0);
      await page.evaluate(() => {
        document.documentElement.dataset.theme = "dark";
      });
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => done(null))));
      const dark = await probe(page, 40);
      expectPainted(dark.marks);
      expect(dark.marks[0]?.expected).not.toBe(light.marks[0]?.expected);
    });

    it(`${name}: hovering a canvas point shows its tooltip and ring`, async () => {
      const page = await open(type, browsers);
      const { marks } = await probe(page, 5);
      for (const m of marks.slice(0, 3)) {
        await page.mouse.move(m.x, m.y);
        expect(await page.locator(".hm-tip-h").textContent()).toBe(m.label);
        expect(await page.locator(".hm-layers svg[data-hm-kind] .hm-hover circle").count()).toBe(2);
      }
    });
  }

  it("a long unbroken metric label wraps in the tooltip instead of covering the value", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-scatter-tip-"));
    try {
      const assets = new URL("../../assets/", import.meta.url);
      await cp(RUNTIME, path.join(dir, "hatchmark.js"));
      const fonts: Record<string, string> = {};
      for (const font of FONT_FILES) {
        await cp(new URL(`fonts/${font.file}`, assets), path.join(dir, font.file));
        fonts[font.file] = font.file;
      }
      const data = counties.data as DashboardData;
      const x = (data.blocks[0] as ScatterData).x;
      const pages = {
        "en-US": data,
        "de-DE": {
          ...data,
          locale: "de-DE",
          metrics: {
            ...data.metrics,
            [x]: { ...data.metrics[x], label: "Gesamtbevölkerungsveränderungsrate" },
          },
        } as DashboardData,
      };
      const browser = await chromium.launch();
      browsers.push(browser);
      for (const [locale, page] of Object.entries(pages)) {
        const file = path.join(dir, `${locale}.html`);
        await writeFile(
          file,
          renderDashboardPage(page, { assets: { runtime: "hatchmark.js", fonts } }),
        );
        const tab = await browser.newPage({ viewport: { width: 390, height: 844 } });
        await tab.goto(`file://${file}`);
        await tab.evaluate(() => document.fonts.ready);
        await tab.locator(".hm-layers svg[data-hm-kind]").filter({ visible: true }).first().focus();
        await tab.keyboard.press("Home");
        const overlaps = await tab.evaluate(() =>
          [...document.querySelectorAll(".hm-tip-r")]
            .filter((row) => (row as HTMLElement).offsetWidth > 0)
            .map((row) => {
              const text = document.createRange();
              text.selectNodeContents(row.querySelector(".hm-tip-n") as Element);
              const value = row.querySelector(".hm-tip-v") as Element;
              return text.getBoundingClientRect().right - value.getBoundingClientRect().left;
            }),
        );
        expect(overlaps.length, locale).toBeGreaterThanOrEqual(2);
        for (const overlap of overlaps) expect(overlap, locale).toBeLessThanOrEqual(0);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("redraws when the screen's pixel density changes", async () => {
    const browser = await chromium.launch();
    browsers.push(browser);
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    await page.setContent(
      renderDashboardPage(counties?.data as DashboardData, {
        assets: { runtime: "data:text/javascript,", fonts: {} },
        sources: [],
      }),
    );
    await page.addScriptTag({ path: RUNTIME });
    await page.evaluate(() => {
      const grid = document.querySelector("main.hm-grid") as HTMLElement;
      grid.insertAdjacentHTML("beforeend", grid.innerHTML.replaceAll('id="', 'id="copy-'));
      (window as unknown as { hatchmark: { mount(root: ParentNode): void } }).hatchmark.mount(
        grid.lastElementChild as HTMLElement,
      );
    });
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 900,
      deviceScaleFactor: 3,
      mobile: false,
    });
    const visible = await page.evaluate(() => {
      (document.querySelector(".hm-layers") as HTMLElement).style.maxWidth = "90%";
      return [...document.querySelectorAll<HTMLCanvasElement>("canvas.hm-marks")].filter(
        (c) => c.clientWidth > 0,
      ).length;
    });
    expect(visible).toBe(2);
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll<HTMLCanvasElement>("canvas.hm-marks")]
          .filter((c) => c.clientWidth > 0)
          .every((c) => c.width === Math.round(c.getBoundingClientRect().width * 3)),
      undefined,
      { timeout: 5000 },
    );
    expectPainted((await probe(page, 20)).marks);
  });

  it("stops watching and frees the canvases a redraw replaced", async () => {
    const browser = await chromium.launch();
    browsers.push(browser);
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.setContent(
      renderDashboardPage(counties?.data as DashboardData, {
        assets: { runtime: "data:text/javascript,", fonts: {} },
        sources: [],
      }),
    );
    await page.evaluate(() => {
      const counts = { watched: 0 };
      Object.assign(window, { hmCounts: counts });
      const { observe, unobserve } = ResizeObserver.prototype;
      ResizeObserver.prototype.observe = function (target, options) {
        if (target instanceof HTMLCanvasElement) counts.watched++;
        observe.call(this, target, options);
      };
      ResizeObserver.prototype.unobserve = function (target) {
        if (target instanceof HTMLCanvasElement) counts.watched--;
        unobserve.call(this, target);
      };
    });
    await page.addScriptTag({ path: RUNTIME });
    const watched = await page.evaluate(() => {
      const grid = document.querySelector("main.hm-grid") as HTMLElement;
      const html = grid.innerHTML;
      const mount = (window as unknown as { hatchmark: { mount(root: ParentNode): void } })
        .hatchmark.mount;
      const replaced: HTMLCanvasElement[] = [];
      for (let i = 0; i < 5; i++) {
        replaced.push(...grid.querySelectorAll<HTMLCanvasElement>("canvas.hm-marks"));
        grid.innerHTML = html;
        mount(grid);
      }
      return [
        (window as unknown as { hmCounts: { watched: number } }).hmCounts.watched,
        grid.querySelectorAll("canvas.hm-marks").length,
        replaced.length,
        replaced.filter((c) => c.width * c.height > 0).length,
      ];
    });
    expect(watched[0]).toBe(watched[1]);
    expect(watched[2]).toBeGreaterThan(0);
    expect(watched[3]).toBe(0);
  });

  it("redraws at print resolution", async () => {
    const page = await open(chromium, browsers);
    await page.emulateMedia({ media: "print" });
    await page
      .waitForFunction(
        () =>
          [...document.querySelectorAll<HTMLCanvasElement>("canvas.hm-marks")]
            .filter((c) => c.clientWidth > 0)
            .every((c) => c.width === Math.round(c.clientWidth * 4)),
        undefined,
        { timeout: 5000 },
      )
      .catch(() => undefined);
    const sizes = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLCanvasElement>("canvas.hm-marks")]
        .filter((c) => c.clientWidth > 0)
        .map((c) => [c.width, Math.round(c.clientWidth * 4)]),
    );
    expect(sizes.length).toBeGreaterThan(0);
    for (const [width, expected] of sizes) expect(width).toBe(expected);
    expectPainted((await probe(page, 20)).marks);
  });
});

describe("hatchmark render draws canvas marks into PNGs and PDFs", () => {
  let root: string;

  beforeAll(async () => {
    root = await writeExample(
      {},
      {
        customers: {
          title: "Customers",
          period: { asOf: "latest_data", range: "all_time", compare: "none" },
          blocks: [
            {
              type: "scatter",
              id: "customers",
              title: "Revenue against orders by customer",
              x: "orders",
              y: "revenue",
              by: "customer_id",
            },
          ],
        },
      },
    );
    const built = await buildProject(root);
    expect(built.code, JSON.stringify(built.report)).toBe(0);
  });

  afterAll(removeProjects);

  async function cli(args: string[]): Promise<Record<string, unknown>> {
    let stdout = "";
    const code = await run(["render", "customers", ...args, "--json", "--cwd", root], {
      stdout: (t) => {
        stdout += t;
      },
      stderr: () => {},
      cwd: root,
      env: {},
      stdoutIsTTY: false,
      isAgent: async () => false,
    });
    expect(code, stdout).toBe(0);
    return JSON.parse(stdout);
  }

  async function markPixels(png: Buffer): Promise<number> {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      const card = rgb(colorValue(DEFAULT_THEME, "light", "card"));
      const mark = rgb(colorValue(DEFAULT_THEME, "light", "c1"));
      const blend = mark.map((c, i) => 0.7 * c + 0.3 * (card[i] ?? 0));
      return await page.evaluate(
        async ([base64, want]) => {
          const image = new Image();
          image.src = `data:image/png;base64,${base64}`;
          await image.decode();
          const canvas = new OffscreenCanvas(image.naturalWidth, image.naturalHeight);
          const g = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
          g.drawImage(image, 0, 0);
          const { data } = g.getImageData(0, 0, canvas.width, canvas.height);
          let n = 0;
          for (let i = 0; i < data.length; i += 4) {
            if ([0, 1, 2].every((k) => Math.abs((data[i + k] ?? 0) - (want[k] ?? 0)) <= 10)) n++;
          }
          return n;
        },
        [png.toString("base64"), blend] as const,
      );
    } finally {
      await browser.close();
    }
  }

  it("a PNG of the block shows the marks", async () => {
    const out = path.join(root, "customers.png");
    await cli(["--block", "customers", "--out", out]);
    const html = await readFile(path.join(root, "dist", "customers", "index.html"), "utf8");
    expect(html).toContain('<canvas class="hm-marks"');
    expect(await markPixels(await readFile(out))).toBeGreaterThan(2000);
  });

  it("a PDF prints the marks", async () => {
    const out = path.join(root, "customers.pdf");
    await cli(["--out", out, "--page-pngs"]);
    expect(
      await markPixels(await readFile(path.join(root, "customers.page-1.png"))),
    ).toBeGreaterThan(2000);
  });
});
