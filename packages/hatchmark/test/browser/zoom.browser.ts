/// <reference lib="dom" />
import { readFile } from "node:fs/promises";
import path from "node:path";
import { type Browser, chromium, type Locator, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildProject, EXAMPLE, removeProjects, writeExample } from "../node/fixture.js";
import { fromYaml } from "../yaml.js";

let browser: Browser;
let root: string;

beforeAll(async () => {
  const read = async (name: string) =>
    fromYaml(await readFile(path.join(EXAMPLE, `dashboards/${name}.yaml`), "utf8"));
  const panels = {
    title: "Panels",
    period: {
      asOf: "latest_data",
      range: { start: "2025-10-01", end: "2026-10-01" },
      compare: "none",
    },
    blocks: [
      { type: "line", id: "by_region", metrics: ["customers"], grain: "month", facet: "region" },
    ],
  };
  const explorerShort = await read("explorer");
  explorerShort.period.range = "last_30_days";
  explorerShort.filters[0].default = { last: 30, unit: "day" };
  root = await writeExample(
    {},
    {
      trends: await read("trends"),
      explorer: await read("explorer"),
      explorer_short: explorerShort,
      panels,
    },
  );
  expect((await buildProject(root)).code).toBe(0);
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  await removeProjects();
});

const file = (name: string) => `file://${path.join(root, "dist", name, "index.html")}`;

async function open(name: string, query = ""): Promise<{ page: Page; errors: string[] }> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(`${file(name)}${query}`);
  return { page, errors };
}

const card = (page: Page, id: string) => page.locator(`section[aria-labelledby="hm-${id}-t"]`);
const subtitle = (page: Page, id: string) =>
  card(page, id)
    .locator(".hm-card-head p")
    .evaluate((line) =>
      [...line.childNodes]
        .filter(
          (n) => !(n instanceof HTMLElement && (n.hidden || n.classList.contains("hm-zoom-act"))),
        )
        .map((n) => n.textContent)
        .join(""),
    );
const shownSvg = (page: Page, id: string): Locator =>
  card(page, id).locator("svg[data-hm-kind]").filter({ visible: true }).first();
const zoomed = (page: Page, id: string, on: boolean) =>
  page.waitForFunction(
    ([block, want]) => {
      const zoom = document.querySelector<HTMLElement>(`section[aria-labelledby="hm-${block}-t"]`)
        ?.dataset.hmZoomed;
      return want ? Boolean(zoom) : zoom === "";
    },
    [id, on] as const,
  );
const query = (page: Page) => new URL(page.url()).searchParams;

async function readings(page: Page, id: string): Promise<Map<string, string[]>> {
  const json = await card(page, id)
    .locator(".hm-grain-panel:not([hidden]) figure > script, figure > script")
    .filter({ visible: false })
    .evaluateAll((nodes) =>
      nodes
        .filter((n) => !n.closest("[hidden]"))
        .map((n) => n.textContent ?? "")
        .slice(0, 1),
    );
  const chart = JSON.parse(json[0] ?? "{}") as {
    headers: string[];
    series: { text: string[] }[];
    total?: string[];
  };
  return new Map(
    chart.headers.map((h, i) => [
      h,
      [...chart.series.map((s) => s.text[i] ?? ""), chart.total?.[i] ?? ""],
    ]),
  );
}

async function drag(page: Page, svg: Locator, from: number, to: number, pointer = "mouse") {
  const box = await svg.boundingBox();
  if (!box) throw new Error("chart not shown");
  const y = box.y + box.height / 2;
  if (pointer === "mouse") {
    await page.mouse.move(box.x + box.width * from, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * ((from + to) / 2), y, { steps: 4 });
    await page.mouse.move(box.x + box.width * to, y, { steps: 4 });
    await page.mouse.up();
    return;
  }
  await svg.evaluate(
    (node, [x0, x1, top]) => {
      const fire = (type: string, x: number) =>
        node.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            pointerId: 7,
            pointerType: "touch",
            isPrimary: true,
            clientX: x,
            clientY: top,
          }),
        );
      fire("pointerdown", x0);
      for (let k = 1; k <= 8; k++) fire("pointermove", x0 + ((x1 - x0) * k) / 8);
      fire("pointerup", x1);
    },
    [box.x + box.width * from, box.x + box.width * to, y] as const,
  );
}

describe("zoom and brush", () => {
  it("zooms a line chart to the dragged months and reads the same numbers for them", async () => {
    const { page, errors } = await open("trends");
    const before = await readings(page, "revenue_by_region");
    const whole = await subtitle(page, "revenue_by_region");
    await drag(page, shownSvg(page, "revenue_by_region"), 0.3, 0.7);
    await zoomed(page, "revenue_by_region", true);
    const after = await readings(page, "revenue_by_region");
    expect(after.size).toBeGreaterThan(1);
    expect(after.size).toBeLessThan(before.size);
    for (const [head, values] of after) expect(values).toEqual(before.get(head));
    const range = query(page).get("zoom.revenue_by_region") ?? "";
    expect(range).toMatch(/^\d{4}-\d{2}-01\.\.\d{4}-\d{2}-\d{2}$/);
    expect(await subtitle(page, "revenue_by_region")).not.toBe(whole);
    expect(await card(page, "revenue_by_region").locator(".hm-zoom-reset").count()).toBe(1);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("keeps the zoom across the grain switch and a reload, and resets it", async () => {
    const { page, errors } = await open("trends", "?zoom.revenue_by_region=2026-02-01..2026-07-31");
    await zoomed(page, "revenue_by_region", true);
    expect(await subtitle(page, "revenue_by_region")).toBe("Revenue by month, Feb – Jul 2026");
    await page.locator('[data-hm-grain-filter] button[data-hm-grain^="week"]').click();
    expect(await subtitle(page, "revenue_by_region")).toBe("Revenue by week, Feb 1 – Aug 1, 2026");
    await shownSvg(page, "revenue_by_region").dblclick();
    await zoomed(page, "revenue_by_region", false);
    expect(query(page).has("zoom.revenue_by_region")).toBe(false);
    await page.goto(`${file("trends")}?zoom.revenue_by_region=2026-02-01..2026-07-31`);
    await zoomed(page, "revenue_by_region", true);
    await shownSvg(page, "revenue_by_region").focus();
    await page.keyboard.press("Escape");
    await zoomed(page, "revenue_by_region", false);
    await page.goto(
      `${file("trends")}?zoom.revenue_by_region=2026-02-01..2026-07-31&grain=week%3Asunday`,
    );
    await zoomed(page, "revenue_by_region", true);
    await card(page, "revenue_by_region").locator(".hm-zoom-reset").click();
    await zoomed(page, "revenue_by_region", false);
    expect(query(page).has("zoom.revenue_by_region")).toBe(false);
    expect(await subtitle(page, "revenue_by_region")).toBe(
      "Revenue by week, Sep 28, 2025 – Sep 30, 2026",
    );
    expect(await card(page, "revenue_by_region").locator(".hm-zoom-reset").count()).toBe(0);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("zooms a time bar chart from the keyboard and keeps focus on the chart", async () => {
    const { page, errors } = await open("trends");
    await shownSvg(page, "orders_over_time").focus();
    await page.keyboard.press("End");
    for (let k = 0; k < 3; k++) await page.keyboard.press("Shift+ArrowLeft");
    expect(await card(page, "orders_over_time").locator(".hm-brush-label").textContent()).toBe(
      "Jun – Sep 2026",
    );
    expect(
      await card(page, "orders_over_time").locator(".hm-sr[aria-live]").first().textContent(),
    ).toContain("Enter zooms in");
    await page.keyboard.press("Enter");
    await zoomed(page, "orders_over_time", true);
    expect(await subtitle(page, "orders_over_time")).toBe("Orders by month, Jun – Sep 2026");
    expect(
      await page.evaluate(() =>
        document.activeElement?.closest("section")?.getAttribute("aria-labelledby"),
      ),
    ).toBe("hm-orders_over_time-t");
    expect(errors).toEqual([]);
    await page.close();
  });

  it("leaves a touch drag to the tooltip and the page scroll", async () => {
    const { page } = await open("trends");
    await drag(page, shownSvg(page, "revenue_by_region"), 0.2, 0.8, "touch");
    await page.waitForTimeout(300);
    expect(query(page).has("zoom.revenue_by_region")).toBe(false);
    expect(await card(page, "revenue_by_region").getAttribute("data-hm-zoomed")).toBeNull();
    await page.close();
  });

  it("zooms every small multiple to the same buckets on one value scale", async () => {
    const { page, errors } = await open("panels");
    const heads = () =>
      card(page, "by_region")
        .locator("figure > script")
        .evaluateAll((nodes) => nodes.map((n) => JSON.parse(n.textContent ?? "{}").headers));
    const before = await heads();
    expect(before.length).toBeGreaterThan(1);
    const panel = card(page, "by_region").locator("svg[data-hm-kind]").filter({ visible: true });
    await drag(page, panel.nth(1), 0.4, 0.9);
    await zoomed(page, "by_region", true);
    const after = await heads();
    expect(after.length).toBe(before.length);
    for (const h of after) expect(h).toEqual(after[0]);
    expect(after[0].length).toBeLessThan(before[0].length);
    const scales = await card(page, "by_region")
      .locator("svg[data-hm-kind]")
      .filter({ visible: true })
      .evaluateAll((svgs) =>
        svgs.map((s) => s.getAttribute("data-hm-y")?.split(",").slice(0, 2).join()),
      );
    expect(new Set(scales).size).toBe(1);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("keeps a zoom the new period still holds and drops one it doesn't", async () => {
    const { page, errors } = await open("explorer");
    const presets = await page
      .locator("[data-hm-preset]")
      .evaluateAll((nodes) => nodes.map((n) => (n as HTMLElement).dataset.hmPreset ?? ""));
    await drag(page, shownSvg(page, "revenue_by_region"), 0.75, 0.95);
    await zoomed(page, "revenue_by_region", true);
    const range = query(page).get("zoom.revenue_by_region");
    const choose = async (key: string) => {
      await page.locator(".hm-period-button").click();
      await page.locator(`[data-hm-preset="${key}"]`).click();
      await page.waitForFunction(
        () => !document.querySelector("main.hm-grid")?.hasAttribute("aria-busy"),
      );
    };
    const year = presets.find((p) => p.includes("year"));
    if (year) {
      await choose(year);
      await zoomed(page, "revenue_by_region", true);
      expect(query(page).get("zoom.revenue_by_region")).toBe(range);
    }
    const week = presets.find((p) => p.includes("7"));
    if (!week) throw new Error(`no 7 day preset in ${presets.join(" ")}`);
    await choose(week);
    await page.waitForFunction(
      () => !new URL(location.href).searchParams.has("zoom.revenue_by_region"),
    );
    expect(await card(page, "revenue_by_region").locator(".hm-zoom-reset").count()).toBe(0);
    expect(errors).toEqual([]);
    await page.close();
  });
});

describe("zoom state from the address and the grain on screen", () => {
  const heads = async (page: Page, id: string) => [...(await readings(page, id)).keys()];
  const weekly = (page: Page) =>
    page.locator('[data-hm-grain-filter] button[data-hm-grain^="week"]').click();

  it("ignores an impossible date and still wires the page", async () => {
    const { page, errors } = await open(
      "explorer",
      "?zoom.revenue_by_region=2026-02-01..2026-13-01",
    );
    await page.waitForFunction(
      () => !new URL(location.href).searchParams.has("zoom.revenue_by_region"),
    );
    await page.locator(".hm-period-button").click();
    expect(await page.locator("[data-hm-preset]").first().isVisible()).toBe(true);
    await page.keyboard.press("Escape");
    await drag(page, shownSvg(page, "revenue_by_region"), 0.75, 0.95);
    await zoomed(page, "revenue_by_region", true);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("keeps the last valid value and drops one no grain can show", async () => {
    const { page, errors } = await open(
      "trends",
      "?zoom.revenue_by_region=2026-02-01..2026-07-31&zoom.revenue_by_region=bad&zoom.orders_over_time=1900-01-01..1900-02-01",
    );
    await zoomed(page, "revenue_by_region", true);
    await page.waitForFunction(
      () => !new URL(location.href).searchParams.has("zoom.orders_over_time"),
    );
    expect(query(page).getAll("zoom.revenue_by_region")).toEqual(["2026-02-01..2026-07-31"]);
    expect(await subtitle(page, "revenue_by_region")).toBe("Revenue by month, Feb – Jul 2026");
    expect(errors).toEqual([]);
    await page.close();
  });

  it("zooms the weeks brushed on the week grain and keeps them on reload", async () => {
    const { page, errors } = await open("trends");
    await weekly(page);
    const before = await heads(page, "revenue_by_region");
    const at = before.findIndex((h) => /Mar 8/.test(h));
    expect(at).toBeGreaterThan(0);
    await shownSvg(page, "revenue_by_region").focus();
    await page.keyboard.press("Home");
    for (let k = 0; k < at; k++) await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.press("Enter");
    await zoomed(page, "revenue_by_region", true);
    const want = before.slice(at, at + 3);
    expect(await heads(page, "revenue_by_region")).toEqual(want);
    expect(await subtitle(page, "revenue_by_region")).toBe("Revenue by week, Mar 8 – 28, 2026");
    await page.reload();
    await zoomed(page, "revenue_by_region", true);
    expect(await heads(page, "revenue_by_region")).toEqual(want);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("brushes again from the weeks the chart shows", async () => {
    const { page, errors } = await open(
      "trends",
      "?grain=week%3Asunday&zoom.revenue_by_region=2026-01-04..2026-06-27",
    );
    await zoomed(page, "revenue_by_region", true);
    const shown = await heads(page, "revenue_by_region");
    expect(shown[0]).toMatch(/Jan 4/);
    await shownSvg(page, "revenue_by_region").focus();
    await page.keyboard.press("Home");
    for (let k = 0; k < 3; k++) await page.keyboard.press("ArrowRight");
    for (let k = 0; k < 4; k++) await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      () =>
        new URL(location.href).searchParams.get("zoom.revenue_by_region") !==
        "2026-01-04..2026-06-27",
    );
    await zoomed(page, "revenue_by_region", true);
    expect(await heads(page, "revenue_by_region")).toEqual(shown.slice(3, 8));
    expect(errors).toEqual([]);
    await page.close();
  });

  it("keeps keyboard focus on the small multiple it zoomed from", async () => {
    const { page, errors } = await open("panels");
    const panel = card(page, "by_region")
      .locator("svg[data-hm-kind]")
      .filter({ visible: true })
      .nth(1);
    const second = await panel.evaluate((svg) =>
      svg.closest("[data-hm-chart]")?.getAttribute("data-hm-chart"),
    );
    expect(second).toMatch(/by_region-1/);
    await panel.focus();
    await page.keyboard.press("Home");
    await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.press("Enter");
    await zoomed(page, "by_region", true);
    await page.waitForFunction(
      (want) =>
        document.activeElement?.closest("[data-hm-chart]")?.getAttribute("data-hm-chart") === want,
      second,
    );
    expect(errors).toEqual([]);
    await page.close();
  });

  it("leaves the chart and the address alone when the renderer cannot load", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.route(/hatchmark-periods/, (route) => route.abort());
    await page.goto(file("trends"));
    const before = await heads(page, "revenue_by_region");
    await drag(page, shownSvg(page, "revenue_by_region"), 0.3, 0.7);
    await page.waitForFunction(() =>
      [...document.querySelectorAll(".hm-sr[aria-live]")].some((p) =>
        p.textContent?.includes("could not load"),
      ),
    );
    expect(query(page).has("zoom.revenue_by_region")).toBe(false);
    expect(await heads(page, "revenue_by_region")).toEqual(before);
    expect(errors).toEqual([]);
    await page.close();
  });
});

const keyBrush = async (page: Page) => {
  await shownSvg(page, "revenue_by_region").focus();
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("Enter");
};

describe("zoom across reloads, resets and failed loads", () => {
  it("restores a zoom outside the default period on reload", async () => {
    const { page } = await open("explorer_short");
    await page.locator(".hm-period-button").click();
    await page.locator('[data-hm-preset="last_12_months"]').click();
    await page.waitForFunction(() => !document.querySelector("main")?.hasAttribute("aria-busy"));
    await keyBrush(page);
    await zoomed(page, "revenue_by_region", true);
    const before = {
      url: query(page).toString(),
      heads: [...(await readings(page, "revenue_by_region")).keys()],
    };
    await page.reload();
    await page.waitForFunction(() => !document.querySelector("main")?.hasAttribute("aria-busy"));
    const after = {
      url: query(page).toString(),
      heads: [...(await readings(page, "revenue_by_region")).keys()],
    };
    expect(after).toEqual(before);
    await page.close();
  });

  it("keeps keyboard focus in the chart when Reset is activated", async () => {
    const { page } = await open("trends", "?zoom.revenue_by_region=2026-02-01..2026-07-31");
    await zoomed(page, "revenue_by_region", true);
    const reset = card(page, "revenue_by_region").locator(".hm-zoom-reset");
    await reset.focus();
    await page.keyboard.press("Enter");
    await zoomed(page, "revenue_by_region", false);
    const focus = await page.evaluate(() => document.activeElement?.tagName);
    expect(focus).toBe("svg");
    await page.close();
  });

  it("brushes from the months on screen after a URL zoom failed to load", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
    const matcher = /hatchmark-periods/;
    await page.route(matcher, (route) => route.abort());
    const failed = page.waitForEvent("requestfailed", { predicate: (r) => matcher.test(r.url()) });
    await page.goto(file("trends") + "?zoom.revenue_by_region=2026-02-01..2026-07-31");
    await failed;
    const before = [...(await readings(page, "revenue_by_region")).keys()];
    expect(before.slice(0, 2)).toEqual(["Oct 2025", "Nov 2025"]);
    await page.unroute(matcher);
    await keyBrush(page);
    await zoomed(page, "revenue_by_region", true);
    const after = [...(await readings(page, "revenue_by_region")).keys()];
    expect(after).toEqual(before.slice(0, 2));
    await page.close();
  });

  it("keeps a zoom inside a custom period from a shared link", async () => {
    const { page, errors } = await open(
      "explorer",
      "?period=2025-01-01..2025-03-31&zoom.revenue_by_region=2025-02-01..2025-02-28",
    );
    await zoomed(page, "revenue_by_region", true);
    await page.waitForFunction(() => !document.querySelector("main")?.hasAttribute("aria-busy"));
    await page.waitForTimeout(100);
    expect(query(page).get("zoom.revenue_by_region")).toBe("2025-02-01..2025-02-28");
    expect(
      await card(page, "revenue_by_region").evaluate((c) => (c as HTMLElement).dataset.hmZoomed),
    ).toBe("2025-02-01..2025-02-28");
    expect(errors).toEqual([]);
    await page.close();
  });

  it("brushes the month grain after a week zoom it cannot show, and weeks follow", async () => {
    const { page, errors } = await open(
      "trends",
      "?grain=week%3Asunday&zoom.revenue_by_region=2026-03-08..2026-03-28",
    );
    await zoomed(page, "revenue_by_region", true);
    await page.locator('[data-hm-grain-filter] button[data-hm-grain="month"]').click();
    const months = [...(await readings(page, "revenue_by_region")).keys()];
    expect(months).toHaveLength(12);
    await shownSvg(page, "revenue_by_region").focus();
    await page.keyboard.press("Home");
    for (let k = 0; k < 2; k++) await page.keyboard.press("ArrowRight");
    for (let k = 0; k < 2; k++) await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      () =>
        new URL(location.href).searchParams.get("zoom.revenue_by_region") !==
        "2026-03-08..2026-03-28",
    );
    await zoomed(page, "revenue_by_region", true);
    expect([...(await readings(page, "revenue_by_region")).keys()]).toEqual(months.slice(2, 5));
    await page.locator('[data-hm-grain-filter] button[data-hm-grain^="week"]').click();
    const weeks = [...(await readings(page, "revenue_by_region")).keys()];
    expect(weeks.length).toBeGreaterThan(8);
    expect(weeks.length).toBeLessThan(53);
    expect(errors).toEqual([]);
    await page.close();
  });
});

describe("zoom links with a preset period and a renderer that recovers", () => {
  const settledZoom = (page: Page) =>
    page.waitForFunction(() => !document.querySelector("main")?.hasAttribute("aria-busy"));

  it("keeps a zoom a non-default preset can show and drops one it cannot", async () => {
    const { page, errors } = await open("explorer");
    const presets = await page
      .locator("[data-hm-preset]")
      .evaluateAll((nodes) => nodes.map((n) => (n as HTMLElement).dataset.hmPreset ?? ""));
    const month = presets.find((p) => p.includes("30"));
    if (!month) throw new Error(`no 30 day preset in ${presets.join(" ")}`);
    const period = `?period=${encodeURIComponent(month)}`;
    await page.goto(`${file("explorer")}${period}&zoom.revenue_by_region=2026-10-11..2026-10-24`);
    await zoomed(page, "revenue_by_region", true);
    await settledZoom(page);
    expect(query(page).get("zoom.revenue_by_region")).toBe("2026-10-11..2026-10-24");
    expect((await readings(page, "revenue_by_region")).size).toBe(2);
    await page.goto(`${file("explorer")}${period}&zoom.revenue_by_region=2026-03-01..2026-04-30`);
    await page.waitForFunction(
      () => !new URL(location.href).searchParams.has("zoom.revenue_by_region"),
    );
    expect(await card(page, "revenue_by_region").locator(".hm-zoom-reset").count()).toBe(0);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("brushes the shown months once the renderer loads after failing on the URL zoom", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
    let fail = true;
    await page.route(/hatchmark-periods/, (route) => (fail ? route.abort() : route.continue()));
    const failed = page.waitForEvent("requestfailed", {
      predicate: (r) => /hatchmark-periods/.test(r.url()),
    });
    await page.goto(`${file("trends")}?zoom.revenue_by_region=2026-02-01..2026-07-31`);
    await failed;
    const before = [...(await readings(page, "revenue_by_region")).keys()];
    expect(before).toHaveLength(12);
    fail = false;
    await shownSvg(page, "revenue_by_region").focus();
    await page.keyboard.press("Home");
    await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      () =>
        new URL(location.href).searchParams.get("zoom.revenue_by_region") !==
        "2026-02-01..2026-07-31",
    );
    await zoomed(page, "revenue_by_region", true);
    expect([...(await readings(page, "revenue_by_region")).keys()]).toEqual(before.slice(0, 3));
    await page.close();
  });
});
