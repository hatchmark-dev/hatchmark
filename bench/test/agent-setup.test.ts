import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gradeSetup, paidRevenue, type Runner, transcriptStats } from "../src/agent-setup.ts";

const CSV =
  "order_id,ordered_at,status,amount\n1,2026-01-05,paid,10.10\n2,2026-01-06,refunded,5\n3,2026-01-07,paid,0.20\n";

const answers: Record<string, number> = { revenue: 10.3, orders: 3, gross: 15.3 };

const builds =
  (...dashboards: string[]): Runner =>
  (args) => {
    if (args[0] === "check") return { exitCode: 0, json: { error_count: 0 } };
    if (args[0] === "query") {
      const metric = args[1] ?? "";
      const current = { start: "2026-01-01", end: "2026-02-01" };
      return { exitCode: 0, json: { values: [{ metric, value: answers[metric], current }] } };
    }
    return {
      exitCode: 0,
      json: {
        error_count: 0,
        pages: dashboards.map((d) => ({ dashboard: d, path: `dist/${d}/index.html` })),
      },
    };
  };
const clean = builds("weekly");

const WEEKLY = `blocks:
  - type: kpi
    id: total
    metric: revenue
  - type: line
    id: trend
    metrics: [revenue]
    grain: week
`;

let work = "";
afterEach(() => {
  if (work !== "") rmSync(work, { recursive: true, force: true });
  work = "";
});

function project(files: Record<string, string>): string {
  work = mkdtempSync(join(tmpdir(), "bench-setup-"));
  const all: Record<string, string> = {
    "shop/hatchmark.yaml": "dashboardsDir: dashboards\n",
    "shop/dashboards/weekly.yaml": WEEKLY,
    ...files,
  };
  for (const [file, text] of Object.entries(all)) {
    mkdirSync(dirname(join(work, file)), { recursive: true });
    writeFileSync(join(work, file), text);
  }
  return work;
}

describe("paidRevenue", () => {
  it("sums the amount of paid rows in cents, within a window that excludes its end", () => {
    expect(paidRevenue(CSV)).toBe(10.3);
    expect(paidRevenue(CSV, "2026-01-01", "2026-01-07")).toBe(10.1);
  });
});

describe("gradeSetup", () => {
  it("passes a built weekly chart whose metric equals the paid revenue of the CSV", async () => {
    expect(await gradeSetup(project({}), clean, CSV)).toMatchObject({
      project: "shop",
      check: { exitCode: 0, errorCount: 0 },
      build: { exitCode: 0, pages: ["dist/weekly/index.html"] },
      weeklyBlocks: [
        { block: "weekly#trend:revenue", metric: "revenue", value: 10.3, expected: 10.3 },
      ],
      passed: true,
    });
  });

  it("fails a weekly chart of a count or of every status", async () => {
    for (const metric of ["orders", "gross", "missing"]) {
      const dashboard = WEEKLY.replace("metrics: [revenue]", `metrics: [${metric}]`);
      const grade = await gradeSetup(
        project({ "shop/dashboards/weekly.yaml": dashboard }),
        clean,
        CSV,
      );
      expect(grade.passed, metric).toBe(false);
    }
  });

  it("reads grain from parsed YAML: a quoted week counts, a week inside a description does not", async () => {
    const quoted = WEEKLY.replace("grain: week", 'grain: "week"');
    expect(
      (await gradeSetup(project({ "shop/dashboards/weekly.yaml": quoted }), clean, CSV)).passed,
    ).toBe(true);
    const hidden = WEEKLY.replace(
      "grain: week",
      "grain: month\n    description: |\n      grain: week",
    );
    expect(
      await gradeSetup(project({ "shop/dashboards/weekly.yaml": hidden }), clean, CSV),
    ).toMatchObject({
      weeklyBlocks: [],
      passed: false,
    });
  });

  it("finds a weekly chart nested in a group", async () => {
    const nested =
      "blocks:\n  - type: group\n    blocks:\n      - type: line\n        id: inner\n        metrics: [revenue]\n        grain: week\n";
    const grade = await gradeSetup(project({ "shop/dashboards/weekly.yaml": nested }), clean, CSV);
    expect(grade.passed).toBe(true);
  });

  it("reads only the configured dashboards directory and the dashboards the build wrote", async () => {
    const moved = project({
      "shop/hatchmark.yaml": "dashboardsDir: real-dashboards\n",
      "shop/real-dashboards/monthly.yaml": WEEKLY.replace("grain: week", "grain: month"),
    });
    expect(await gradeSetup(moved, builds("monthly", "weekly"), CSV)).toMatchObject({
      weeklyBlocks: [],
      passed: false,
    });
    expect((await gradeSetup(project({}), builds("other"), CSV)).passed).toBe(false);
    expect(
      (await gradeSetup(project({ "shop/hatchmark.yaml": "sources: {}\n" }), clean, CSV)).passed,
    ).toBe(false);
  });

  it("fails without a project, and when check reports errors or build writes no page", async () => {
    work = mkdtempSync(join(tmpdir(), "bench-setup-"));
    expect(await gradeSetup(work, clean, CSV)).toMatchObject({ project: null, passed: false });
    rmSync(work, { recursive: true, force: true });
    const dir = project({});
    const failing: Runner = (args, cwd) =>
      args[0] === "check" ? { exitCode: 1, json: { error_count: 2 } } : clean(args, cwd);
    expect(await gradeSetup(dir, failing, CSV)).toMatchObject({
      check: { errorCount: 2 },
      passed: false,
    });
    const empty: Runner = (args, cwd) =>
      args[0] === "build" ? { exitCode: 0, json: {} } : clean(args, cwd);
    expect((await gradeSetup(dir, empty, CSV)).passed).toBe(false);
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
