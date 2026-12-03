/// <reference lib="dom" />
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { type Browser, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildProject, removeProjects, writeExample } from "../node/fixture.js";

const PERIOD = { asOf: "latest_data", range: "last_12_months", compare: "previous_period" };
const REGION = { type: "select", id: "region", label: "Region", column: "region" };
const KPI = { type: "kpi", id: "revenue", metric: "revenue" };
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".woff2": "font/woff2",
};

let browser: Browser;
let server: Server;
let origin: string;

beforeAll(async () => {
  const root = await writeExample(
    {},
    {
      orders: {
        title: "Orders",
        period: PERIOD,
        filters: [REGION],
        blocks: [{ type: "text", id: "links", markdown: "Open [Close](../finance/close/)." }, KPI],
      },
      "finance/close": {
        title: "Close",
        period: PERIOD,
        filters: [REGION],
        blocks: [{ type: "text", id: "links", markdown: "Open [Orders](../../orders/)." }, KPI],
      },
    },
  );
  expect((await buildProject(root)).code).toBe(0);
  const dist = path.join(root, "dist");
  server = createServer((req, res) => {
    const rest = new URL(req.url ?? "/", "http://localhost").pathname.slice(1);
    const file = path.join(dist, rest.endsWith("/") || rest === "" ? `${rest}index.html` : rest);
    readFile(file).then(
      (body) => {
        res.writeHead(200, {
          "content-type": TYPES[path.extname(file)] ?? "application/octet-stream",
        });
        res.end(body);
      },
      () => res.writeHead(404).end(),
    );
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

async function open(url: string): Promise<{ page: Page; errors: string[]; missing: string[] }> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors: string[] = [];
  const missing: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("response", (r) => {
    if (r.status() >= 400) missing.push(new URL(r.url()).pathname);
  });
  await page.goto(`${origin}${url}`);
  await page.waitForFunction(() => "hatchmark" in window);
  return { page, errors, missing };
}

const sidebar = (page: Page, name: string) =>
  page.locator(".hm-nav-list").getByRole("link", { name, exact: true });
const text = (page: Page, name: string) =>
  page.locator(".hm-root").getByRole("link", { name, exact: true });

describe("pages in folders", () => {
  it("load their assets and link back to the site root with the filters they share", async () => {
    const { page, errors, missing } = await open("/finance/close/?region=EMEA");
    expect(await text(page, "Orders").getAttribute("href")).toBe("../../orders/?region=EMEA");
    expect(await sidebar(page, "Orders").getAttribute("href")).toBe("../../orders/?region=EMEA");
    expect(await sidebar(page, "Close").getAttribute("aria-current")).toBe("page");
    await text(page, "Orders").click();
    await page.waitForURL(/\/orders\//);
    await page.waitForFunction(() => "hatchmark" in window);
    expect(new URL(page.url()).searchParams.getAll("region")).toEqual(["EMEA"]);
    expect(errors).toEqual([]);
    expect(missing).toEqual([]);
  });

  it("are reached from a top-level page with the filters they share", async () => {
    const { page, errors } = await open("/orders/?region=APAC");
    expect(await text(page, "Close").getAttribute("href")).toBe("../finance/close/?region=APAC");
    expect(await sidebar(page, "Close").getAttribute("href")).toBe("../finance/close/?region=APAC");
    await sidebar(page, "Close").click();
    await page.waitForURL(/\/finance\/close\//);
    await page.waitForFunction(() => "hatchmark" in window);
    expect(
      await page.locator('[data-hm-select="region"] [role=radio][aria-checked=true]').textContent(),
    ).toBe("APAC");
    expect(errors).toEqual([]);
  });
});
