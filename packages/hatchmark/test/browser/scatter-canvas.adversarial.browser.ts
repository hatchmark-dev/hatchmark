/// <reference lib="dom" />

import type { DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import { renderDashboardPage } from "@hatchmark/render/index.js";
import { type Browser, type BrowserType, chromium, type Page, webkit } from "playwright";
import { afterAll, describe, expect, it } from "vitest";
import { type Density, densityOracle, densityPages } from "../node/scatter-density-oracle.js";

const FULL = process.env.HM_SWEEP === "full";
const RUNTIME = new URL("../../assets/runtime/hatchmark.js", import.meta.url).pathname;
const PAGES = densityPages();

interface Setup {
  name: string;
  width: number;
  dpr: number;
  theme?: "dark";
  scheme?: "dark";
  print?: boolean;
}

const CHROMIUM: Setup[] = [
  { name: "desktop at 2x", width: 1440, dpr: 2 },
  { name: "desktop at 2x, dark after load", width: 1440, dpr: 2, theme: "dark" },
  { name: "phone at 3x, dark after load", width: 390, dpr: 3, theme: "dark" },
  { name: "print from a dark page", width: 1440, dpr: 2, theme: "dark", print: true },
  ...(FULL
    ? [
        { name: "desktop at 3x", width: 1440, dpr: 3 },
        { name: "desktop at 2x, system dark", width: 1440, dpr: 2, scheme: "dark" as const },
        { name: "tablet at 2x", width: 820, dpr: 2 },
      ]
    : []),
];
const WEBKIT: Setup[] = [CHROMIUM[0], CHROMIUM[2]].filter((s): s is Setup => s !== undefined);

const frames = (page: Page) =>
  page.evaluate(
    () =>
      new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 100))),
      ),
  );

async function open(browser: Browser, data: DashboardData, setup: Setup): Promise<Page> {
  const context = await browser.newContext({
    viewport: { width: setup.width, height: 900 },
    deviceScaleFactor: setup.dpr,
    colorScheme: setup.scheme ?? "light",
  });
  const page = await context.newPage();
  await page.setContent(
    renderDashboardPage(data, {
      assets: { runtime: "data:text/javascript,", fonts: {} },
      sources: [],
    }),
  );
  await page.addScriptTag({ path: RUNTIME });
  await frames(page);
  if (setup.theme) {
    await page.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
    }, setup.theme);
    await frames(page);
  }
  if (setup.print) {
    await page.emulateMedia({ media: "print" });
    await frames(page);
  }
  return page;
}

function visibleChart(page: Page) {
  return page.evaluate(() => {
    const layers = [...document.querySelectorAll<HTMLElement>(".hm-layers")].find(
      (l) => l.offsetWidth > 0,
    );
    if (!layers) throw new Error("no visible canvas layers");
    layers.scrollIntoView({ block: "start" });
    const svg = layers.querySelector("svg[data-hm-kind]") as SVGSVGElement;
    const chart = JSON.parse(
      layers.closest("figure")?.querySelector("script")?.textContent ?? "{}",
    );
    const box = layers.getBoundingClientRect();
    return {
      pts: (svg.getAttribute("data-hm-pts") ?? "").split(",").map((p) => p.split(" ").map(Number)),
      plot: (svg.getAttribute("data-hm-plot") ?? "").split(",").map(Number),
      colors: (chart.colors ?? []) as number[],
      headers: chart.headers as string[],
      clip: {
        x: Math.floor(box.x),
        y: Math.floor(box.y),
        width: Math.ceil(box.width),
        height: Math.ceil(box.height),
      },
    };
  });
}

function drawReference(page: Page, density: Density, colors: number[], shift: number, every = 0) {
  return page.evaluate(
    ({ density, colors, shift, every }) => {
      const layers = [...document.querySelectorAll<HTMLElement>(".hm-layers")].find(
        (l) => l.offsetWidth > 0,
      ) as HTMLElement;
      const svg = layers.querySelector("svg[data-hm-kind]") as SVGSVGElement;
      const back = layers.querySelector("svg.hm-back") as SVGSVGElement;
      (layers.querySelector("canvas") as HTMLCanvasElement).style.visibility = "hidden";
      back.querySelector("g.hm-reference")?.remove();
      const solo = new Set(density.solo);
      const group = document.createElementNS("http://www.w3.org/2000/svg", "g");
      group.setAttribute("class", "hm-reference");
      const pts = (svg.getAttribute("data-hm-pts") ?? "")
        .split(",")
        .map((p, k) => [...p.split(" ").map(Number), k] as number[])
        .sort((a, b) => (a[3] ?? 0) - (b[3] ?? 0));
      for (const [cx = 0, cy = 0, r = 0, , k = 0] of pts) {
        if (every > 0 && k % every === 0) continue;
        const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
        const slot = colors[k] ?? 1;
        const edged = density.edge === "card" || (density.edge === "large" && r >= 6);
        circle.setAttribute(
          "class",
          `hm-f-${slot === 0 ? "context" : `c${slot}`}${edged ? " hm-s-card" : ""}`,
        );
        circle.setAttribute("cx", String(cx + shift));
        circle.setAttribute("cy", String(cy));
        circle.setAttribute("r", String(r));
        circle.setAttribute("fill-opacity", String(solo.has(k) ? 0.7 : density.fill));
        if (density.edge === "large") {
          circle.setAttribute("stroke-width", "0.5");
          circle.setAttribute("stroke-opacity", "0.6");
        }
        group.append(circle);
      }
      back.append(group);
    },
    { density, colors, shift, every },
  );
}

async function differing(
  page: Page,
  a: Buffer,
  b: Buffer,
): Promise<{ share: number; spread: number[]; size: number[] }> {
  return page.evaluate(
    async ({ a, b }) => {
      const pixels = async (base64: string) => {
        const image = new Image();
        image.src = `data:image/png;base64,${base64}`;
        await image.decode();
        const canvas = new OffscreenCanvas(image.naturalWidth, image.naturalHeight);
        const g = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
        g.drawImage(image, 0, 0);
        return g.getImageData(0, 0, canvas.width, canvas.height);
      };
      const [x, y] = await Promise.all([pixels(a), pixels(b)]);
      if (x.width !== y.width || x.height !== y.height)
        return { share: 1, spread: [], size: [x.width, x.height, y.width, y.height] };
      const { width, height } = x;
      const near = (p: ImageData, q: ImageData, px: number, py: number) => {
        const i = (py * width + px) * 4;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const qx = px + dx;
            const qy = py + dy;
            if (qx < 0 || qy < 0 || qx >= width || qy >= height) continue;
            const j = (qy * width + qx) * 4;
            let d = 0;
            for (let c = 0; c < 3; c++)
              d = Math.max(d, Math.abs((p.data[i + c] ?? 0) - (q.data[j + c] ?? 0)));
            if (d <= 24) return true;
          }
        }
        return false;
      };
      let off = 0;
      const spread = [0, 0, 0];
      for (let py = 0; py < height; py++) {
        for (let px = 0; px < width; px++) {
          if (near(x, y, px, py) && near(y, x, px, py)) continue;
          off++;
          const i = (py * width + px) * 4;
          let d = 0;
          for (let c = 0; c < 3; c++)
            d = Math.max(d, Math.abs((x.data[i + c] ?? 0) - (y.data[i + c] ?? 0)));
          const bucket = d > 96 ? 2 : d > 48 ? 1 : 0;
          spread[bucket] = (spread[bucket] ?? 0) + 1;
        }
      }
      return { share: off / (width * height), spread, size: [width, height] };
    },
    { a: a.toString("base64"), b: b.toString("base64") },
  );
}

const browsers: Browser[] = [];
afterAll(async () => {
  await Promise.all(browsers.map((b) => b.close()));
});

async function launch(type: BrowserType): Promise<Browser> {
  const browser = await type.launch();
  browsers.push(browser);
  return browser;
}

const pixelPages = FULL ? Object.keys(PAGES) : ["counties", "sized"];

describe(`canvas marks paint what SVG circles styled by the density rule paint (HM_SWEEP=full for more pages and screens)`, () => {
  for (const [engine, type, setups] of [
    ["Chromium", chromium, CHROMIUM],
    ["WebKit", webkit, WEBKIT],
  ] as const) {
    for (const name of pixelPages) {
      for (const setup of setups) {
        it(`${engine}, ${name}, ${setup.name}`, async () => {
          const { data, sized } = PAGES[name] as (typeof PAGES)[string];
          const browser = await launch(type);
          const page = await open(browser, data, setup);
          const chart = await visibleChart(page);
          const density = densityOracle(chart.pts, chart.plot, sized);
          const canvas = await page.screenshot({ clip: chart.clip });
          await drawReference(page, density, chart.colors, 0);
          const reference = await page.screenshot({ clip: chart.clip });
          await drawReference(page, density, chart.colors, 1.5);
          const shifted = await page.screenshot({ clip: chart.clip });
          await drawReference(page, density, chart.colors, 0, 100);
          const thinned = await page.screenshot({ clip: chart.clip });
          const off = await differing(page, canvas, reference);
          const control = await differing(page, shifted, reference);
          const missing = await differing(page, thinned, reference);
          const strong = (d: { spread: number[] }) => (d.spread[1] ?? 0) + (d.spread[2] ?? 0);
          const measured = `coverage ${density.coverage.toFixed(3)}, ${JSON.stringify({ off, control, missing })}`;
          expect(off.share, measured).toBeLessThanOrEqual(0.01);
          expect(off.spread[2], measured).toBeLessThanOrEqual(
            ((off.size[0] ?? 0) * (off.size[1] ?? 0)) / 10_000,
          );
          expect(control.spread[2], measured).toBeGreaterThan(1000);
          expect(strong(missing), measured).toBeGreaterThan(100);
          expect(strong(off), measured).toBeLessThanOrEqual(strong(missing) / 10);
          await page.context().close();
        });
      }
    }
  }
});

describe("pointer and keyboard on canvas marks reach the right point", () => {
  for (const [engine, type] of [
    ["Chromium", chromium],
    ["WebKit", webkit],
  ] as const) {
    it(`${engine}: hovering isolated marks and stepping with keys names each point`, async () => {
      const browser = await launch(type);
      const page = await open(browser, PAGES.counties?.data as DashboardData, {
        name: "desktop",
        width: 1440,
        dpr: 1,
      });
      const chart = await visibleChart(page);
      const view = await page.evaluate(() => {
        const svg = [
          ...document.querySelectorAll<SVGSVGElement>(".hm-layers svg[data-hm-kind]"),
        ].find((s) => s.getBoundingClientRect().width > 0) as SVGSVGElement;
        const box = svg.getBoundingClientRect();
        return {
          left: box.left,
          top: box.top,
          sx: box.width / svg.viewBox.baseVal.width,
          sy: box.height / svg.viewBox.baseVal.height,
        };
      });
      const isolated = chart.pts
        .map(([cx = 0, cy = 0, r = 0], k) => ({ cx, cy, r, k }))
        .filter((p) =>
          chart.pts.every(
            ([ox = 0, oy = 0, or = 0], j) =>
              j === p.k || Math.hypot(ox - p.cx, oy - p.cy) > p.r + or + 4,
          ),
        )
        .filter((_, i, all) => FULL || i % Math.ceil(all.length / 12) === 0);
      expect(isolated.length).toBeGreaterThan(3);
      for (const p of isolated) {
        await page.mouse.move(view.left + p.cx * view.sx, view.top + p.cy * view.sy);
        expect(await page.locator(".hm-tip-h").textContent()).toBe(chart.headers[p.k]);
      }
      await page.mouse.move(1, 1);
      await page.locator(".hm-layers svg[data-hm-kind]").filter({ visible: true }).first().focus();
      const n = chart.headers.length;
      const expectAt = async (k: number) => {
        expect(await page.locator(".hm-tip-h").textContent()).toBe(chart.headers[k]);
        expect(
          await page
            .locator("[aria-live]")
            .filter({ hasText: chart.headers[k] as string })
            .count(),
        ).toBeGreaterThan(0);
      };
      for (let k = 0; k < 25; k++) {
        await page.keyboard.press("ArrowRight");
        await expectAt(k);
      }
      await page.keyboard.press("End");
      await expectAt(n - 1);
      await page.keyboard.press("ArrowRight");
      await expectAt(n - 1);
      await page.keyboard.press("Home");
      await expectAt(0);
      await page.keyboard.press("ArrowLeft");
      await expectAt(0);
      await page.context().close();
    });
  }
});
