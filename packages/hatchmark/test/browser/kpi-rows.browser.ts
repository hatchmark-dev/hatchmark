/// <reference lib="dom" />
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { DashboardData, KpiData } from "@hatchmark/render/compiler/dashboard-data.js";
import { dashboardDrawList } from "@hatchmark/render/draw.js";
import { FONT_FILES, renderDashboardPage } from "@hatchmark/render/index.js";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";

const variant = (name: string) => GALLERY.find((v) => v.variant === name)?.data as DashboardData;
const states = variant("target-kpi-states");
const onTrack = states.blocks.find((b) => b.id === "on_track") as KpiData;
const target = onTrack.target as NonNullable<KpiData["target"]>;
const goal = (id: string, label: string): KpiData => ({
  ...onTrack,
  id,
  target: { ...target, label },
});
const fixture: DashboardData = {
  ...states,
  blocks: [
    goal("plan", "FY plan"),
    goal("sales", "Annual sales plan"),
    goal("operating", "Annual operating plan"),
    { ...onTrack, id: "novalue", value: null, target: { ...target, attainment: null } },
    {
      ...onTrack,
      id: "both",
      sparkline: (variant("kpi-sparkline-partial").blocks[0] as KpiData).sparkline as NonNullable<
        KpiData["sparkline"]
      >,
    },
  ],
};

let browser: Browser;
let dir: string;
beforeAll(async () => {
  browser = await chromium.launch();
  dir = await mkdtemp(join(tmpdir(), "hm-kpi-rows-"));
  const assets = new URL("../../assets/", import.meta.url);
  await cp(new URL("runtime/hatchmark.js", assets), join(dir, "hatchmark.js"));
  for (const { file } of FONT_FILES) await cp(new URL(`fonts/${file}`, assets), join(dir, file));
  const fonts = Object.fromEntries(FONT_FILES.map(({ file }) => [file, file]));
  await writeFile(
    join(dir, "rows.html"),
    renderDashboardPage(fixture, { assets: { fonts, runtime: "hatchmark.js" } }),
  );
});
afterAll(async () => {
  await browser.close();
  await rm(dir, { recursive: true, force: true });
});

describe.each([320, 360, 390, 430])("phone KPI rows with targets at %i px", (width) => {
  const open = async () => {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    await page.goto(pathToFileURL(join(dir, "rows.html")).href);
    await page.evaluate(() => document.fonts.ready);
    return page;
  };

  it("puts a goal beside the lead exactly when it fits the row's text column", async () => {
    const page = await open();
    try {
      const rows = await page.locator(".hm-kpi").evaluateAll((kpis) =>
        kpis.slice(0, 3).map((kpi) => {
          const row = kpi.querySelector(".hm-kt-row") as HTMLElement;
          const width = (n: Element) => {
            const range = document.createRange();
            range.selectNodeContents(n);
            return range.getBoundingClientRect().width;
          };
          const lead = kpi.querySelector(".hm-kt-lead") as Element;
          const goal = kpi.querySelector(".hm-kt-gm") as Element;
          const below = kpi.querySelector(".hm-kt-note .hm-kt-g") as Element;
          return {
            room: row.clientWidth - width(lead) - 16 - Math.max(width(goal), width(below)),
            beside: getComputedStyle(goal).display !== "none",
            under: getComputedStyle(below).display !== "none",
          };
        }),
      );
      for (const row of rows) {
        if (Math.abs(row.room) < 6) continue;
        expect(row.beside, JSON.stringify(row)).toBe(row.room >= 0);
        expect(row.under, JSON.stringify(row)).toBe(!row.beside);
      }
      expect(rows.some((row) => row.beside)).toBe(true);
    } finally {
      await page.close();
    }
  });

  it("keeps the pace when there is no value to compare", async () => {
    const page = await open();
    try {
      expect(await page.locator(".hm-kpi").nth(3).ariaSnapshot()).toContain("Pace $1.14M");
    } finally {
      await page.close();
    }
  });

  it("opens a sparkline tooltip outside its whole row, target included", async () => {
    const page = await open();
    try {
      const kpi = page.locator(".hm-kpi").nth(4);
      await kpi.locator(".hm-spark").hover();
      await expect.poll(() => kpi.locator(".hm-tip").isVisible()).toBe(true);
      const tip = (await kpi.locator(".hm-tip").boundingBox()) as { y: number; height: number };
      const row = (await kpi.boundingBox()) as { y: number; height: number };
      expect(tip.y >= row.y + row.height || tip.y + tip.height <= row.y).toBe(true);
    } finally {
      await page.close();
    }
  });
});

describe("phone KPI row draw lists with targets", () => {
  const texts = (id: string) => {
    const block = dashboardDrawList(fixture, { width: 358, device: "phone" }).blocks.find(
      (b) => b.id === id,
    );
    if (block?.status !== "drawn" || block.list.type !== "kpi") throw new Error(`${id} not drawn`);
    return block.list.items.filter((i) => i.type === "text");
  };

  it("draws the pace when there is no value to compare", () => {
    expect(texts("novalue").map((i) => (i.type === "text" ? i.text : ""))).toContain("Pace $1.14M");
  });

  it("puts a goal that fits the row beside the lead", () => {
    expect(texts("operating").find((i) => i.type === "text" && i.anchor === "end")).toMatchObject({
      text: "Annual operating plan $1.86M",
    });
  });
});
