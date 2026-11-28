import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import zlib from "node:zlib";
import type { Browser } from "playwright";
import { afterEach, describe, expect, it } from "vitest";
import { measureOnce } from "../src/measure.ts";
import type { Oracle } from "../src/oracle.ts";
import { PROFILES } from "../src/profiles.ts";
import { renderReport } from "../src/report.ts";
import type { Session, Target } from "../src/target.ts";

const brotli = zlib.brotliCompressSync;
afterEach(() => {
  zlib.brotliCompressSync = brotli;
  syncBuiltinESMExports();
});

const expected = {
  revenue: 1,
  orders: 1,
  aov: 1,
  refundRate: 0,
  topCountry: { name: "A", revenue: 1, orders: 1 },
  channelRevenue: [1],
  monthlyRevenueByRegion: [[1]],
};
const oracle: Oracle = { rows: 1, amountTotal: 1, all: expected, emea: expected };
const probe = {
  fcp: 1,
  lcp: 1,
  longTaskMs: 0,
  visuals: [{ name: "line", readyAt: 100, visibleAt: 100, changedAt: 300 }],
  interaction: { startedAt: 200, settledAt: 300, maxEventDuration: 16, longTaskMs: 0 },
  inlineScripts: "",
};
const target = {
  name: "fixture",
  visuals: [{ name: "line", kind: "line", selector: "svg" }],
  prepareInteraction: async () => {},
  commitInteraction: async () => {},
} as unknown as Target;
const session: Session = { url: "http://localhost/", close: async () => {} };

describe("measureOnce", () => {
  it("reads and recompresses bodies only after timing ends, and counts bodies it could not read", async () => {
    let timing = true;
    const phases: boolean[] = [];
    zlib.brotliCompressSync = ((...args: Parameters<typeof brotli>) => {
      phases.push(timing);
      return brotli(...args);
    }) as typeof brotli;
    syncBuiltinESMExports();
    const context = new EventEmitter();
    const response = (body: string | null) => {
      const request = {
        resourceType: () => "script",
        failure: () => null,
        sizes: async () => {
          if (body === null) throw new Error("gone");
          return { responseBodySize: 200 };
        },
      };
      return {
        headers: () => ({ "content-type": "text/javascript" }),
        url: () => "http://localhost/app.js",
        request: () => request,
        body: async () => {
          if (body === null) throw new Error("gone");
          return Buffer.from(body);
        },
      };
    };
    let waits = 0;
    Object.assign(context, {
      newPage: async () => ({
        addInitScript: async () => {},
        goto: async () => {
          context.emit("response", response("const chart = 1;"));
          context.emit("response", response(null));
        },
        waitForFunction: async () => {
          waits++;
          if (waits === 2) timing = false;
        },
        evaluate: async () => probe,
      }),
      newCDPSession: async () => ({ send: async () => {}, on: () => {} }),
      close: async () => {},
    });
    const browser = { newContext: async () => context } as unknown as Browser;
    const result = await measureOnce(browser, target, session, 0, false, {
      profile: PROFILES.phone ?? (undefined as never),
      threshold: Number.POSITIVE_INFINITY,
      timeoutMs: 5000,
      quietMs: 0,
      quietCapMs: 5000,
      oracle,
    });
    expect(result.error).toBeUndefined();
    expect(phases).toEqual([false]);
    expect(result.initialBytes).toMatchObject({
      requests: 2,
      jsDecoded: Buffer.byteLength("const chart = 1;"),
      totalEncoded: 200,
      unreadBodies: 1,
    });
    expect(result.firstChartMs).toBe(100);
    expect(result.applyToSettledMs).toBe(100);
  });

  it("marks the bytes incomplete when a request is still pending at the network cutoff, and the report leaves them out", async () => {
    const context = new EventEmitter();
    Object.assign(context, {
      newPage: async () => ({
        addInitScript: async () => {},
        goto: async () => {
          context.emit("request", { resourceType: () => "script" });
        },
        waitForFunction: async () => {},
        evaluate: async () => probe,
      }),
      newCDPSession: async () => ({ send: async () => {}, on: () => {} }),
      close: async () => {},
    });
    const browser = { newContext: async () => context } as unknown as Browser;
    const result = await measureOnce(browser, target, session, 0, false, {
      profile: PROFILES.phone ?? (undefined as never),
      threshold: Number.POSITIVE_INFINITY,
      timeoutMs: 5000,
      quietMs: 0,
      quietCapMs: 50,
      oracle,
    });
    expect(result.error).toBeUndefined();
    expect(result.initialBytes?.pendingRequests).toBe(1);
    expect(result.totalBytes?.pendingRequests).toBe(1);
    const report = renderReport({
      conditions: {
        head: "0",
        dirty: false,
        dataset: { rows: 1, sha256: "a", amountTotal: 1 },
        cpuModel: "cpu",
        logicalCores: 1,
        memoryGiB: 1,
        loadThreshold: 1,
      },
      targets: { fixture: { version: "x", wanted: 1, runs: [{ ...result, run: 1 }] } },
    });
    expect(report).toContain("1 runs had incomplete bytes");
    expect(report).toMatch(/\| fixture \| x \| 1 \(0, 0\) \| – \| – \|/);
  });
  it("counts a request the page cancels itself as complete, with the bytes it received", async () => {
    const context = new EventEmitter();
    const cdp = new EventEmitter();
    const request = {
      resourceType: () => "fetch",
      failure: () => ({ errorText: "net::ERR_ABORTED" }),
      sizes: async () => ({ responseBodySize: 0 }),
    };
    Object.assign(context, {
      newPage: async () => ({
        addInitScript: async () => {},
        goto: async () => {
          context.emit("request", request);
          cdp.emit("Network.requestWillBeSent", {
            requestId: "1",
            request: { url: "http://localhost/data.arrow" },
          });
          cdp.emit("Network.dataReceived", {
            requestId: "1",
            dataLength: 4000,
            encodedDataLength: 1500,
          });
          context.emit("response", {
            headers: () => ({ "content-type": "application/octet-stream" }),
            url: () => "http://localhost/data.arrow",
            request: () => request,
          });
          context.emit("requestfailed", request);
        },
        waitForFunction: async () => {},
        evaluate: async () => probe,
      }),
      newCDPSession: async () => Object.assign(cdp, { send: async () => {} }),
      close: async () => {},
    });
    const browser = { newContext: async () => context } as unknown as Browser;
    const result = await measureOnce(browser, target, session, 0, false, {
      profile: PROFILES.phone ?? (undefined as never),
      threshold: Number.POSITIVE_INFINITY,
      timeoutMs: 5000,
      quietMs: 0,
      quietCapMs: 50,
      oracle,
    });
    expect(result.initialBytes).toMatchObject({
      pendingRequests: 0,
      failedRequests: 0,
      abortedRequests: 1,
      dataEncoded: 1500,
    });
  });
});
