/// <reference lib="dom" />
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
      options: ["last_30_days", "last_12_months"],
      default: "last_12_months",
    },
    { type: "select", id: "region", label: "Region", column: "region" },
  ],
  blocks: [
    { type: "kpi", id: "revenue", metric: "revenue", sparkline: true },
    { type: "kpi", id: "orders", metric: "orders" },
    { type: "bar", id: "by_channel", metrics: ["orders"], by: "channel" },
    { type: "line", id: "trend", metrics: ["revenue"], grain: "month" },
    { type: "text", id: "note", markdown: "Revenue was {{revenue}}." },
  ],
};

let browser: Browser;
let server: Server;
let origin: string;
const denied = new Set<string>();

beforeAll(async () => {
  const plain = await writeExample({}, { orders: DASHBOARD });
  const split = await writeExample({}, { orders: DASHBOARD });
  expect((await buildProject(plain)).code).toBe(0);
  expect((await buildProject(split, ["--split"])).code).toBe(0);
  const roots: Record<string, string> = {
    plain: path.join(plain, "dist"),
    split: path.join(split, "dist"),
  };
  server = createServer((req, res) => {
    const [, site = "", ...rest] = new URL(req.url ?? "/", "http://localhost").pathname.split("/");
    const relative = rest.join("/");
    if (denied.has(relative)) return void res.writeHead(403).end();
    const file = path.join(
      roots[site] ?? "/nonexistent",
      relative.endsWith("/") || relative === "" ? `${relative}index.html` : relative,
    );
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

async function shown(site: string, query = "") {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(`${origin}/${site}/orders/${query}`);
  await page.waitForFunction(() => "hatchmark" in window);
  await page.waitForLoadState("networkidle");
  const text = await page.locator("main").innerText();
  const caption = await page.locator("[data-hm-caption]").innerText();
  await page.close();
  return { text, caption, errors };
}

describe("split pages", () => {
  for (const query of ["", "?region=EMEA", "?period=last_30_days", "?channel=Social"]) {
    it(`show what the whole page shows once their parts load (${query || "default"})`, async () => {
      const plain = await shown("plain", query);
      const split = await shown("split", query);
      expect(plain.text.length).toBeGreaterThan(0);
      if (query !== "") expect(plain.text).not.toEqual((await shown("plain", "")).text);
      expect(split).toEqual(plain);
    });
  }

  it("leave out a block whose part is refused, and draw the others", async () => {
    denied.add("orders/_blocks/revenue.json");
    try {
      const plain = await shown("plain");
      const split = await shown("split");
      expect(split.errors).toEqual([]);
      expect(split.text).not.toEqual(plain.text);
      expect(split.text).toContain("Revenue was");
    } finally {
      denied.clear();
    }
  });
});
