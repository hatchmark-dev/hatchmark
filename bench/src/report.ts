import type { LoadSample } from "./machine.ts";
import type { Bytes, RunResult } from "./measure.ts";
import type { Profile } from "./profiles.ts";
import { type Summary, summarize } from "./stats.ts";
import type { Artifact, Dataset } from "./target.ts";

export interface BuildSample {
  run: number;
  warmup: boolean;
  ms: number;
  loadBefore: LoadSample;
  loadAfter: LoadSample;
  underLoad: boolean;
}

export interface Conditions {
  head: string;
  dirty: boolean;
  dataset: Dataset;
  cpuModel: string;
  logicalCores: number;
  memoryGiB: number;
  loadThreshold: number;
}

export interface TargetResults {
  version: string;
  artifact?: Artifact;
  wanted?: number;
  runs?: RunResult[];
  buildWanted?: number;
  build?: BuildSample[];
  serverQueries?: number[];
}

export interface Results {
  conditions: Conditions;
  measure?: { profile: Profile; browser: string };
  targets: Record<string, TargetResults>;
}

export const eligible = (runs: RunResult[]) =>
  runs.filter((r) => !r.warmup && !r.underLoad && !r.error);

const complete = (bytes: Bytes | null) =>
  bytes !== null &&
  bytes.unreadBodies === 0 &&
  bytes.pendingRequests === 0 &&
  bytes.failedRequests === 0;

const kb = (bytes: number | null | undefined) =>
  bytes === null || bytes === undefined
    ? "–"
    : `${(bytes / 1024).toFixed(bytes < 10_240 ? 1 : 0)} KB`;
const ms = (summary: Summary | null) =>
  summary
    ? `${Math.round(summary.median)} ms (${Math.round(summary.p25)}–${Math.round(summary.p75)})`
    : "–";

export function renderReport(results: Results): string {
  const { conditions, measure } = results;
  const lines: string[] = [
    `Commit ${conditions.head.slice(0, 10)}${conditions.dirty ? " with local changes" : ""}; host ${conditions.cpuModel}, ${conditions.logicalCores} logical cores, ${conditions.memoryGiB} GiB.`,
    `Dataset: ${conditions.dataset.rows} rows, sha256 ${conditions.dataset.sha256}.`,
    `Runs count only when the 1-minute load average stayed at or below ${conditions.loadThreshold} before and after.`,
  ];
  if (measure) {
    const { profile } = measure;
    lines.push(
      `Browser: ${measure.browser}. Profile ${profile.name}: ${profile.viewport.width}×${profile.viewport.height} at ${profile.deviceScaleFactor}x, CPU ${profile.cpuThrottle}x slowdown, ${
        profile.network
          ? `${profile.network.latencyMs} ms latency, ${profile.network.downloadKbps} Kbps down, ${profile.network.uploadKbps} Kbps up`
          : "no network throttling"
      }.`,
    );
  }
  lines.push(
    "",
    "| Target | Version | Quiet runs (excluded: load, failed) | JS gzip, load | JS gzip, after filter | JS raw, after filter | WASM, encoded | Encoded bodies, load | First chart | Whole dashboard | Apply to settled | Longest event |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  );
  const notes: string[] = [];
  for (const [name, target] of Object.entries(results.targets)) {
    const all = (target.runs ?? []).filter((r) => !r.warmup);
    if (all.length === 0) continue;
    const runs = eligible(all);
    const withBytes = runs.filter((r) => complete(r.initialBytes) && complete(r.totalBytes));
    const bytes = (pick: (b: Bytes) => number, phase: "initialBytes" | "totalBytes") =>
      kb(summarize(withBytes.map((r) => (r[phase] ? pick(r[phase]) : null)))?.median);
    const loaded = all.filter((r) => r.underLoad && !r.error).length;
    const failed = all.filter((r) => r.error).length;
    if (target.wanted !== undefined && runs.length < target.wanted) {
      notes.push(`${name}: ${runs.length} of ${target.wanted} quiet runs.`);
    }
    const viewports = new Set(
      all.flatMap((r) => (r.viewport ? [`${r.viewport.width}×${r.viewport.height}`] : [])),
    );
    const profileViewport = measure
      ? `${measure.profile.viewport.width}×${measure.profile.viewport.height}`
      : undefined;
    if ([...viewports].some((v) => v !== profileViewport))
      notes.push(`${name}: measured in a ${[...viewports].join(", ")} CSS px viewport.`);
    if (withBytes.length < runs.length)
      notes.push(
        `${name}: ${runs.length - withBytes.length} runs had incomplete bytes (a request pending at the network cutoff, a failed request or an unread body) and are left out of byte columns.`,
      );
    lines.push(
      `| ${name} | ${target.version} | ${runs.length} (${loaded}, ${failed}) | ${bytes((b) => b.jsGzip, "initialBytes")} | ${bytes((b) => b.jsGzip, "totalBytes")} | ${bytes((b) => b.jsDecoded, "totalBytes")} | ${bytes((b) => b.wasmEncoded, "totalBytes")} | ${bytes((b) => b.totalEncoded, "initialBytes")} | ${ms(summarize(runs.map((r) => r.firstChartMs)))} | ${ms(summarize(runs.map((r) => r.allVisualsMs)))} | ${ms(summarize(runs.map((r) => r.applyToSettledMs)))} | ${ms(summarize(runs.map((r) => r.interactionMaxEventMs)))} |`,
    );
  }
  lines.push(
    "",
    "| Target | Build from raw data | Quiet builds (excluded) | Server queries per view |",
    "| --- | --- | --- | --- |",
  );
  for (const [name, target] of Object.entries(results.targets)) {
    const builds = (target.build ?? []).filter((b) => !b.warmup);
    const quiet = builds.filter((b) => !b.underLoad);
    if (target.buildWanted !== undefined && quiet.length < target.buildWanted) {
      notes.push(`${name}: ${quiet.length} of ${target.buildWanted} quiet builds.`);
    }
    lines.push(
      `| ${name} | ${ms(summarize(quiet.map((b) => b.ms)))} | ${quiet.length} (${builds.length - quiet.length}) | ${ms(summarize(target.serverQueries ?? []))} |`,
    );
  }
  lines.push(
    "",
    "Medians with the interquartile range in brackets, over quiet runs only. Warm-up runs are excluded.",
  );
  if (notes.length > 0) lines.push("", ...notes.map((note) => `- ${note}`));
  return lines.join("\n");
}
