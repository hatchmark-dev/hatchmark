import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { renderDashboardPage } from "@hatchmark/render/index.js";
import { chromium } from "playwright";
import { expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";

it("moves the tooltip owner when tapping the same value slot in a different facet", async () => {
  const data = GALLERY.find((v) => v.variant === "facet-bar-category")?.data;
  if (data === undefined) throw new Error("no gallery variant");
  const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-facet-touch-"));
  const browser = await chromium.launch();
  try {
    await cp(
      new URL("../../assets/runtime/hatchmark.js", import.meta.url),
      path.join(dir, "hatchmark.js"),
    );
    const file = path.join(dir, "index.html");
    await writeFile(
      file,
      renderDashboardPage(data, { assets: { runtime: "hatchmark.js", fonts: {} } }),
    );
    const page = await browser.newPage({ hasTouch: true, viewport: { width: 1440, height: 900 } });
    await page.goto(`file://${file}`);
    const figs = page.locator(".hm-facets figure");
    const first = figs.nth(0),
      second = figs.nth(1);
    const tap = async (i: number) => {
      const svg = figs.nth(i).locator("svg[data-hm-kind]:visible");
      const p = await svg.evaluate((node) => {
        const s = node as SVGSVGElement;
        const [from = 0, to = 0, n = 1] = (s.getAttribute("data-hm-band") ?? "")
          .split(",")
          .map(Number);
        const box = s.getBoundingClientRect();
        return {
          x: box.width / 2,
          y: ((from + (to - from) / (2 * n)) * box.height) / s.viewBox.baseVal.height,
        };
      });
      await svg.tap({ position: p });
    };
    const shown = async () => [
      await first.locator(".hm-tip:visible").count(),
      await second.locator(".hm-tip:visible").count(),
    ];
    await tap(0);
    expect(await shown()).toEqual([1, 0]);
    await tap(1);
    expect(await shown()).toEqual([0, 1]);
  } finally {
    await browser.close();
    await rm(dir, { recursive: true, force: true });
  }
});
