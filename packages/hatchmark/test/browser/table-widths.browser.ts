/// <reference lib="dom" />
import { readFile } from "node:fs/promises";
import { FONT_FILES, renderDashboardPage } from "@hatchmark/render/index.js";
import { type Browser, chromium, type Page, webkit } from "playwright";
import { expect, it } from "vitest";
import { dashboard } from "../../gallery/fixtures.js";
import { printGeometry } from "../../src/cli/commands/render.js";

const CJK = "東京大阪京都横浜名古屋ソウル台北上海北京香港シンガポール";
const word = "W".repeat(96);
const equal = [
  "W".repeat(23) + " alpine stores sell skis in winter",
  "Short words fit more lines with many small terms laid end to end in the test",
];
const near = [
  "W".repeat(22) + " long tail word sample sample",
  "Short token words make this other fairly long value wrap",
];
const long =
  "Stormline 3-layer waterproof breathable shell jacket with pit zips, a helmet-compatible hood and recycled insulation, women's tall";
const cases = {
  short: {
    span: 12,
    keys: [
      ["WA", "CA"],
      ["NY", "US"],
    ],
  },
  near: { span: 12, keys: [near] },
  inner: {
    span: 12,
    keys: [
      [
        near[0] as string,
        "Short token words make this other fairly long value wrap ".repeat(2).trim(),
      ],
    ],
  },
  weighted: { span: 9, keys: [equal] },
  phone: {
    span: 12,
    keys: [
      [CJK, word],
      [123456789012345, "Numbers on row two"],
      ["Channel", CJK.repeat(2)],
    ],
  },
  print: {
    span: 12,
    keys: [
      [word, "Direct sales"],
      ["North Dakota", "Retail sales"],
    ],
  },
  many: {
    span: 12,
    keys: Array.from({ length: 1000 }, (_, i) => [`${near[0]} ${i}`, `${near[1]} ${i}`]),
  },
};
type Case = keyof typeof cases;
async function open(browser: Browser, name: Case, width: number, dark: boolean) {
  const context = await browser.newContext({
    viewport: { width, height: 900 },
    colorScheme: dark ? "dark" : "light",
  });
  const assets = new URL("../../assets/", import.meta.url);
  const fixture = cases[name];
  const data = dashboard(name, name, [
    {
      type: "table",
      id: name,
      title: "Review " + name,
      span: fixture.span,
      by: [
        { column: "first", label: "First" },
        { column: "second", label: "Second" },
      ],
      metrics: ["revenue", "orders"],
      percentOfTotal: [],
      rowCount: fixture.keys.length,
      rows: fixture.keys.map((keys, i) => ({
        keys,
        values: { revenue: 1110 + i * 100, orders: 45 + i * 5 },
      })),
      total: { values: { revenue: 9000, orders: 150 } },
    },
  ]);
  const html = renderDashboardPage(data, {
    assets: {
      runtime: "hatchmark.js",
      fonts: Object.fromEntries(FONT_FILES.map((f) => [f.file, f.file])),
    },
  });
  await context.route("http://127.0.0.1/**", async (route) => {
    const url = new URL(route.request().url());
    const name = url.pathname.slice(1);
    if (!name) {
      await route.fulfill({ contentType: "text/html", body: html });
      return;
    }
    const asset = name === "hatchmark.js" ? "runtime/" + name : "fonts/" + name;
    await route.fulfill({
      contentType: name.endsWith("woff2") ? "font/woff2" : "application/javascript",
      body: await readFile(new URL(asset, assets)),
    });
  });
  const page = await context.newPage();
  await page.goto("http://127.0.0.1/");
  await page.evaluate(() => document.fonts.ready.then(() => null));
  return { page, context };
}

async function widths(page: Page) {
  return page.locator("table.hm-table").evaluate((node) => {
    const t = node as HTMLTableElement;
    const cells = [...(t.tHead?.rows[0]?.cells ?? [])];
    const keys = cells
      .filter((c) => c.matches(".hm-key"))
      .map((th) => {
        const spans = [...(t.tBodies[0]?.rows ?? [])]
          .map((row) => row.cells[th.cellIndex]?.querySelector<HTMLElement>("span"))
          .filter((span): span is HTMLElement => span !== null && span !== undefined);
        const btn = th.querySelector("button")!;
        const cs = getComputedStyle(th);
        const natural = (element: HTMLElement) => {
          const probe = element.cloneNode(true) as HTMLElement;
          probe.style.cssText =
            "position:absolute;width:max-content;max-width:none;white-space:nowrap;visibility:hidden";
          element.after(probe);
          const width = probe.getBoundingClientRect().width;
          probe.remove();
          return width;
        };
        return {
          width: th.getBoundingClientRect().width,
          natural:
            Math.max(btn.getBoundingClientRect().width, ...spans.map(natural)) +
            parseFloat(cs.paddingLeft) +
            parseFloat(cs.paddingRight),
          wraps: spans.some(
            (s) => s.clientHeight > parseFloat(getComputedStyle(s).lineHeight) * 1.5,
          ),
        };
      });
    const metrics = cells
      .filter((c) => !c.matches(".hm-key"))
      .reduce((sum, c) => sum + c.getBoundingClientRect().width, 0);
    return { keys, metrics, room: t.parentElement!.clientWidth };
  });
}

for (const engine of [chromium, webkit]) {
  for (const fixture of ["short", "near", "inner", "weighted", "phone", "print"] as const) {
    it(engine.name() + " " + fixture, async () => {
      const browser = await engine.launch();
      try {
        const geometry = printGeometry({ width: 816, height: 1056 }, false);
        const width = fixture === "phone" ? 390 : fixture === "print" ? geometry.viewport : 1024;
        const { page } = await open(browser, fixture, width, false);
        if (fixture === "print") {
          await page.setViewportSize({ width, height: Math.floor(geometry.pageHeight) });
          await page.emulateMedia({ media: "print" });
          const src = await readFile("packages/hatchmark/src/cli/commands/render.ts", "utf8");
          const fitScript = src.split("const FIT_SCRIPT = \u0060")[1]!.split("\u0060;")[0]!;
          const fit = (await page.evaluate(
            fitScript + "(" + geometry.pageHeight + ',0.8,"The dashboard shows the whole table.")',
          )) as {
            tables: { omitted: string[] }[];
          };
          expect(fit.tables.flatMap((x) => x.omitted)).not.toContain("");
          return;
        }
        if (fixture === "phone") {
          const extent = await page
            .locator(".hm-table tbody tr:first-child td.hm-fill span:not(.hm-m)")
            .evaluate((s) => {
              const range = document.createRange();
              range.selectNodeContents(s);
              return (
                range.getBoundingClientRect().right - s.closest("td")!.getBoundingClientRect().right
              );
            });
          expect(extent).toBeLessThan(1);
          return;
        }
        const {
          keys: [a, b],
          metrics,
          room,
        } = await widths(page);
        if (!a || !b) throw new Error("Missing key columns");
        if (fixture === "short") {
          expect(a.width - a.natural).toBeCloseTo(0, 0);
          expect(b.width).toBeGreaterThan(b.natural);
          expect(a.width + b.width + metrics).toBeCloseTo(room, 0);
          expect([a.wraps, b.wraps]).toEqual([false, false]);
        } else if (fixture === "near") {
          expect(a.natural + b.natural + metrics).toBeLessThan(room);
          expect([a.wraps, b.wraps]).toEqual([false, false]);
        } else {
          expect(a.natural + b.natural + metrics).toBeGreaterThan(room);
          expect(
            Math.abs(a.width / (a.width + b.width) - a.natural / (a.natural + b.natural)),
          ).toBeLessThan(0.04);
        }
      } finally {
        await browser.close();
      }
    });
  }
}

it("chromium fits the key columns of a 1,000-row table without a layout per row", async () => {
  const browser = await chromium.launch();
  try {
    const { page, context } = await open(browser, "many", 1024, false);
    const cdp = await context.newCDPSession(page);
    await cdp.send("Performance.enable");
    const layouts = async () => {
      const { metrics } = await cdp.send("Performance.getMetrics");
      return metrics.find((m) => m.name === "LayoutCount")?.value ?? 0;
    };
    const before = await layouts();
    await page.setViewportSize({ width: 1000, height: 900 });
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => setTimeout(done))));
    expect(
      await page.locator("table.hm-table").evaluate((t) => t.classList.contains("hm-shrink")),
    ).toBe(true);
    expect((await layouts()) - before).toBeLessThan(20);
    const {
      keys: [a, b],
    } = await widths(page);
    if (!a || !b) throw new Error("Missing key columns");
    expect(
      Math.abs(a.width / (a.width + b.width) - a.natural / (a.natural + b.natural)),
    ).toBeLessThan(0.04);
  } finally {
    await browser.close();
  }
});

it("chromium native clipboard", async () => {
  const browser = await chromium.launch();
  try {
    const { page } = await open(browser, "short", 1440, false);
    await page.evaluate(() => {
      const target = document.createElement("div");
      target.contentEditable = "true";
      document.body.append(target);
      target.addEventListener("paste", (event) => {
        event.preventDefault();
        const data = event.clipboardData!;
        const rich = new DOMParser().parseFromString(data.getData("text/html"), "text/html");
        target.textContent = JSON.stringify({
          plain: data.getData("text/plain").split("\n")[0],
          rich: [...rich.querySelectorAll("thead th")].map((c) => c.textContent?.trim()),
        });
      });
      target.id = "clipboard-probe";
      const range = document.createRange();
      range.selectNodeContents(document.querySelector("table.hm-table")!);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
      document.execCommand("copy");
      target.focus();
    });
    await page.keyboard.press(process.platform === "darwin" ? "Meta+v" : "Control+v");
    const pasted = JSON.parse((await page.locator("#clipboard-probe").textContent())!);
    expect(pasted.plain).toBe("First\tSecond\tRevenue\tOrders");
    expect(pasted.rich).toEqual(["First", "Second", "Revenue", "Orders"]);
  } finally {
    await browser.close();
  }
});

async function longKey(browser: Browser, keys: string[]) {
  const context = await browser.newContext({ viewport: { width: 390, height: 900 } });
  const page = await context.newPage();
  const by = [
    { column: "category", label: "Category" },
    { column: "product", label: "Product" },
  ].slice(-keys.length);
  const data = dashboard("long", "long", [
    {
      type: "table",
      id: "long",
      title: "Long key",
      span: 12,
      by,
      metrics: ["revenue"],
      percentOfTotal: [],
      rowCount: 1,
      rows: [{ keys, values: { revenue: 1 } }],
    },
  ]);
  await page.setContent(
    renderDashboardPage(data, { assets: { runtime: "hatchmark.js", fonts: {} } }),
  );
  return page;
}

const keyLines = (page: Page) =>
  page.locator(".hm-table tbody .hm-fill span:not(.hm-m):not(.hm-sr)").evaluate((s) => ({
    lines: s.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(s).lineHeight),
    clamp: getComputedStyle(s).webkitLineClamp,
    hidden: s.scrollHeight > s.clientHeight + 1,
  }));

for (const engine of [chromium, webkit]) {
  it(engine.name() + " shows every line of a grouped key that needs more than two", async () => {
    const browser = await engine.launch();
    try {
      const span = await keyLines(await longKey(browser, ["Outerwear", long]));
      expect(span.lines).toBeGreaterThan(2.5);
      expect(span.hidden).toBe(false);
    } finally {
      await browser.close();
    }
  });

  it(
    engine.name() + " keeps the two-line key of a single-key table on screen and in print",
    async () => {
      const browser = await engine.launch();
      try {
        const page = await longKey(browser, [long]);
        for (const media of ["screen", "print"] as const) {
          await page.emulateMedia({ media });
          const span = await keyLines(page);
          expect(span.clamp).toBe("2");
          expect(span.lines).toBeLessThan(2.5);
        }
      } finally {
        await browser.close();
      }
    },
  );
}
