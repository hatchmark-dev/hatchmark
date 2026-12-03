/// <reference lib="dom" />
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type DevEvent, type DevServer, startDevServer } from "../../src/dev/server.js";

const EXAMPLE = fileURLToPath(new URL("../../examples/global-sales/", import.meta.url));
const F = "```";
const REPORT = [
  "---",
  "title: Channel review",
  "period:",
  "  asOf: latest_data",
  "  range: last_12_months",
  "  compare: previous_period",
  "---",
  "",
  "Revenue reached {{revenue}} over the year.",
  "",
  `${F}hatchmark`,
  "type: bar",
  "title: Revenue by channel",
  "metrics: [revenue]",
  "by: channel",
  F,
  "",
  "---",
  "",
  `${F}hatchmark`,
  "type: donut",
  "title: Revenue by category",
  "metric: revenue",
  "by: category",
  F,
  "",
].join("\n");
let browser: Browser;
let dir: string;
let server: DevServer;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "hatchmark-dev-browser-"));
  await cp(EXAMPLE, dir, {
    recursive: true,
    filter: (src) => !src.split(path.sep).includes("dist"),
  });
  await mkdir(path.join(dir, "reports"));
  await writeFile(path.join(dir, "reports", "review.md"), REPORT);
  const started = await startDevServer({ root: dir, port: 0, host: "127.0.0.1", log: () => {} });
  if ("report" in started) throw new Error(JSON.stringify(started.report));
  server = started.server;
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
  await rm(dir, { recursive: true, force: true });
});

const edit = async (file: string, change: (text: string) => string) => {
  const at = path.join(dir, file);
  await writeFile(at, change(await readFile(at, "utf8")));
};

async function open(page: Page, dashboard = "sales"): Promise<void> {
  const connected = page.waitForEvent("console", (m) => m.text().includes("[hatchmark] connected"));
  await page.goto(new URL(`/${dashboard}/`, server.url).href);
  await connected;
}

describe("hatchmark dev in the browser", () => {
  it("swaps a changed card in place on a report page, in its own section", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await open(page, "review");
    await page.evaluate(() => {
      (window as unknown as { hmMarker: boolean }).hmMarker = true;
    });
    await edit("reports/review.md", (t) =>
      t.replace("title: Revenue by category\n", "title: Revenue by product category\n"),
    );
    const title = page.locator("main.hm-sections > section.hm-grid").nth(1).locator("h2");
    await expect
      .poll(() => title.textContent(), { timeout: 15_000 })
      .toBe("Revenue by product category");
    expect(await page.evaluate(() => (window as unknown as { hmMarker?: boolean }).hmMarker)).toBe(
      true,
    );
    expect(await page.locator("main.hm-sections > section.hm-grid").count()).toBe(2);
    expect(
      await page.locator("main.hm-sections > section.hm-grid").first().locator("h2").textContent(),
    ).toBe("Revenue by channel");
    await page.close();
  });

  it("swaps a changed card in place and its tooltip works after the swap", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await open(page);
    await page.evaluate(() => {
      (window as unknown as { hmMarker: boolean }).hmMarker = true;
    });
    await edit("dashboards/sales.yaml", (t) =>
      t.replace("title: Revenue by channel\n", "title: Revenue by sales channel\n"),
    );
    const title = page.locator(".hm-bar h2");
    await expect
      .poll(() => title.textContent(), { timeout: 15_000 })
      .toBe("Revenue by sales channel");
    expect(await page.evaluate(() => (window as unknown as { hmMarker?: boolean }).hmMarker)).toBe(
      true,
    );
    const svg = page.locator(".hm-bar svg").filter({ visible: true });
    const box = (await svg.boundingBox()) as {
      x: number;
      y: number;
      width: number;
      height: number;
    };
    await page.mouse.move(box.x + box.width * 0.5, box.y + 30);
    const tip = page.locator(".hm-bar .hm-tip");
    await expect.poll(() => tip.isVisible()).toBe(true);
    expect(await tip.textContent()).toMatch(/\$/);
    await page.close();
  });

  it("keeps the reader's grain on a swapped card", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await open(page, "trends");
    await page.locator("[data-hm-grain-filter] button[data-hm-grain='quarter:01-01']").click();
    const orders = page.locator(".hm-bar");
    await orders.locator(".hm-seg button[data-hm-grain=month]").click();
    await edit("dashboards/trends.yaml", (t) =>
      t
        .replace("title: Revenue by region\n", "title: Regional revenue\n")
        .replace("title: Orders\n", "title: Paid orders\n"),
    );
    const line = page.locator(".hm-line").first();
    await expect
      .poll(() => line.locator("h2 span:not([hidden])").textContent(), { timeout: 15_000 })
      .toContain("Regional revenue");
    await expect
      .poll(() => orders.locator("h2 span:not([hidden])").textContent())
      .toContain("Paid orders");
    const selected = (card: typeof line) =>
      card.locator(".hm-seg button[aria-checked=true]").getAttribute("data-hm-grain");
    expect(await selected(line)).toBe("quarter:01-01");
    expect(await selected(orders)).toBe("month");
    expect(await line.locator(".hm-grain-panel:not([hidden])").getAttribute("data-hm-grain")).toBe(
      "quarter:01-01",
    );
    expect(await selected(page.locator(".hm-area"))).toBe("month");
    await page.close();
  });

  it("lays the error overlay over the page and clears it on the next good build", async () => {
    const shots = process.env.HATCHMARK_DEV_SCREENSHOTS;
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    await open(page);
    const good = await readFile(path.join(dir, "dashboards/sales.yaml"), "utf8");
    await edit("dashboards/sales.yaml", (t) => t.replace("metric: orders\n", "metric: orderz\n"));
    const overlay = page.locator("#hm-dev-overlay");
    await expect.poll(() => overlay.isVisible(), { timeout: 15_000 }).toBe(true);
    expect(await overlay.locator("pre").textContent()).toContain("error[HM2003]");
    const color = await overlay
      .locator(".hm-dx-error")
      .first()
      .evaluate((node) => getComputedStyle(node).color);
    const bad = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--hm-bad").trim(),
    );
    expect(color).toBe(hexToRgb(bad));
    if (shots) {
      await mkdir(shots, { recursive: true });
      await page.screenshot({ path: path.join(shots, "overlay-light.png") });
      await page.evaluate(() => {
        document.documentElement.dataset.theme = "dark";
      });
      await page.screenshot({ path: path.join(shots, "overlay-dark.png") });
    }
    await writeFile(path.join(dir, "dashboards/sales.yaml"), good);
    await expect.poll(() => overlay.count(), { timeout: 15_000 }).toBe(0);
    await page.close();
  });
});

function hexToRgb(hex: string): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

async function ownServer(change?: (dir: string) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), "hatchmark-dev-routes-"));
  await cp(EXAMPLE, root, {
    recursive: true,
    filter: (src) => !src.split(path.sep).includes("dist"),
  });
  await change?.(root);
  const events: DevEvent[] = [];
  const started = await startDevServer({
    root,
    port: 0,
    host: "127.0.0.1",
    log: () => {},
    onEvent: (event) => events.push(event),
  });
  if ("report" in started) throw new Error(JSON.stringify(started.report));
  return {
    root,
    events,
    server: started.server,
    close: async () => {
      await started.server.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

const connected = (page: Page) =>
  page.waitForEvent("console", {
    predicate: (m) => m.text().includes("[hatchmark] connected"),
    timeout: 15_000,
  });

async function expectLiveAgain(
  page: Page,
  own: { root: string; events: DevEvent[] },
  restore: () => Promise<void>,
) {
  const root = own.root;
  const loads: number[] = [];
  const started = Date.now();
  page.on("load", () => loads.push(Date.now() - started));
  const reconnected = connected(page);
  await restore();
  await expect
    .poll(() => page.locator("h1").textContent(), { timeout: 15_000 })
    .toBe("Global sales");
  await reconnected;
  await page.evaluate(() => {
    (window as unknown as { hmMarker: boolean }).hmMarker = true;
  });
  const file = path.join(root, "dashboards/sales.yaml");
  await writeFile(
    file,
    (await readFile(file, "utf8")).replace(
      "title: Revenue by channel\n",
      "title: Channel revenue\n",
    ),
  );
  await expect
    .poll(() => page.locator(".hm-bar h2").textContent(), { timeout: 15_000 })
    .toBe("Channel revenue");
  expect(
    await page.evaluate(() => (window as unknown as { hmMarker?: boolean }).hmMarker),
    `reloaded after the file came back: loads at ${JSON.stringify(loads)} ms, dev events ${JSON.stringify(own.events.map((e) => [e.event, (e.data as { dashboard?: string }).dashboard]))}`,
  ).toBe(true);
}

describe("an open dev tab whose dashboard comes and goes", () => {
  it("shows a tab whose first build failed that its file was removed, then the live page", async () => {
    const own = await ownServer(async (root) => {
      const file = path.join(root, "dashboards/sales.yaml");
      await writeFile(
        file,
        (await readFile(file, "utf8")).replace("metric: orders\n", "metric: orderz\n"),
      );
    });
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    try {
      const ready = connected(page);
      await page.goto(new URL("/sales/", own.server.url).href);
      await ready;
      expect(await page.locator("h1").textContent()).toBe("Waiting for a good build");
      expect(await page.locator("#hm-dev-overlay").isVisible()).toBe(true);
      const good = await readFile(path.join(EXAMPLE, "dashboards/sales.yaml"), "utf8");
      const removed = connected(page);
      await rm(path.join(own.root, "dashboards/sales.yaml"));
      await expect
        .poll(() => page.locator("h1").textContent(), { timeout: 15_000 })
        .toBe("Dashboard removed");
      await removed;
      expect(await page.locator("#hm-dev-overlay").count()).toBe(0);
      await expectLiveAgain(page, own, () =>
        writeFile(path.join(own.root, "dashboards/sales.yaml"), good),
      );
    } finally {
      await page.close();
      await own.close();
    }
  });

  it("shows a live tab that its file was moved away, then reloads it when the file is back", async () => {
    const own = await ownServer();
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    try {
      const ready = connected(page);
      await page.goto(new URL("/sales/", own.server.url).href);
      await ready;
      expect(await page.locator("h1").textContent()).toBe("Global sales");
      const file = path.join(own.root, "dashboards/sales.yaml");
      const hold = path.join(own.root, "sales.hold");
      const removed = connected(page);
      await rename(file, hold);
      await expect
        .poll(() => page.locator("h1").textContent(), { timeout: 15_000 })
        .toBe("Dashboard removed");
      await removed;
      await expectLiveAgain(page, own, () => rename(hold, file));
    } finally {
      await page.close();
      await own.close();
    }
  });

  it("reloads a removed tab whose dev client loaded only after the file came back", async () => {
    const own = await ownServer();
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    try {
      const ready = connected(page);
      await page.goto(new URL("/sales/", own.server.url).href);
      await ready;
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route(/hatchmark-dev-client/, async (route) => {
        await held;
        await route.continue();
      });
      const file = path.join(own.root, "dashboards/sales.yaml");
      const hold = path.join(own.root, "sales.hold");
      await rename(file, hold);
      await expect
        .poll(() => page.locator("h1").textContent(), { timeout: 15_000 })
        .toBe("Dashboard removed");
      const sent = own.events.length;
      await rename(hold, file);
      await expect
        .poll(() => own.events.slice(sent).some((e) => e.event === "hatchmark:reload"), {
          timeout: 15_000,
        })
        .toBe(true);
      await own.server.idle();
      expect(await page.locator("h1").textContent()).toBe("Dashboard removed");
      await expectLiveAgain(page, own, async () => release());
    } finally {
      await page.close();
      await own.close();
    }
  });
});

describe("a dev tab across a server restart", () => {
  it("reloads a page the previous server rendered when its client connects to the new one", async () => {
    const own = await ownServer();
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const url = new URL("/sales/", own.server.url);
    const file = path.join(own.root, "dashboards/sales.yaml");
    let restarted: DevServer | undefined;
    try {
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route("**/@vite/client", async (route) => {
        await held;
        await route.continue();
      });
      await page.goto(url.href, { waitUntil: "commit" });
      await expect.poll(() => page.locator("h1").textContent()).toBe("Global sales");
      await own.server.close();
      await writeFile(
        file,
        (await readFile(file, "utf8")).replace("title: Global sales\n", "title: Restarted sales\n"),
      );
      const started = await startDevServer({
        root: own.root,
        port: Number(url.port),
        host: "127.0.0.1",
        log: () => {},
      });
      if ("report" in started) throw new Error(JSON.stringify(started.report));
      restarted = started.server;
      const live = connected(page);
      release();
      await live;
      expect(await page.locator("h1").textContent()).toBe("Restarted sales");
    } finally {
      await page.close();
      await (restarted ?? own.server).close();
      await rm(own.root, { recursive: true, force: true });
    }
  });
});

describe("a dev tab on a removed report", () => {
  it("names the report's own file when it is moved away", async () => {
    const own = await ownServer(async (root) => {
      await mkdir(path.join(root, "reports"));
      await writeFile(path.join(root, "reports", "review.md"), REPORT);
    });
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    try {
      const live = connected(page);
      await page.goto(new URL("/review/", own.server.url).href);
      await live;
      await rename(path.join(own.root, "reports", "review.md"), path.join(own.root, "review.hold"));
      await expect
        .poll(() => page.locator("h1").textContent(), { timeout: 15_000 })
        .toBe("Report removed");
      expect(await page.locator(".hm-caption").textContent()).toBe(
        "reports/review.md does not exist. This page reloads when it comes back.",
      );
    } finally {
      await page.close();
      await own.close();
    }
  });
});

describe("a dev tab with a pick", () => {
  it("clears a pick the rebuilt page no longer offers and shows the whole page again", async () => {
    const own = await ownServer();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      const live = connected(page);
      await page.goto(new URL("/sales/", own.server.url).href);
      await live;
      await page.evaluate(() => {
        (window as unknown as { hmMarker: boolean }).hmMarker = true;
      });
      const revenue = page.locator(".hm-kpi").first().locator(".hm-kpi-value");
      const whole = await revenue.textContent();
      await page.locator(".hm-bar svg[data-hm-kind]:visible").first().focus();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await expect.poll(() => new URL(page.url()).searchParams.get("channel")).not.toBeNull();
      await expect.poll(() => revenue.textContent()).not.toBe(whole);
      const file = path.join(own.root, "dashboards/sales.yaml");
      await writeFile(
        file,
        (await readFile(file, "utf8")).replace("    by: channel\n", "    by: country\n"),
      );
      await expect
        .poll(() => new URL(page.url()).searchParams.get("channel"), { timeout: 15_000 })
        .toBeNull();
      await expect.poll(() => revenue.textContent()).toBe(whole);
      expect(await page.locator("[data-hm-picks]").isHidden()).toBe(true);
      expect(await page.locator(".hm-picked").count()).toBe(0);
      await page.locator(".hm-bar svg[data-hm-kind]:visible").first().focus();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await expect.poll(() => new URL(page.url()).searchParams.get("country")).not.toBeNull();
      await expect.poll(() => revenue.textContent()).not.toBe(whole);
      expect(new URL(page.url()).searchParams.get("channel")).toBeNull();
      expect(
        await page.evaluate(() => (window as unknown as { hmMarker?: boolean }).hmMarker),
      ).toBe(true);
    } finally {
      await page.close();
      await own.close();
    }
  });
});

describe("a dev tab with a select filter", () => {
  it("keeps the reader's choice across a rebuild and shows the rebuilt numbers for it", async () => {
    const own = await ownServer(async (root) => {
      await writeFile(
        path.join(root, "dashboards", "picked.yaml"),
        [
          "title: Picked",
          "filters:",
          "  - type: select",
          "    id: region",
          "    label: Region",
          "    column: region",
          "blocks:",
          "  - type: kpi",
          "    id: orders",
          "    metric: orders",
          "",
        ].join("\n"),
      );
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      const live = connected(page);
      await page.goto(new URL("/picked/", own.server.url).href);
      await live;
      await page.locator('[data-hm-select="region"] [data-hm-option="APAC"]').click();
      const value = page.locator(".hm-kpi-value");
      await expect.poll(() => new URL(page.url()).searchParams.get("region")).toBe("APAC");
      const apac = await value.textContent();
      const metric = path.join(own.root, "metrics", "orders.yaml");
      await writeFile(metric, (await readFile(metric, "utf8")).replace("op: eq\n", "op: neq\n"));
      await expect.poll(() => value.textContent(), { timeout: 15_000 }).not.toBe(apac);
      expect(
        await page
          .locator('[data-hm-select="region"] [role=radio][aria-checked=true]')
          .textContent(),
      ).toBe("APAC");
      const shown = Number((await value.textContent())?.replace(/[^0-9]/g, ""));
      await page.locator('[data-hm-select="region"] [data-hm-all]').click();
      await expect.poll(() => value.textContent()).not.toBe(String(shown));
      const all = Number((await value.textContent())?.replace(/[^0-9]/g, ""));
      expect(all).toBeGreaterThan(shown);
    } finally {
      await page.close();
      await own.close();
    }
  });
});
