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
  root = await writeExample(
    {},
    { trends: await read("trends"), explorer: await read("explorer"), panels },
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
