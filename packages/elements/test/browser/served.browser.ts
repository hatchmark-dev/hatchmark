/// <reference lib="dom" />
import { createServer, type Server } from "node:http";
import { type Browser, type BrowserType, chromium, webkit } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApi } from "../../../hatchmark/src/serve/api.js";
import { createHandler } from "../../../hatchmark/src/serve/http.js";
import { removeProjects, writeExample } from "../../../hatchmark/test/node/fixture.js";
import { serveBuild } from "../../../hatchmark/test/serve/built.js";

const PERIOD = { asOf: "latest_data", range: "last_12_months", compare: "previous_period" };

let server: Server;
let app: Server;
let origin = "";
let appOrigin = "";
const served: string[] = [];

const listen = async (s: Server) => {
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const address = s.address();
  return `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
};

beforeAll(async () => {
  const root = await writeExample(
    { palette: "iris" },
    {
      sales: {
        title: "Sales",
        period: PERIOD,
        blocks: [
          { type: "kpi", id: "revenue", metric: "revenue" },
          { type: "map", id: "world", geo: "world-countries", region: "country", value: "revenue" },
        ],
      },
    },
  );
  const out = await serveBuild(root);
  const view = {
    current: () => out,
    assets: () => out,
    status: () => ({}),
    publicStatus: () => ({}),
    build: () => "build-1",
    freshness: () => ({ updatedAt: "2026-11-30T12:00:00.000Z", late: false }),
  };
  app = createServer((_, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><html><body>
<hatchmark-scope endpoint="${origin}/api/v1">
  <hatchmark-chart block="sales.revenue"></hatchmark-chart>
  <hatchmark-chart block="sales.world"></hatchmark-chart>
</hatchmark-scope>
<script type="module" src="${origin}/_hatchmark/elements.js"></script>
</body></html>`);
  });
  appOrigin = await listen(app);
  const api = createApi(view, { tokens: [], allowedOrigins: [appOrigin] });
  const files = createHandler(view);
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    served.push(url.pathname);
    if (!(await api(req, res, url))) await files(req, res);
  });
  origin = await listen(server);
}, 180_000);

afterAll(async () => {
  for (const s of [server, app]) if (s) await new Promise((r) => s.close(r));
  await removeProjects();
});

describe.each([
  ["Chromium", chromium],
  ["WebKit", webkit],
] as [string, BrowserType][])("the script serve hands out, in %s", (_, type) => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await type.launch();
  });
  afterAll(async () => {
    await browser?.close();
  });

  it("loads from another origin and draws a map and the project's palette from chunks loaded on demand", async () => {
    served.length = 0;
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e.stack)));
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text());
    });
    await page.goto(appOrigin);
    await expect.poll(() => page.locator("hatchmark-chart .hm-kpi-value").count()).toBe(1);
    await expect
      .poll(() => page.locator('hatchmark-chart figure[data-hm-map="world"] path').count())
      .toBeGreaterThan(50);
    const loaded = served.filter((p) => p.startsWith("/_hatchmark/"));
    expect(loaded).toContain("/_hatchmark/elements.js");
    for (const part of ["map", "palettes"])
      expect(loaded.some((p) => p.startsWith(`/_hatchmark/hatchmark-elements-${part}.`))).toBe(
        true,
      );
    expect(
      loaded.some((p) => /^\/_hatchmark\/geo-world-countries\.[0-9a-f]{10}\.js$/.test(p)),
    ).toBe(true);
    expect(loaded.some((p) => p.endsWith(".woff2"))).toBe(true);
    expect(errors).toEqual([]);
    await page.close();
  });
});
