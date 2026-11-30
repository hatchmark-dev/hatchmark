import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { measureOnce } from "../src/measure.ts";
import type { Oracle } from "../src/oracle.ts";
import { PROFILES } from "../src/profiles.ts";
import type { Target } from "../src/target.ts";

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
});

const state = {
  revenue: 1,
  orders: 1,
  aov: 1,
  refundRate: 0,
  topCountry: { name: "A", revenue: 1, orders: 1 },
  channelRevenue: [1],
  monthlyRevenueByRegion: [[1]],
};
const oracle: Oracle = { rows: 1, amountTotal: 1, all: state, emea: state };
const target = {
  name: "fixture",
  visuals: [],
  prepareInteraction: async () => {},
  commitInteraction: async (page: Page) => page.getByRole("button").click(),
} as unknown as Target;
const html = (body: string) => `<!doctype html><button>Apply</button>${body}`;
const CHUNK = 1000;

async function measure(
  handler: RequestListener,
  route?: (context: BrowserContext) => Promise<void>,
) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const port = (server.address() as AddressInfo).port;
    const instrumented = {
      newContext: async (options: Parameters<Browser["newContext"]>[0]) => {
        const context = await browser.newContext(options);
        await route?.(context);
        return context;
      },
    } as Browser;
    const result = await measureOnce(
      instrumented,
      target,
      { url: `http://127.0.0.1:${port}/`, close: async () => {} },
      0,
      false,
      {
        profile: PROFILES.desktop ?? (undefined as never),
        threshold: Number.POSITIVE_INFINITY,
        timeoutMs: 10_000,
        quietMs: 300,
        quietCapMs: 5000,
        oracle,
      },
    );
    expect(result.error).toBeUndefined();
    return result;
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

const stalled: RequestListener = (req, res) => {
  if (req.url === "/stream.bin") {
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": String(CHUNK * 10),
    });
    res.write(Buffer.alloc(CHUNK, 1));
    return;
  }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(req.url === "/abort" ? html(ABORT_PAGE) : html(CANCEL_PAGE));
};
const ABORT_PAGE = `<script>
  const controller = new AbortController();
  fetch("/stream.bin", { signal: controller.signal })
    .then((r) => r.body.getReader().read())
    .then(() => controller.abort())
    .catch(() => {});
</script>`;
const CANCEL_PAGE = `<script>
  fetch("/stream.bin").then(async (r) => {
    const reader = r.body.getReader();
    await reader.read();
    await reader.cancel();
  });
</script>`;

describe("measureOnce network ledger in Chromium", () => {
  it("counts a cancel issued by the automation and a failed image as failures that make the bytes incomplete", async () => {
    const result = await measure(
      (_req, res) => {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(html(`<img src="/fail.png"><script>fetch("/cancelled").catch(() => {})</script>`));
      },
      async (context) => {
        await context.route("**/cancelled", (route) => route.abort("aborted"));
        await context.route("**/fail.png", (route) => route.abort("failed"));
      },
    );
    expect(result.initialBytes).toMatchObject({ failedRequests: 2, abortedRequests: 0 });
  });

  it("does not let the page's abort of a finished fetch excuse a later fetch of the same URL that the automation cancels", async () => {
    let hits = 0;
    const result = await measure(
      (req, res) => {
        if (req.url === "/data") {
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "cache-control": "no-store",
          });
          res.end(Buffer.alloc(CHUNK, 1));
          return;
        }
        res.writeHead(200, { "content-type": "text/html" });
        res.end(
          html(`<script>(async () => {
            const controller = new AbortController();
            await (await fetch("/data", { signal: controller.signal })).arrayBuffer();
            controller.abort();
            fetch("/data").catch(() => {});
          })()</script>`),
        );
      },
      async (context) => {
        await context.route("**/data", (route) =>
          ++hits === 2 ? route.abort("aborted") : route.continue(),
        );
      },
    );
    expect(hits).toBe(2);
    expect(result.initialBytes).toMatchObject({ failedRequests: 1, abortedRequests: 0 });
  });

  it("does not let a cancel recorded in the top document excuse a request from a frame", async () => {
    const result = await measure(
      (req, res) => {
        if (req.url === "/top-data" || req.url === "/frame-data") {
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "cache-control": "no-store",
          });
          res.end(Buffer.alloc(CHUNK, 1));
          return;
        }
        res.writeHead(200, { "content-type": "text/html" });
        if (req.url === "/frame") {
          res.end(`<script>fetch("/frame-data").catch(() => {})</script>`);
          return;
        }
        res.end(
          html(`<iframe src="/frame"></iframe><script>(async () => {
            const controller = new AbortController();
            await (await fetch("/top-data", { signal: controller.signal })).arrayBuffer();
            controller.abort();
          })()</script>`),
        );
      },
      async (context) => {
        await context.route("**/frame-data", (route) => route.abort("aborted"));
      },
    );
    expect(result.initialBytes).toMatchObject({ failedRequests: 1, abortedRequests: 0 });
  });

  it("counts a fetch the page aborts through its AbortController as complete, with the bytes it received", async () => {
    const result = await measure((req, res) => {
      if (req.url === "/") req.url = "/abort";
      stalled(req, res);
    });
    expect(result.initialBytes).toMatchObject({
      failedRequests: 0,
      abortedRequests: 1,
      pendingRequests: 0,
      unreadBodies: 0,
      dataEncoded: CHUNK,
    });
  });

  it("counts a response body the page cancels as complete, with the bytes it received", async () => {
    const result = await measure(stalled);
    expect(result.initialBytes).toMatchObject({
      failedRequests: 0,
      abortedRequests: 1,
      unreadBodies: 0,
      dataEncoded: CHUNK,
    });
  });

  it("counts only network bytes for a fetch cancelled on a cache hit", async () => {
    const body = Buffer.alloc(4 * 1024 * 1024, 0x31);
    let hits = 0;
    const result = await measure((req, res) => {
      if (req.url === "/review-cache") {
        hits++;
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": String(body.length),
          "cache-control": "public, max-age=600",
        });
        res.end(body);
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        html(`<script>(async () => {
        await (await fetch("/review-cache")).arrayBuffer();
        const controller = new AbortController();
        const response = await fetch("/review-cache", {signal: controller.signal});
        await response.body.getReader().read();
        controller.abort();
      })()</script>`),
      );
    });
    expect(hits).toBe(1);
    const expected = {
      abortedRequests: 1,
      unreadBodies: 0,
      pendingRequests: 0,
      failedRequests: 0,
      dataEncoded: body.length,
    };
    expect(result.initialBytes).toMatchObject(expected);
    expect(result.totalBytes).toMatchObject(expected);
  });

  it("reports the encoded size of gzip WASM fetched by a dedicated worker", async () => {
    const wasm = gzipSync(Buffer.alloc(4096, 0x31));
    const result = await measure((req, res) => {
      if (req.url === "/worker.js") {
        res.writeHead(200, { "content-type": "text/javascript" });
        res.end(
          `fetch("/fixture.wasm").then((r) => r.arrayBuffer()).then(() => postMessage("done"))`,
        );
      } else if (req.url === "/fixture.wasm") {
        res.writeHead(200, {
          "content-type": "application/wasm",
          "content-encoding": "gzip",
          "content-length": String(wasm.length),
        });
        res.end(wasm);
      } else {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(html(`<script>new Worker("/worker.js")</script>`));
      }
    });
    expect(result.totalBytes).toMatchObject({ unreadBodies: 0, wasmEncoded: wasm.length });
  });
});
