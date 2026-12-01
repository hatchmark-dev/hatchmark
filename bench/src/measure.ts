import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import type { Browser, Page, Request, Response } from "playwright";
import { PERIOD_START } from "./dataset.ts";
import { type LoadSample, sampleLoad } from "./machine.ts";
import type { Oracle } from "./oracle.ts";
import { type Expectation, installProbe, type ProbeInput, type ProbeResult } from "./probe.ts";
import type { Profile } from "./profiles.ts";
import type { Session, Target } from "./target.ts";
import { sleep } from "./util.ts";

export interface Bytes {
  requests: number;
  jsFiles: number;
  jsDecoded: number;
  jsGzip: number;
  jsBrotli: number;
  jsEncoded: number;
  inlineJs: number;
  wasmEncoded: number;
  dataEncoded: number;
  totalEncoded: number;
  unreadBodies: number;
  pendingRequests: number;
  failedRequests: number;
  abortedRequests: number;
}

export interface RunResult {
  run: number;
  warmup: boolean;
  loadBefore: LoadSample;
  loadAfter: LoadSample;
  underLoad: boolean;
  viewport?: { width: number; height: number };
  firstChartMs: number | null;
  allVisualsMs: number | null;
  fcpMs: number | null;
  lcpMs: number | null;
  loadLongTaskMs: number;
  applyToSettledMs: number | null;
  interactionMaxEventMs: number | null;
  interactionLongTaskMs: number;
  visuals: ProbeResult["visuals"];
  initialBytes: Bytes | null;
  totalBytes: Bytes | null;
  error?: string;
}

interface Measured {
  kind: "js" | "wasm" | "data" | "other";
  decoded: number;
  gzip: number;
  brotli: number;
  encoded: number;
  unread: boolean;
}

function classify(response: Response): Measured["kind"] {
  const type = response.headers()["content-type"] ?? "";
  const url = response.url().split("?")[0] ?? "";
  const resource = response.request().resourceType();
  if (type.includes("wasm") || url.endsWith(".wasm")) return "wasm";
  if (type.includes("javascript") || type.includes("ecmascript") || resource === "script")
    return "js";
  if (resource === "fetch" || resource === "xhr") return "data";
  return "other";
}

async function measureResponse(response: Response): Promise<Measured> {
  const kind = classify(response);
  let unread = false;
  const sizes =
    response.request().failure() !== null
      ? { responseBodySize: 0 }
      : await response
          .request()
          .sizes()
          .catch(() => {
            unread = true;
            return { responseBodySize: 0 };
          });
  let decoded = 0;
  let gzip = 0;
  let brotli = 0;
  if (kind === "js") {
    const body = await response.body().catch(() => {
      unread = true;
      return Buffer.alloc(0);
    });
    decoded = body.length;
    if (body.length > 0) {
      gzip = gzipSync(body, { level: 9 }).length;
      brotli = brotliCompressSync(body).length;
    }
  }
  return { kind, decoded, gzip, brotli, encoded: sizes.responseBodySize, unread };
}

export const REQUEST_HEADER = "x-bench-request";

export interface PageCancel {
  id: string;
  read: number;
}

declare global {
  interface Window {
    __benchCancels?: PageCancel[];
  }
}

export function recordPageCancels(header: string): void {
  const cancels: PageCancel[] = [];
  Object.defineProperty(window, "__benchCancels", { value: cancels });
  const namespace = Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) =>
    n.toString(36),
  ).join("");
  let next = 0;
  const sameOrigin = (url: string) => new URL(url).origin === location.origin;
  const bodies = new WeakMap<ReadableStream, string>();
  const readers = new WeakMap<object, ReadableStream>();
  const received = new Map<string, number>();
  const cancel = (id: string) => cancels.push({ id, read: received.get(id) ?? 0 });
  const nativeFetch = window.fetch;
  window.fetch = function (input: RequestInfo | URL, init?: RequestInit) {
    const url = input instanceof Request ? input.url : new URL(String(input), location.href).href;
    if (!sameOrigin(url)) return nativeFetch.call(this, input, init);
    const id = `${namespace}-${++next}`;
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : {}));
    headers.set(header, id);
    const signal = init?.signal ?? (input instanceof Request ? input.signal : null);
    if (signal && !signal.aborted)
      signal.addEventListener("abort", () => cancel(id), { once: true });
    return nativeFetch.call(this, input, { ...init, headers }).then((response) => {
      if (response.body) bodies.set(response.body, id);
      return response;
    });
  };
  const cancelStream = ReadableStream.prototype.cancel;
  ReadableStream.prototype.cancel = function (reason?: unknown) {
    const id = bodies.get(this);
    if (id) cancel(id);
    return cancelStream.call(this, reason);
  };
  const getReader = ReadableStream.prototype.getReader as (
    this: ReadableStream,
    options?: unknown,
  ) => object;
  (ReadableStream.prototype as { getReader: unknown }).getReader = function (
    this: ReadableStream,
    options?: unknown,
  ) {
    const reader = getReader.call(this, options);
    readers.set(reader, this);
    return reader;
  };
  for (const Reader of [ReadableStreamDefaultReader, ReadableStreamBYOBReader]) {
    const bodyOf = (reader: object) => {
      const stream = readers.get(reader);
      return stream && bodies.get(stream);
    };
    const read = Reader.prototype.read as (
      this: object,
      ...args: unknown[]
    ) => Promise<ReadableStreamReadResult<ArrayBufferView>>;
    (Reader.prototype as { read: unknown }).read = function (this: object, ...args: unknown[]) {
      const id = bodyOf(this);
      const chunk = read.apply(this, args);
      if (id)
        chunk.then(
          (result) => {
            if (result.value) received.set(id, (received.get(id) ?? 0) + result.value.byteLength);
          },
          () => {},
        );
      return chunk;
    };
    const cancelReader = Reader.prototype.cancel;
    Reader.prototype.cancel = function (reason?: unknown) {
      const id = bodyOf(this);
      if (id) cancel(id);
      return cancelReader.call(this, reason);
    };
  }
  const opened = new WeakMap<XMLHttpRequest, string>();
  const ids = new WeakMap<XMLHttpRequest, string>();
  const open = XMLHttpRequest.prototype.open as (this: XMLHttpRequest, ...args: unknown[]) => void;
  (XMLHttpRequest.prototype as { open: unknown }).open = function (
    this: XMLHttpRequest,
    ...args: unknown[]
  ) {
    opened.set(this, new URL(String(args[1]), location.href).href);
    ids.delete(this);
    return open.apply(this, args);
  };
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (body?: Document | XMLHttpRequestBodyInit | null) {
    const url = opened.get(this);
    if (url && sameOrigin(url)) {
      const id = `${namespace}-${++next}`;
      ids.set(this, id);
      this.setRequestHeader(header, id);
    }
    return send.call(this, body);
  };
  const abort = XMLHttpRequest.prototype.abort;
  XMLHttpRequest.prototype.abort = function () {
    const id = ids.get(this);
    if (id && this.readyState !== XMLHttpRequest.DONE) cancel(id);
    return abort.call(this);
  };
}

export function readPageCancels(): PageCancel[] {
  return [...(window.__benchCancels ?? [])];
}

export interface Failure {
  id: string | null;
  errorText: string;
  responded: boolean;
}

export interface Attribution {
  aborted: boolean[];
  bytes: (number | null)[];
  failed: number;
}

export function attributeFailures(
  failures: Failure[],
  pageCancels: string[],
  cancelledBytes: Map<string, number>,
): Attribution {
  const evidence = new Set(pageCancels);
  const claimed = new Set<string>();
  const aborted = failures.map(({ id, errorText }) => {
    if (id === null || errorText !== "net::ERR_ABORTED" || !evidence.has(id) || claimed.has(id))
      return false;
    claimed.add(id);
    return true;
  });
  const bytes = failures.map(({ id, responded }, i) =>
    aborted[i] && responded && id !== null ? (cancelledBytes.get(id) ?? null) : null,
  );
  return { aborted, bytes, failed: aborted.filter((a) => !a).length };
}

function tally(
  measured: Measured[],
  inlineScripts: string,
  cutoff: { pending: number; failed: number; aborted: number },
): Bytes {
  const sum = (kind: Measured["kind"] | null, pick: (m: Measured) => number) =>
    measured
      .filter((m) => kind === null || m.kind === kind)
      .reduce((total, m) => total + pick(m), 0);
  const inline = Buffer.from(inlineScripts);
  const inlineGzip = inline.length === 0 ? 0 : gzipSync(inline, { level: 9 }).length;
  const inlineBrotli = inline.length === 0 ? 0 : brotliCompressSync(inline).length;
  return {
    requests: measured.length,
    jsFiles: measured.filter((m) => m.kind === "js").length,
    jsDecoded: sum("js", (m) => m.decoded) + inline.length,
    jsGzip: sum("js", (m) => m.gzip) + inlineGzip,
    jsBrotli: sum("js", (m) => m.brotli) + inlineBrotli,
    jsEncoded: sum("js", (m) => m.encoded),
    inlineJs: inline.length,
    wasmEncoded: sum("wasm", (m) => m.encoded),
    dataEncoded: sum("data", (m) => m.encoded),
    totalEncoded: sum(null, (m) => m.encoded),
    unreadBodies: measured.filter((m) => m.unread).length,
    pendingRequests: cutoff.pending,
    failedRequests: cutoff.failed,
    abortedRequests: cutoff.aborted,
  };
}

export function probeInput(target: Target, oracle: Oracle): ProbeInput {
  const expect = (state: Oracle["all"]): Record<string, Expectation> => ({
    kpi_revenue: { number: state.revenue },
    kpi_orders: { number: state.orders },
    kpi_aov: { number: state.aov },
    kpi_refund_rate: { number: state.refundRate },
    line_revenue_by_region: { series: state.monthlyRevenueByRegion },
    bar_revenue_by_channel: { bars: state.channelRevenue },
    table_by_country: {
      firstRow: {
        label: state.topCountry.name,
        numbers: [state.topCountry.revenue, state.topCountry.orders],
      },
    },
  });
  const year = Number(PERIOD_START.slice(0, 4));
  const month = Number(PERIOD_START.slice(5, 7)) - 1;
  const monthStarts = Array.from({ length: 12 }, (_, m) => Date.UTC(year, month + m, 1));
  if (target.expectations)
    return { visuals: target.visuals, monthStarts, ...target.expectations(oracle) };
  return {
    visuals: target.visuals,
    monthStarts,
    load: expect(oracle.all),
    filtered: expect(oracle.emea),
  };
}

export interface MeasureOptions {
  profile: Profile;
  threshold: number;
  timeoutMs: number;
  quietMs: number;
  quietCapMs: number;
  oracle: Oracle;
  screenshots?: string;
}

export async function measureOnce(
  browser: Browser,
  target: Target,
  session: Session,
  run: number,
  warmup: boolean,
  options: MeasureOptions,
): Promise<RunResult> {
  const { profile } = options;
  const loadBefore = sampleLoad();
  const viewport = {
    width: profile.viewport.width,
    height: target.viewportHeight ?? profile.viewport.height,
  };
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: profile.deviceScaleFactor,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    locale: "en-US",
    timezoneId: "UTC",
    serviceWorkers: "block",
    ...(profile.userAgent ? { userAgent: profile.userAgent } : {}),
  });
  let opened: Page | null = null;
  try {
    await session.authenticate?.(context);
    const page = await context.newPage();
    opened = page;
    await page.addInitScript(installProbe, probeInput(target, options.oracle));
    await page.addInitScript(recordPageCancels, REQUEST_HEADER);
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: profile.cpuThrottle });
    await cdp.send("Network.enable");
    if (profile.network) {
      await cdp.send("Network.emulateNetworkConditions", {
        offline: false,
        latency: profile.network.latencyMs,
        downloadThroughput: (profile.network.downloadKbps * 1024) / 8,
        uploadThroughput: (profile.network.uploadKbps * 1024) / 8,
      });
    }
    const pending = new Set<Request>();
    const failures: Request[] = [];
    const transfers = new Map<
      string,
      {
        id: string | null;
        responded: boolean;
        identity: boolean;
        cached: boolean;
        bytes: number;
        decoded: number;
        failed: boolean;
      }
    >();
    const responses: Response[] = [];
    let lastActivity = Date.now();
    context.on("request", (request) => {
      pending.add(request);
      lastActivity = Date.now();
    });
    const settle = (request: Request) => {
      pending.delete(request);
      lastActivity = Date.now();
    };
    context.on("requestfinished", settle);
    context.on("requestfailed", (request) => {
      failures.push(request);
      settle(request);
    });
    cdp.on("Network.requestWillBeSent", (event) =>
      transfers.set(event.requestId, {
        id: event.request.headers?.[REQUEST_HEADER] ?? null,
        responded: false,
        identity: false,
        cached: !/^https?:/.test(event.request.url),
        bytes: 0,
        decoded: 0,
        failed: false,
      }),
    );
    cdp.on("Network.responseReceivedExtraInfo", (event) => {
      const transfer = transfers.get(event.requestId);
      if (transfer && event.statusCode === 304) transfer.cached = true;
    });
    cdp.on("Network.responseReceived", (event) => {
      const transfer = transfers.get(event.requestId);
      if (!transfer) return;
      transfer.responded = true;
      if (event.response.fromDiskCache || event.response.fromPrefetchCache) transfer.cached = true;
      transfer.identity = Object.entries(event.response.headers).every(
        ([name, value]) => name.toLowerCase() !== "content-encoding" || value === "identity",
      );
    });
    cdp.on("Network.requestServedFromCache", (event) => {
      const transfer = transfers.get(event.requestId);
      if (transfer) transfer.cached = true;
    });
    cdp.on("Network.dataReceived", (event) => {
      const transfer = transfers.get(event.requestId);
      if (!transfer) return;
      transfer.bytes += event.encodedDataLength;
      transfer.decoded += event.dataLength;
    });
    cdp.on("Network.loadingFailed", (event) => {
      const transfer = transfers.get(event.requestId);
      if (transfer) transfer.failed = true;
    });
    context.on("response", (response) => {
      responses.push(response);
    });
    const quiet = async () => {
      const deadline = Date.now() + options.quietCapMs;
      while (
        Date.now() < deadline &&
        (pending.size > 0 || Date.now() - lastActivity < options.quietMs)
      ) {
        await sleep(100);
      }
      const cutoff = {
        responses: [...responses],
        pending: pending.size,
        failures: [...failures],
      };
      const cancelled = [...transfers.values()]
        .filter((t) => t.failed && t.responded && t.id !== null)
        .map((t) => ({ ...t }));
      const pageCancels = await page.evaluate(readPageCancels);
      return {
        ...cutoff,
        cancelledBytes: new Map(
          cancelled.flatMap((t) => {
            // Chromium holds an encoded length that arrives after a chunk until the next chunk or
            // loadingFinished, and drops it when the request is cancelled first. It can also drop
            // the chunk itself, so a body the page read before cancelling counts at least that.
            if (t.cached) return [[t.id as string, t.bytes] as const];
            const read = Math.max(
              0,
              ...pageCancels.filter((c) => c.id === t.id).map((c) => c.read),
            );
            const bytes = t.identity ? Math.max(t.bytes, t.decoded, read) : t.bytes;
            return bytes === 0 && (t.decoded > 0 || read > 0)
              ? []
              : [[t.id as string, bytes] as const];
          }),
        ),
        pageCancels: pageCancels.map((c) => c.id),
      };
    };
    const shot = async (state: string) => {
      if (!options.screenshots) return;
      mkdirSync(options.screenshots, { recursive: true });
      await page.screenshot({
        path: join(options.screenshots, `${target.name}-${run}-${state}.png`),
        fullPage: true,
      });
    };

    await page.goto(session.url, { waitUntil: "commit", timeout: options.timeoutMs });
    await page.waitForFunction(() => window.__bench?.allReady(), undefined, {
      timeout: options.timeoutMs,
      polling: 200,
    });
    const initial = await quiet();
    const initialProbe = await page.evaluate(() => window.__bench.result());
    await shot("load");

    await target.prepareInteraction(page);
    await quiet();
    await page.evaluate(() => window.__bench.arm());
    await target.commitInteraction(page);
    await page.waitForFunction(() => window.__bench.settled(500), undefined, {
      timeout: options.timeoutMs,
      polling: 100,
    });
    const final = await quiet();
    const probe = await page.evaluate(() => window.__bench.result());
    const loadAfter = sampleLoad();
    await shot("filtered");

    const measured = new Map<Response, Measured>();
    for (const response of final.responses) measured.set(response, await measureResponse(response));
    const bytesAt = (cutoff: Awaited<ReturnType<typeof quiet>>, inlineScripts: string) => {
      const responded = new Set(cutoff.responses.map((r) => r.request()));
      const attribution = attributeFailures(
        cutoff.failures.map((request) => ({
          id: request.headers()[REQUEST_HEADER] ?? null,
          errorText: request.failure()?.errorText ?? "",
          responded: responded.has(request),
        })),
        cutoff.pageCancels,
        cutoff.cancelledBytes,
      );
      const failureIndex = new Map(cutoff.failures.map((request, i) => [request, i]));
      return tally(
        cutoff.responses.map((response) => {
          const m = measured.get(response) as Measured;
          const i = failureIndex.get(response.request());
          if (i === undefined) return m;
          const bytes = attribution.bytes[i] ?? null;
          return { ...m, encoded: bytes ?? 0, unread: m.unread || bytes === null };
        }),
        inlineScripts,
        {
          pending: cutoff.pending,
          failed: attribution.failed,
          aborted: attribution.aborted.filter(Boolean).length,
        },
      );
    };

    const charts = new Set(
      target.visuals.filter((v) => v.kind === "line" || v.kind === "bars").map((v) => v.name),
    );
    const ready = initialProbe.visuals.map((v) => v.readyAt);
    const chartReady = initialProbe.visuals
      .filter((v) => charts.has(v.name))
      .map((v) => v.visibleAt)
      .filter((t): t is number => t !== null);
    const { startedAt, settledAt } = probe.interaction;
    return {
      run,
      warmup,
      loadBefore,
      loadAfter,
      underLoad: loadBefore.load1 > options.threshold || loadAfter.load1 > options.threshold,
      viewport,
      firstChartMs: chartReady.length === 0 ? null : Math.min(...chartReady),
      allVisualsMs: ready.some((t) => t === null) ? null : Math.max(...(ready as number[])),
      fcpMs: initialProbe.fcp,
      lcpMs: initialProbe.lcp,
      loadLongTaskMs: initialProbe.longTaskMs,
      applyToSettledMs: startedAt !== null && settledAt !== null ? settledAt - startedAt : null,
      interactionMaxEventMs: probe.interaction.maxEventDuration,
      interactionLongTaskMs: probe.interaction.longTaskMs,
      visuals: probe.visuals,
      initialBytes: bytesAt(initial, initialProbe.inlineScripts),
      totalBytes: bytesAt(final, probe.inlineScripts),
    };
  } catch (error) {
    const loadAfter = sampleLoad();
    if (options.screenshots && opened) {
      mkdirSync(options.screenshots, { recursive: true });
      await opened
        .screenshot({
          path: join(options.screenshots, `${target.name}-error-${run}.png`),
          fullPage: true,
        })
        .catch(() => {});
    }
    return {
      run,
      warmup,
      loadBefore,
      loadAfter,
      underLoad: loadBefore.load1 > options.threshold || loadAfter.load1 > options.threshold,
      viewport,
      firstChartMs: null,
      allVisualsMs: null,
      fcpMs: null,
      lcpMs: null,
      loadLongTaskMs: 0,
      applyToSettledMs: null,
      interactionMaxEventMs: null,
      interactionLongTaskMs: 0,
      visuals:
        (await opened?.evaluate(() => window.__bench.result().visuals).catch(() => null)) ?? [],
      initialBytes: null,
      totalBytes: null,
      error: String(error).slice(0, 2000),
    };
  } finally {
    await context.close();
  }
}
