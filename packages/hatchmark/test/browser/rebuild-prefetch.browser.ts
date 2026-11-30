/// <reference lib="dom" />
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build } from "../../src/cli/commands/build.js";
import { createHandler } from "../../src/serve/http.js";
import { removeProjects, writeExample } from "../node/fixture.js";
import { fromYaml, toYaml } from "../yaml.js";

const KPIS = [{ type: "kpi", id: "revenue", metric: "revenue" }];
const PERIOD = { asOf: "latest_data", range: "last_12_months", compare: "previous_period" };

let browser: Browser;
let server: Server;
let origin: string;
let root: string;
let out: string;
const builds: { dir: string; id: string }[] = [];
let live = 0;
let speculative: string[] = [];

async function buildInto(dir: string): Promise<string> {
  const result = await build(
    {
      io: {
        stdout: () => {},
        stderr: () => {},
        cwd: root,
        env: {},
        stdoutIsTTY: false,
        isAgent: async () => false,
      },
      root,
      mode: "json",
      color: false,
      quiet: true,
    },
    { out: dir, freshness: true },
  );
  return (result.json as { build: string }).build;
}

beforeAll(async () => {
  root = await writeExample(
    {},
    {
      orders: { title: "Orders", period: PERIOD, blocks: KPIS },
      trends: { title: "Sales trends", period: PERIOD, blocks: KPIS },
    },
  );
  out = await mkdtemp(path.join(tmpdir(), "hatchmark-rebuild-"));
  builds.push({ dir: path.join(out, "a"), id: await buildInto(path.join(out, "a")) });
  const file = path.join(root, "dashboards", "trends.yaml");
  const trends = fromYaml(await readFile(file, "utf8")) as Record<string, unknown>;
  await writeFile(file, toYaml({ ...trends, title: "Sales trends rebuilt" }));
  builds.push({ dir: path.join(out, "b"), id: await buildInto(path.join(out, "b")) });
  const handle = createHandler({
    current: () => builds[live]?.dir,
    assets: () => path.join(out, "assets"),
    status: () => ({}),
    publicStatus: () => ({
      updated_at: null,
      stale_at: null,
      last_run: null,
      build: builds[live]?.id,
    }),
  });
  server = createServer((req, res) => {
    if (req.headers["sec-purpose"] !== undefined) speculative.push(req.url ?? "");
    void handle(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  await new Promise((resolve) => server?.close(resolve));
  await removeProjects();
  await rm(out, { recursive: true, force: true });
});

declare global {
  interface Window {
    hmShown?: boolean;
  }
}

describe("pages fetched ahead on a server that rebuilds in place", () => {
  it("drops them once the page's build check sees a new build, so the next page is the new one", async () => {
    live = 0;
    speculative = [];
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.clock.install();
    await page.goto(`${origin}/orders/`);
    await page.waitForFunction(() => "hatchmark" in window);
    await page.clock.runFor(2000);
    await expect.poll(() => speculative).toContain("/trends/");
    const rules = () => page.locator('script[type="speculationrules"]').count();
    expect(await rules()).toBeGreaterThan(0);
    live = 1;
    await page.clock.runFor(5 * 60_000);
    await expect.poll(rules).toBe(0);
    await page.locator('.hm-nav-list a[href^="../trends/"]').focus();
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/trends\//);
    expect(await page.locator(".hm-page h1").textContent()).toBe("Sales trends rebuilt");
    await page.close();
  });

  it("leaves the build check of a page rendered ahead until it is shown", async () => {
    live = 0;
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.addInitScript(
      'Object.defineProperty(Document.prototype, "prerendering", { configurable: true, get: () => !window.hmShown });',
    );
    const checks: string[] = [];
    page.on("request", (r) => {
      if (r.url().endsWith("/_hatchmark/status.json")) checks.push(r.url());
    });
    await page.goto(`${origin}/trends/`);
    await page.waitForFunction(() => "hatchmark" in window);
    await page.waitForTimeout(500);
    expect(checks).toEqual([]);
    await page.evaluate(() => {
      window.hmShown = true;
      document.dispatchEvent(new Event("prerenderingchange"));
    });
    await expect.poll(() => checks.length).toBe(1);
    await page.close();
  });

  it("asks for the build only on its schedule, not when a reader points at a link", async () => {
    live = 0;
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const checks: string[] = [];
    page.on("request", (r) => {
      if (r.url().endsWith("/_hatchmark/status.json")) checks.push(r.url());
    });
    await page.goto(`${origin}/orders/`);
    await page.waitForFunction(() => "hatchmark" in window);
    await expect.poll(() => checks.length).toBe(1);
    const link = page.locator('.hm-nav-list a[href^="../trends/"]');
    await link.hover();
    await link.focus();
    await page.waitForTimeout(500);
    expect(checks).toHaveLength(1);
    expect(await page.locator('script[type="speculationrules"]').count()).toBeGreaterThan(0);
    await page.close();
  });
});
