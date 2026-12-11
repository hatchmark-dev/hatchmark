import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildProject, removeProjects, writeExample } from "../node/fixture.js";

const dashboard = {
  title: "Orders",
  period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
  filters: [
    {
      type: "period",
      id: "period",
      options: ["last_30_days", "last_12_months"],
      default: "last_12_months",
    },
    { type: "select", id: "region", label: "Region", column: "region" },
  ],
  blocks: [
    { type: "kpi", id: "revenue", metric: "revenue", sparkline: true },
    { type: "kpi", id: "orders", metric: "orders" },
    { type: "bar", id: "by_channel", metrics: ["revenue"], by: "channel" },
    { type: "line", id: "trend", metrics: ["revenue"], grain: "month" },
    {
      type: "line",
      id: "grouped_trend",
      metrics: ["revenue"],
      grain: "month",
      split: "channel",
      groups: [{ label: "Acquisition", series: ["Social", "Organic search"] }],
    },
    { type: "map", id: "countries", geo: "world-countries", region: "country", value: "revenue" },
    {
      type: "text",
      id: "note",
      markdown: "Revenue was {{revenue}}. [Docs](../by-region/).",
    },
  ],
};

const fence = "```";
const report = [
  "---",
  "title: By region",
  "period: { asOf: latest_data, range: last_12_months, compare: previous_period }",
  "filters:",
  "  - type: select",
  "    id: region",
  "    label: Region",
  "    column: region",
  "    options: [Americas, EMEA, APAC]",
  "---",
  "Every number below follows the region picked.",
  "",
  fence + "hatchmark",
  "type: kpi",
  "id: revenue",
  "metric: revenue",
  fence,
  "",
  fence + "hatchmark",
  "type: line",
  "id: months",
  "metrics: [revenue]",
  "grain: month",
  fence,
].join("\n");

const roots = new Map<string, string>();
let treatment = "";
let releaseSlow = () => {};
let completedFast = false;
let browser: Browser;
let origin: string;
const types: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".json": "application/json",
  ".woff2": "font/woff2",
};
const server = createServer(async (req, res) => {
  const [, site, ...rest] = new URL(req.url ?? "/", "http://localhost").pathname.split("/");
  const tail = rest.join("/");
  const target = path.join(
    roots.get(site ?? "") ?? "/nonexistent",
    tail.endsWith("/") || tail === "" ? tail + "index.html" : tail,
  );
  if (site === "split" && tail === "orders/_blocks/revenue.json") {
    if (treatment === "403" || treatment === "404")
      return void res.writeHead(Number(treatment)).end();
    if (treatment === "network") return void res.destroy();
    if (treatment === "truncated") {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": 2048 });
      res.write("{");
      setTimeout(() => res.destroy(), 100);
      return;
    }
    if (treatment === "slow")
      await new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });
  }
  try {
    const body = await readFile(target);
    res
      .writeHead(200, { "Content-Type": types[path.extname(target)] ?? "application/octet-stream" })
      .end(body);
    if (site === "split" && tail === "orders/_blocks/orders.json") completedFast = true;
  } catch {
    res.writeHead(404).end();
  }
});

beforeAll(async () => {
  for (const site of ["plain", "split"]) {
    const project = await writeExample({ palette: "berry" }, { orders: dashboard });
    await mkdir(path.join(project, "reports"));
    await writeFile(path.join(project, "reports", "by-region.md"), report);
    for (const [name, first, last] of [
      ["shape", "Before", "After"],
      ["twins", "Orders", "Orders"],
    ])
      await writeFile(
        path.join(project, "reports", `${name}.md`),
        [
          "---",
          `title: Report ${name}`,
          "---",
          "",
          `[${first}](../orders/)`,
          "",
          "---",
          "",
          `${fence}hatchmark`,
          "type: kpi",
          "id: slow",
          "metric: revenue",
          fence,
          "",
          `[${last}](../orders/)`,
          "",
        ].join("\n"),
      );
    const result = await buildProject(project, site === "split" ? ["--split"] : []);
    expect(result.code, JSON.stringify(result.report)).toBe(0);
    roots.set(site, path.join(project, "dist"));
  }
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch();
});

afterAll(async () => {
  releaseSlow();
  await browser?.close();
  if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  await removeProjects();
});

async function open(site: string, route = "orders/") {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(3500);
  const pageErrors: string[] = [];
  const jsConsoleErrors: string[] = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  page.on("console", (e) => {
    if (e.type() === "error" && e.location().url.endsWith(".js")) jsConsoleErrors.push(e.text());
  });
  await page.goto(`${origin}/${site}/${route}`, { waitUntil: "domcontentloaded" });
  return { page, pageErrors, jsConsoleErrors };
}

const block = (p: Page, id: string) => p.locator(`section[aria-labelledby="hm-${id}-t"]`);
const reading = (p: Page) => p.locator(".hm-kpi-value").allTextContents();
const drawn = (p: Page) => p.locator(".hm-kpi:not(.hm-pending) .hm-kpi-value").count();
const pending = (p: Page) => p.locator("main [data-hm-pending][aria-busy=true]");
const caption = (p: Page) => p.locator("[data-hm-caption]").textContent();
const map = (p: Page) => p.locator("svg[data-hm-kind=map] path[data-hm-r][d]").first();
const region = (p: Page, key: string) =>
  p.locator(`[data-hm-select="region"] [data-hm-option="${key}"]`);
const sortedQuery = (search: string) => [...new URLSearchParams(search)].sort();
const held = (p: Page) =>
  p
    .locator(".hm-period-button, [data-hm-select] button")
    .evaluateAll((nodes) => [...new Set(nodes.map((n) => n.getAttribute("aria-disabled")))]);
const look = (p: Page) =>
  p.evaluate(() => {
    const style = (selector: string) =>
      getComputedStyle(document.querySelector(selector) as Element);
    return {
      period: style(".hm-period").opacity,
      select: style("[data-hm-select]").opacity,
      zoom: style('[data-hm-zoom="trend"] .hm-v svg').cursor,
    };
  });

for (const query of [
  "",
  "?region=EMEA",
  "?period=last_30_days",
  "?channel=Social",
  "?region=EMEA&channel=Social&period=2026-08-01..2026-09-30",
  "?zoom.trend=2026-02-01..2026-07-31",
]) {
  it(`matches KPI, map and period/zoom state (${query || "default"})`, async () => {
    treatment = "";
    const a = await open("plain", "orders/" + query);
    const b = await open("split", "orders/" + query);
    try {
      for (const { page } of [a, b]) {
        await page.waitForLoadState("networkidle");
        await block(page, "trend").waitFor({ timeout: 3000 });
      }
      expect(await reading(b.page)).toEqual(await reading(a.page));
      expect(await caption(b.page)).toEqual(await caption(a.page));
      expect(await block(b.page, "trend").getAttribute("data-hm-zoomed")).toEqual(
        await block(a.page, "trend").getAttribute("data-hm-zoomed"),
      );
      if (query.includes("zoom"))
        expect(await block(a.page, "trend").getAttribute("data-hm-zoomed")).toBeTruthy();
      expect(new URL(b.page.url()).search).toEqual(new URL(a.page.url()).search);
      expect(sortedQuery(new URL(a.page.url()).search)).toEqual(sortedQuery(query));
      expect(await map(b.page).getAttribute("d")).toEqual(await map(a.page).getAttribute("d"));
      expect(b.pageErrors).toEqual([]);
    } finally {
      await a.page.close();
      await b.page.close();
    }
  });
}

it("retains the nondefault palette in the initial split chart", async () => {
  treatment = "";
  const a = await open("plain");
  const b = await open("split");
  try {
    const palette = (p: Page) =>
      p
        .locator('section[data-hm-zoom="trend"] script[data-hm-zoom]')
        .textContent({ timeout: 3000 })
        .then((text) => JSON.parse(text ?? "{}").palette);
    const colors = (p: Page) =>
      block(p, "grouped_trend")
        .locator('svg[data-hm-kind]:visible path[stroke-linecap="round"][stroke-linejoin="round"]')
        .evaluateAll((paths) =>
          paths.map((node) => ({
            token: node.getAttribute("class"),
            stroke: getComputedStyle(node).stroke,
          })),
        );
    await block(b.page, "grouped_trend").waitFor();
    const whole = { palette: await palette(a.page), colors: await colors(a.page) };
    expect(whole.palette).toBe("berry");
    expect(whole.colors.length).toBeGreaterThan(2);
    expect({ palette: await palette(b.page), colors: await colors(b.page) }).toEqual(whole);
  } finally {
    await a.page.close();
    await b.page.close();
  }
});

it("renders and mounts the scoped select in a report", async () => {
  treatment = "";
  const a = await open("plain", "by-region/");
  const b = await open("split", "by-region/");
  try {
    await b.page.locator(".hm-kpi-value").first().waitFor({ timeout: 3000 });
    expect(await reading(b.page)).toEqual(await reading(a.page));
    expect(
      await a.page.locator('main [data-hm-filter-band] [data-hm-select="region"]').count(),
    ).toBe(1);
    await region(a.page, "APAC").click();
    await a.page.waitForURL(/region=APAC/);
    expect(
      await b.page.locator('main [data-hm-filter-band] [data-hm-select="region"]').count(),
    ).toBe(1);
    await region(b.page, "APAC").click();
    await b.page.waitForURL(/region=APAC/);
    expect(await reading(b.page)).toEqual(await reading(a.page));
  } finally {
    await a.page.close();
    await b.page.close();
  }
});

for (const mode of ["403", "404", "network", "truncated"]) {
  it(`omits only the failed part (${mode})`, async () => {
    treatment = mode;
    const { page, pageErrors, jsConsoleErrors } = await open("split");
    try {
      await page.waitForLoadState("networkidle");
      expect({
        count: await page.locator(".hm-kpi-value").count(),
        pageErrors,
        jsConsoleErrors,
      }).toEqual({ count: 1, pageErrors: [], jsConsoleErrors: [] });
      await block(page, "trend").waitFor({ timeout: 2500 });
    } finally {
      await page.close();
    }
  });
}

it("draws each block as its part arrives and mounts controls once every part is in", async () => {
  treatment = "slow";
  completedFast = false;
  const { page, pageErrors } = await open("split");
  try {
    await expect.poll(() => completedFast).toBe(true);
    await expect.poll(() => drawn(page)).toBe(1);
    expect(
      await pending(page).evaluateAll((nodes) =>
        nodes.map((n) => n.getAttribute("data-hm-pending")),
      ),
    ).toEqual(["revenue"]);
    await block(page, "trend").waitFor();
    expect(await held(page)).toEqual(["true"]);
    expect(await look(page)).toEqual({ period: "0.45", select: "0.45", zoom: "default" });
    const btn = page.locator(".hm-period-button");
    const panel = page.locator(".hm-period-panel");
    await btn.click({ force: true });
    expect(await panel.isHidden()).toBe(true);
    const select = region(page, "EMEA");
    await select.click({ force: true });
    expect(await select.getAttribute("aria-checked")).toBe("false");
    releaseSlow();
    await expect.poll(() => drawn(page)).toBe(2);
    expect(await pending(page).count()).toBe(0);
    expect(await held(page)).toEqual([null]);
    expect(await look(page)).toEqual({ period: "1", select: "1", zoom: "crosshair" });
    await btn.click();
    await panel.waitFor({ timeout: 2000 });
    await page.locator('[data-hm-preset="last_30_days"]').click();
    await expect.poll(() => new URL(page.url()).searchParams.get("period")).toBe("last_30_days");
    expect(await page.locator(".hm-kpi-value").count()).toBe(2);
    await select.click();
    await expect.poll(() => new URL(page.url()).searchParams.get("region")).toBe("EMEA");
    expect(pageErrors).toEqual([]);
  } finally {
    releaseSlow();
    await page.close();
  }
});

it("ships sized placeholders with titles before any script runs", async () => {
  const context = await browser.newContext({
    javaScriptEnabled: false,
    viewport: { width: 1280, height: 900 },
  });
  const page = await context.newPage();
  try {
    await page.goto(`${origin}/split/orders/`);
    const ids = dashboard.blocks.map((b) => b.id);
    expect(
      await pending(page).evaluateAll((nodes) =>
        nodes.map((n) => n.getAttribute("data-hm-pending")),
      ),
    ).toEqual(ids);
    expect(await page.locator("main section.hm-pending h2").allTextContents()).toEqual(
      await page
        .locator("main section.hm-pending[aria-labelledby]")
        .evaluateAll((nodes) =>
          nodes.map(
            (n) => document.getElementById(n.getAttribute("aria-labelledby") ?? "")?.textContent,
          ),
        ),
    );
    expect(await page.locator("main section.hm-pending h2").count()).toBe(4);
    expect(
      await page
        .locator(".hm-period, [data-hm-select]")
        .evaluateAll((nodes) => nodes.map((n) => getComputedStyle(n).opacity)),
    ).toEqual(["0.45", "0.45"]);
    expect(await held(page)).toEqual(["true"]);
    const plain = await context.newPage();
    await plain.goto(`${origin}/plain/orders/`);
    expect(await held(plain)).toEqual([null]);
    expect(await plain.locator("[data-hm-held], [data-hm-loading]").count()).toBe(0);
    expect(await plain.locator(".hm-period").evaluate((n) => getComputedStyle(n).opacity)).toBe(
      "1",
    );
    expect(await page.locator("main .hm-pending .hm-kpi-label").allTextContents()).toEqual([
      "Revenue",
      "Orders",
    ]);
    const size = (selector: string) =>
      page.locator(selector).evaluate((n) => {
        const { width, height } = n.getBoundingClientRect();
        return { width: Math.round(width), height: Math.round(height) };
      });
    const placeholder = await size('[data-hm-pending="trend"]');
    treatment = "";
    const live = await open("split");
    try {
      await block(live.page, "trend").waitFor();
      const final = await live.page
        .locator(`section[aria-labelledby="hm-trend-t"]`)
        .evaluate((n) => {
          const { width, height } = n.getBoundingClientRect();
          return { width: Math.round(width), height: Math.round(height) };
        });
      expect(placeholder).toEqual(final);
    } finally {
      await live.page.close();
    }
  } finally {
    await context.close();
  }
});

it("announces the controls as disabled before the runtime runs and enables them once every part is in", async () => {
  treatment = "";
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  let release = () => {};
  let requested = false;
  await page.route(/\/hatchmark\.[0-9a-f]+\.js$/, async (route) => {
    requested = true;
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    await route.continue();
  });
  try {
    await page.goto(`${origin}/split/orders/`, { waitUntil: "commit" });
    await expect.poll(() => requested).toBe(true);
    const button = page.locator(".hm-period-button");
    await button.focus();
    expect(await button.ariaSnapshot()).toContain("[disabled]");
    expect(await held(page)).toEqual(["true"]);
    await page.keyboard.press("Enter");
    expect(await page.locator(".hm-period-panel").isHidden()).toBe(true);
    release();
    await expect.poll(() => drawn(page)).toBe(2);
    expect(await held(page)).toEqual([null]);
    expect(await page.locator("[data-hm-held], [data-hm-loading]").count()).toBe(0);
    await button.focus();
    expect(await button.ariaSnapshot()).not.toContain("[disabled]");
    await page.keyboard.press("Enter");
    await page.locator(".hm-period-panel").waitFor();
  } finally {
    release();
    await page.close();
  }
});

it("keeps placeholders until every part is in when the address carries a state", async () => {
  treatment = "slow";
  completedFast = false;
  const { page, pageErrors } = await open("split", "orders/?region=EMEA");
  try {
    await expect.poll(() => completedFast).toBe(true);
    await page.waitForFunction(() => "hatchmarkPeriods" in globalThis);
    await page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => setTimeout(done, 100))),
    );
    expect(await drawn(page)).toBe(0);
    expect(await pending(page).count()).toBe(dashboard.blocks.length);
    releaseSlow();
    await expect.poll(() => drawn(page)).toBe(2);
    expect(await pending(page).count()).toBe(0);
    expect(new URL(page.url()).searchParams.get("region")).toBe("EMEA");
    expect(pageErrors).toEqual([]);
  } finally {
    releaseSlow();
    await page.close();
  }
});

it("carries the address's filters and theme through the finder while a part is loading", async () => {
  for (const slow of [false, true]) {
    treatment = slow ? "slow" : "";
    completedFast = false;
    const { page } = await open("split", "orders/?region=EMEA&theme=dark");
    try {
      await expect.poll(() => completedFast).toBe(true);
      if (!slow) await expect.poll(() => drawn(page)).toBe(2);
      await page.locator("[data-hm-find]:visible").first().click();
      const box = page.getByRole("combobox", { name: "Find a page" });
      await box.fill("By region");
      await box.press("Enter");
      await page.waitForURL(/by-region\//);
      const query = new URL(page.url()).searchParams;
      expect([query.get("region"), query.get("theme")], `slow=${slow}`).toEqual(["EMEA", "dark"]);
    } finally {
      releaseSlow();
      await page.close();
    }
  }
});

it("ends the busy state and says so when the period engine fails to load", async () => {
  treatment = "";
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    const errors: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    await page.route(/hatchmark-periods[^/]*\.js$/, (route) => route.abort());
    await page.goto(`${origin}/split/orders/`, { waitUntil: "networkidle" });
    expect(errors.join("\n")).toContain("period engine did not load");
    expect(await drawn(page)).toBe(0);
    expect(await pending(page).count()).toBe(0);
    expect(await page.getByRole("alert").textContent()).toBe(
      "This page's data didn't load. Reload the page to try again.",
    );
    expect(await held(page)).toEqual(["true"]);
    await page.locator(".hm-period-button").click({ force: true });
    expect(await page.locator(".hm-period-panel").isHidden()).toBe(true);
  } finally {
    await page.close();
  }
});

it("keeps focus on a drawn link when another block's part arrives", async () => {
  treatment = "slow";
  completedFast = false;
  const { page } = await open("split");
  try {
    const link = page.getByRole("link", { name: "Docs" });
    await link.waitFor();
    await expect.poll(() => link.getAttribute("data-hm-page")).toBe("");
    await link.focus();
    releaseSlow();
    await expect.poll(() => drawn(page)).toBe(2);
    expect(await link.evaluate((el) => document.activeElement === el)).toBe(true);
  } finally {
    releaseSlow();
    await page.close();
  }
});

for (const [report, name, count] of [
  ["shape", "After", 1],
  ["twins", "Orders", 2],
] as const) {
  it(`keeps the same link focused when a late block reflows a report's page breaks (${report})`, async () => {
    treatment = "";
    const page = await browser.newPage();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await page.route(`**/${report}/_blocks/slow.json`, async (route) => {
        await held;
        await route.continue();
      });
      await page.goto(`${origin}/split/${report}/`, { waitUntil: "domcontentloaded" });
      const links = page.locator("main").getByRole("link", { name, exact: true });
      const focused = () =>
        links.evaluateAll((nodes) => nodes.indexOf(document.activeElement as HTMLElement));
      await expect.poll(() => links.count()).toBe(count);
      expect(await pending(page).count()).toBe(1);
      await links.last().focus();
      const at = await focused();
      expect(at).toBeGreaterThan(-1);
      release();
      await expect.poll(() => pending(page).count()).toBe(0);
      expect(await focused()).toBe(at);
    } finally {
      release();
      await page.close();
    }
  });
}

it("changes the same KPI values via live selects and keyboard crossfilter picks", async () => {
  treatment = "";
  const snapshots = [];
  for (const site of ["plain", "split"]) {
    const { page, pageErrors } = await open(site);
    try {
      await page.locator(".hm-kpi-value").first().waitFor();
      const initial = await reading(page);
      await region(page, "EMEA").click();
      await page.waitForURL(/region=EMEA/);
      await expect.poll(() => reading(page)).not.toEqual(initial);
      const filtered = await reading(page);
      await page.locator('figure[data-hm-chart="by_channel"] svg[data-hm-kind]:visible').focus();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await page.waitForURL(/channel=/);
      await expect.poll(() => reading(page)).not.toEqual(filtered);
      snapshots.push({
        initial,
        filtered,
        picked: await reading(page),
        params: sortedQuery(new URL(page.url()).search),
      });
      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }
  expect(snapshots[1]).toEqual(snapshots[0]);
});
