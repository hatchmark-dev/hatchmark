import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gradeSetup, transcriptStats } from "../src/agent-setup.ts";

const HATCHMARK = [
  process.execPath,
  resolve(import.meta.dirname, "../../packages/hatchmark/dist/cli/bin.js"),
];

let work: string;
afterEach(() => rmSync(work, { recursive: true, force: true }));

function init(dir: string) {
  const result = spawnSync(
    HATCHMARK[0] ?? "node",
    [...HATCHMARK.slice(1), "init", "shop", "--json"],
    {
      cwd: dir,
      encoding: "utf8",
    },
  );
  expect(result.status, result.stdout).toBe(0);
  return join(dir, "shop");
}

describe("gradeSetup", { timeout: 60_000 }, () => {
  it("passes a project one level down that checks, builds and has a weekly chart", () => {
    work = mkdtempSync(join(tmpdir(), "bench-setup-"));
    init(work);
    const grade = gradeSetup(work, HATCHMARK);
    expect(grade).toMatchObject({
      project: "shop",
      check: { exitCode: 0, errorCount: 0 },
      build: { exitCode: 0, pages: ["dist/sales/index.html"] },
      weekly: true,
      passed: true,
    });
  });

  it("fails without a project and when check reports errors", () => {
    work = mkdtempSync(join(tmpdir(), "bench-setup-"));
    expect(gradeSetup(work, HATCHMARK)).toMatchObject({ project: null, passed: false });
    const project = init(work);
    writeFileSync(join(project, "metrics/revenue.yaml"), "source: missing\n");
    const grade = gradeSetup(work, HATCHMARK);
    expect(grade.check?.exitCode).toBe(1);
    expect(grade.passed).toBe(false);
  });
});

describe("transcriptStats", () => {
  const line = (event: unknown) => JSON.stringify(event);
  const check = (id: string, errors: number) => [
    line({
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id, name: "Bash", input: { command: "hatchmark check --json" } },
        ],
      },
    }),
    line({
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: id, content: `{"ok":true,"error_count":${errors}}` },
        ],
      },
    }),
  ];

  it("counts check runs, whether the first was clean and whether the done block was reported", () => {
    const transcript = [
      line({ type: "system", subtype: "init" }),
      ...check("a", 2),
      line({
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "x",
              name: "Bash",
              input: {
                command: "node ~/.hatchmark-cli/packages/hatchmark/dist/cli/bin.js build --json",
              },
            },
          ],
        },
      }),
      ...check("b", 0),
      "not json",
      line({
        type: "result",
        num_turns: 9,
        total_cost_usd: 0.42,
        duration_ms: 61000,
        result: "Hatchmark setup complete\n✓ CLI 0.0.0\n✓ hatchmark check: 0 errors",
      }),
    ].join("\n");
    expect(transcriptStats(transcript)).toEqual({
      turns: 9,
      checkRuns: 2,
      firstCheckClean: false,
      reportedDone: true,
      costUsd: 0.42,
      durationMs: 61000,
    });
  });

  it("falls back to assistant messages when the transcript has no result event", () => {
    const stats = transcriptStats([...check("a", 0)].join("\n"));
    expect(stats).toMatchObject({
      turns: 1,
      checkRuns: 1,
      firstCheckClean: true,
      reportedDone: false,
      costUsd: null,
    });
  });
});
