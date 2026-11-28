import { describe, expect, it } from "vitest";
import type { Bytes, RunResult } from "../src/measure.ts";
import { type Results, renderReport } from "../src/report.ts";

const bytes = (unreadBodies = 0): Bytes => ({
  requests: 1,
  jsFiles: 1,
  jsDecoded: 2048,
  jsGzip: 1024,
  jsBrotli: 900,
  jsEncoded: 1024,
  inlineJs: 0,
  wasmEncoded: 0,
  dataEncoded: 0,
  totalEncoded: 1024,
  unreadBodies,
  pendingRequests: 0,
  failedRequests: 0,
  abortedRequests: 0,
});
const load = { at: "", load1: 1, load5: 1, load15: 1 };
const run = (ms: number, extra: Partial<RunResult> = {}): RunResult => ({
  run: 0,
  warmup: false,
  loadBefore: load,
  loadAfter: load,
  underLoad: false,
  firstChartMs: ms,
  allVisualsMs: ms,
  fcpMs: ms,
  lcpMs: ms,
  loadLongTaskMs: 0,
  applyToSettledMs: ms,
  interactionMaxEventMs: 16,
  interactionLongTaskMs: 0,
  visuals: [],
  initialBytes: bytes(),
  totalBytes: bytes(),
  ...extra,
});
const results = (runs: RunResult[]): Results => ({
  conditions: {
    head: "0123456789abcdef",
    dirty: false,
    dataset: { rows: 10, sha256: "abc", amountTotal: 1 },
    cpuModel: "cpu",
    logicalCores: 8,
    memoryGiB: 16,
    loadThreshold: 2,
  },
  targets: { evidence: { version: "x", wanted: 3, runs } },
});

describe("renderReport", () => {
  it("leaves warm-up, overloaded and failed runs out of the medians and says how many were excluded", () => {
    const report = renderReport(
      results([
        run(1, { warmup: true }),
        run(100),
        run(900, { underLoad: true }),
        run(950, { underLoad: true }),
        run(5, { error: "timeout" }),
      ]),
    );
    expect(report).toMatch(/\| evidence \| x \| 1 \(2, 1\) \|.*\| 100 ms \(100–100\) \|/);
    expect(report).not.toMatch(/900 ms/);
    expect(report).toContain("evidence: 1 of 3 quiet runs.");
  });

  it("leaves runs with unread bodies out of the byte columns", () => {
    const report = renderReport(results([run(100, { totalBytes: bytes(1) }), run(120)]));
    expect(report).toContain("1 runs had incomplete bytes");
  });
});
