import { summarize } from "../stats.ts";
import type { PageGrade } from "./page.ts";
import type { LostEntry } from "./steps.ts";
import { TASKS } from "./tasks.ts";

export interface RunRecord {
  task: string;
  agent: string;
  model: string;
  run: number;
  passed: boolean;
  failures: string[];
  contamination: string[];
  outputTokens: number;
  costUsd: number | null;
  wallSeconds: number | null;
  checkRuns: number;
  firstCheckClean: boolean | null;
  lost: LostEntry[];
  page?: PageGrade | null;
  replyWaitSeconds?: number | null;
}

export interface Results {
  format: 1;
  arm?: "hatchmark" | "plain";
  release: string;
  cli: string;
  rows: number;
  runs: RunRecord[];
}

const clean = (runs: readonly RunRecord[]) => runs.filter((r) => r.contamination.length === 0);

const median = (runs: readonly RunRecord[], value: (run: RunRecord) => number | null) =>
  summarize(runs.map(value))?.median;

const roundedMedian = (runs: readonly RunRecord[], value: (run: RunRecord) => number | null) => {
  const middle = median(runs, value);
  return middle === undefined ? undefined : Math.round(middle);
};

const amount = (value: number | undefined) =>
  value === undefined ? "–" : value.toLocaleString("en-US", { maximumFractionDigits: 1 });

const seconds = (value: number | undefined) =>
  value === undefined
    ? "–"
    : value < 60
      ? `${Math.round(value)} s`
      : `${(value / 60).toFixed(1)} min`;

const cliErrors = (run: RunRecord) =>
  run.lost.filter((e) => e.kind === "check-errors" || e.kind === "command-failed").length;

function row(label: string, runs: readonly RunRecord[]): string {
  const passed = runs.filter((r) => r.passed).length;
  const rate = runs.length === 0 ? "–" : `${Math.round((100 * passed) / runs.length)}%`;
  const cells = [
    label,
    `${passed} of ${runs.length} (${rate})`,
    amount(median(runs, (r) => r.checkRuns)),
    amount(median(runs, cliErrors)),
    seconds(median(runs, (r) => r.wallSeconds)),
    amount(roundedMedian(runs, (r) => r.outputTokens)),
  ];
  return `| ${cells.join(" | ")} |`;
}

function lostKey(entry: LostEntry): string[] {
  if (entry.kind === "check-errors") {
    const codes = entry.detail.match(/HM\d+/g);
    return codes === null
      ? [`check failed: ${entry.detail}`]
      : codes.map((c) => `check error ${c}`);
  }
  if (entry.kind === "command-failed") return [`command failed: ${entry.detail}`];
  if (entry.kind === "question") return [`stopped to ask: ${entry.detail}`];
  return [];
}

function countBy(keys: string[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

export function report(results: Results, limit = 12): string {
  const lines: string[] = [];
  const groups = new Map<string, RunRecord[]>();
  for (const run of results.runs) {
    const key = `${run.agent} · ${run.model}`;
    groups.set(key, [...(groups.get(key) ?? []), run]);
  }
  const order = TASKS.map((t) => t.id);
  const tasks = [...new Set(results.runs.map((r) => r.task))].sort(
    (a, b) =>
      (order.indexOf(a) + 1 || order.length + 1) - (order.indexOf(b) + 1 || order.length + 1),
  );
  for (const [label, all] of groups) {
    const runs = clean(all);
    lines.push(`### ${label}`, "");
    lines.push(
      "| Task | First-try success | check runs | CLI errors | Wall time | Output tokens |",
      "| --- | --- | --- | --- | --- | --- |",
    );
    for (const task of tasks)
      lines.push(
        row(
          task,
          runs.filter((r) => r.task === task),
        ),
      );
    lines.push(row("**All tasks**", runs), "");
    const excluded = all.length - runs.length;
    if (excluded > 0) {
      lines.push(`${excluded} of ${all.length} runs read Hatchmark's source and are left out.`, "");
    }
    const lost = countBy(
      runs.flatMap((run) => [
        ...new Set([...run.lost.flatMap(lostKey), ...run.failures.map((f) => `not done: ${f}`)]),
      ]),
    );
    if (lost.length > 0) {
      lines.push("Where the agent got lost (runs in which it happened):", "");
      for (const [key, count] of lost.slice(0, limit)) lines.push(`- ${key} (${count})`);
      lines.push("");
    }
    const lookups = countBy(
      runs.flatMap((run) => [
        ...new Set(run.lost.filter((e) => e.kind === "lookup").map((e) => e.detail.trim())),
      ]),
    );
    if (lookups.length > 0) {
      lines.push(
        `Most looked up: ${lookups
          .slice(0, 6)
          .map(([k, n]) => `\`${k}\` (${n})`)
          .join(", ")}.`,
        "",
      );
    }
  }
  return lines.join("\n");
}
