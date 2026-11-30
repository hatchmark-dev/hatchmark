/// <reference lib="dom" />
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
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
  const out = await mkdtemp(path.join(tmpdir(), "hatchmark-rebuild-"));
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
});

describe("pages fetched ahead on a server that rebuilds in place", () => {
  for (const [how, go] of [
    ["the keyboard", "keyboard"],
    ["the pointer", "pointer"],
  ] as const) {
    it(`opens the latest build after a rebuild, reached with ${how}`, async () => {
      live = 0;
      speculative = [];
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await page.goto(`${origin}/orders/`);
      await page.waitForFunction(() => "hatchmark" in window);
      await expect.poll(() => speculative).toContain("/trends/");
      live = 1;
      const link = page.locator('.hm-nav-list a[href^="../trends/"]');
      if (go === "keyboard") {
        await link.focus();
        await page.waitForTimeout(300);
        await page.keyboard.press("Enter");
      } else {
        await link.hover();
        await page.waitForTimeout(300);
        await link.click();
      }
      await page.waitForURL(/\/trends\//);
      expect(await page.locator(".hm-page h1").textContent()).toBe("Sales trends rebuilt");
      await page.close();
    });
  }

  it("keeps fetching ahead while the build is current", async () => {
    live = 0;
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(`${origin}/orders/`);
    await page.waitForFunction(() => "hatchmark" in window);
    await page.locator('.hm-nav-list a[href^="../trends/"]').hover();
    await page.waitForTimeout(300);
    expect(await page.locator('script[type="speculationrules"]').count()).toBeGreaterThan(0);
    await page.close();
  });
});
