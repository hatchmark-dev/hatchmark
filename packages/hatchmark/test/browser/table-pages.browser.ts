/// <reference lib="dom" />
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { TableData } from "@hatchmark/render/compiler/dashboard-data.js";
import { FONT_FILES, renderDashboardPage } from "@hatchmark/render/index.js";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dashboard } from "../../gallery/fixtures.js";
import { TABLE_PAGES, TABLE_PAGES_GROUPS } from "../../gallery/tables.js";
import { buildProject, removeProjects, writeExample } from "../node/fixture.js";

let browser: Browser;
let root: string;

const { bars: _bars, ...PLAIN } = TABLE_PAGES;
const ACCENTS: TableData = {
  ...PLAIN,
  percentOfTotal: [],
  id: "accents",
  title: "Revenue by city",
  by: [{ column: "city", label: "City" }],
  rowsPerPage: 5,
  rows: [
    "Zürich",
    "São Paulo",
    "Montréal",
    "Québec City",
    "Kraków",
    "Reykjavík",
    "Austin",
    "Denver",
  ].map((city, i) => ({ keys: [city], values: { revenue: 9000 - i * 1000, orders: 90 - i * 10 } })),
  rowCount: 8,
  total: { values: { revenue: 44_000, orders: 440 } },
};

beforeAll(async () => {
  root = await writeExample(
    {},
    {
      paged: {
        title: "Paged",
        period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
        filters: [{ type: "select", id: "region", label: "Region", column: "region" }],
        blocks: [
          { type: "kpi", id: "revenue", metric: "revenue" },
          { type: "bar", id: "by_channel", metrics: ["revenue"], by: "channel" },
          {
            type: "table",
            id: "countries",
            by: ["country"],
            metrics: ["revenue", "orders"],
            rowsPerPage: 5,
            search: true,
          },
          { type: "map", id: "world", geo: "world-countries", region: "country", value: "revenue" },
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

async function open(
  tables: TableData[],
  options: { width?: number; dark?: boolean; query?: string; script?: boolean } = {},
): Promise<Page> {
  const context = await browser.newContext({
    viewport: { width: options.width ?? 1280, height: 900 },
    colorScheme: options.dark ? "dark" : "light",
    javaScriptEnabled: options.script ?? true,
  });
  const assets = new URL("../../assets/", import.meta.url);
  const html = renderDashboardPage(dashboard("pages", "Pages", tables), {
    assets: {
      runtime: "hatchmark.js",
      fonts: Object.fromEntries(FONT_FILES.map((f) => [f.file, f.file])),
    },
  });
  await context.route("http://127.0.0.1/**", async (route) => {
    const name = new URL(route.request().url()).pathname.slice(1);
    if (!name) return route.fulfill({ contentType: "text/html", body: html });
    const asset = name === "hatchmark.js" ? `runtime/${name}` : `fonts/${name}`;
    return route.fulfill({
      contentType: name.endsWith("woff2") ? "font/woff2" : "application/javascript",
      body: await readFile(new URL(asset, assets)),
    });
  });
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1/${options.query ?? ""}`);
  await page.evaluate(() => document.fonts.ready.then(() => null));
  return page;
}

const card = (page: Page, id: string) => page.locator(`section[aria-labelledby="hm-${id}-t"]`);

const seen = (page: Page, id: string) =>
  card(page, id)
    .locator("table.hm-table tbody tr")
    .evaluateAll((rows) =>
      rows
        .filter(
          (row) => getComputedStyle(row).display !== "none" || row.hasAttribute("data-hm-solo"),
        )
        .filter((row) => !row.hasAttribute("data-hm-off") && !row.hasAttribute("data-hm-miss"))
        .map((row) => ({
          kind: (row as HTMLElement).dataset.hmKind ?? "row",
          keys: [...(row as HTMLTableRowElement).cells]
            .filter((c) => c.classList.contains("hm-key"))
            .map((c) => c.getAttribute("data-v") ?? ""),
        })),
    );

const displayed = (page: Page, id: string) =>
  card(page, id)
    .locator("table.hm-table tbody tr")
    .evaluateAll((rows) => rows.filter((r) => getComputedStyle(r).display !== "none").length);

const range = (page: Page, id: string) => card(page, id).locator(".hm-pager-at").textContent();
const step = (page: Page, id: string, dir: "prev" | "next") =>
  card(page, id).locator(`button[data-hm-step="${dir === "next" ? 1 : -1}"]`);

async function csvOf(page: Page, id: string): Promise<string[]> {
  await page.evaluate(() => {
    const create = URL.createObjectURL;
    URL.createObjectURL = (blob: Blob | MediaSource) => {
      void (blob as Blob).text().then((text) => {
        (window as unknown as { csv: string }).csv = text;
      });
      return create(blob);
    };
  });
  await card(page, id).locator("button[data-hm-csv]").click();
  await page.waitForFunction(() => (window as unknown as { csv?: string }).csv !== undefined);
  const text = await page.evaluate(() => (window as unknown as { csv: string }).csv);
  return text
    .replace(/^\uFEFF/, "")
    .trimEnd()
    .split("\r\n");
}

const states = TABLE_PAGES.rows.map((row) => String(row.keys[0]));

describe("table pages", () => {
  it("shows 15 rows a page and walks every page in order", async () => {
    const page = await open([TABLE_PAGES]);
    expect(await range(page, "pages")).toBe("1\u201315 of 50 rows");
    expect(await step(page, "pages", "prev").isDisabled()).toBe(true);
    const walked: string[] = [];
    for (let i = 0; i < 4; i++) {
      const rows = await seen(page, "pages");
      expect(await displayed(page, "pages")).toBe(rows.length);
      walked.push(...rows.map((r) => r.keys[0] ?? ""));
      if (i < 3) await step(page, "pages", "next").click();
    }
    expect(walked).toEqual(states);
    expect(await range(page, "pages")).toBe("46\u201350 of 50 rows");
    expect(await step(page, "pages", "next").isDisabled()).toBe(true);
    expect(await card(page, "pages").locator("tfoot").textContent()).toContain("Total");
  });

  it("sorts every row, not one page, and goes back to the first page", async () => {
    const page = await open([TABLE_PAGES]);
    await step(page, "pages", "next").click();
    await card(page, "pages").locator("thead th", { hasText: "Orders" }).locator("button").click();
    expect(await range(page, "pages")).toBe("1\u201315 of 50 rows");
    const byOrders = [...TABLE_PAGES.rows]
      .sort((a, b) => Number(b.values.orders) - Number(a.values.orders))
      .slice(0, 15)
      .map((r) => String(r.keys[0]));
    expect((await seen(page, "pages")).map((r) => r.keys[0])).toEqual(byOrders);
  });

  it("counts only rows on a page and repeats the subtotal of a group that continues", async () => {
    const page = await open([TABLE_PAGES_GROUPS]);
    const leaves = TABLE_PAGES_GROUPS.rows.filter((r) => r.kind !== "subtotal");
    const pages = Math.ceil(leaves.length / 10);
    const walked: string[][] = [];
    for (let i = 0; i < pages; i++) {
      const rows = await seen(page, "pages_groups");
      const own = rows.filter((r) => r.kind !== "subtotal");
      expect(own.length).toBe(i < pages - 1 ? 10 : leaves.length - 10 * (pages - 1));
      for (const row of own)
        expect(rows.some((r) => r.kind === "subtotal" && r.keys[0] === row.keys[0])).toBe(true);
      expect(rows[0]?.kind).toBe("subtotal");
      walked.push(...own.map((r) => r.keys));
      if (i < pages - 1) await step(page, "pages_groups", "next").click();
    }
    expect(walked).toEqual(
      leaves.map((r) =>
        r.keys.map((k, i) =>
          k !== null ? String(k) : r.kind === "other" && i === 1 ? "Other" : "",
        ),
      ),
    );
  });

  it("downloads every row of every page, with subtotals and the total", async () => {
    const page = await open([TABLE_PAGES_GROUPS]);
    const lines = await csvOf(page, "pages_groups");
    expect(lines.length).toBe(1 + TABLE_PAGES_GROUPS.rows.length + 1);
    expect(lines.at(-1)?.startsWith("Total")).toBe(true);
  });

  it("hides the pages in print and without the runtime, showing every row", async () => {
    const page = await open([TABLE_PAGES]);
    await page.emulateMedia({ media: "print" });
    expect(await displayed(page, "pages")).toBe(50);
    expect(await card(page, "pages").locator(".hm-pager").isVisible()).toBe(false);
    const plain = await open([TABLE_PAGES], { script: false });
    expect(await displayed(plain, "pages")).toBe(50);
    expect(await card(plain, "pages").locator(".hm-pager").isVisible()).toBe(false);
    expect(await card(plain, "pages").locator(".hm-tsearch").isVisible()).toBe(false);
  });

  it("announces the page to screen readers", async () => {
    const page = await open([TABLE_PAGES]);
    await step(page, "pages", "next").click();
    await expect
      .poll(() => card(page, "pages").locator(".hm-sr[aria-live]").textContent())
      .toBe("Page 2 of 4, 16\u201330 of 50 rows");
  });

  it("keeps keyboard focus on an enabled button at the first and last page", async () => {
    const page = await open([TABLE_PAGES]);
    const focused = () => page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
    await step(page, "pages", "next").focus();
    for (let i = 0; i < 3; i++) await page.keyboard.press("Enter");
    expect(await range(page, "pages")).toBe("46\u201350 of 50 rows");
    expect(await focused()).toBe("Previous page");
    for (let i = 0; i < 3; i++) await page.keyboard.press("Enter");
    expect(await range(page, "pages")).toBe("1\u201315 of 50 rows");
    expect(await focused()).toBe("Next page");
  });
});

describe("table search", () => {
  it("ignores case and accents, pages the matches and keeps the total of every row", async () => {
    const page = await open([ACCENTS]);
    const total = await card(page, "accents").locator("tfoot").textContent();
    const box = card(page, "accents").locator("input[data-hm-search]");
    await box.fill("QUE");
    expect((await seen(page, "accents")).map((r) => r.keys[0])).toEqual(["Québec City"]);
    await box.fill("o");
    const o = ACCENTS.rows
      .map((r) => String(r.keys[0]))
      .filter((c) => c.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().includes("o"));
    expect(await range(page, "accents")).toBe(
      `1\u2013${Math.min(5, o.length)} of ${o.length} rows`,
    );
    expect(await card(page, "accents").locator("[data-hm-found]").textContent()).toBe(
      `${o.length} of 8 rows match. The total covers all 8.`,
    );
    expect(await card(page, "accents").locator("tfoot").textContent()).toBe(total);
    await box.fill("zzz");
    expect(await displayed(page, "accents")).toBe(0);
    expect(await card(page, "accents").locator("[data-hm-found]").textContent()).toBe(
      "No rows match \u201czzz\u201d.",
    );
    expect(await card(page, "accents").locator(".hm-pager").isVisible()).toBe(false);
  });

  it("keeps a whole group when its name matches, Other included, and downloads only matching rows", async () => {
    const page = await open([TABLE_PAGES_GROUPS]);
    await card(page, "pages_groups").locator("input[data-hm-search]").fill("midwest");
    const midwest = TABLE_PAGES_GROUPS.rows.filter(
      (r) => r.keys[0] === "Midwest" && r.kind !== "subtotal",
    );
    expect(await range(page, "pages_groups")).toBe(
      `1\u2013${Math.min(10, midwest.length)} of ${midwest.length} rows`,
    );
    const lines = await csvOf(page, "pages_groups");
    const rows = midwest.filter((r) => r.kind === undefined);
    expect(lines.length).toBe(1 + rows.length);
    expect(lines.slice(1).every((l) => l.startsWith("Midwest,"))).toBe(true);
    expect(lines.some((l) => l.startsWith("Total") || l.includes("Subtotal"))).toBe(false);
  });

  it("keeps the search in the address and restores it from there", async () => {
    const page = await open([TABLE_PAGES]);
    await card(page, "pages").locator("input[data-hm-search]").fill("tex");
    expect(new URL(page.url()).searchParams.get("search.pages")).toBe("tex");
    const again = await open([TABLE_PAGES], { query: "?search.pages=new" });
    expect(await card(again, "pages").locator("input[data-hm-search]").inputValue()).toBe("new");
    expect((await seen(again, "pages")).map((r) => r.keys[0]).sort()).toEqual(
      states.filter((s) => s.toLowerCase().includes("new")).sort(),
    );
    await card(again, "pages").locator("input[data-hm-search]").fill("");
    expect(new URL(again.url()).searchParams.has("search.pages")).toBe(false);
  });

  it("prints only the matching rows of a search", async () => {
    const page = await open([TABLE_PAGES]);
    await card(page, "pages").locator("input[data-hm-search]").fill("new");
    await page.emulateMedia({ media: "print" });
    expect(await displayed(page, "pages")).toBe(states.filter((s) => s.includes("New")).length);
  });
});

describe("on a phone (390px)", () => {
  for (const dark of [false, true])
    it(`fits the search box and the pages inside the card (${dark ? "dark" : "light"})`, async () => {
      const page = await open([TABLE_PAGES_GROUPS], { width: 390, dark });
      const box = await card(page, "pages_groups").boundingBox();
      const search = await card(page, "pages_groups")
        .locator("input[data-hm-search]")
        .boundingBox();
      const pager = await card(page, "pages_groups").locator(".hm-pager").boundingBox();
      const next = await step(page, "pages_groups", "next").boundingBox();
      if (!box || !search || !pager || !next) throw new Error("missing box");
      expect(search.width).toBeGreaterThan(box.width / 2);
      expect(search.height).toBeGreaterThanOrEqual(32);
      expect(next.width).toBeGreaterThanOrEqual(32);
      expect(pager.x + pager.width).toBeLessThanOrEqual(box.x + box.width + 0.5);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        390,
      );
      await step(page, "pages_groups", "next").click();
      expect((await seen(page, "pages_groups")).filter((r) => r.kind !== "subtotal").length).toBe(
        10,
      );
    });
});

describe("with filters and picks", () => {
  const openBuilt = async (query = "") => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
    await page.goto(`file://${path.join(root, "dist", "paged", "index.html")}${query}`);
    await page.waitForFunction(
      () => !document.querySelector("main.hm-grid")?.hasAttribute("aria-busy"),
    );
    return page;
  };
  const countries = (page: Page) => card(page, "countries");

  it("keeps the page and the sort when a pick in the table redraws the page", async () => {
    const page = await openBuilt();
    await countries(page).locator("thead th", { hasText: "Orders" }).locator("button").click();
    await countries(page).locator('button[data-hm-step="1"]').click();
    const before = await seen(page, "countries");
    const at = await range(page, "countries");
    await countries(page).locator("tbody tr:not([data-hm-off]) .hm-pick-b").nth(1).click();
    await page.waitForFunction(
      () => !document.querySelector("main.hm-grid")?.hasAttribute("aria-busy"),
    );
    await expect
      .poll(() => new URL(page.url()).searchParams.get("country"))
      .toBe(before[1]?.keys[0]);
    expect(await range(page, "countries")).toBe(at);
    expect(await seen(page, "countries")).toEqual(before);
    expect(await countries(page).locator("th[aria-sort=descending]").textContent()).toContain(
      "Orders",
    );
  });

  it("keeps the search when a filter changes the rows, and starts again at the first page", async () => {
    const page = await openBuilt("?search.countries=a");
    expect(await countries(page).locator("input[data-hm-search]").inputValue()).toBe("a");
    await countries(page).locator('button[data-hm-step="1"]').click();
    await page.locator('[data-hm-select="region"] [role=radio]').nth(1).click();
    await page.waitForFunction(
      () => !document.querySelector("main.hm-grid")?.hasAttribute("aria-busy"),
    );
    expect(await countries(page).locator("input[data-hm-search]").inputValue()).toBe("a");
    expect(new URL(page.url()).searchParams.get("search.countries")).toBe("a");
    if ((await countries(page).locator(".hm-pager").count()) > 0)
      expect(await range(page, "countries")).toMatch(/^1\u2013/);
    const names = (await seen(page, "countries")).map((r) => (r.keys[0] ?? "").toLowerCase());
    expect(names.length).toBeGreaterThan(0);
    expect(names.every((n) => n.includes("a"))).toBe(true);
  });
});
