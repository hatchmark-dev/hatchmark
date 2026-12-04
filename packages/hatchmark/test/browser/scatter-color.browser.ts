/// <reference lib="dom" />
import { fileURLToPath } from "node:url";
import type { ScatterData } from "@hatchmark/render/compiler/dashboard-data.js";
import { DEFAULT_THEME, pageStyles, renderFragment } from "@hatchmark/render/index.js";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";

const RUNTIME = fileURLToPath(new URL("../../assets/runtime/hatchmark.js", import.meta.url));

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
});

function variant(name: string) {
  const found = GALLERY.find((g) => g.variant === name);
  if (found === undefined) throw new Error(`gallery variant ${name} missing`);
  return { data: found.data, block: found.data.blocks[0] as ScatterData };
}

async function open(name: string, width: number): Promise<Page> {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  const styles = pageStyles({ runtime: "", fonts: {} }, DEFAULT_THEME, {});
  await page.setContent(
    `<!doctype html><html><head><style>${styles}</style></head><body>${renderFragment(variant(name).data)}</body></html>`,
  );
  await page.addScriptTag({ path: RUNTIME });
  return page;
}

const fill = (slot: number) => (slot === 0 ? "hm-f-context" : `hm-f-c${slot}`);

describe("scatter coloured by a column in a browser", () => {
  it("fills each point with its colour value's slot and keys the values in order", async () => {
    const { block } = variant("scatter-color-regions");
    const page = await open("scatter-color-regions", 1440);
    const circles = page.locator("svg[data-hm-kind=scatter]:visible").locator("circle.hm-pt");
    expect(await circles.count()).toBe(block.points.length);
    for (const [i, p] of block.points.entries()) {
      const slot = block.colors?.[p.group ?? -1]?.slot ?? -1;
      expect(await circles.nth(i).getAttribute("class"), p.label).toContain(fill(slot));
    }
    expect(
      await page
        .locator("svg[data-hm-kind=scatter]:visible")
        .locator(".hm-key text")
        .allTextContents(),
    ).toEqual(block.colors?.map((c) => c.label));
    await page.close();
  });

  it("names the colour value in the tooltip and rings the point in its colour", async () => {
    const { block } = variant("scatter-color-regions");
    const page = await open("scatter-color-regions", 1440);
    const index = block.points.findIndex((p) => p.label === "Brazil");
    const slot = block.colors?.[block.points[index]?.group ?? -1]?.slot;
    const target = page
      .locator("svg[data-hm-kind=scatter]:visible")
      .locator("circle.hm-pt")
      .nth(index);
    const box = await target.boundingBox();
    if (box === null) throw new Error("Brazil has no box");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    expect(await page.locator(".hm-tip-h").textContent()).toBe("Brazil");
    expect(await page.locator(".hm-tip-s").textContent()).toBe("Latin America");
    expect(await page.locator(".hm-hover circle").nth(1).getAttribute("class")).toContain(
      `hm-s-c${slot}`,
    );
    await page.close();
  });

  it("draws the values past the seventh in the grey Other", async () => {
    const { block } = variant("scatter-color-other");
    const page = await open("scatter-color-other", 1440);
    const circles = page.locator("svg[data-hm-kind=scatter]:visible").locator("circle.hm-pt");
    const other = block.points.flatMap((p, i) => (p.group === 7 ? [i] : []));
    expect(other.length).toBeGreaterThan(0);
    for (const i of other)
      expect(await circles.nth(i).getAttribute("class")).toContain("hm-f-context");
    expect(
      (
        await page
          .locator("svg[data-hm-kind=scatter]:visible")
          .locator(".hm-key text")
          .allTextContents()
      ).at(-1),
    ).toBe(block.colors?.at(-1)?.label);
    expect(block.colors?.at(-1)?.label).toMatch(/^Other \(\d+ more\)$/);
    await page.close();
  });

  it("wraps the key inside a narrow card at 390 px", async () => {
    const page = await open("scatter-color-narrow", 390);
    const svg = await page.locator("svg[data-hm-kind=scatter]:visible").boundingBox();
    for (const text of await page
      .locator("svg[data-hm-kind=scatter]:visible")
      .locator(".hm-key text")
      .all()) {
      const b = await text.boundingBox();
      expect((b?.x ?? 0) + (b?.width ?? 0)).toBeLessThanOrEqual(
        (svg?.x ?? 0) + (svg?.width ?? 0) + 0.5,
      );
    }
    await page.close();
  });
});
