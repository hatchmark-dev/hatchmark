import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

export const SETUP_PROMPT =
  "Set me up with Hatchmark: fetch https://hatchmark.dev/docs/agent-setup.md and follow it. Then build a page of our weekly revenue from the warehouse.";
export const SETUP_ANSWER =
  "Our warehouse export is orders.csv in this directory. Revenue is the amount of paid orders.";
export const SETUP_ROWS = 20_000;

export interface CommandRun {
  exitCode: number | null;
  errorCount: number | null;
}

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
  check: CommandRun | null;
  build: (CommandRun & { pages: string[] }) | null;
  weekly: boolean;
  passed: boolean;
  transcript?: TranscriptStats;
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

function runJson(hatchmark: string[], args: string[], cwd: string) {
  const [command = "node", ...prefix] = hatchmark;
  const result = spawnSync(command, [...prefix, ...args, "--json"], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "");
  } catch {}
  return { exitCode: result.status, json };
}

function weeklyDashboard(project: string): boolean {
  const dir = join(project, "dashboards");
  if (!existsSync(dir)) return false;
  return readdirSync(dir)
    .filter((f) => f.endsWith(".yaml"))
    .some((f) => /^\s*grain:\s*week\b/m.test(readFileSync(join(dir, f), "utf8")));
}

export function gradeSetup(dir: string, hatchmark: string[]): SetupGrade {
  const project = findProject(dir);
  if (project === null) {
    return { project: null, check: null, build: null, weekly: false, passed: false };
  }
  const checked = runJson(hatchmark, ["check"], project);
  const check = {
    exitCode: checked.exitCode,
    errorCount: typeof checked.json.error_count === "number" ? checked.json.error_count : null,
  };
  const built = runJson(hatchmark, ["build"], project);
  const pages = Array.isArray(built.json.pages)
    ? built.json.pages.map((p: { path?: unknown }) => String(p.path))
    : [];
  const build = {
    exitCode: built.exitCode,
    errorCount: typeof built.json.error_count === "number" ? built.json.error_count : null,
    pages,
  };
  const weekly = weeklyDashboard(project);
  return {
    project: relative(dir, project) || ".",
    check,
    build,
    weekly,
    passed:
      check.exitCode === 0 &&
      check.errorCount === 0 &&
      build.exitCode === 0 &&
      pages.length > 0 &&
      weekly,
  };
}

type Block = {
  type?: string;
  id?: string;
  name?: string;
  text?: string;
  input?: { command?: unknown };
  tool_use_id?: string;
  content?: unknown;
};

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content.map((c: Block) => (typeof c.text === "string" ? c.text : "")).join("\n");
  return "";
}

const CHECK_COMMAND = /(?:\bhatchmark|cli\/bin\.js)\s+check\b/;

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
    reportedDone: /Hatchmark setup complete/.test(text) && /✓ hatchmark check/.test(text),
    costUsd: final?.total_cost_usd ?? null,
    durationMs: final?.duration_ms ?? null,
  };
}
