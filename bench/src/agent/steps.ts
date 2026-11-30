export type Step =
  | { kind: "command"; command: string; exitCode: number | null; output: string }
  | { kind: "read"; path: string }
  | { kind: "edit"; path: string }
  | { kind: "fetch"; url: string }
  | { kind: "message"; text: string };

export type LostKind = "check-errors" | "command-failed" | "lookup" | "question";

export interface LostEntry {
  step: number;
  kind: LostKind;
  detail: string;
}

export interface StepAnalysis {
  checkRuns: number;
  firstCheckClean: boolean | null;
  lost: LostEntry[];
  contamination: string[];
}

export interface Usage {
  outputTokens: number;
  costUsd: number | null;
  wallSeconds: number | null;
}

const CHECK = /(?:\bhatchmark|cli\/bin\.js)\s+check\b/;
const LOOKUP = /(?:\bhatchmark|cli\/bin\.js)\s+(docs|explain|schema)\b([^|;&>]*)/;
const HATCHMARK = /(?:\bhatchmark|cli\/bin\.js)\s+[a-z]/;
const ERROR_CODE = /"code":\s*"(HM\d+)",\s*"severity":\s*"error"/g;
const ERROR_COUNT = /"error_count":\s*(\d+)/;
const SOURCE_PATH =
  /(?:^|[\s/"'=:])(?:packages\/hatchmark\/(?!dist\/cli\/bin\.js)|bench\/(?:src|test|dashboards)\/|docs\/rfcs\/)|github\.com\/hatchmark-dev\/hatchmark\/(?:blob|tree)|raw\.githubusercontent\.com\/hatchmark-dev\//;

export function parseSteps(jsonl: string): Step[] {
  return jsonl
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Step);
}

export interface Redaction {
  from: string;
  to: string;
}

function redact(text: string, redactions: readonly Redaction[]): string {
  let out = text;
  for (const { from, to } of redactions) if (from !== "") out = out.split(from).join(to);
  return out;
}

const short = (text: string, length = 160) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > length ? `${line.slice(0, length - 1)}…` : line;
};

function firstErrorLine(output: string): string {
  const message = /"message":\s*"((?:[^"\\]|\\.)*)"/.exec(output);
  if (message?.[1] !== undefined) return JSON.parse(`"${message[1]}"`);
  return output.split("\n").find((l) => /error|not found|no such/i.test(l)) ?? output;
}

export function analyseSteps(
  steps: readonly Step[],
  redactions: readonly Redaction[] = [],
  forbidden: readonly RegExp[] = [],
): StepAnalysis {
  const lost: LostEntry[] = [];
  const contamination: string[] = [];
  let checkRuns = 0;
  let firstCheckClean: boolean | null = null;
  const add = (step: number, kind: LostKind, detail: string) =>
    lost.push({ step, kind, detail: short(redact(detail, redactions)) });
  steps.forEach((step, index) => {
    const target =
      step.kind === "command"
        ? step.command
        : step.kind === "read" || step.kind === "edit"
          ? step.path
          : step.kind === "fetch"
            ? step.url
            : "";
    if ([SOURCE_PATH, ...forbidden].some((pattern) => pattern.test(target))) {
      contamination.push(short(redact(target, redactions)));
    }
    if (step.kind === "message") {
      if (index === steps.length - 1 && step.text.trim().endsWith("?")) {
        add(index, "question", step.text.trim().split("\n").at(-1) ?? "");
      }
      return;
    }
    if (step.kind !== "command") return;
    const command = redact(step.command, redactions);
    const lookup = LOOKUP.exec(command);
    if (lookup !== null) add(index, "lookup", `${lookup[1]}${lookup[2] ?? ""}`);
    if (CHECK.test(command)) {
      checkRuns += 1;
      const errors = Number(ERROR_COUNT.exec(step.output)?.[1] ?? (step.exitCode === 0 ? 0 : -1));
      if (firstCheckClean === null) firstCheckClean = errors === 0;
      if (errors !== 0) {
        const codes = [...step.output.matchAll(ERROR_CODE)].map((m) => m[1]);
        const detail =
          codes.length > 0 ? [...new Set(codes)].join(", ") : firstErrorLine(step.output);
        add(index, "check-errors", detail);
      }
      return;
    }
    if (HATCHMARK.test(command) && step.exitCode !== null && step.exitCode !== 0) {
      add(index, "command-failed", `${command} → ${firstErrorLine(step.output)}`);
    }
  });
  return { checkRuns, firstCheckClean, lost, contamination };
}

type Block = {
  type?: string;
  id?: string;
  name?: string;
  text?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  is_error?: boolean;
  content?: unknown;
};

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((c: Block) => (typeof c.text === "string" ? c.text : "")).join("\n");
  }
  return "";
}

export function claudeCodeTranscript(jsonl: string): { steps: Step[]; usage: Usage } {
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
  const steps: Step[] = [];
  const pending = new Map<string, Extract<Step, { kind: "command" }>>();
  const messageTokens = new Map<string, number>();
  let resultTokens = 0;
  let resultCost: number | null = null;
  let resultMs: number | null = null;
  let sawResult = false;
  for (const event of events) {
    const blocks: Block[] = Array.isArray(event?.message?.content) ? event.message.content : [];
    if (event?.type === "assistant") {
      const id = String(event.message?.id ?? messageTokens.size);
      const tokens = Number(event.message?.usage?.output_tokens ?? 0);
      messageTokens.set(id, Math.max(messageTokens.get(id) ?? 0, tokens));
      for (const block of blocks) {
        const input = block.input ?? {};
        if (block.type === "text" && typeof block.text === "string") {
          steps.push({ kind: "message", text: block.text });
        } else if (block.type === "tool_use" && block.name === "Bash") {
          const step = {
            kind: "command" as const,
            command: String(input.command ?? ""),
            exitCode: null,
            output: "",
          };
          steps.push(step);
          pending.set(block.id ?? "", step);
        } else if (
          block.type === "tool_use" &&
          /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(block.name ?? "")
        ) {
          steps.push({ kind: "edit", path: String(input.file_path ?? input.notebook_path ?? "") });
        } else if (block.type === "tool_use" && /^(Read|Grep|Glob)$/.test(block.name ?? "")) {
          steps.push({
            kind: "read",
            path: String(input.file_path ?? input.path ?? input.pattern ?? ""),
          });
        } else if (block.type === "tool_use" && block.name === "WebFetch") {
          steps.push({ kind: "fetch", url: String(input.url ?? "") });
        }
      }
    } else if (event?.type === "user") {
      for (const block of blocks) {
        const step = pending.get(block.tool_use_id ?? "");
        if (block.type !== "tool_result" || step === undefined) continue;
        step.output = resultText(block.content);
        step.exitCode = block.is_error === true ? 1 : 0;
      }
    } else if (event?.type === "result") {
      sawResult = true;
      resultTokens += Number(event.usage?.output_tokens ?? 0);
      if (typeof event.total_cost_usd === "number")
        resultCost = (resultCost ?? 0) + event.total_cost_usd;
      if (typeof event.duration_ms === "number") resultMs = (resultMs ?? 0) + event.duration_ms;
    }
  }
  const summed = [...messageTokens.values()].reduce((a, b) => a + b, 0);
  return {
    steps,
    usage: {
      outputTokens: sawResult && resultTokens > 0 ? resultTokens : summed,
      costUsd: resultCost,
      wallSeconds: resultMs === null ? null : resultMs / 1000,
    },
  };
}
