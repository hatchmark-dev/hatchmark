import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gradeSetup, type Runner, sha256, transcriptStats } from "../src/agent-setup.ts";

const CSV = "order_id,ordered_at,status,amount\n1,2026-01-05,paid,10\n";
const OTHER = "order_id,ordered_at,status,amount\n9,2026-01-05,paid,99\n";

const clean: Runner = (args) =>
  args[0] === "check"
    ? { exitCode: 0, json: { error_count: 0 } }
    : { exitCode: 0, json: { error_count: 0, pages: [{ path: "dist/weekly/index.html" }] } };

const WEEKLY = `blocks:
  - type: kpi
    id: total
    metric: revenue
  - type: line
    id: trend
    metrics: [aov]
    grain: week
`;

let work: string;
afterEach(() => rmSync(work, { recursive: true, force: true }));

function project(files: Record<string, string>): string {
  work = mkdtempSync(join(tmpdir(), "bench-setup-"));
  const all: Record<string, string> = {
    "shop/hatchmark.yaml": "sources:\n  orders: { type: csv, path: data/orders.csv }\n",
    "shop/data/orders.csv": CSV,
    "shop/metrics/revenue.yaml": "type: aggregate\ntable: orders\naggregate: sum\ncolumn: amount\n",
    "shop/metrics/orders.yaml": "type: aggregate\ntable: orders\naggregate: count\n",
    "shop/metrics/aov.yaml": "type: ratio\nnumerator: revenue\ndenominator: orders\n",
    "shop/dashboards/weekly.yaml": WEEKLY,
    ...files,
  };
  for (const [file, text] of Object.entries(all)) {
    mkdirSync(dirname(join(work, file)), { recursive: true });
    writeFileSync(join(work, file), text);
  }
  return work;
}

describe("gradeSetup", () => {
  it("passes a weekly chart whose metrics, through a ratio, read the prepared file", () => {
    const grade = gradeSetup(project({}), clean, sha256(CSV));
    expect(grade).toMatchObject({
      project: "shop",
      check: { exitCode: 0, errorCount: 0 },
      build: { exitCode: 0, pages: ["dist/weekly/index.html"] },
      sources: ["orders"],
      weeklyBlocks: ["weekly#trend"],
      passed: true,
    });
  });

  it("reads grain from parsed YAML: a quoted week counts, a week inside a description does not", () => {
    const quoted = WEEKLY.replace("grain: week", 'grain: "week"');
    expect(
      gradeSetup(project({ "shop/dashboards/weekly.yaml": quoted }), clean, sha256(CSV)).passed,
    ).toBe(true);
    const hidden = WEEKLY.replace(
      "grain: week",
      "grain: month\n    description: |\n      grain: week",
    );
    const grade = gradeSetup(
      project({ "shop/dashboards/weekly.yaml": hidden }),
      clean,
      sha256(CSV),
    );
    expect(grade).toMatchObject({ weeklyBlocks: [], passed: false });
  });

  it("finds a weekly chart nested in a group", () => {
    const nested =
      "blocks:\n  - type: group\n    blocks:\n      - type: line\n        id: inner\n        metrics: [revenue]\n        grain: week\n";
    const grade = gradeSetup(
      project({ "shop/dashboards/weekly.yaml": nested }),
      clean,
      sha256(CSV),
    );
    expect(grade.weeklyBlocks).toEqual(["weekly#inner"]);
  });

  it("fails a weekly chart over data other than the prepared file", () => {
    const sample = project({ "shop/data/orders.csv": OTHER });
    expect(gradeSetup(sample, clean, sha256(CSV))).toMatchObject({ sources: [], passed: false });
    const mixed = project({
      "shop/hatchmark.yaml":
        "sources:\n  orders: { type: csv, path: data/orders.csv }\n  sample: { type: csv, path: data/sample.csv }\n",
      "shop/data/sample.csv": OTHER,
      "shop/metrics/orders.yaml": "type: aggregate\ntable: sample\naggregate: count\n",
    });
    expect(gradeSetup(mixed, clean, sha256(CSV))).toMatchObject({
      weeklyBlocks: [],
      passed: false,
    });
  });

  it("fails without a project, and when check reports errors or build writes no page", () => {
    work = mkdtempSync(join(tmpdir(), "bench-setup-"));
    expect(gradeSetup(work, clean, sha256(CSV))).toMatchObject({ project: null, passed: false });
    rmSync(work, { recursive: true, force: true });
    const dir = project({});
    const failing: Runner = (args) =>
      args[0] === "check" ? { exitCode: 1, json: { error_count: 2 } } : clean(args, dir);
    expect(gradeSetup(dir, failing, sha256(CSV))).toMatchObject({
      check: { errorCount: 2 },
      passed: false,
    });
    const empty: Runner = (args) =>
      args[0] === "check" ? clean(args, dir) : { exitCode: 0, json: {} };
    expect(gradeSetup(dir, empty, sha256(CSV)).passed).toBe(false);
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
  const DONE = [
    "Hatchmark setup complete",
    "------------------------",
    "✓ CLI 0.0.0",
    "✓ Project /work/shop",
    "✓ Source orders connected",
    "✓ hatchmark check: 0 errors",
    "✓ Built dist/weekly/index.html",
  ].join("\n");

  it("counts check runs, whether the first was clean and whether the whole done block was reported", () => {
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
        result: DONE,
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

  it("does not count an incomplete done block", () => {
    const partial = "Hatchmark setup complete\n✓ hatchmark check: 0 errors";
    const stats = transcriptStats(line({ type: "result", num_turns: 3, result: partial }));
    expect(stats.reportedDone).toBe(false);
  });

  it("falls back to assistant messages when the transcript has no result event", () => {
    const stats = transcriptStats(check("a", 0).join("\n"));
    expect(stats).toMatchObject({
      turns: 1,
      checkRuns: 1,
      firstCheckClean: true,
      reportedDone: false,
      costUsd: null,
    });
  });
});
