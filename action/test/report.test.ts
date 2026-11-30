import { describe, expect, it } from "vitest";
import {
  annotations,
  type BuildReport,
  commentBody,
  type Diagnostic,
  diffCharts,
  marker,
  type Report,
} from "../report.ts";

const diagnostic = (over: Partial<Diagnostic>): Diagnostic => ({
  code: "HM1001",
  severity: "error",
  message: "unknown metric revenu",
  file: "dashboards/sales.yaml",
  range: { start: { line: 4, column: 13 }, end: { line: 4, column: 19 } },
  ...over,
});

const report = (diagnostics: Diagnostic[]): Report => ({
  ok: !diagnostics.some((d) => d.severity === "error"),
  error_count: diagnostics.filter((d) => d.severity === "error").length,
  warning_count: diagnostics.filter((d) => d.severity === "warning").length,
  diagnostics,
});

const built = (pages: Record<string, [string, string, string][]>): BuildReport => ({
  ...report([]),
  pages: Object.entries(pages).map(([dashboard, blocks]) => ({
    dashboard,
    blocks: blocks.map(([id, type, digest]) => ({ id, type, digest })),
  })),
});

describe("annotations", () => {
  it("points each error and warning at its file under the project directory", () => {
    expect(
      annotations(
        [
          diagnostic({ help: "did you mean revenue?" }),
          {
            code: "HM2024",
            severity: "warning",
            message: "unknown metric revenu",
          },
        ],
        "analytics",
        new Set(),
      ),
    ).toEqual([
      "::error file=analytics/dashboards/sales.yaml,line=4,col=13,title=Hatchmark HM1001::unknown metric revenu%0Adid you mean revenue?",
      "::warning title=Hatchmark HM2024::unknown metric revenu",
    ]);
  });

  it("leaves notes out and puts changed files first", () => {
    const lines = annotations(
      [
        diagnostic({ file: "metrics/a.yaml" }),
        diagnostic({ file: "metrics/b.yaml" }),
        diagnostic({ severity: "note", file: "metrics/b.yaml" }),
      ],
      "",
      new Set(["metrics/b.yaml"]),
    );
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("file=metrics/b.yaml");
    expect(lines[1]).toContain("file=metrics/a.yaml");
  });

  it("escapes the characters workflow commands reserve", () => {
    const [line] = annotations(
      [diagnostic({ message: "100% of a, b: c\r\nnext", file: "dashboards/a,b:c.yaml" })],
      "",
      new Set(),
    );
    expect(line).toBe(
      "::error file=dashboards/a%2Cb%3Ac.yaml,line=4,col=13,title=Hatchmark HM1001::100%25 of a, b: c%0D%0Anext",
    );
  });

  it("marks a range over several lines with its end line", () => {
    const [line] = annotations(
      [diagnostic({ range: { start: { line: 2, column: 1 }, end: { line: 5, column: 3 } } })],
      "",
      new Set(),
    );
    expect(line).toContain("line=2,col=1,endLine=5,");
  });
});

describe("diffCharts", () => {
  it("lists changed and new charts in page order, removed ones apart, and skips text", () => {
    const base = built({
      sales: [
        ["revenue", "kpi", "a"],
        ["trend", "line", "b"],
        ["old", "bar", "c"],
        ["note", "text", "d"],
      ],
    });
    const head = built({
      sales: [
        ["revenue", "kpi", "a"],
        ["trend", "line", "B"],
        ["note", "text", "D"],
        ["fresh", "bar", "e"],
      ],
      marketing: [["revenue", "kpi", "a"]],
    });
    expect(diffCharts(base, head)).toEqual({
      charts: [
        { dashboard: "sales", block: "trend", status: "changed" },
        { dashboard: "sales", block: "fresh", status: "added" },
        { dashboard: "marketing", block: "revenue", status: "added" },
      ],
      removed: [{ dashboard: "sales", block: "old" }],
    });
  });

  it("treats every chart as new without a base build", () => {
    expect(diffCharts(undefined, built({ sales: [["trend", "line", "b"]] })).charts).toEqual([
      { dashboard: "sales", block: "trend", status: "added" },
    ]);
  });
});

describe("commentBody", () => {
  const passed = report([]);
  const trend = { dashboard: "sales", block: "trend", status: "changed" } as const;

  it("starts with the marker for its project so the next run updates it", () => {
    const body = commentBody({
      dir: "analytics",
      check: passed,
      build: built({}),
      diff: undefined,
      rendered: [],
    });
    expect(body.startsWith(`${marker("analytics")}\n`)).toBe(true);
    expect(marker("")).toBe("<!-- hatchmark-action:. -->");
  });

  it("shows check errors, escaped, and skips the build", () => {
    const body = commentBody({
      dir: "",
      check: report([diagnostic({ message: "unknown metric <img src=x>" })]),
      build: undefined,
      diff: undefined,
      rendered: [],
    });
    expect(body).toContain("**Check:** failed, 1 error");
    expect(body).toContain("**Build:** skipped, check failed");
    expect(body).toContain(
      "- <code>dashboards/sales.yaml:4</code> <b>HM1001</b> unknown metric &lt;img src=x&gt;",
    );
  });

  it("puts each changed chart before and after, and lists what it doesn't draw", () => {
    const body = commentBody({
      dir: "",
      check: passed,
      build: built({ sales: [] }),
      diff: {
        charts: [trend, { ...trend, block: "fresh", status: "added" }, { ...trend, block: "late" }],
        removed: [{ dashboard: "sales", block: "old" }],
      },
      rendered: [
        {
          chart: trend,
          before: "https://example.test/before.png",
          after: "https://example.test/after.png",
        },
        {
          chart: { ...trend, block: "fresh", status: "added" },
          after: "https://example.test/fresh.png",
        },
      ],
      baseSha: "1111111aaaa",
      headSha: "2222222bbbb",
    });
    expect(body).toContain("**3 charts changed**, 1 removed");
    expect(body).toContain(
      '| <img src="https://example.test/before.png" alt="Before" width="420"> | <img src="https://example.test/after.png" alt="After" width="420"> |',
    );
    expect(body).toContain("#### <code>sales</code> · <code>fresh</code> (new)");
    expect(body).toContain('| _new chart_ | <img src="https://example.test/fresh.png"');
    expect(body).toContain("Not drawn here, 1 more chart: <code>sales</code> · <code>late</code>.");
    expect(body).toContain("Removed: <code>sales</code> · <code>old</code>.");
    expect(body).toContain("the base, 1111111. After: this pull request at 2222222, merged");
  });

  it("names the charts without images when they couldn't be stored", () => {
    const body = commentBody({
      dir: "",
      check: passed,
      build: built({ sales: [] }),
      diff: { charts: [trend], removed: [] },
      rendered: [{ chart: trend, before: "a.png", after: "b.png" }],
      imagesMissing: "Give the workflow contents: write.",
    });
    expect(body).toContain("contents: write");
    expect(body).toContain("#### <code>sales</code> · <code>trend</code>");
    expect(body).not.toContain("<img");
  });

  it("lists charts it didn't render, at most 30 names", () => {
    const charts = Array.from({ length: 35 }, (_, i) => ({ ...trend, block: `b${i}` }));
    const body = commentBody({
      dir: "",
      check: passed,
      build: built({ sales: [] }),
      diff: { charts, removed: [] },
      rendered: [],
    });
    expect(body).toContain("35 charts: <code>sales</code> · <code>b0</code>");
    expect(body).toContain("<code>b29</code> and 5 more.");
    expect(body).not.toContain("<code>b30</code>");
  });

  it("says the base couldn't be built instead of calling every chart new", () => {
    const body = commentBody({
      dir: "",
      check: passed,
      build: built({ sales: [] }),
      diff: { charts: [{ ...trend, status: "added" }], removed: [] },
      rendered: [{ chart: { ...trend, status: "added" }, after: "https://example.test/a.png" }],
      baseUnavailable: "1 error in its build",
    });
    expect(body).toContain("The base branch couldn't be built (1 error in its build)");
    expect(body).toContain("**1 chart**");
    expect(body).not.toContain("(new)");
    expect(body).toContain("| _no base build_ |");
  });

  it("says so when no chart changed", () => {
    const body = commentBody({
      dir: "",
      check: passed,
      build: built({ sales: [] }),
      diff: { charts: [], removed: [] },
      rendered: [],
    });
    expect(body).toContain("No chart changed.");
  });
});
