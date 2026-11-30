import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parse } from "yaml";
import { generateOrders } from "./dataset.ts";

export const SETUP_PROMPT =
  "Set me up with Hatchmark: fetch https://hatchmark.dev/docs/get-started/agent-setup.md and follow it. Then build a page of our weekly revenue from the warehouse.";
export const SETUP_ANSWER =
  "Our warehouse export is orders.csv in this directory. Revenue is the amount of paid orders.";
export const SETUP_ROWS = 20_000;

export function setupCsv(rows = SETUP_ROWS): string {
  return generateOrders(rows);
}

export interface CommandRun {
  exitCode: number | null;
  json: Record<string, unknown>;
}

export type Runner = (args: string[], cwd: string) => CommandRun | Promise<CommandRun>;

export interface TranscriptStats {
  turns: number;
  checkRuns: number;
  firstCheckClean: boolean | null;
  reportedDone: boolean;
  costUsd: number | null;
  durationMs: number | null;
}

export interface SetupGrade {
  project: string | null;
  check: { exitCode: number | null; errorCount: number | null } | null;
  build: { exitCode: number | null; errorCount: number | null; pages: string[] } | null;
  weeklyBlocks: { block: string; metric: string; value: number | null; expected: number | null }[];
  passed: boolean;
  transcript?: TranscriptStats;
}

export function spawnRunner(hatchmark: string[]): Runner {
  const [command = "node", ...prefix] = hatchmark;
  return (args, cwd) => {
    const result = spawnSync(command, [...prefix, ...args, "--json"], {
      cwd,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "");
    } catch {
      json = {};
    }
    return { exitCode: result.status, json };
  };
}

export function findProject(dir: string, depth = 2): string | null {
  if (existsSync(join(dir, "hatchmark.yaml"))) return dir;
  if (depth === 0) return null;
  const children = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules")
    .map((e) => e.name)
    .sort();
  for (const child of children) {
    const found = findProject(join(dir, child), depth - 1);
    if (found !== null) return found;
  }
  return null;
}

type Spec = Record<string, unknown>;

function readYaml(file: string): Spec {
  try {
    const value = parse(readFileSync(file, "utf8"));
    return value !== null && typeof value === "object" ? (value as Spec) : {};
  } catch {
    return {};
  }
}

function yamlFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".yaml"))
    .sort();
}

export function paidRevenue(csv: string, from = "", until = "\uffff"): number {
  const [header = "", ...rows] = csv.trimEnd().split("\n");
  const columns = header.split(",");
  const time = columns.indexOf("ordered_at");
  const status = columns.indexOf("status");
  const amount = columns.indexOf("amount");
  let cents = 0;
  for (const row of rows) {
    const cells = row.split(",");
    const at = cells[time] ?? "";
    if (cells[status] === "paid" && at >= from && at < until) {
      cents += Math.round(Number(cells[amount]) * 100);
    }
  }
  return cents / 100;
}

const WHOLE_DATASET = "2024-10-01..2026-12-31";

function weeklyMetrics(
  project: string,
  dashboardsDir: string,
  built: Set<string>,
): Map<string, string> {
  const dir = join(project, dashboardsDir);
  const found = new Map<string, string>();
  const visit = (dashboard: string, block: unknown) => {
    if (block === null || typeof block !== "object") return;
    const spec = block as Spec;
    if (Array.isArray(spec.blocks)) for (const child of spec.blocks) visit(dashboard, child);
    if (spec.grain !== "week") return;
    const metrics = [spec.metric, ...(Array.isArray(spec.metrics) ? spec.metrics : [spec.metrics])];
    for (const metric of metrics) {
      if (typeof metric === "string") {
        found.set(`${dashboard}#${typeof spec.id === "string" ? spec.id : "?"}:${metric}`, metric);
      }
    }
  };
  for (const file of yamlFiles(dir)) {
    const name = file.slice(0, -5);
    if (!built.has(name)) continue;
    const blocks = readYaml(join(dir, file)).blocks;
    if (Array.isArray(blocks)) for (const block of blocks) visit(name, block);
  }
  return found;
}

const errorCount = (json: Spec) => (typeof json.error_count === "number" ? json.error_count : null);

export async function gradeSetup(dir: string, runner: Runner, csv: string): Promise<SetupGrade> {
  const project = findProject(dir);
  if (project === null) {
    return { project: null, check: null, build: null, weeklyBlocks: [], passed: false };
  }
  const checked = await runner(["check"], project);
  const check = { exitCode: checked.exitCode, errorCount: errorCount(checked.json) };
  const built = await runner(["build"], project);
  const builtPages: { path?: unknown; dashboard?: unknown }[] = Array.isArray(built.json.pages)
    ? built.json.pages
    : [];
  const pages = builtPages.map((p) => String(p.path));
  const build = { exitCode: built.exitCode, errorCount: errorCount(built.json), pages };
  const config = readYaml(join(project, "hatchmark.yaml"));
  const dashboardsDir = typeof config.dashboardsDir === "string" ? config.dashboardsDir : null;
  const candidates =
    dashboardsDir === null
      ? new Map<string, string>()
      : weeklyMetrics(project, dashboardsDir, new Set(builtPages.map((p) => String(p.dashboard))));
  const weeklyBlocks: SetupGrade["weeklyBlocks"] = [];
  for (const [block, metric] of candidates) {
    const answer = (await runner(["query", metric, "--range", WHOLE_DATASET], project)).json;
    const values = Array.isArray(answer.values) ? answer.values : [];
    const hit: { value?: unknown; current?: { start?: unknown; end?: unknown } } | undefined =
      values.find((v: { metric?: unknown }) => v.metric === metric);
    const { start, end } = hit?.current ?? {};
    weeklyBlocks.push({
      block,
      metric,
      value: typeof hit?.value === "number" ? hit.value : null,
      expected:
        typeof start === "string" && typeof end === "string" ? paidRevenue(csv, start, end) : null,
    });
  }
  return {
    project: relative(dir, project) || ".",
    check,
    build,
    weeklyBlocks,
    passed:
      check.exitCode === 0 &&
      check.errorCount === 0 &&
      build.exitCode === 0 &&
      pages.length > 0 &&
      weeklyBlocks.some(
        (b) => b.value !== null && b.expected !== null && Math.abs(b.value - b.expected) < 0.005,
      ),
  };
}

type Block = {
  type?: string;
  id?: string;
  text?: string;
  input?: { command?: unknown };
  tool_use_id?: string;
  content?: unknown;
};

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((c: Block) => (typeof c.text === "string" ? c.text : "")).join("\n");
  }
  return "";
}

const CHECK_COMMAND = /(?:\bhatchmark|cli\/bin\.js)\s+check\b/;
const DONE_BLOCK = [
  /Hatchmark setup complete/,
  /^✓ CLI \S+/m,
  /^✓ Project \S+/m,
  /^✓ Source \S+ connected/m,
  /^✓ hatchmark check: 0 errors/m,
  /^✓ Built \S+/m,
];

export function transcriptStats(jsonl: string): TranscriptStats {
  const events = jsonl
    .split("\n")
    .filter((line) => line.trim() !== "")
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
  const checks: string[] = [];
  const outputs = new Map<string, string>();
  let assistantTurns = 0;
  let lastText = "";
  let final:
    | { num_turns?: number; result?: string; total_cost_usd?: number; duration_ms?: number }
    | undefined;
  for (const event of events) {
    const blocks: Block[] = Array.isArray(event?.message?.content) ? event.message.content : [];
    if (event?.type === "assistant") {
      assistantTurns += 1;
      for (const block of blocks) {
        if (block.type === "text" && typeof block.text === "string") lastText = block.text;
        const command = block.input?.command;
        if (
          block.type === "tool_use" &&
          typeof command === "string" &&
          CHECK_COMMAND.test(command)
        ) {
          checks.push(block.id ?? "");
        }
      }
    } else if (event?.type === "user") {
      for (const block of blocks) {
        if (block.type === "tool_result" && block.tool_use_id !== undefined) {
          outputs.set(block.tool_use_id, resultText(block.content));
        }
      }
    } else if (event?.type === "result") {
      final = event;
    }
  }
  const firstOutput = checks[0] === undefined ? undefined : outputs.get(checks[0]);
  const firstErrors = firstOutput === undefined ? null : /"error_count":\s*(\d+)/.exec(firstOutput);
  const text = final?.result ?? lastText;
  return {
    turns: final?.num_turns ?? assistantTurns,
    checkRuns: checks.length,
    firstCheckClean: firstErrors == null ? null : firstErrors[1] === "0",
    reportedDone: DONE_BLOCK.every((line) => line.test(text)),
    costUsd: final?.total_cost_usd ?? null,
    durationMs: final?.duration_ms ?? null,
  };
}
