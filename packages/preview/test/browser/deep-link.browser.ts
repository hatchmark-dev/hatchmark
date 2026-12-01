/// <reference lib="dom" />
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Browser, chromium, type Frame, webkit } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { entries, head } from "../../src/entries.js";
import { renderSite } from "../../src/page.js";

let dir: string;
let server: Server;
let origin: string;

const TYPES: Readonly<Record<string, string>> = {
  ".woff2": "font/woff2",
  ".js": "text/javascript",
};

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "hatchmark-preview-deep-link-"));
  const height = entries.filter((entry) => entry.component === "height");
  const site = renderSite({ entries: height, head, build: { pr: 12, sha: "local" } });
  for (const [file, html] of site) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), html);
  }
  const assets = new URL("../../../hatchmark/assets/", import.meta.url);
  await cp(new URL("fonts", assets), path.join(dir, "_hatchmark"), { recursive: true });
  await cp(new URL("runtime/hatchmark.js", assets), path.join(dir, "_hatchmark", "hatchmark.js"));
  server = createServer(async (req, res) => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    try {
      const body = await readFile(
        path.join(dir, pathname.endsWith("/") ? `${pathname}index.html` : pathname),
      );
      const type = TYPES[path.extname(pathname)] ?? "text/html; charset=utf-8";
      res.writeHead(200, { "content-type": type }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server?.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

for (const engine of ["chromium", "webkit"] as const) {
  it(`lands a phone-width deep link on its entry once the gallery has settled in ${engine}`, async () => {
    const browser: Browser = await (engine === "chromium" ? chromium : webkit).launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 690 } });
      await page.goto(`${origin}/#/height/scatter?theme=light&width=mobile`);
      await expect.poll(() => page.frame({ url: /\/components\// }) !== null).toBe(true);
      const frame = page.frame({ url: /\/components\// }) as Frame;
      await frame.waitForLoadState("load");
      await frame.evaluate(() => document.fonts.ready.then(() => null));
      await expect
        .poll(() =>
          frame.evaluate(() => [
            document.documentElement.dataset.width,
            Math.round(
              document.getElementById("height--scatter")?.getBoundingClientRect().top ?? -1,
            ),
          ]),
        )
        .toEqual(["mobile", 16]);
    } finally {
      await browser.close();
    }
  });
}
