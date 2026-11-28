import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import type { Browser, Page, Request, Response } from "playwright";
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

async function measureResponse(
  response: Response,
  receivedByUrl: Map<string, number>,
): Promise<Measured> {
  const kind = classify(response);
  let unread = false;
  const aborted = response.request().failure() !== null;
  const sizes = aborted
    ? { responseBodySize: receivedByUrl.get(response.url()) ?? 0 }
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
  return { visuals: target.visuals, load: expect(oracle.all), filtered: expect(oracle.emea) };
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
  const context = await browser.newContext({
    viewport: profile.viewport,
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
    let failed = 0;
    let aborted = 0;
    const receivedByUrl = new Map<string, number>();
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
      if (request.failure()?.errorText === "net::ERR_ABORTED") aborted++;
      else if (["script", "fetch", "xhr"].includes(request.resourceType())) failed++;
      settle(request);
    });
    const urls = new Map<string, string>();
    cdp.on("Network.requestWillBeSent", (event) => urls.set(event.requestId, event.request.url));
    cdp.on("Network.dataReceived", (event) => {
      const url = urls.get(event.requestId);
      if (url) receivedByUrl.set(url, (receivedByUrl.get(url) ?? 0) + event.encodedDataLength);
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
      return { responses: [...responses], pending: pending.size, failed, aborted };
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

    const measured: Measured[] = [];
    for (const response of final.responses)
      measured.push(await measureResponse(response, receivedByUrl));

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
      firstChartMs: chartReady.length === 0 ? null : Math.min(...chartReady),
      allVisualsMs: ready.some((t) => t === null) ? null : Math.max(...(ready as number[])),
      fcpMs: initialProbe.fcp,
      lcpMs: initialProbe.lcp,
      loadLongTaskMs: initialProbe.longTaskMs,
      applyToSettledMs: startedAt !== null && settledAt !== null ? settledAt - startedAt : null,
      interactionMaxEventMs: probe.interaction.maxEventDuration,
      interactionLongTaskMs: probe.interaction.longTaskMs,
      visuals: probe.visuals,
      initialBytes: tally(
        measured.slice(0, initial.responses.length),
        initialProbe.inlineScripts,
        initial,
      ),
      totalBytes: tally(measured, probe.inlineScripts, final),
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
