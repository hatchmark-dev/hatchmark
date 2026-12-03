/// <reference lib="dom" />
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stateDir } from "../../src/node/index.js";
import { buildProject, removeProjects, writeExample } from "../node/fixture.js";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".json": "application/json",
  ".woff2": "font/woff2",
};

const DASHBOARD = {
  title: "Orders",
  period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
  filters: [
    {
      type: "period",
      id: "period",
      options: [
        { last: 7, unit: "day" },
        { last: 30, unit: "day" },
        { to_date: "quarter" },
        { last: 12, unit: "month" },
      ],
      default: { last: 12, unit: "month" },
    },
    { type: "select", id: "region", label: "Region", column: "region" },
    { type: "select", id: "category", label: "Category", column: "category" },
    {
      type: "grain",
      id: "grain",
      label: "Grain",
      options: ["day", "week", "month"],
      default: "week",
    },
  ],
  blocks: [
    { type: "kpi", id: "revenue", metric: "revenue", sparkline: true },
    { type: "kpi", id: "orders", metric: "orders" },
    { type: "kpi", id: "aov", metric: "avg_order_value" },
    { type: "kpi", id: "customers", metric: "customers" },
    { type: "bar", id: "by_channel", metrics: ["orders"], by: "channel" },
    {
      type: "line",
      id: "trend",
      metrics: ["revenue"],
      grain: "week",
      grains: ["day", "week", "month"],
      split: "region",
    },
    {
      type: "table",
      id: "countries",
      by: ["country"],
      metrics: ["revenue", "orders", "avg_order_value"],
      sort: { by: "revenue", order: "desc" },
      limit: 6,
    },
    { type: "map", id: "world", geo: "world-countries", region: "country", value: "revenue" },
    { type: "text", id: "note", markdown: "Revenue was {{revenue}}." },
  ],
};

const PICKS = {
  title: "Picks",
  period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
  filters: [
    {
      type: "period",
      id: "period",
      options: ["last_30_days", "last_12_months"],
      default: "last_12_months",
      custom: false,
    },
    { type: "select", id: "region", label: "Region", column: "region" },
  ],
  blocks: [
    { type: "kpi", id: "revenue", metric: "revenue" },
    { type: "kpi", id: "orders", metric: "orders" },
    { type: "kpi", id: "customers", metric: "customers" },
    { type: "bar", id: "by_channel", metrics: ["orders"], by: "channel" },
    { type: "table", id: "countries", by: ["country"], metrics: ["revenue"], limit: 6 },
    { type: "map", id: "world", geo: "world-countries", region: "country", value: "revenue" },
    { type: "text", id: "note", markdown: "Revenue was {{revenue}}." },
  ],
};

type Mode = "403" | "404" | "html" | "truncated" | "delay";
let browser: Browser;
let server: Server;
let origin: string;
const modes = new Map<string, Mode>();
const fetched: string[] = [];
const roots: Record<string, string> = {};

beforeAll(async () => {
  const plain = await writeExample({}, { orders: DASHBOARD, picks: PICKS });
  const split = await writeExample({}, { orders: DASHBOARD, picks: PICKS });
  const built = await Promise.all([buildProject(plain), buildProject(split, ["--split"])]);
  expect(built.map((b) => b.code)).toEqual([0, 0]);
  roots.plain = path.join(plain, "dist");
  roots.split = path.join(split, "dist");
  server = createServer((req, res) => {
    const [, site = "", ...rest] = new URL(req.url ?? "/", "http://localhost").pathname.split("/");
    const relative = rest.join("/");
    if (site === "split") fetched.push(relative);
    const mode = site === "split" ? modes.get(relative) : undefined;
    if (mode === "403") return void res.writeHead(403).end();
    if (mode === "404") return void res.writeHead(404).end();
    if (mode === "html")
      return void res
        .writeHead(200, { "content-type": "text/html" })
        .end("<!doctype html><title>Sign in</title><form>Sign in</form>");
    const file = path.join(
      roots[site] ?? "/nonexistent",
      relative.endsWith("/") || relative === "" ? relative + "index.html" : relative,
    );
    readFile(file).then(
      (body) => {
        const send = () => {
          res.writeHead(200, {
            "content-type": TYPES[path.extname(file)] ?? "application/octet-stream",
          });
          res.end(mode === "truncated" ? body.subarray(0, Math.floor(body.length / 2)) : body);
        };
        if (mode === "delay") setTimeout(send, 3000);
        else send();
      },
      () => res.writeHead(404).end(),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  browser = await chromium.launch();
}, 240_000);

afterAll(async () => {
  modes.clear();
  await browser?.close();
  await new Promise((resolve) => server?.close(resolve));
  await removeProjects();
});

async function open(site: string, query = "", dash = "orders") {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, timezoneId: "UTC" });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  await page.goto(origin + "/" + site + "/" + dash + "/" + query);
  await page.waitForFunction(() => "hatchmark" in window);
  await page.waitForLoadState("networkidle");
  await settled(page);
  return { page, errors };
}

const settled = (page: Page) =>
  page.waitForFunction(() => !document.querySelector("main")?.hasAttribute("aria-busy"));

async function cards(page: Page) {
  return page.evaluate(() =>
    [...document.querySelectorAll("main > *")]
      .flatMap((el) => (el.querySelector(".hm-kpi") ? [...el.querySelectorAll(".hm-kpi")] : [el]))
      .filter((el) => !el.matches("[data-hm-restricted]"))
      .map((el) => (el as HTMLElement).innerText.trim())
      .filter(Boolean),
  );
}

async function state(page: Page) {
  return {
    picks: (await page.locator("[data-hm-picks]").count())
      ? ((await page.locator("[data-hm-picks]").first().textContent()) ?? "")
      : "",
    cards: await cards(page),
    caption: (await page.locator("[data-hm-caption]").innerText()).trim(),
    url: new URL(page.url()).search,
  };
}

async function choose(page: Page, id: string, key: string) {
  const t = { timeout: 5000 };
  const opt = page.locator('[data-hm-select="' + id + '"] [data-hm-option="' + key + '"]').first();
  if (!(await opt.isVisible()))
    await page
      .locator('[data-hm-select="' + id + '"] .hm-select-button')
      .first()
      .click(t);
  await opt.click(t);
}

async function both(query: string, act?: (page: Page) => Promise<void>, dash = "orders") {
  const out: Record<string, Awaited<ReturnType<typeof state>> & { errors: string[] }> = {};
  for (const site of ["plain", "split"]) {
    const { page, errors } = await open(site, query, dash);
    if (act) {
      await act(page);
      await settled(page);
    }
    out[site] = { ...(await state(page)), errors };
    await page.close();
  }
  return out as { plain: (typeof out)[string]; split: (typeof out)[string] };
}

const QUERIES = [
  "",
  "?period=last_7_days",
  "?period=last_30_days",
  "?period=quarter_to_date",
  "?period=2026-09-09..2026-10-10",
  "?period=2026-10-31..2026-10-31",
  "?region=EMEA",
  "?region=EMEA&category=Apparel",
  "?region=EMEA&category=Apparel&period=2026-09-09..2026-10-10",
  "?grain=month&period=last_30_days",
  "?channel=Social",
  "?channel=Social&region=Americas",
  "?channel=Social&period=2026-09-09..2026-10-10",
  "?channel=Social&region=EMEA&category=Apparel&period=last_7_days",
  "?country=Canada",
  "?country=Canada&period=2026-09-09..2026-10-10",
];

describe("split equals whole with every part", () => {
  for (const query of QUERIES) {
    it("url " + (query || "default"), async () => {
      const r = await both(query);
      expect(r.plain.cards.length).toBeGreaterThan(5);
      expect(r.split).toEqual(r.plain);
    });
  }

  it("interactions: preset, two selects with two values, custom range on the calendar", async () => {
    const t = { timeout: 5000 };
    const steps: Record<string, unknown>[] = [];
    for (const site of ["plain", "split"]) {
      const { page, errors } = await open(site, "");
      const snap = async (label: string) => {
        await settled(page);
        steps.push({ site, label, ...(await state(page)) });
      };
      await page.locator(".hm-period-button").click(t);
      await page.locator("[data-hm-preset]:not([aria-checked=true])").first().click(t);
      await snap("preset");
      await choose(page, "region", "EMEA");
      await choose(page, "region", "Americas");
      await page.keyboard.press("Escape");
      await snap("two regions");
      await choose(page, "category", "Apparel");
      await page.keyboard.press("Escape");
      await snap("category");
      await page.locator(".hm-period-button").click(t);
      await page.locator('[data-day="2026-09-09"]').click(t);
      await page.locator('[data-day="2026-10-10"]').click(t);
      await page.locator("[data-hm-cal=apply]").click(t);
      await snap("custom");
      await page.reload();
      await page.waitForLoadState("networkidle");
      await snap("reloaded");
      steps.push({ site, errors });
      await page.close();
    }
    const plain = steps.filter((x) => x.site === "plain").map(({ site: _, ...rest }) => rest);
    const split = steps.filter((x) => x.site === "split").map(({ site: _, ...rest }) => rest);
    expect(split).toEqual(plain);
  });

  it("picks page: pick a row, change region, change preset, clear", async () => {
    const t = { timeout: 5000 };
    const steps: Record<string, unknown>[] = [];
    for (const site of ["plain", "split"]) {
      const { page, errors } = await open(site, "", "picks");
      const snap = async (label: string) => {
        await settled(page);
        steps.push({ site, label, ...(await state(page)) });
      };
      await page
        .locator('table[data-hm-pick="country"] tr[data-hm-k]')
        .nth(2)
        .locator(".hm-pick-b")
        .click(t);
      await snap("pick");
      await choose(page, "region", "EMEA");
      await page.keyboard.press("Escape");
      await snap("region");
      await page.locator(".hm-period-button").click(t);
      await page.locator("[data-hm-preset=last_30_days]").click(t);
      await snap("preset");
      const clear = page.locator(".hm-picks-clear");
      if (await clear.count()) await clear.click(t);
      await snap("cleared");
      steps.push({ site, errors });
      await page.close();
    }
    const plain = steps.filter((x) => x.site === "plain").map(({ site: _, ...rest }) => rest);
    const split = steps.filter((x) => x.site === "split").map(({ site: _, ...rest }) => rest);
    expect(split).toEqual(plain);
  });
});

async function pickOff(
  r: Awaited<ReturnType<typeof both>>,
  query: string,
  off: string,
  dash: string,
) {
  const params = new URLSearchParams(query);
  params.delete(off);
  const rest = params.toString();
  const base = await both(rest === "" ? "" : `?${rest}`, undefined, dash);
  expect(r.plain.picks).not.toEqual("");
  expect(r.split.picks).toEqual("");
  expect(new URLSearchParams(r.split.url).has(off)).toBe(false);
  expect(r.split.cards.filter((c) => !base.plain.cards.includes(c))).toEqual([]);
  const { page } = await open("split", query, dash);
  const tiles = await page.locator("main [data-hm-restricted]").count();
  const notice = await page.locator(".hm-sr[aria-live]").allTextContents();
  const shown = await page.locator(".hm-picks-off").innerText();
  await page.close();
  expect(r.split.cards.length + tiles).toEqual(base.plain.cards.length);
  expect(shown).toMatch(/^Picking by .+ isn't available on this page\.$/);
  expect(notice.join(" ")).toContain(`${new URLSearchParams(query).get(off)} cleared`);
  expect(pageErrors(r.split.errors)).toEqual([]);
}

const pageErrors = (errors: string[]) =>
  errors.filter((e) => !e.startsWith("Failed to load resource"));

const PICK_QUERIES = [
  "",
  "?channel=Social",
  "?channel=Social&region=EMEA",
  "?channel=Social&period=last_30_days",
  "?country=Canada",
  "?country=Canada&region=Americas&period=last_30_days",
];
describe("picks page: split equals whole", () => {
  for (const query of PICK_QUERIES) {
    it("picks url " + (query || "default"), async () => {
      const r = await both(query, undefined, "picks");
      expect(r.plain.cards.length).toBeGreaterThan(5);
      if (query.includes("=Social") || query.includes("=Canada"))
        expect(r.plain.picks).not.toEqual("");
      expect(r.split).toEqual(r.plain);
    });
  }
  it("picks by click on a table row", async () => {
    const act = async (page: Page) => {
      const row = page.locator('table[data-hm-pick="country"] tr[data-hm-k]').nth(1);
      await row.locator(".hm-pick-b").click();
      await settled(page);
    };
    const r = await both("", act, "picks");
    expect(r.plain.picks).not.toEqual("");
    expect(r.split).toEqual(r.plain);
  });
});

describe("picks page: failed parts", () => {
  const cases: [string, Record<string, Mode>, string, string?][] = [
    [
      "follower pick part 404",
      { "_blocks/revenue@channel.json": "404" },
      "?channel=Social",
      "channel",
    ],
    [
      "follower pick part 404 + select + preset",
      { "_blocks/customers@channel.json": "404" },
      "?channel=Social&region=EMEA&period=last_30_days",
      "channel",
    ],
    [
      "table pick part 404 under a country pick",
      { "_blocks/orders@country.json": "404" },
      "?country=Canada",
      "country",
    ],
    [
      "drawer refused under its pick",
      { "_blocks/by_channel.json": "403", "_blocks/by_channel@channel.json": "403" },
      "?channel=Social",
    ],
    [
      "map and table refused under a country pick",
      { "_blocks/world.json": "403", "_blocks/countries.json": "403" },
      "?country=Canada",
    ],
  ];
  for (const [name, set, query, off] of cases) {
    it(name, async () => {
      for (const [k, v] of Object.entries(set)) modes.set("picks/" + k, v);
      try {
        const r = await both(query, undefined, "picks");
        if (off !== undefined) {
          await pickOff(r, query, off, "picks");
          return;
        }
        const missing = r.split.cards.filter((c) => !r.plain.cards.includes(c));
        expect(r.split.picks).toEqual(r.plain.picks);
        expect(missing).toEqual([]);
      } finally {
        modes.clear();
      }
    });
  }
});

describe("split with failed parts shows a subset of the whole page's cards", () => {
  const cases: [string, Record<string, Mode>, string][] = [
    ["pick part 404 under a pick", { "_blocks/revenue@channel.json": "404" }, "?channel=Social"],
    [
      "pick part 404 under a pick + custom range",
      { "_blocks/revenue@channel.json": "404" },
      "?channel=Social&period=2026-09-09..2026-10-10",
    ],
    [
      "table pick part 404 under a country pick",
      { "_blocks/revenue@country.json": "404" },
      "?country=Canada",
    ],
    ["drawer refused under a pick", { "_blocks/by_channel.json": "403" }, "?channel=Social"],
    [
      "shared-query sibling refused, custom range",
      { "_blocks/orders.json": "403" },
      "?period=2026-09-09..2026-10-10",
    ],
    [
      "shared-query sibling refused, select+preset",
      { "_blocks/orders.json": "403", "_blocks/aov.json": "403" },
      "?region=EMEA&period=last_30_days",
    ],
    ["one part answers with a sign-in page", { "_blocks/customers.json": "html" }, ""],
    ["one part truncated", { "_blocks/customers.json": "truncated" }, ""],
    ["map part refused", { "_blocks/world.json": "403" }, "?country=Canada"],
  ];
  for (const [name, set, query] of cases) {
    it(name, async () => {
      const files = Object.fromEntries(Object.entries(set).map(([k, v]) => ["orders/" + k, v]));
      for (const [k, v] of Object.entries(files)) modes.set(k, v);
      try {
        const r = await both(query);
        const missing = r.split.cards.filter((c) => !r.plain.cards.includes(c));
        expect(r.split.cards.length).toBeGreaterThan(0);
        expect(missing).toEqual([]);
      } finally {
        modes.clear();
      }
    });
  }
});

describe("a reader without one metric", () => {
  for (const [query, kept] of [
    ["", ""],
    ["?channel=Social", ""],
    ["?country=Canada&region=Americas", "?country=Canada&region=Americas"],
  ] as const) {
    it(`sees every block that doesn't use it (${query || "default"})`, async () => {
      const manifest = JSON.parse(
        await readFile(
          path.join(stateDir(path.dirname(roots.split ?? ""), process.env), "split.json"),
          "utf8",
        ),
      ) as { pages: { page: string; parts: { file: string; metrics: string[] }[] }[] };
      const parts = manifest.pages.find((p) => p.page === "picks")?.parts ?? [];
      const denied = parts.filter((p) => p.metrics.includes("orders"));
      expect(denied.length).toBeGreaterThan(0);
      for (const part of denied) modes.set(part.file, "403");
      try {
        const r = await both(query, undefined, "picks");
        const { page } = await open("split", query, "picks");
        const tiles = await page.locator("main [data-hm-restricted]").count();
        const note = await page.locator(".hm-picks-off").innerText();
        await page.close();
        expect(note).toBe("Picking by Channel isn't available on this page.");
        const base = await both(kept, undefined, "picks");
        expect(tiles).toBeGreaterThan(0);
        expect(r.split.cards.length).toBeGreaterThan(0);
        expect(r.split.cards.length + tiles).toEqual(base.plain.cards.length);
        expect(r.split.cards.filter((c) => !base.plain.cards.includes(c))).toEqual([]);
        expect(r.split.picks).toEqual(base.plain.picks);
        expect(pageErrors(r.split.errors)).toEqual([]);
      } finally {
        modes.clear();
      }
    });
  }
});

describe("loader fetches only listed parts", () => {
  it("fetches listed parts and assets only", async () => {
    fetched.length = 0;
    const { page } = await open("split", "?channel=Social&period=2026-09-09..2026-10-10");
    const listed = await page.evaluate(() =>
      JSON.parse(document.querySelector("script[data-hm-split]")?.textContent ?? "{}").parts.map(
        (p: { href: string }) => p.href,
      ),
    );
    await page.close();
    const json = fetched.filter((f) => f.endsWith(".json"));
    for (const f of json) expect(listed.map((h: string) => "orders/" + h)).toContain(f);
  });
});

describe("loading edge cases", () => {
  it("reload while a part is still loading", async () => {
    modes.set("picks/_blocks/revenue.json", "delay");
    try {
      const page = await browser.newPage({
        viewport: { width: 1280, height: 900 },
        timezoneId: "UTC",
      });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(String(e)));
      await page.goto(origin + "/split/picks/?channel=Social", { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(500);
      const early = await cards(page);
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForTimeout(400);
      await page.waitForLoadState("networkidle");
      await settled(page);
      const s = await state(page);
      await page.close();
      const plain = await open("plain", "?channel=Social", "picks");
      const p2 = await state(plain.page);
      await plain.page.close();
      expect(errors).toEqual([]);
      expect(s.cards).toEqual(p2.cards);
    } finally {
      modes.clear();
    }
  });

  it("shell holds no block numbers", async () => {
    const shell = await readFile(path.join(roots.split as string, "picks", "index.html"), "utf8");
    const plain = await open("plain", "", "picks");
    const values = await plain.page.evaluate(() =>
      [...document.querySelectorAll(".hm-kpi-value")].map((e) =>
        (e as HTMLElement).innerText.trim(),
      ),
    );
    await plain.page.close();
    const ranges = shell.match(/data-hm-ranges>(.*?)<\/script>/s)?.[1] ?? "";
    for (const v of values) expect(shell).not.toContain(v);
    expect(shell).not.toMatch(/"rows"\s*:\s*\[\s*\[/);
  });
});
