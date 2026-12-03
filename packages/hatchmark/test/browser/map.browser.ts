/// <reference lib="dom" />
import { fileURLToPath } from "node:url";
import type { DashboardData, MapData } from "@hatchmark/render/compiler/dashboard-data.js";
import { focusGeography } from "@hatchmark/render/geo/focus.js";
import { WORLD_COUNTRIES } from "@hatchmark/render/geo/world-countries.js";
import { DEFAULT_THEME, pageStyles, renderFragment } from "@hatchmark/render/index.js";
import { type Browser, chromium, type Page, webkit } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";
import { usedGeographies } from "../../src/geo/index.js";

const RUNTIME = fileURLToPath(new URL("../../assets/runtime/hatchmark.js", import.meta.url));

function variant(name: string) {
  const v = GALLERY.find((g) => g.variant === name);
  if (v === undefined) throw new Error(`gallery variant ${name} missing`);
  return v.data;
}

let browser: Browser;
let safari: Browser;
beforeAll(async () => {
  [browser, safari] = await Promise.all([chromium.launch(), webkit.launch()]);
});
afterAll(async () => {
  await Promise.all([browser.close(), safari.close()]);
});

async function open(
  name: string,
  width: number,
  touch = false,
  edit: (block: MapData) => MapData = (block) => block,
  engine: Browser = browser,
): Promise<Page> {
  const original = variant(name);
  const data: DashboardData = {
    ...original,
    blocks: original.blocks.map((b) => (b.type === "map" ? edit(b) : b)),
  };
  const page = await engine.newPage({
    viewport: { width, height: 1000 },
    hasTouch: touch,
    isMobile: touch && engine === browser,
  });
  await page.setContent(pageHtml(data));
  await page.addScriptTag({ path: RUNTIME });
  return page;
}

function pageHtml(data: DashboardData): string {
  const styles = pageStyles({ runtime: "", fonts: {} }, DEFAULT_THEME, {
    maps: true,
    tiles: true,
    symbols: true,
    focus: true,
    countryDots: true,
  });
  return `<!doctype html><html><head><style>${styles}</style></head><body>${renderFragment(data, DEFAULT_THEME, usedGeographies(data.blocks))}</body></html>`;
}

const box = async (page: Page, selector: string) => {
  const b = await page.locator(selector).boundingBox();
  if (b === null) throw new Error(`${selector} has no box`);
  return b;
};

describe("map in a browser", () => {
  it("links hovering a region to its tooltip, outline and bar list row", async () => {
    const page = await open("map-us-rate", 1440);
    const tx = await box(page, 'svg[data-hm-kind=map] [data-hm-r="TX"]');
    await page.mouse.move(tx.x + tx.width / 2, tx.y + tx.height / 2);
    expect(await page.locator(".hm-tip-h").textContent()).toBe("Texas");
    expect(await page.locator(".hm-map-list li.hm-on").getAttribute("data-hm-r")).toBe("TX");
    expect(await page.locator(".hm-hover path").count()).toBe(2);
    await page.close();
  });

  it("links a bar list row and a leader label back to the map", async () => {
    const page = await open("map-us-rate", 1440);
    const ma = await box(page, '.hm-map-labels [data-hm-r="MA"] text >> visible=true');
    await page.mouse.move(ma.x + ma.width / 2, ma.y + ma.height / 2);
    expect(await page.locator(".hm-map-list li.hm-on").getAttribute("data-hm-r")).toBe("MA");
    const row = page.locator('.hm-map-list li[data-hm-r="CA"]');
    await row.scrollIntoViewIfNeeded();
    const b = await box(page, '.hm-map-list li[data-hm-r="CA"]');
    await page.mouse.move(b.x + 30, b.y + b.height / 2);
    expect(await page.locator(".hm-hover path").first().getAttribute("d")).toBe(
      await page.locator('svg[data-hm-kind=map] [data-hm-r="CA"]').getAttribute("d"),
    );
    await page.close();
  });

  it("steps through regions in rank order from the keyboard", async () => {
    const page = await open("map-us-rate", 1440);
    const first = await page.locator(".hm-map-list li").first().getAttribute("data-hm-r");
    await page.locator("svg[data-hm-kind=map]").focus();
    await page.keyboard.press("ArrowDown");
    expect(await page.locator(".hm-map-list li.hm-on").getAttribute("data-hm-r")).toBe(first);
    expect(await page.locator(".hm-map .hm-sr[aria-live]").textContent()).toContain("#1 of");
    await page.close();
  });

  it("frames a focus map: context land takes no pointer and the frame clips what runs past it", async () => {
    const page = await open("map-europe", 1440);
    const frame = await box(page, ".hm-map-frame");
    expect(await page.locator(".hm-map-frame").evaluate((e) => getComputedStyle(e).overflow)).toBe(
      "hidden",
    );
    const russia = await box(page, 'svg[data-hm-kind=map] [data-hm-r="RUS"]');
    expect(russia.x + russia.width).toBeGreaterThan(frame.x + frame.width);
    const de = await box(page, 'svg[data-hm-kind=map] [data-hm-r="DEU"]');
    await page.mouse.move(de.x + de.width / 2, de.y + de.height / 2);
    expect(await page.locator(".hm-tip-h").textContent()).toBe("Germany");
    expect(await page.locator(".hm-map-context").getAttribute("pointer-events")).toBe("none");
    expect(await page.locator('[data-hm-r="TUR"]').count()).toBe(0);
    expect(await page.locator(".hm-map-context path").count()).toBeGreaterThan(5);
    await page.close();
  });

  it.each([
    ["europe", "map-europe"],
    ["eastern-europe", "map-europe"],
  ] as const)(
    "keeps the Russia symbol reachable inside the cropped %s frame",
    async (focus, name) => {
      const page = await open(name, 1440, false, (b) => {
        const { focus: _, ...rest } = b;
        const ids =
          focus === "europe"
            ? (b.focus?.ids ?? [])
            : ["BLR", "BGR", "CZE", "HUN", "MDA", "POL", "ROU", "RUS", "SVK", "UKR"];
        return {
          ...rest,
          focus: {
            ids,
            frame: focus === "europe" ? [-25, 34, 44, 72] : [12, 41, 60, 66],
          },
          shape: "symbols",
          regions: [{ ...(b.regions[0] as MapData["regions"][number]), id: "RUS", value: 100 }],
        };
      });
      try {
        const circle = page.locator('.hm-map-symbols .hm-sym[data-hm-r="RUS"]:visible').first();
        const f = await box(page, ".hm-map-frame");
        const c = await circle.boundingBox();
        if (c === null) throw new Error("Russia circle omitted");
        expect(c.x + c.width / 2).toBeLessThanOrEqual(f.x + f.width);
        expect(c.y + c.height / 2).toBeGreaterThanOrEqual(f.y);
        expect(
          await circle.evaluate((e) => {
            const r = e.getBoundingClientRect();
            return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === e;
          }),
        ).toBe(true);
      } finally {
        await page.close();
      }
    },
  );

  const shownDots = (page: Page) =>
    page.locator(".hm-map-dots .hm-dot").evaluateAll((gs) =>
      gs
        .filter((g) => g.closest<HTMLElement>(".hm-map-layers")?.checkVisibility())
        .map((g) => {
          const b = (g.querySelector(".hm-dot-v") as Element).getBoundingClientRect();
          return {
            id: g.getAttribute("data-hm-r"),
            on: g.classList.contains("hm-on"),
            x: b.left + b.width / 2,
            y: b.top + b.height / 2,
          };
        }),
    );

  it("links hovering a country drawn as a dot to its tooltip, dot and bar list row", async () => {
    const page = await open("map-southeast-asia", 1440);
    const sgp = (await shownDots(page)).find((d) => d.id === "SGP");
    if (sgp === undefined) throw new Error("no SGP dot");
    await page.mouse.move(sgp.x, sgp.y);
    expect(await page.locator(".hm-tip-h").textContent()).toBe("Singapore");
    expect(await page.locator(".hm-map-list li.hm-on").getAttribute("data-hm-r")).toBe("SGP");
    expect((await shownDots(page)).find((d) => d.id === "SGP")?.on).toBe(true);
    await page.close();
  });

  for (const [engine, width] of [
    ["chromium", 1440],
    ["chromium", 390],
    ["webkit", 1440],
    ["webkit", 390],
  ] as const)
    it(`keeps a dot 8 px with a 24 px tap target in ${engine} at ${width} px`, async () => {
      const page = await open(
        "map-southeast-asia",
        width,
        true,
        undefined,
        engine === "webkit" ? safari : browser,
      );
      const sgp = (await shownDots(page)).find((d) => d.id === "SGP");
      if (sgp === undefined) throw new Error("no SGP dot");
      const marks = await page.evaluate(() =>
        [...document.querySelectorAll('.hm-map-dots [data-hm-r="SGP"] path')]
          .slice(0, 3)
          .map((p) => [p.getAttribute("stroke-width"), p.getAttribute("vector-effect")]),
      );
      expect(marks.map(([w]) => w)).toEqual(["24", expect.any(String), "8"]);
      expect(marks.every(([, v]) => v === "non-scaling-stroke")).toBe(true);
      for (const away of [14, 24, 40]) {
        await page.touchscreen.tap(sgp.x, sgp.y + away);
        expect(
          await page.evaluate(() =>
            document.querySelector(".hm-map-list li.hm-on")?.getAttribute("data-hm-r"),
          ),
          `${away} px away`,
        ).not.toBe("SGP");
      }
      const at = (await shownDots(page)).find((d) => d.id === "SGP") ?? sgp;
      await page.touchscreen.tap(at.x + 11, at.y);
      expect(await page.locator(".hm-map-list li.hm-on").getAttribute("data-hm-r")).toBe("SGP");
      expect(await page.locator(".hm-tip-h").textContent()).toBe("Singapore");
      await page.close();
    });

  it("anchors the keyboard tooltip on the visible dot, and on the row for a country not drawn", async () => {
    const tipAt = (page: Page) =>
      page.evaluate(() => {
        const tip = document.querySelector<HTMLElement>(".hm-tip");
        return tip === null || tip.style.display === "none"
          ? null
          : { left: tip.style.left, top: tip.style.top };
      });
    const step = async (page: Page, id: string) => {
      await page.locator("svg[data-hm-kind=map] >> visible=true").focus();
      for (let i = 0; i < 80; i++) {
        await page.keyboard.press("ArrowDown");
        if ((await page.locator(".hm-map-list li.hm-on").getAttribute("data-hm-r")) === id) return;
      }
      throw new Error(`never reached ${id}`);
    };
    const sea = await open("map-southeast-asia", 390);
    await step(sea, "SGP");
    expect(await sea.locator(".hm-tip-h").textContent()).toBe("Singapore");
    expect(await tipAt(sea)).not.toEqual({ left: "0px", top: "0px" });
    await sea.close();
    const latam = await open("map-latin-america", 1440);
    await step(latam, "VEN");
    const atVenezuela = await tipAt(latam);
    await step(latam, "BVT");
    const atBouvet = await tipAt(latam);
    expect(atBouvet === null || atBouvet.top !== atVenezuela?.top).toBe(true);
    if (atBouvet !== null)
      expect(await latam.locator(".hm-tip-h").textContent()).toBe("Bouvet Island");
    expect(await latam.locator(".hm-map .hm-sr[aria-live]").textContent()).toContain(
      "Bouvet Island",
    );
    await latam.close();
  });

  it("gives a pointer between two close dots to the nearer one", async () => {
    const page = await open("map-latin-america", 1440);
    const dots = await shownDots(page);
    const pair = dots
      .flatMap((a, i) => dots.slice(i + 1).map((b) => [a, b] as const))
      .map(([a, b]) => ({ a, b, d: Math.hypot(a.x - b.x, a.y - b.y) }))
      .filter((p) => p.d > 6 && p.d < 20)[0];
    if (pair === undefined) throw new Error("no close pair of dots");
    const ids = new Set<string | null>();
    for (const share of [0.3, 0.7]) {
      const x = pair.a.x + (pair.b.x - pair.a.x) * share;
      const y = pair.a.y + (pair.b.y - pair.a.y) * share;
      const nearest = [...dots].sort(
        (p, q) => Math.hypot(p.x - x, p.y - y) - Math.hypot(q.x - x, q.y - y),
      )[0];
      await page.mouse.move(x, y);
      const on = await page.locator(".hm-map-list li.hm-on").getAttribute("data-hm-r");
      expect(on).toBe(nearest?.id);
      ids.add(on);
    }
    expect(ids.size).toBe(2);
    await page.close();
  });

  it("opens the tooltip on a tap at 390 px", async () => {
    const page = await open("map-us-rate", 390, true);
    const tx = await box(page, 'svg[data-hm-kind=map] [data-hm-r="TX"]');
    await page.touchscreen.tap(tx.x + tx.width / 2, tx.y + tx.height / 2);
    expect(await page.locator(".hm-tip-h").textContent()).toBe("Texas");
    expect(await page.locator(".hm-hover path").count()).toBe(2);
    await page.close();
  });

  it("opens the tooltip and highlights the region on a bar list tap at 390 px", async () => {
    const page = await open("map-us-rate", 390, true);
    const row = page.locator('.hm-map-list li[data-hm-r="TX"]');
    await row.scrollIntoViewIfNeeded();
    const b = await box(page, '.hm-map-list li[data-hm-r="TX"]');
    await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
    expect(await page.locator(".hm-tip-h").textContent()).toBe("Texas");
    expect(await page.locator(".hm-map-list li.hm-on").getAttribute("data-hm-r")).toBe("TX");
    expect(await page.locator(".hm-hover path").count()).toBe(2);
    await page.close();
  });

  it("steps through regions from the keyboard without a bar list", async () => {
    const page = await open("map-us-linear-alone", 1440);
    expect(await page.locator(".hm-map-list").count()).toBe(0);
    await page.locator("svg[data-hm-kind=map]").focus();
    await page.keyboard.press("ArrowDown");
    expect(await page.locator(".hm-tip-h").textContent()).toBeTruthy();
    expect(await page.locator(".hm-map .hm-sr[aria-live]").textContent()).toContain("#1 of");
    await page.close();
  });

  it.each([
    ["map-us-rate", 1440],
    ["map-world-rate", 1440],
    ["map-us-rate", 390],
    ["map-world-rate", 390],
  ] as const)(
    "%s at %i px: every bar starts at the same x and longer bars mean larger values",
    async (name, width) => {
      const page = await open(name, width);
      const rows = await page.$$eval(".hm-map-list li", (items) =>
        items.map((li) => {
          const part = (c: string) => li.querySelector(c)?.getBoundingClientRect();
          const label = li.querySelector(".hm-ml-n") as HTMLElement;
          return {
            bar: part(".hm-ml-bar")?.left,
            track: part(".hm-ml-bar")?.width,
            fill: part(".hm-ml-bar i")?.width ?? 0,
            value: part(".hm-ml-v")?.right,
            rank: Number(li.querySelector(".hm-ml-k")?.textContent),
            truncated: label.scrollWidth > label.clientWidth,
            title: label.title === label.textContent,
          };
        }),
      );
      expect(rows.length).toBeGreaterThan(5);
      for (const key of ["bar", "track", "value"] as const)
        expect(new Set(rows.map((r) => Math.round((r[key] as number) * 10))).size, key).toBe(1);
      for (let i = 1; i < rows.length; i++) {
        const [a, b] = [rows[i - 1], rows[i]] as [(typeof rows)[number], (typeof rows)[number]];
        expect(b.fill).toBeLessThanOrEqual(a.fill + 0.5);
        expect(b.rank).toBeGreaterThanOrEqual(a.rank);
      }
      expect(rows.every((r) => r.title)).toBe(true);
      await page.close();
    },
  );

  it.each([
    ["map-us-tiles-square", 1440, false],
    ["map-us-tiles-hex", 1440, false],
    ["map-us-tiles-narrow", 390, true],
  ] as const)(
    "%s at %i px: labelled tiles that link to the tooltip and the bar list",
    async (name, width, touch) => {
      const page = await open(name, width, touch);
      expect(await page.locator("svg[data-hm-kind=map] .hm-regions [data-hm-r]").count()).toBe(52);
      const labels = await page.locator(".hm-map-tiles text >> visible=true").allTextContents();
      expect(labels).toHaveLength(52);
      expect(labels).toContain("TX");
      const tx = await box(page, 'svg[data-hm-kind=map] [data-hm-r="TX"]');
      if (touch) await page.touchscreen.tap(tx.x + tx.width / 2, tx.y + tx.height / 2);
      else await page.mouse.move(tx.x + tx.width / 2, tx.y + tx.height / 2);
      expect(await page.locator(".hm-tip-h").textContent()).toBe("Texas");
      expect(await page.locator(".hm-map-list li.hm-on").getAttribute("data-hm-r")).toBe("TX");
      await page.close();
    },
  );

  it.each(["map-us-tiles-square", "map-us-tiles-hex"])(
    "%s on the narrowest card, span 3 at 1024 px, keeps every state code",
    async (name) => {
      const page = await open(name, 1024, false, (b) => ({ ...b, span: 3 }));
      expect(await page.locator(".hm-map-tiles text >> visible=true").count()).toBe(52);
      await page.close();
    },
  );

  it.each(["light", "dark"] as const)(
    "tile codes have no halo and reach WCAG AA on their own tile in the %s theme",
    async (scheme) => {
      for (const name of ["map-us-tiles-square", "map-us-tiles-hex", "map-us-tiles-narrow"]) {
        const page = await open(name, 1440);
        await page.emulateMedia({ colorScheme: scheme });
        const result = await page.evaluate(() => {
          const rgb = (c: string) => (c.match(/\d+(\.\d+)?/g) ?? []).slice(0, 3).map(Number);
          const lum = (c: string) => {
            const [r, g, b] = rgb(c).map((v) => {
              const x = v / 255;
              return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
            }) as [number, number, number];
            return 0.2126 * r + 0.7152 * g + 0.0722 * b;
          };
          const ratio = (a: string, b: string) => {
            const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
            return (hi + 0.05) / (lo + 0.05);
          };
          return [...document.querySelectorAll(".hm-map-tiles text")]
            .filter((t) => t.checkVisibility())
            .map((t) => {
              const tile = document.querySelector(
                `svg[data-hm-kind=map] [data-hm-r="${t.textContent}"]`,
              );
              const fill = tile ? getComputedStyle(tile).fill : "none";
              const text = getComputedStyle(t);
              return {
                id: t.textContent,
                stroke: text.stroke,
                ratio: fill.startsWith("rgb") ? ratio(text.fill, fill) : undefined,
              };
            });
        });
        expect(result).toHaveLength(52);
        expect(result.filter((l) => l.stroke !== "none")).toEqual([]);
        const filled = result.filter((l) => l.ratio !== undefined);
        expect(filled.length).toBeGreaterThan(40);
        expect(filled.filter((l) => (l.ratio as number) < 4.5)).toEqual([]);
        await page.close();
      }
    },
  );

  it("puts a tile map's empty-period message above the grid, not over it", async () => {
    const page = await open("map-us-tiles-narrow", 390, true, (b) => ({ ...b, regions: [] }));
    const message = await box(page, ".hm-map-empty");
    const grid = await box(page, "svg[data-hm-kind=map]");
    expect(message.y + message.height).toBeLessThanOrEqual(grid.y);
    await page.close();
  });

  it("keeps the note under the bar list beside the map", async () => {
    const page = await open("map-world-rate", 1440);
    const list = await box(page, ".hm-map-list");
    const note = await box(page, ".hm-map-note");
    expect(note.y).toBeGreaterThanOrEqual(list.y + list.height);
    await page.close();
  });

  it.each(["map-us-rate", "map-world-rate", "map-us-narrow", "map-us-tiles-narrow"])(
    "%s at 390 px: list under the map, no leader labels, nothing wider than the page",
    async (name) => {
      const page = await open(name, 390);
      const map = await box(page, "svg[data-hm-kind=map]");
      const list = await box(page, ".hm-map-list");
      expect(list.y).toBeGreaterThanOrEqual(map.y + map.height);
      expect(await page.locator(".hm-map-labels >> visible=true").count()).toBe(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        390,
      );
      await page.close();
    },
  );

  const hitPoint = async (page: Page, id: string) => {
    const point = await page.evaluate((region) => {
      const path = [...document.querySelectorAll(`.hm-map-hits [data-hm-r="${region}"] path`)].find(
        (p) => p.closest<HTMLElement>(".hm-map-layers")?.checkVisibility(),
      );
      const b = path?.getBoundingClientRect();
      return b ? { x: b.left + b.width / 2, y: b.top + b.height / 2 } : undefined;
    }, id);
    if (point === undefined) throw new Error(`no fallback target for ${id}`);
    return point;
  };

  for (const [engine, width] of [
    ["chromium", 320],
    ["chromium", 390],
    ["webkit", 320],
    ["webkit", 390],
  ] as const)
    it(`gives a small region's 24 px fallback target to that region in ${engine} at ${width} px`, async () => {
      const engineBrowser = engine === "webkit" ? safari : browser;
      const us = await open("map-us-narrow", width, true, undefined, engineBrowser);
      for (const id of ["CT", "RI", "DC"]) {
        const at = await hitPoint(us, id);
        await us.touchscreen.tap(at.x, at.y);
        expect(await us.locator(".hm-map-list li.hm-on").getAttribute("data-hm-r"), id).toBe(id);
      }
      await us.close();
      const india = await open("map-india-states", width, false, undefined, engineBrowser);
      const delhi = await hitPoint(india, "IN-DL");
      await india.mouse.move(delhi.x + 11, delhi.y);
      expect(await india.locator(".hm-map-list li.hm-on").getAttribute("data-hm-r")).toBe("IN-DL");
      await india.mouse.move(delhi.x, delhi.y + 40);
      expect(await india.locator(".hm-map-list li.hm-on").getAttribute("data-hm-r")).not.toBe(
        "IN-DL",
      );
      await india.close();
    });

  it.each([
    ["map-france-regions", 320, 12],
    ["map-us-diverging", 320, 12],
    ["map-us-tiles-narrow", 320, 12],
    ["map-france-regions", 1024, 3],
    ["map-world-switch-narrow", 1024, 3],
  ] as const)(
    "%s at %i px, span %i: the legend keeps its text size and stays inside the card",
    async (name, width, span) => {
      const page = await open(name, width, false, (block) => ({ ...block, span }));
      const card = await box(page, ".hm-card");
      for (const part of [".hm-map-strip i", ".hm-map-ticks span"]) {
        const right = await page.$$eval(`${part} >> visible=true`, (els) =>
          Math.max(...els.map((e) => e.getBoundingClientRect().right)),
        );
        expect(right, part).toBeLessThanOrEqual(card.x + card.width + 0.5);
      }
      const ticks = await page.$$eval(".hm-map-ticks span", (spans) =>
        spans
          .filter((s) => s.checkVisibility())
          .map((s) => {
            const b = s.getBoundingClientRect();
            return {
              left: b.left,
              right: b.right,
              size: Number.parseFloat(getComputedStyle(s).fontSize),
            };
          }),
      );
      expect(Math.min(...ticks.map((t) => t.size))).toBeGreaterThanOrEqual(12);
      ticks.sort((a, b) => a.left - b.left);
      for (let i = 1; i < ticks.length; i++)
        expect(ticks[i]?.left).toBeGreaterThanOrEqual(ticks[i - 1]?.right as number);
      await page.close();
    },
  );

  it("names leader labels where a code isn't a familiar short form and keeps US postal codes", async () => {
    const leaders = async (name: string) => {
      const page = await open(name, 1440);
      const texts = await page.$$eval(".hm-map-labels .hm-leader", (groups) =>
        groups
          .filter((g) => g.checkVisibility())
          .map((g) => [...g.querySelectorAll("text")].map((t) => t.textContent).join(" ")),
      );
      await page.close();
      return texts;
    };
    expect(await leaders("map-india-states")).toEqual(
      expect.arrayContaining([
        "Chandigarh",
        "Delhi",
        "Lakshadweep",
        "Dadra and Nagar Haveli and Daman and Diu",
      ]),
    );
    expect(await leaders("map-us-rate")).toEqual(expect.arrayContaining(["CT", "RI", "DC"]));
  });

  it.each(["map-india-states", "map-us-rate"])(
    "%s at 1440 px: no leader label takes the pointer over a region",
    async (name) => {
      const page = await open(name, 1440);
      const stolen = await page.evaluate(() => {
        const svg = document.querySelector<SVGSVGElement>("svg[data-hm-kind=map]");
        const regions = [
          ...document.querySelectorAll<SVGPathElement>(
            "svg[data-hm-kind=map] .hm-regions path[data-hm-r]",
          ),
        ];
        const matrix = svg?.getScreenCTM()?.inverse();
        if (!svg || !matrix) return ["no map"];
        const out: string[] = [];
        for (const text of document.querySelectorAll(".hm-map-labels .hm-leader text")) {
          if (!text.checkVisibility()) continue;
          const b = text.getBoundingClientRect();
          for (let x = b.left + 1; x < b.right; x += 2)
            for (let y = b.top + 1; y < b.bottom; y += 2) {
              const p = new DOMPoint(x, y).matrixTransform(matrix);
              const under = regions.find((r) => r.isPointInFill(p));
              if (!under) continue;
              const hit = document.elementFromPoint(x, y)?.closest("[data-hm-r]");
              if (hit?.closest(".hm-leader"))
                out.push(`${under.dataset.hmR} at ${Math.round(x)},${Math.round(y)}`);
            }
        }
        return out;
      });
      expect(stolen).toEqual([]);
      await page.close();
    },
  );

  it("shows every break label on a wide legend", async () => {
    const page = await open("map-india-states", 1440);
    const shown = await page.$$eval(".hm-map-ticks span", (spans) =>
      spans.filter((s) => s.checkVisibility()).map((s) => s.textContent),
    );
    expect(shown).toHaveLength(4);
    await page.close();
  });

  for (const engine of ["chromium", "webkit"] as const)
    it(`makes each US inset frame its state's tap target in ${engine} at 390 px`, async () => {
      const page = await open(
        "map-us-narrow",
        390,
        true,
        undefined,
        engine === "webkit" ? safari : browser,
      );
      for (const [id, name] of [
        ["AK", "Alaska"],
        ["HI", "Hawaii"],
        ["PR", "Puerto Rico"],
      ] as const) {
        const frame = await box(page, `svg[data-hm-kind=map] .hm-inset-hit[data-hm-r="${id}"]`);
        await page.touchscreen.tap(frame.x + 2, frame.y + 2);
        expect(await page.locator(".hm-tip-h").textContent(), id).toBe(name);
      }
      await page.close();
    });

  it("makes a named inset frame its region's target and anchors the tooltip to the frame", async () => {
    const page = await open("map-japan-prefectures", 1440);
    const frame = await box(page, "svg[data-hm-kind=map] .hm-inset-hit");
    await page.mouse.move(frame.x + 2, frame.y + 2);
    expect(await page.locator(".hm-map-list li.hm-on").getAttribute("data-hm-r")).toBe("JP-47");
    expect(await page.locator(".hm-tip-h").textContent()).toBe("Okinawa");
    const tip = await box(page, ".hm-tip");
    await page.mouse.move(frame.x + frame.width - 2, frame.y + frame.height - 2);
    expect(await box(page, ".hm-tip")).toEqual(tip);
    await page.close();
  });

  it.each([
    ["map-japan-prefectures", "JP-47", "Okinawa"],
    ["map-india-states", "IN-DL", "Delhi"],
  ] as const)(
    "%s: the keyboard reaches %s without rows through its frame or label",
    async (name, id, label) => {
      const page = await open(name, 1440, false, (block) => ({
        ...block,
        regions: block.regions.filter((r) => r.id !== id),
      }));
      const steps = await page.evaluate(
        () =>
          (
            JSON.parse(document.querySelector(".hm-map > script")?.textContent ?? "{}") as {
              order: string[];
            }
          ).order,
      );
      expect(steps).toContain(id);
      await page.locator("svg[data-hm-kind=map]").first().focus();
      const heard: string[] = [];
      for (let i = 0; i < steps.length; i++) {
        await page.keyboard.press("ArrowDown");
        heard.push((await page.locator(".hm-map .hm-sr[aria-live]").textContent()) ?? "");
      }
      expect(heard).toContain(`${label}, No data`);
      await page.close();
    },
  );
});

describe("symbol map in a browser", () => {
  it("links hovering a circle to its tooltip, region outline, circle and bar list row", async () => {
    const page = await open("map-us-symbols", 1440);
    const tx = await box(page, '.hm-map-symbols [data-hm-r="TX"] >> visible=true');
    await page.mouse.move(tx.x + tx.width / 2, tx.y + tx.height / 2);
    expect(await page.locator(".hm-tip-h").textContent()).toBe("Texas");
    expect(await page.locator(".hm-map-list li.hm-on").getAttribute("data-hm-r")).toBe("TX");
    expect(await page.locator(".hm-hover path").count()).toBe(2);
    expect(
      await page.locator(".hm-map-symbols .hm-sym.hm-on >> visible=true").getAttribute("data-hm-r"),
    ).toBe("TX");
    await page.mouse.move(2, 2);
    expect(await page.locator(".hm-sym.hm-on").count()).toBe(0);
    await page.close();
  });

  it("draws larger circles first, so the smaller of two overlapping circles takes the pointer", async () => {
    const page = await open("map-us-symbols", 1440);
    const circles = await page.evaluate(() =>
      [...document.querySelectorAll<SVGCircleElement>(".hm-map-symbols .hm-sym")]
        .map((c) => ({
          id: c.getAttribute("data-hm-r") ?? "",
          r: c.r.baseVal.value,
          box: c.getBoundingClientRect(),
        }))
        .filter((c) => c.box.width > 0)
        .map(({ id, r, box }) => ({ id, r, x: box.x + box.width / 2, y: box.y + box.height / 2 })),
    );
    expect(circles.length).toBeGreaterThan(40);
    expect(circles.map((c) => c.r)).toEqual(circles.map((c) => c.r).sort((a, b) => b - a));
    const covered = circles.find((big, i) =>
      circles.slice(i + 1).some((small) => Math.hypot(small.x - big.x, small.y - big.y) < big.r),
    );
    expect(covered).toBeDefined();
    const small = circles.find(
      (c, i) =>
        i > circles.indexOf(covered as (typeof circles)[number]) &&
        Math.hypot(c.x - (covered?.x ?? 0), c.y - (covered?.y ?? 0)) < (covered?.r ?? 0),
    ) as (typeof circles)[number];
    await page.mouse.move(small.x, small.y);
    expect(await page.locator(".hm-map-list li.hm-on").getAttribute("data-hm-r")).toBe(small.id);
    await page.close();
  });

  it("keeps the key's circles the size of the map's at any phone width", async () => {
    const two =
      (a: number, b: number) =>
      (m: MapData): MapData => ({
        ...m,
        regions: [
          { id: "CA", value: a, rank: 1 },
          { id: "TX", value: b, rank: 2 },
        ],
      });
    for (const width of [1440, 390, 330, 290]) {
      const page = await open("map-us-symbols", width, false, two(1_000_000, 250_000));
      const map = await box(page, '.hm-map-symbols [data-hm-r="CA"] >> visible=true');
      const key = await box(page, ".hm-map-key circle >> visible=true >> nth=0");
      expect(Math.abs(map.width - key.width), String(width)).toBeLessThan(1);
      const labels = page.locator(".hm-map-keylabels >> visible=true").locator("span");
      expect(await labels.allTextContents()).toEqual(["$1M", "$200K", "$50K"]);
      for (const size of await labels.evaluateAll((els) =>
        els.map((e) => e.getBoundingClientRect().height),
      ))
        expect(size, String(width)).toBeGreaterThanOrEqual(12);
      expect(
        await labels.evaluateAll((els) => els.map((e) => getComputedStyle(e).fontSize)),
      ).toEqual(["12px", "12px", "12px"]);
      await page.close();
    }
  });

  it("labels a sub-dollar key with the values its circles stand for", async () => {
    const page = await open("map-us-symbols", 1440, false, (m) => ({
      ...m,
      regions: [
        { id: "CA", value: 0.5, rank: 1 },
        { id: "TX", value: 0.125, rank: 2 },
      ],
    }));
    expect(
      await page.locator(".hm-map-keylabels >> visible=true").locator("span").allTextContents(),
    ).toEqual(["$0.5", "$0.1", "$0.02"]);
    await page.close();
  });

  it("opens the tooltip on a tap at 390 px, with a key that fits the card", async () => {
    const page = await open("map-us-symbols", 390, true);
    const ca = await box(page, '.hm-map-symbols [data-hm-r="CA"] >> visible=true');
    await page.touchscreen.tap(ca.x + ca.width / 2, ca.y + ca.height / 2);
    expect(await page.locator(".hm-tip-h").textContent()).toBe("California");
    const key = await box(page, ".hm-map-keyset >> visible=true");
    const card = await box(page, ".hm-map");
    expect(key.x + key.width).toBeLessThanOrEqual(card.x + card.width);
    await page.close();
  });
});

describe("map that switches values in a browser", () => {
  const shown = ".hm-grain-panel:not([hidden])";

  it("shows one metric at a time, with its own key, list and tooltip", async () => {
    const page = await open("map-world-switch", 1440);
    const buttons = page.locator(".hm-map-card .hm-seg button");
    expect(await buttons.allTextContents()).toEqual([
      "Payment volume",
      "Authorization rate",
      "Chargeback rate",
    ]);
    expect(await page.locator(`${shown} svg[data-hm-kind=map]`).count()).toBe(1);
    const firstLegend = await page.locator(`${shown} .hm-map-classes`).innerHTML();
    await buttons.nth(1).click();
    expect(await buttons.nth(1).getAttribute("aria-checked")).toBe("true");
    expect(await page.locator(".hm-card-head p span:not([hidden])").textContent()).toContain(
      "Authorization rate by country",
    );
    expect(await page.locator(`${shown} .hm-map-classes`).innerHTML()).not.toBe(firstLegend);
    const usa = await box(page, `${shown} svg[data-hm-kind=map] [data-hm-r="USA"]`);
    await page.mouse.move(usa.x + usa.width / 2, usa.y + usa.height / 2);
    const tip = page.locator(`${shown} .hm-tip`);
    expect(await tip.locator(".hm-tip-h").textContent()).toBe("United States");
    expect(await tip.locator(".hm-tip-n").textContent()).toBe("Authorization rate");
    expect(await page.locator(`${shown} .hm-map-list li.hm-on`).getAttribute("data-hm-r")).toBe(
      "USA",
    );
    await page.close();
  });

  it("keeps the legend and the map in place when the metric changes", async () => {
    for (const [name, width] of [
      ["map-world-switch", 1440],
      ["map-world-switch-narrow", 390],
    ] as const) {
      const page = await open(name, width);
      const boxes = async () =>
        Promise.all([".hm-map-classes", ".hm-map-frame"].map((s) => box(page, `${shown} ${s}`)));
      const first = await boxes();
      const buttons = page.locator(".hm-map-card .hm-seg button");
      for (const i of [1, 2]) {
        await buttons.nth(i).click();
        expect(await boxes(), `${name} metric ${i}`).toEqual(first);
      }
      await page.close();
    }
  });

  it("moves between metrics from the keyboard", async () => {
    const page = await open("map-world-switch", 1440);
    await page.locator(".hm-map-card .hm-seg button").first().focus();
    await page.keyboard.press("ArrowLeft");
    expect(await page.locator(".hm-seg button[aria-checked=true]").textContent()).toBe(
      "Chargeback rate",
    );
    expect(await page.locator(`${shown} .hm-map-list`).getAttribute("aria-label")).toBe(
      "Chargeback rate, ranked",
    );
    await page.close();
  });

  it("keeps the chosen metric in the URL and opens a shared link on it", async () => {
    const html = pageHtml(variant("map-world-switch"));
    const at = async (query: string, engine: Browser = browser) => {
      const page = await engine.newPage({ viewport: { width: 1440, height: 1000 } });
      await page.route("http://hm.test/**", (route) =>
        route.fulfill({ contentType: "text/html", body: html }),
      );
      await page.goto(`http://hm.test/${query}`);
      await page.addScriptTag({ path: RUNTIME });
      return page;
    };
    const search = (page: Page) => page.evaluate(() => location.search);
    const checked = (page: Page) =>
      page.locator(".hm-map-card .hm-seg button[aria-checked=true]").textContent();

    const page = await at("");
    const buttons = page.locator(".hm-map-card .hm-seg button");
    await buttons.nth(2).click();
    expect(await search(page)).toBe("?metric.map_payments=chargeback_rate");
    await buttons.nth(0).click();
    expect(await search(page)).toBe("");
    await page.close();

    const shared = await at("?metric.map_payments=auth_rate");
    expect(await checked(shared)).toBe("Authorization rate");
    expect(await shared.locator(`${shown} .hm-map-list`).getAttribute("aria-label")).toBe(
      "Authorization rate, ranked",
    );
    await shared.close();

    const stale = await at(
      "?metric.map_payments=chargeback_rate&metric.map_payments=gone&metric.nothing=auth_rate",
    );
    expect(await checked(stale)).toBe("Chargeback rate");
    expect(await search(stale)).toBe("?metric.map_payments=chargeback_rate");
    await stale.close();

    const encoded = await at(
      "?metric%2Emap_payments=auth_rate&metric.map_payments=gone&metric%2Enothing=auth_rate&keep%2Eme=1",
    );
    expect(await checked(encoded)).toBe("Authorization rate");
    expect(await search(encoded)).toBe("?metric.map_payments=auth_rate&keep%2Eme=1");
    await encoded.locator(".hm-map-card .hm-seg button").nth(0).click();
    expect(await search(encoded)).toBe("?keep%2Eme=1");
    await encoded.reload();
    await encoded.addScriptTag({ path: RUNTIME });
    expect(await checked(encoded)).toBe("Payment volume");
    await encoded.close();

    const lookalike = await at("?unrelated&?metric.map_payments=external&other%2Eparam=1");
    await lookalike.locator(".hm-map-card .hm-seg button").nth(1).click();
    expect(await search(lookalike)).toBe(
      "?unrelated&?metric.map_payments=external&other%2Eparam=1&metric.map_payments=auth_rate",
    );
    await lookalike.close();

    for (const engine of [browser, safari]) {
      const leading = await at("??metric.map_payments=external&bare&other%2Eparam=1", engine);
      await leading.locator(".hm-map-card .hm-seg button").nth(1).click();
      expect(await search(leading)).toBe(
        "??metric.map_payments=external&bare&other%2Eparam=1&metric.map_payments=auth_rate",
      );
      await leading.close();

      const exposed = await at(
        "?metric.map_payments=gone&?metric.map_payments=external&bare",
        engine,
      );
      expect(await search(exposed)).toBe("??metric.map_payments=external&bare");
      expect(await checked(exposed)).toBe("Payment volume");
      await exposed.close();
    }

    const explicit = await at("?metric.map_payments=payment_volume");
    expect(await checked(explicit)).toBe("Payment volume");
    expect(await search(explicit)).toBe("");
    await explicit.close();
  });

  it("follows the metric in the address on Back and Forward within the page", async () => {
    const html = pageHtml(variant("map-world-switch"));
    for (const engine of [browser, safari]) {
      const page = await engine.newPage({ viewport: { width: 1440, height: 1000 } });
      await page.route("http://hm.test/**", (route) =>
        route.fulfill({ contentType: "text/html", body: html }),
      );
      await page.goto("http://hm.test/");
      await page.addScriptTag({ path: RUNTIME });
      const checked = () =>
        page.locator(".hm-map-card .hm-seg button[aria-checked=true]").textContent();
      await page.evaluate(() => {
        location.hash = "detail";
      });
      await page.locator(".hm-map-card .hm-seg button").nth(1).click();
      expect(await page.evaluate(() => location.search)).toBe("?metric.map_payments=auth_rate");
      await page.goBack();
      expect(await page.evaluate(() => location.search)).toBe("");
      expect(await checked()).toBe("Payment volume");
      expect(await page.locator(`${shown} .hm-map-list`).getAttribute("aria-label")).toBe(
        "Payment volume, ranked",
      );
      await page.goForward();
      expect(await checked()).toBe("Authorization rate");
      await page.close();
    }
  });

  it("keeps the switch in the card head at 390 px", async () => {
    const page = await open("map-world-switch-narrow", 390, true);
    const card = await box(page, ".hm-map-card");
    const seg = await box(page, ".hm-map-card .hm-seg");
    expect(seg.x + seg.width).toBeLessThanOrEqual(card.x + card.width);
    await page.locator(".hm-map-card .hm-seg button").nth(2).tap();
    expect(await page.locator(".hm-card-head h2 span:not([hidden])").textContent()).toBe(
      "Chargeback rate by country",
    );
    await page.close();
  });

  it("shows a painted keyboard focus indicator inside the cropped frame", async () => {
    const page = await open("map-europe", 1440);
    const frame = page.locator(".hm-map-frame");
    const svg = page.locator("svg[data-hm-kind=map]");
    const f = await box(page, ".hm-map-frame");
    const clip = {
      x: Math.floor(f.x) - 5,
      y: Math.floor(f.y) - 5,
      width: Math.ceil(f.width) + 10,
      height: Math.ceil(f.height) + 10,
    };
    const paints = async () => {
      const before = await page.screenshot({ clip });
      await svg.focus();
      expect(await svg.evaluate((e) => e.matches(":focus-visible"))).toBe(true);
      const after = await page.screenshot({ clip });
      await svg.evaluate((e) => (e as SVGSVGElement).blur());
      return !before.equals(after);
    };
    expect(await frame.evaluate((e) => getComputedStyle(e).overflow)).toBe("hidden");
    expect(await paints()).toBe(true);
    await page.close();
  });

  it("folds a split region that has no rows for the selected metric", async () => {
    const eu27 = (variant("map-europe-narrow").blocks[0] as MapData).focus;
    if (eu27 === undefined) throw new Error("map-europe-narrow has no focus");
    const northern = focusGeography(WORLD_COUNTRIES, eu27).regions.find((g) => g.id === "CYN");
    if (northern === undefined) throw new Error("CYN missing");
    const shown = ".hm-grain-panel:not([hidden])";
    const hover = async (page: Page) => {
      const [x, y] = await page
        .locator(`${shown} svg[data-hm-kind=map]`)
        .evaluate((e, [px, py]) => {
          const p = new DOMPoint(px, py).matrixTransform(
            (e as SVGSVGElement).getScreenCTM() ?? undefined,
          );
          return [p.x, p.y];
        }, northern.label);
      await page.mouse.move(x ?? 0, y ?? 0);
      return page.locator(".hm-tip-h:visible").textContent();
    };
    const page = await open("map-world-switch", 1440, false, (b) => {
      const [first, second] = b.values ?? [];
      if (first === undefined || second === undefined) throw new Error("two metrics");
      const row = { ...(first.regions[0] as MapData["regions"][number]), id: "CYP" };
      const values = [
        { ...first, regions: [row, { ...row, id: "CYN" }] },
        {
          ...second,
          regions: [{ ...(second.regions[0] as MapData["regions"][number]), id: "CYP" }],
        },
      ];
      return { ...b, ...values[0], focus: eu27, values };
    });
    expect(await hover(page)).toBe("Northern Cyprus");
    await page.locator(".hm-seg button").nth(1).click();
    expect(await page.locator(`${shown} path[data-hm-r="CYN"]`).count()).toBe(0);
    expect(await hover(page)).toBe("Cyprus");
    await page.close();
  });
});
