/// <reference lib="dom" />
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build } from "../../src/cli/commands/build.js";
import { run } from "../../src/cli/main.js";
import { createHandler } from "../../src/serve/http.js";

const io = {
  stdout: () => {},
  stderr: () => {},
  cwd: "/",
  env: {},
  stdoutIsTTY: false,
  isAgent: async () => false,
};

let browser: Browser;
let server: Server;
let origin: string;
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "hatchmark-report-updated-"));
  expect(await run(["init", "shop", "--cwd", dir], io)).toBe(0);
  const root = path.join(dir, "shop");
  await mkdir(path.join(root, "reports"), { recursive: true });
  await writeFile(
    path.join(root, "reports/monthly.md"),
    [
      "---",
      "title: Monthly",
      "---",
      "",
      "Revenue so far.",
      "",
      "```hatchmark",
      "type: kpi",
      "metric: revenue",
      "```",
      "",
    ].join("\n"),
  );
  const out = path.join(dir, "out");
  const result = await build(
    { io: { ...io, cwd: root }, root, mode: "json", color: false, quiet: true },
    { out, freshness: true },
  );
  const id = (result.json as { build: string }).build;
  const handle = createHandler({
    current: () => out,
    assets: () => path.join(dir, "assets"),
    status: () => ({}),
    publicStatus: () => ({
      updated_at: "2026-11-30T09:00:00Z",
      stale_at: null,
      last_run: null,
      build: id,
    }),
  });
  server = createServer((req, res) => void handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  await new Promise((resolve) => server?.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

describe("the update time on a served page", () => {
  it("follows the source line on a dashboard and stands alone on a report", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const footer = page.locator(".hm-footer");
    await page.goto(`${origin}/sales/`);
    await expect.poll(() => footer.textContent()).toMatch(/^Source: orders\.csv \u00B7 Updated /);
    await page.goto(`${origin}/monthly/`);
    await expect.poll(() => footer.textContent()).toMatch(/^Updated /);
    expect(await page.locator(".hm-page").textContent()).not.toContain("Source:");
    await page.close();
  });
});
