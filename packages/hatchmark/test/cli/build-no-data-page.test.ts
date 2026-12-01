import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "../../src/cli/main.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function cli(argv: string[], cwd: string) {
  let stdout = "";
  const code = await run(argv, {
    stdout: (t) => {
      stdout += t;
    },
    stderr: () => {},
    cwd,
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, json: () => JSON.parse(stdout) };
}

interface Found {
  code: string;
  severity: string;
  file?: string;
  message: string;
  help?: string;
}

async function build(frontMatter: string[], body: string[]) {
  const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-empty-page-"));
  dirs.push(dir);
  expect((await cli(["init", "shop"], dir)).code).toBe(0);
  const root = path.join(dir, "shop");
  await writeFile(
    path.join(root, "metrics/revenue_30d.yaml"),
    [
      "label: Revenue, last 30 days",
      "description: Order amounts over the 30 days before each date.",
      "type: aggregate",
      "table: orders",
      "aggregate: sum",
      "column: amount",
      "time: ordered_at",
      "trailing: { days: 30 }",
      "format: { type: currency, currency: USD }",
      "better: up",
      "",
    ].join("\n"),
  );
  const revenue = await readFile(path.join(root, "metrics/revenue.yaml"), "utf8");
  expect(revenue).toMatch(/^time: ordered_at$/m);
  await writeFile(
    path.join(root, "metrics/revenue_untimed.yaml"),
    revenue.replace(/^time: ordered_at\n/m, ""),
  );
  await mkdir(path.join(root, "reports"), { recursive: true });
  await writeFile(
    path.join(root, "reports/monthly.md"),
    ["---", "title: Monthly", ...frontMatter, "---", "", ...body, ""].join("\n"),
  );
  const built = await cli(["build", "--json", "--out", path.join(root, "out")], root);
  const diagnostics: Found[] = built.json().diagnostics;
  return {
    code: built.code,
    found: diagnostics
      .filter((d) => d.file === "reports/monthly.md" || d.file === undefined)
      .map((d) => [d.code, d.severity, d.file, d.message]),
    help: diagnostics.find((d) => d.code === "HM4011")?.help ?? "",
  };
}

const leftOutKpi = ["```hatchmark", "type: kpi", "metric: revenue_30d", "```"];
const noData = [
  "HM4011",
  "error",
  "reports/monthly.md",
  "latest_data needs a source to resolve from, but no block on this page reads data",
];
const leftOutWarning = ["HM4023", "warning", "reports/monthly.md", expect.any(String)];
const suggestedPeriod = (help: string) => /period: \{[^}]+\}/.exec(help)?.[0] ?? "";

describe("a page that reads no data", { timeout: 30_000 }, () => {
  it("names the page when every block on it is left out, and its suggested period builds", async () => {
    const body = ["Revenue over the last 30 days.", "", ...leftOutKpi];
    const failed = await build([], body);
    expect(failed.code).toBe(1);
    expect(failed.found).toEqual([noData, leftOutWarning]);
    const period = suggestedPeriod(failed.help);
    expect(period).toBe(
      "period: { asOf: 2026-01-31, range: last_12_months, compare: previous_period }",
    );
    const fixed = await build([period], body);
    expect(fixed.code).toBe(0);
    expect(fixed.found).toEqual([leftOutWarning]);
  });

  it("names the page when it has no blocks, and its suggested period builds", async () => {
    const body = ["Methodology notes only."];
    const failed = await build([], body);
    expect(failed.code).toBe(1);
    expect(failed.found).toEqual([noData]);
    const fixed = await build([suggestedPeriod(failed.help)], body);
    expect(fixed.code).toBe(0);
    expect(fixed.found).toEqual([]);
  });

  it("builds once a block's metric has a time column on a source with dates, and not before", async () => {
    const kpi = (metric: string) => [
      "```hatchmark",
      "type: kpi",
      `metric: ${metric}`,
      "compare: none",
      "```",
    ];
    const untimed = await build([], ["Notes.", "", ...kpi("revenue_untimed")]);
    expect(untimed.code).toBe(1);
    expect(untimed.found.map((d) => d.slice(0, 2))).toEqual([["HM4011", "error"]]);
    const timed = await build([], ["Notes.", "", ...kpi("revenue")]);
    expect(timed.code).toBe(0);
    expect(timed.found).toEqual([]);
  });

  it("asks only for a date when the page already sets a period", async () => {
    const body = ["Methodology notes only."];
    const failed = await build(
      ["period: { asOf: latest_data, range: last_12_months, compare: previous_period }"],
      body,
    );
    expect(failed.found).toEqual([noData]);
    expect(failed.help).toMatch(/^set period\.asOf to a date/);
    const fixed = await build(
      ["period: { asOf: 2026-01-31, range: last_12_months, compare: previous_period }"],
      body,
    );
    expect(fixed.code).toBe(0);
  });
});
