import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import zlib from "node:zlib";
import type { Browser } from "playwright";
import { afterEach, describe, expect, it } from "vitest";
import { measureOnce } from "../src/measure.ts";
import { PROFILES } from "../src/profiles.ts";
import type { Session, Target } from "../src/target.ts";

const brotli = zlib.brotliCompressSync;
afterEach(() => {
  zlib.brotliCompressSync = brotli;
  syncBuiltinESMExports();
});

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
    const probe = {
      fcp: 1,
      lcp: 1,
      longTaskMs: 0,
      visuals: [{ name: "line", readyAt: 100, changedAt: 300 }],
      interaction: { startedAt: 200, settledAt: 300, maxEventDuration: 16, longTaskMs: 0 },
      inlineScripts: "",
    };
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
      newCDPSession: async () => ({ send: async () => {} }),
      close: async () => {},
    });
    const browser = { newContext: async () => context } as unknown as Browser;
    const target = {
      name: "fixture",
      visuals: [{ name: "line", kind: "line", selector: "svg", chart: true }],
      prepareInteraction: async () => {},
      commitInteraction: async () => {},
    } as unknown as Target;
    const session: Session = { url: "http://localhost/", close: async () => {} };
    const oracle = {
      rows: 1,
      amountTotal: 1,
      all: { revenue: 1, orders: 1, aov: 1, refundRate: 0, topCountry: "A" },
      emea: { revenue: 1, orders: 1, aov: 1, refundRate: 0, topCountry: "A" },
    };
    const result = await measureOnce(browser, target, session, 0, false, {
      profile: PROFILES.phone ?? (undefined as never),
      threshold: Number.POSITIVE_INFINITY,
      timeoutMs: 5000,
      quietMs: 0,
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
});
