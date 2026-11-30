/// <reference lib="dom" />
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";
import { renderDashboardPage } from "../../src/render/index.js";

let browser: Browser;
let dir: string;
beforeAll(async () => {
  browser = await chromium.launch();
  dir = await mkdtemp(path.join(tmpdir(), "hatchmark-notes-"));
  await cp(
    new URL("../../assets/runtime/hatchmark.js", import.meta.url),
    path.join(dir, "hatchmark.js"),
  );
});
afterAll(async () => {
  await browser.close();
  await rm(dir, { recursive: true, force: true });
});

async function open(variant: string, width: number) {
  const data = GALLERY.find((v) => v.variant === variant)?.data;
  if (data === undefined) throw new Error(`gallery variant ${variant} missing`);
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  const file = path.join(dir, `${variant}-${width}.html`);
  await writeFile(
    file,
    renderDashboardPage(data, { assets: { runtime: "hatchmark.js", fonts: {} } }),
  );
  await page.goto(`file://${file}`);
  return page;
}

it("names the marked day in the readout above a narrow chart and in the keyboard readout", async () => {
  const page = await open("annotation-day", 390);
  try {
    await page.locator("svg[data-hm-kind]").filter({ visible: true }).first().focus();
    await page.keyboard.press("End");
    for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowLeft");
    const head = page.locator(".hm-rh").filter({ visible: true }).first();
    await expect.poll(() => head.textContent()).toBe("Nov 27, 2026 \u00B7 Black Friday");
    const live = await page.locator(".hm-chart .hm-sr[aria-live]").first().textContent();
    expect(live).toContain("Black Friday, Nov 27, 2026: Doorbuster");
    await page.keyboard.press("ArrowLeft");
    await expect.poll(() => head.textContent()).toBe("Nov 26, 2026");
  } finally {
    await page.close();
  }
});

it("names the marked day in the tooltip and the keyboard readout", async () => {
  const page = await open("annotation-day", 1280);
  try {
    await page.locator("svg[data-hm-kind]").filter({ visible: true }).first().focus();
    await page.keyboard.press("End");
    for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowLeft");
    const tip = page.locator(".hm-tip").filter({ visible: true });
    await expect.poll(() => tip.locator(".hm-tip-note").count()).toBe(1);
    expect(await tip.locator(".hm-tip-nh").textContent()).toBe("Black FridayNov 27, 2026");
    expect(await tip.locator(".hm-tip-nt").textContent()).toBe(
      "Doorbuster prices ran from midnight to noon Eastern.",
    );
    const live = await page.locator(".hm-chart .hm-sr[aria-live]").first().textContent();
    expect(live).toContain(
      "Black Friday, Nov 27, 2026: Doorbuster prices ran from midnight to noon Eastern.",
    );
    await page.keyboard.press("ArrowLeft");
    await expect.poll(() => tip.locator(".hm-tip-note").count()).toBe(0);
  } finally {
    await page.close();
  }
});

it("names a span in the tooltip of every bucket it covers", async () => {
  const page = await open("annotation-spans", 1280);
  try {
    const svg = page.locator("svg[data-hm-kind]").filter({ visible: true }).first();
    await svg.focus();
    await page.keyboard.press("Home");
    const months = (await page.evaluate(() => {
      const script = document.querySelector(".hm-chart script[type='application/json']");
      return JSON.parse(script?.textContent ?? "{}").headers as string[];
    })) as string[];
    const first = months.indexOf("Dec 2007");
    const last = months.indexOf("Jun 2009");
    expect(first).toBeGreaterThan(0);
    for (let i = 0; i < first; i++) await page.keyboard.press("ArrowRight");
    const note = page.locator(".hm-tip").filter({ visible: true }).locator(".hm-tip-nh");
    await expect.poll(() => note.textContent()).toBe("Great RecessionDec 2007 \u2013 Jun 2009");
    for (let i = first; i < last + 1; i++) await page.keyboard.press("ArrowRight");
    await expect.poll(() => note.count()).toBe(0);
  } finally {
    await page.close();
  }
});
