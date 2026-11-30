import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parse } from "yaml";
import { generateOrders } from "./dataset.ts";

export const SETUP_PROMPT =
  "Set me up with Hatchmark: fetch https://hatchmark.dev/docs/agent-setup.md and follow it. Then build a page of our weekly revenue from the warehouse.";
export const SETUP_ANSWER =
  "Our warehouse export is orders.csv in this directory. Revenue is the amount of paid orders.";
export const SETUP_ROWS = 20_000;

export function setupCsv(rows = SETUP_ROWS): string {
  return generateOrders(rows);
}

export const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

export interface CommandRun {
  exitCode: number | null;
  json: Record<string, unknown>;
}

export type Runner = (args: string[], cwd: string) => CommandRun;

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
  sources: string[];
  weeklyBlocks: string[];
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

function matchingSources(project: string, csvSha256: string): Set<string> {
  const sources = readYaml(join(project, "hatchmark.yaml")).sources;
  if (sources === null || typeof sources !== "object") return new Set();
  return new Set(
    Object.entries(sources as Record<string, Spec>).flatMap(([name, source]) => {
      const file = typeof source?.path === "string" ? join(project, source.path) : null;
      return file !== null && existsSync(file) && sha256(readFileSync(file)) === csvSha256
        ? [name]
        : [];
    }),
  );
}

function metricTables(project: string): (name: string) => Set<string> {
  const dir = join(project, "metrics");
  const specs = new Map(yamlFiles(dir).map((f) => [f.slice(0, -5), readYaml(join(dir, f))]));
  const resolve = (name: string, seen: Set<string>): string[] => {
    const spec = specs.get(name);
    if (spec === undefined || seen.has(name)) return [];
    seen.add(name);
    const own = typeof spec.table === "string" ? [spec.table] : [];
    const parts = [spec.numerator, spec.denominator].filter(
      (part): part is string => typeof part === "string",
    );
    return [...own, ...parts.flatMap((part) => resolve(part, seen))];
  };
  return (name) => new Set(resolve(name, new Set()));
}

function weeklyCharts(project: string, readsSource: (metric: string) => boolean): string[] {
  const dir = join(project, "dashboards");
  const found: string[] = [];
  const visit = (dashboard: string, block: unknown) => {
    if (block === null || typeof block !== "object") return;
    const spec = block as Spec;
    if (Array.isArray(spec.blocks)) for (const child of spec.blocks) visit(dashboard, child);
    if (spec.grain !== "week") return;
    const metrics = [
      spec.metric,
      ...(Array.isArray(spec.metrics) ? spec.metrics : [spec.metrics]),
    ].filter((m): m is string => typeof m === "string");
    if (metrics.length > 0 && metrics.every(readsSource)) {
      found.push(`${dashboard}#${typeof spec.id === "string" ? spec.id : "?"}`);
    }
  };
  for (const file of yamlFiles(dir)) {
    const blocks = readYaml(join(dir, file)).blocks;
    if (Array.isArray(blocks)) for (const block of blocks) visit(file.slice(0, -5), block);
  }
  return found;
}

const errorCount = (json: Spec) => (typeof json.error_count === "number" ? json.error_count : null);

export function gradeSetup(dir: string, runner: Runner, csvSha256: string): SetupGrade {
  const project = findProject(dir);
  if (project === null) {
    return {
      project: null,
      check: null,
      build: null,
      sources: [],
      weeklyBlocks: [],
      passed: false,
    };
  }
  const checked = runner(["check"], project);
  const check = { exitCode: checked.exitCode, errorCount: errorCount(checked.json) };
  const built = runner(["build"], project);
  const pages = Array.isArray(built.json.pages)
    ? built.json.pages.map((p: { path?: unknown }) => String(p.path))
    : [];
  const build = { exitCode: built.exitCode, errorCount: errorCount(built.json), pages };
  const sources = matchingSources(project, csvSha256);
  const tables = metricTables(project);
  const weeklyBlocks = weeklyCharts(project, (metric) => {
    const read = tables(metric);
    return read.size > 0 && [...read].every((table) => sources.has(table));
  });
  return {
    project: relative(dir, project) || ".",
    check,
    build,
    sources: [...sources],
    weeklyBlocks,
    passed:
      check.exitCode === 0 &&
      check.errorCount === 0 &&
      build.exitCode === 0 &&
      pages.length > 0 &&
      weeklyBlocks.length > 0,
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
