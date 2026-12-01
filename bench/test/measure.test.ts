import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import zlib from "node:zlib";
import type { Browser } from "playwright";
import { afterEach, describe, expect, it } from "vitest";
import { attributeFailures, measureOnce, REQUEST_HEADER, readPageCancels } from "../src/measure.ts";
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
        evaluate: async (fn: unknown) => (fn === readPageCancels ? [] : probe),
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
        evaluate: async (fn: unknown) => (fn === readPageCancels ? [] : probe),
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
  it("counts a request the page cancels itself as complete, with the bytes that request received", async () => {
    const result = await cdpFixture({
      cancels: ["1"],
      transfers: [{ id: "1", bytes: [1500], outcome: "cancelled" }],
    });
    expect(result.initialBytes).toMatchObject({
      pendingRequests: 0,
      failedRequests: 0,
      abortedRequests: 1,
      unreadBodies: 0,
      dataEncoded: 1500,
    });
  });

  it("counts the bytes of an uncompressed request the page cancels before Chromium reports their encoded length", async () => {
    const result = await cdpFixture({
      cancels: ["1"],
      transfers: [{ id: "1", bytes: [1000], outcome: "cancelled", encodedAfterData: true }],
    });
    expect(result.initialBytes).toMatchObject({
      failedRequests: 0,
      abortedRequests: 1,
      unreadBodies: 0,
      dataEncoded: 1000,
    });
  });

  it("counts the bytes the page read from an uncompressed body it cancels when Chromium reported none", async () => {
    const result = await cdpFixture({
      cancels: ["1"],
      read: { "1": 1000 },
      transfers: [{ id: "1", bytes: [], outcome: "cancelled" }],
    });
    expect(result.initialBytes).toMatchObject({
      failedRequests: 0,
      abortedRequests: 1,
      unreadBodies: 0,
      dataEncoded: 1000,
    });
  });

  it("counts no network bytes for a body the page read and cancelled after a 304 revalidation", async () => {
    const result = await cdpFixture({
      cancels: ["1"],
      read: { "1": 1000 },
      transfers: [
        {
          id: "1",
          bytes: [1000],
          outcome: "cancelled",
          cache: "revalidated",
          encodedAfterData: true,
        },
      ],
    });
    expect(result.initialBytes).toMatchObject({
      abortedRequests: 1,
      unreadBodies: 0,
      dataEncoded: 0,
    });
  });

  it("counts no network bytes for a blob the page read and cancelled", async () => {
    const result = await cdpFixture({
      cancels: ["1"],
      read: { "1": 1000 },
      transfers: [{ id: "1", bytes: [], outcome: "cancelled", url: "blob:http://localhost/1" }],
    });
    expect(result.initialBytes).toMatchObject({
      abortedRequests: 1,
      unreadBodies: 0,
      dataEncoded: 0,
    });
  });

  it("leaves a compressed body the page read and cancelled unread when Chromium reported no bytes", async () => {
    const result = await cdpFixture({
      cancels: ["1"],
      read: { "1": 1000 },
      transfers: [{ id: "1", bytes: [], outcome: "cancelled", encoding: "gzip" }],
    });
    expect(result.initialBytes).toMatchObject({ abortedRequests: 1, unreadBodies: 1 });
  });

  it("leaves a compressed cancelled request unread when Chromium never reported its encoded length", async () => {
    const result = await cdpFixture({
      cancels: ["1"],
      transfers: [
        { id: "1", bytes: [1000], outcome: "cancelled", encoding: "gzip", encodedAfterData: true },
      ],
    });
    expect(result.initialBytes).toMatchObject({ abortedRequests: 1, unreadBodies: 1 });
  });

  it.each(["disk", "served"] as const)(
    "counts no network bytes for a request the page cancels on a %s cache hit",
    async (cache) => {
      const result = await cdpFixture({
        cancels: ["1"],
        transfers: [
          { id: "1", bytes: [1000], outcome: "cancelled", encodedAfterData: true, cache },
        ],
      });
      expect(result.initialBytes).toMatchObject({
        failedRequests: 0,
        abortedRequests: 1,
        unreadBodies: 0,
        dataEncoded: 0,
      });
    },
  );

  it("counts a cancelled request as failed when the page recorded no cancel for it", async () => {
    const result = await cdpFixture({
      cancels: [],
      transfers: [{ id: "1", bytes: [1500], outcome: "cancelled" }],
    });
    expect(result.initialBytes).toMatchObject({ failedRequests: 1, abortedRequests: 0 });
    expect(reportOf(result)).toContain("1 runs had incomplete bytes");
  });

  it("does not let a cancel the page recorded for a finished request excuse a later request to the same URL", async () => {
    const result = await cdpFixture({
      cancels: ["1"],
      transfers: [
        { id: "1", bytes: [2000], outcome: "finished" },
        { id: "2", bytes: [600], outcome: "cancelled" },
      ],
    });
    expect(result.initialBytes).toMatchObject({ failedRequests: 1, abortedRequests: 0 });
  });

  it("attributes bytes per request, so a finished request and a cancelled retry of the same URL add up once", async () => {
    const result = await cdpFixture({
      cancels: ["2"],
      transfers: [
        { id: "1", bytes: [2000], outcome: "finished" },
        { id: "2", bytes: [600], outcome: "cancelled" },
      ],
    });
    expect(result.initialBytes).toMatchObject({
      failedRequests: 0,
      abortedRequests: 1,
      unreadBodies: 0,
      dataEncoded: 2600,
    });
  });

  it("freezes the byte ledger at each network cutoff", async () => {
    const result = await cdpFixture({
      cancels: ["1"],
      transfers: [{ id: "1", bytes: [600], outcome: "cancelled" }],
      afterLoad: { id: "1", bytes: 300 },
    });
    expect(result.initialBytes?.dataEncoded).toBe(600);
    expect(result.totalBytes?.dataEncoded).toBe(900);
  });
});

describe("attributeFailures", () => {
  const cancelled = { id: "1", errorText: "net::ERR_ABORTED", responded: true };
  const bytes = new Map([["1", 10]]);

  it("uses each page cancel as evidence for its own request only", () => {
    expect(attributeFailures([cancelled, cancelled], ["1"], bytes)).toMatchObject({
      aborted: [true, false],
      bytes: [10, null],
      failed: 1,
    });
  });

  it("counts every other failure, whatever the resource type or error", () => {
    const image = { id: "1", errorText: "net::ERR_FAILED", responded: false };
    const untagged = { id: null, errorText: "net::ERR_ABORTED", responded: true };
    expect(attributeFailures([image, untagged], ["1"], bytes).failed).toBe(2);
  });

  it("leaves the bytes unattributed when the cancelled request has no transfer", () => {
    expect(attributeFailures([cancelled], ["1"], new Map()).bytes).toEqual([null]);
  });
});

const ARROW = "http://localhost/data.arrow";

interface TransferFixture {
  id: string;
  bytes: number[];
  outcome: "finished" | "cancelled";
  encoding?: string;
  encodedAfterData?: boolean;
  cache?: "disk" | "served" | "revalidated";
  url?: string;
}

async function cdpFixture(fixture: {
  cancels: string[];
  read?: Record<string, number>;
  transfers: TransferFixture[];
  afterLoad?: { id: string; bytes: number };
}) {
  const context = new EventEmitter();
  const cdp = Object.assign(new EventEmitter(), { send: async () => {} });
  const emit = () => {
    for (const transfer of fixture.transfers) {
      const cancelled = transfer.outcome === "cancelled";
      const headers = { [REQUEST_HEADER]: transfer.id };
      const url = transfer.url ?? ARROW;
      const request = {
        url: () => url,
        headers: () => headers,
        resourceType: () => "fetch",
        failure: () => (cancelled ? { errorText: "net::ERR_ABORTED" } : null),
        sizes: async () => ({ responseBodySize: transfer.bytes.reduce((a, b) => a + b, 0) }),
      };
      const requestId = `cdp-${transfer.id}`;
      context.emit("request", request);
      cdp.emit("Network.requestWillBeSent", { requestId, request: { url, headers } });
      if (transfer.cache === "served") cdp.emit("Network.requestServedFromCache", { requestId });
      if (transfer.cache === "revalidated")
        cdp.emit("Network.responseReceivedExtraInfo", { requestId, statusCode: 304 });
      cdp.emit("Network.responseReceived", {
        requestId,
        response: {
          headers: transfer.encoding ? { "content-encoding": transfer.encoding } : {},
          fromDiskCache: transfer.cache === "disk",
        },
      });
      context.emit("response", {
        headers: () => ({ "content-type": "application/octet-stream" }),
        url: () => url,
        request: () => request,
      });
      for (const length of transfer.bytes)
        cdp.emit("Network.dataReceived", {
          requestId,
          dataLength: length,
          encodedDataLength: transfer.encodedAfterData ? 0 : length,
        });
      if (cancelled) cdp.emit("Network.loadingFailed", { requestId, canceled: true });
      context.emit(cancelled ? "requestfailed" : "requestfinished", request);
    }
  };
  Object.assign(context, {
    newPage: async () => ({
      addInitScript: async () => {},
      goto: async () => emit(),
      waitForFunction: async () => {},
      evaluate: async (fn: unknown) =>
        fn === readPageCancels
          ? fixture.cancels.map((id) => ({ id, read: fixture.read?.[id] ?? 0 }))
          : probe,
    }),
    newCDPSession: async () => cdp,
    close: async () => {},
  });
  const after = fixture.afterLoad;
  const browser = { newContext: async () => context } as unknown as Browser;
  const result = await measureOnce(
    browser,
    {
      ...target,
      prepareInteraction: async () => {
        if (after)
          cdp.emit("Network.dataReceived", {
            requestId: `cdp-${after.id}`,
            dataLength: after.bytes,
            encodedDataLength: after.bytes,
          });
      },
    },
    session,
    0,
    false,
    {
      profile: PROFILES.phone ?? (undefined as never),
      threshold: Number.POSITIVE_INFINITY,
      timeoutMs: 5000,
      quietMs: 0,
      quietCapMs: 50,
      oracle,
    },
  );
  expect(result.error).toBeUndefined();
  return result;
}

function reportOf(result: Awaited<ReturnType<typeof measureOnce>>) {
  return renderReport({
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
}

describe("measured viewport", () => {
  it("records a target's taller viewport with each run, and the report names it", async () => {
    const context = new EventEmitter();
    let created: { width: number; height: number } | undefined;
    Object.assign(context, {
      newPage: async () => ({
        addInitScript: async () => {},
        goto: async () => {},
        waitForFunction: async () => {},
        evaluate: async (fn: unknown) => (fn === readPageCancels ? [] : probe),
      }),
      newCDPSession: async () => ({ send: async () => {}, on: () => {} }),
      close: async () => {},
    });
    const browser = {
      newContext: async (options: { viewport: { width: number; height: number } }) => {
        created = options.viewport;
        return context;
      },
    } as unknown as Browser;
    const profile = PROFILES.phone ?? (undefined as never);
    const result = await measureOnce(
      browser,
      { ...target, viewportHeight: 12_000 } as Target,
      session,
      0,
      false,
      {
        profile,
        threshold: Number.POSITIVE_INFINITY,
        timeoutMs: 5000,
        quietMs: 0,
        quietCapMs: 5000,
        oracle,
      },
    );
    expect(created).toEqual({ width: 412, height: 12_000 });
    expect(result.viewport).toEqual({ width: 412, height: 12_000 });
    const report = renderReport({
      conditions: {
        head: "0123456789abcdef",
        dirty: false,
        dataset: { rows: 1, sha256: "abc", amountTotal: 1 },
        cpuModel: "cpu",
        logicalCores: 8,
        memoryGiB: 16,
        loadThreshold: 2,
      },
      measure: { profile, browser: "Chromium" },
      targets: { fixture: { version: "x", runs: [result] } },
    });
    expect(report).toContain("fixture: measured in a 412×12000 CSS px viewport.");
  });
});
