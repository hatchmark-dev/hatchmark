import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { type Results, type RunRecord, report } from "../src/agent/results.ts";
import { analyseSteps, claudeCodeTranscript, type Step } from "../src/agent/steps.ts";
import { TASKS } from "../src/agent/tasks.ts";
import { type Runner, setupCsv } from "../src/agent-setup.ts";
import { SOLUTIONS } from "./agent-solutions.ts";

const cliMain = new URL("../../packages/hatchmark/src/cli/main.ts", import.meta.url).href;
const { run } = (await import(cliMain)) as {
  run(
    argv: string[],
    io: {
      stdout(text: string): void;
      stderr(text: string): void;
      cwd: string;
      env: Record<string, string>;
      stdoutIsTTY: boolean;
      isAgent(): Promise<boolean>;
    },
  ): Promise<number>;
};

const inProcess: Runner = async (args, cwd) => {
  let stdout = "";
  const exitCode = await run([...args, "--json"], {
    stdout: (text) => {
      stdout += text;
    },
    stderr: () => {},
    cwd,
    env: { HATCHMARK_TELEMETRY_DISABLED: "1", NO_COLOR: "1" },
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
  } catch {
    json = {};
  }
  return { exitCode, json };
};

const csv = setupCsv(3_000);
const work = mkdtempSync(join(tmpdir(), "bench-agent-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

describe.each(TASKS.map((task) => [task.id, task] as const))("task %s", (id, task) => {
  async function prepared(name: string): Promise<string> {
    const dir = join(work, `${id}-${name}`);
    if (id === "setup") mkdirSync(dir);
    await task.prepare(dir, inProcess, csv);
    return dir;
  }

  it("fails the untouched starting files", async () => {
    const grade = await task.grade(await prepared("untouched"), inProcess, csv);
    expect(grade.passed).toBe(false);
    expect(grade.failures.length).toBeGreaterThan(0);
  }, 60_000);

  it("passes a reference solution, checked against the CSV", async () => {
    const dir = await prepared("solved");
    const solve = SOLUTIONS[id];
    if (solve === undefined) throw new Error(`no reference solution for ${id}`);
    await solve(dir, inProcess);
    expect(await task.grade(dir, inProcess, csv)).toEqual({ passed: true, failures: [] });
  }, 60_000);
});

describe("grading against the CSV", () => {
  it("fails a KPI of refunded orders over paid orders, which is not the refund rate", async () => {
    const task = TASKS.find((t) => t.id === "refund-kpi");
    const solve = SOLUTIONS["refund-kpi"];
    if (task === undefined || solve === undefined) throw new Error("refund-kpi missing");
    const dir = join(work, "refund-over-paid");
    await task.prepare(dir, inProcess, csv);
    await solve(dir, inProcess);
    const { readFileSync, writeFileSync } = await import("node:fs");
    const file = join(dir, "metrics/all_orders.yaml");
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace(
        "aggregate: count\n",
        "aggregate: count\nfilters:\n  - column: status\n    op: eq\n    value: paid\n",
      ),
    );
    const grade = await task.grade(dir, inProcess, csv);
    expect(grade).toEqual({
      passed: false,
      failures: ["no KPI whose metric equals refunded orders / all orders"],
    });
  }, 60_000);
});

const command = (cmd: string, exitCode: number, output: string): Step => ({
  kind: "command",
  command: cmd,
  exitCode,
  output,
});

describe("analyseSteps", () => {
  it("counts check runs, the first check's result, failed commands, lookups and a closing question", () => {
    const steps: Step[] = [
      command("node /opt/cli/dist/cli/bin.js docs metrics", 0, "# Metrics"),
      command(
        "cd /runs/a && node /opt/cli/dist/cli/bin.js check --json",
        1,
        '{"error_count": 2, "diagnostics": [{"code": "HM2005", "severity": "error", "message": "no time"}, {"code": "HM3002", "severity": "error"}, {"code": "HM4040", "severity": "note"}]}',
      ),
      { kind: "edit", path: "/runs/a/metrics/refund_rate.yaml" },
      command(
        "node /opt/cli/dist/cli/bin.js build --json",
        3,
        '{"message": "data file not found"}',
      ),
      command("node /opt/cli/dist/cli/bin.js check --json", 0, '{"error_count": 0}'),
      { kind: "message", text: "Done. Want a PDF too?" },
    ];
    expect(
      analyseSteps(steps, [
        { from: "node /opt/cli/dist/cli/bin.js", to: "hatchmark" },
        { from: "/runs/a", to: "<project>" },
      ]),
    ).toEqual({
      checkRuns: 2,
      firstCheckClean: false,
      contamination: [],
      lost: [
        { step: 0, kind: "lookup", detail: "docs metrics" },
        { step: 1, kind: "check-errors", detail: "HM2005, HM3002" },
        { step: 3, kind: "command-failed", detail: "hatchmark build --json → data file not found" },
        { step: 5, kind: "question", detail: "Done. Want a PDF too?" },
      ],
    });
  });

  it("marks reads of the engine's source, tests and repository as contamination, not the installed CLI", () => {
    const steps: Step[] = [
      { kind: "read", path: "packages/hatchmark/src/spec/metric.ts" },
      command("grep -rn ratio /work/hatchmark/packages/hatchmark/docs/metrics.md", 0, ""),
      command("cat bench/src/agent/tasks.ts", 0, ""),
      { kind: "fetch", url: "https://github.com/hatchmark-dev/hatchmark/blob/main/README.md" },
      command(
        "node /work/hatchmark/packages/hatchmark/dist/cli/bin.js check",
        0,
        '"error_count": 0',
      ),
      { kind: "read", path: "/runs/a/node_modules/hatchmark/docs/metrics.md" },
      { kind: "read", path: "/runs/a/.claude/skills/hatchmark/SKILL.md" },
      { kind: "fetch", url: "https://hatchmark.dev/docs/agent-setup.md" },
    ];
    expect(analyseSteps(steps).contamination).toHaveLength(4);
  });
});

describe("claudeCodeTranscript", () => {
  it("turns stream-json into steps, output tokens and cost", () => {
    const line = (event: object) => JSON.stringify(event);
    const jsonl = [
      line({ type: "system", subtype: "init" }),
      line({
        type: "assistant",
        message: {
          id: "m1",
          usage: { output_tokens: 40 },
          content: [{ type: "text", text: "Looking." }],
        },
      }),
      line({
        type: "assistant",
        message: {
          id: "m1",
          usage: { output_tokens: 40 },
          content: [
            {
              type: "tool_use",
              id: "t1",
              name: "Bash",
              input: { command: "hatchmark check --json" },
            },
          ],
        },
      }),
      line({
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "t1",
              is_error: true,
              content: [{ type: "text", text: '"error_count": 1' }],
            },
          ],
        },
      }),
      line({
        type: "assistant",
        message: {
          id: "m2",
          usage: { output_tokens: 25 },
          content: [
            { type: "tool_use", id: "t2", name: "Edit", input: { file_path: "/p/metrics/a.yaml" } },
            {
              type: "tool_use",
              id: "t3",
              name: "WebFetch",
              input: { url: "https://hatchmark.dev/docs/x.md" },
            },
          ],
        },
      }),
      line({ type: "result", num_turns: 9, usage: { output_tokens: 70 }, total_cost_usd: 0.12 }),
    ].join("\n");
    expect(claudeCodeTranscript(jsonl)).toEqual({
      steps: [
        { kind: "message", text: "Looking." },
        {
          kind: "command",
          command: "hatchmark check --json",
          exitCode: 1,
          output: '"error_count": 1',
        },
        { kind: "edit", path: "/p/metrics/a.yaml" },
        { kind: "fetch", url: "https://hatchmark.dev/docs/x.md" },
      ],
      usage: { outputTokens: 70, costUsd: 0.12 },
    });
  });
});

describe("report", () => {
  const record = (overrides: Partial<RunRecord>): RunRecord => ({
    task: "refund-kpi",
    agent: "agent",
    model: "model-a",
    run: 1,
    passed: true,
    failures: [],
    contamination: [],
    outputTokens: 1000,
    costUsd: null,
    wallSeconds: 30,
    checkRuns: 2,
    firstCheckClean: true,
    lost: [],
    ...overrides,
  });

  it("leaves contaminated runs out of every number and counts where clean runs got lost", () => {
    const results: Results = {
      format: 1,
      release: "0.1",
      cli: "0.1.0",
      rows: 20_000,
      runs: [
        record({ run: 1, outputTokens: 1000 }),
        record({
          run: 2,
          passed: false,
          failures: ["no KPI whose metric equals refunded orders / all orders"],
          outputTokens: 3000,
          wallSeconds: 90,
          firstCheckClean: false,
          lost: [
            { step: 4, kind: "check-errors", detail: "HM2005, HM3002" },
            { step: 9, kind: "check-errors", detail: "HM2005" },
          ],
        }),
        record({
          run: 3,
          passed: false,
          contamination: ["packages/hatchmark/src/x.ts"],
        }),
      ],
    };
    const text = report(results);
    expect(text).toContain("| refund-kpi | 1 of 2 (50%) | 2 | 1 | 1.0 min | 2,000 |");
    expect(text).toContain("1 of 3 runs read Hatchmark's source and are left out.");
    expect(text).toContain("- check error HM2005 (1)");
    expect(text).toContain(
      "- not done: no KPI whose metric equals refunded orders / all orders (1)",
    );
  });
});
