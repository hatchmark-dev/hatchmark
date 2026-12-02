/// <reference lib="dom" />
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  DashboardData,
  HeatmapData,
  KpiData,
} from "@hatchmark/render/compiler/dashboard-data.js";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { formatValue, renderDashboardPage } from "@hatchmark/render/index.js";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";
import { crossKey, type SegmentData } from "../../src/compiler/index.js";
import { buildProject, removeProjects, writeExample } from "../node/fixture.js";

let browser: Browser;
let root: string;

beforeAll(async () => {
  root = await writeExample(
    {},
    {
      picks: {
        title: "Picks",
        period: { asOf: "latest_data", range: "last_12_months", compare: "none" },
        blocks: [
          { type: "kpi", id: "revenue", metric: "revenue" },
          {
            type: "heatmap",
            id: "grid",
            y: "country",
            x: "channel",
            value: "revenue",
            limit: 8,
          },
        ],
      },
    },
  );
  expect((await buildProject(root)).code).toBe(0);
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  await removeProjects();
});

function variant(name: string): DashboardData {
  const data = GALLERY.find((g) => g.component === "heatmap" && g.variant === name)?.data;
  if (data === undefined) throw new Error(`gallery variant ${name} missing`);
  return data;
}

async function open(name: string, width: number, mode: "light" | "dark"): Promise<Page> {
  const tab = await browser.newPage({ viewport: { width, height: 1000 }, colorScheme: mode });
  await tab.setContent(renderDashboardPage(variant(name), { assets: { runtime: "", fonts: {} } }));
  return tab;
}

const cells = (tab: Page) =>
  tab.$$eval("td.hm-hx-c", (tds) =>
    tds.map((td) => {
      const style = getComputedStyle(td);
      return {
        shade: [...td.classList].find((c) => /^hm-hx-(seq|div|f)\d/.test(c)),
        background: style.backgroundColor,
        image: style.backgroundImage,
        missing: td.classList.contains("hm-hx-na"),
      };
    }),
  );

describe("heatmap", () => {
  for (const mode of ["light", "dark"] as const) {
    for (const name of ["heatmap-quilt", "heatmap-diverging", "heatmap-category"]) {
      it(`paints each class or category its own colour and hatches cells without rows (${name}, ${mode})`, async () => {
        const tab = await open(name, 1440, mode);
        const all = await cells(tab);
        const byShade = new Map<string, Set<string>>();
        for (const c of all) {
          if (c.shade === undefined) continue;
          byShade.set(c.shade, (byShade.get(c.shade) ?? new Set()).add(c.background));
        }
        expect(byShade.size).toBeGreaterThan(2);
        for (const colours of byShade.values()) expect(colours.size).toBe(1);
        const colours = [...byShade.values()].map((s) => [...s][0]);
        expect(new Set(colours).size).toBe(colours.length);
        for (const c of all.filter((x) => x.missing)) {
          expect(c.image).toContain("repeating-linear-gradient");
        }
        if (name !== "heatmap-diverging") expect(all.some((c) => c.missing)).toBe(true);
        await tab.close();
      });
    }
  }

  it("draws the darkest class at the earliest years of a min-year metric", async () => {
    const block = variant("heatmap-quilt").blocks[0] as HeatmapData;
    const tab = await open("heatmap-quilt", 1440, "light");
    const earliest = await tab
      .locator("td.hm-hx-c", { hasText: "1949" })
      .first()
      .getAttribute("class");
    const latest = await tab
      .locator("td.hm-hx-c", { hasText: "2024" })
      .first()
      .getAttribute("class");
    const classes = (block.scale?.breaks.length ?? 0) + 1;
    expect(earliest).toContain(`hm-hx-seq${classes}-${classes}`);
    expect(latest).toContain(`hm-hx-seq${classes}-1`);
    await tab.close();
  });

  it("scrolls inside its card on a phone with the row names pinned and long column names turned", async () => {
    const tab = await open("heatmap-week", 390, "light");
    expect(await tab.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    const wrap = tab.locator(".hm-hx-wrap").first();
    expect(await wrap.evaluate((w) => w.scrollWidth > w.clientWidth)).toBe(true);
    await wrap.evaluate((w) => {
      w.scrollLeft = 300;
    });
    const name = await tab.locator("tbody th.hm-hx-k").first().boundingBox();
    expect(name?.x).toBeGreaterThanOrEqual((await wrap.boundingBox())?.x ?? 0);
    await tab.close();
    const quilt = await open("heatmap-quilt", 390, "light");
    const turned = await quilt
      .locator("thead .hm-hx-h span")
      .first()
      .evaluate((s) => getComputedStyle(s).writingMode);
    expect(turned).toBe("vertical-rl");
    await quilt.close();
  });

  it("gives screen readers and keyboard users each cell's value and moves with the arrows", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-heatmap-"));
    try {
      await cp(
        new URL("../../assets/runtime/hatchmark.js", import.meta.url),
        path.join(dir, "hatchmark.js"),
      );
      const file = path.join(dir, "index.html");
      await writeFile(
        file,
        renderDashboardPage(variant("heatmap-category"), {
          assets: { runtime: "hatchmark.js", fonts: {} },
        }),
      );
      const tab = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
      await tab.goto(`file://${file}`);
      const wrap = tab.locator(".hm-hx-wrap").first();
      const second = wrap.locator("tbody td.hm-hx-c").nth(1);
      expect(await second.evaluate((td) => td.textContent)).toContain(
        await second.getAttribute("data-hm-v"),
      );
      await wrap.focus();
      await tab.keyboard.press("Tab");
      const first = wrap.locator("tbody td.hm-hx-c").first();
      expect(await first.evaluate((td) => td === document.activeElement)).toBe(true);
      await tab.keyboard.press("ArrowRight");
      expect(await second.evaluate((td) => td === document.activeElement)).toBe(true);
      const tip = tab.locator(".hm-hx .hm-tip").first();
      await expect.poll(() => tip.evaluate((t) => getComputedStyle(t).display)).toBe("flex");
      expect(await tip.textContent()).toContain("Status");
      expect(await tip.textContent()).toContain((await second.getAttribute("data-hm-v")) ?? "?");
      await tab.keyboard.press("Escape");
      expect(await tip.evaluate((t) => getComputedStyle(t).display)).toBe("none");
      await tab.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("pins the column names below a phone's navigation bar and to the top beside the sidebar", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "hm-hx-nav-"));
    try {
      await cp(
        new URL("../../assets/runtime/hatchmark.js", import.meta.url),
        path.join(dir, "hatchmark.js"),
      );
      const file = path.join(dir, "index.html");
      await writeFile(
        file,
        renderDashboardPage(variant("heatmap-category"), {
          assets: { runtime: "hatchmark.js", fonts: {} },
          nav: {
            current: "grid",
            groups: [
              {
                links: [
                  { name: "grid", label: "Grid" },
                  { name: "other", label: "Other" },
                ],
              },
            ],
          },
        }),
      );
      for (const width of [390, 1280]) {
        const tab = await browser.newPage({ viewport: { width, height: 240 } });
        await tab.goto(`file://${file}`);
        const table = tab.locator("table.hm-hx-t").first();
        const top = await table.evaluate((t) => t.getBoundingClientRect().top + window.scrollY);
        await tab.evaluate((y) => window.scrollTo(0, y), top + 30);
        const bar =
          width < 600
            ? await tab.locator(".hm-nav").evaluate((n) => n.getBoundingClientRect().bottom)
            : 0;
        if (width < 600) expect(bar).toBeGreaterThan(40);
        const gap = () =>
          table
            .locator("thead th")
            .first()
            .evaluate((th) => th.getBoundingClientRect().top)
            .then((y) => y - bar);
        await expect.poll(gap).toBeGreaterThanOrEqual(0);
        expect(await gap()).toBeLessThanOrEqual(2.5);
        await tab.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("picks a row by its name and filters the page's other blocks to it", async () => {
    const html = await readFile(path.join(root, "dist", "picks", "index.html"), "utf8");
    const segments: SegmentData = readSegments(
      JSON.parse(
        html.match(
          /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s,
        )?.[1] ?? "{}",
      ),
    );
    expect(segments.crossfilter?.find((c) => c.id === "country")?.blocks).toEqual(["grid"]);
    const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(`file://${path.join(root, "dist", "picks", "index.html")}`);
    const row = page.locator('table[data-hm-pick="country"] th[data-hm-k]').first();
    const key = (await row.getAttribute("data-hm-k")) as string;
    await row.locator(".hm-pick-b").click();
    await page.waitForFunction(
      () => !document.querySelector("main.hm-grid")?.hasAttribute("aria-busy"),
    );
    expect(new URL(page.url()).searchParams.get("country")).toBe(key);
    expect(await row.locator(".hm-pick-b").getAttribute("aria-pressed")).toBe("true");
    const picked = segments.picks?.[crossKey("", "country", key)]?.blocks[""] ?? [];
    const kpi = picked.find((b): b is KpiData => b.type === "kpi");
    const base = segments.states[""]?.data as DashboardData;
    const info = base.metrics.revenue;
    if (kpi === undefined || info === undefined) throw new Error("no picked KPI");
    expect(await page.locator(".hm-kpi-value").first().textContent()).toBe(
      formatValue(kpi.value, info, base.locale, "headline"),
    );
    expect(errors).toEqual([]);
    await page.close();
  });
});
