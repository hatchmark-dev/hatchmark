/// <reference lib="dom" />
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Browser, chromium, type Frame } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { entries, head } from "../../src/entries.js";
import { renderSite } from "../../src/page.js";

let browser: Browser;
let dir: string;
let server: Server;
let origin: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "hatchmark-preview-embed-"));
  const table = entries.filter((entry) => entry.component === "table");
  const site = renderSite({ entries: table, themes: [], head, build: { pr: 12, sha: "local" } });
  for (const [file, html] of site) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), html);
  }
  await cp(
    new URL("../../../hatchmark/assets/fonts", import.meta.url),
    path.join(dir, "_hatchmark"),
    {
      recursive: true,
    },
  );
  server = createServer(async (req, res) => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    try {
      const body = await readFile(
        path.join(dir, pathname.endsWith("/") ? `${pathname}index.html` : pathname),
      );
      const type = pathname.endsWith(".woff2") ? "font/woff2" : "text/html; charset=utf-8";
      res.writeHead(200, { "content-type": type }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch({
    ignoreDefaultArgs: ["--hide-scrollbars"],
    args: ["--disable-features=OverlayScrollbar"],
  });
});

afterAll(async () => {
  await browser?.close();
  await new Promise((resolve) => server?.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

for (const theme of ["light", "dark"]) {
  it(`fits every column of the countries table in a 560 px docs embed with a classic scrollbar (${theme})`, async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.setContent(
      `<iframe src="${origin}/components/table/?embed&theme=${theme}" style="box-sizing: border-box; width: 560px; height: 560px; border: 1px solid"></iframe>`,
    );
    await expect.poll(() => page.frame({ url: /\/components\// }) !== null).toBe(true);
    const frame = page.frame({ url: /\/components\// }) as Frame;
    await frame.waitForSelector("#hm-countries-t");
    await frame.evaluate(() => document.fonts.ready.then(() => null));
    const wrap = await frame.$eval("#table--countries .hm-table-wrap", (node) => ({
      client: node.clientWidth,
      scroll: node.scrollWidth,
      scrollbar: window.innerWidth - document.documentElement.clientWidth,
    }));
    await page.close();
    expect(wrap.scrollbar).toBeGreaterThan(0);
    expect(wrap.scroll).toBeLessThanOrEqual(wrap.client);
  });
}
