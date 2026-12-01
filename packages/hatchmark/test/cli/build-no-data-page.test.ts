import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
  };
}

const leftOutKpi = ["```hatchmark", "type: kpi", "metric: revenue_30d", "```"];
const noData = [
  "HM4011",
  "error",
  "reports/monthly.md",
  "latest_data needs a source to resolve from, but no block on this page reads data",
];

describe("a page that reads no data", () => {
  it("names the page when every block on it is left out", async () => {
    const { code, found } = await build([], ["Revenue over the last 30 days.", "", ...leftOutKpi]);
    expect(code).toBe(1);
    expect(found).toEqual([
      noData,
      ["HM4023", "warning", "reports/monthly.md", expect.any(String)],
    ]);
  });

  it("names the page when it has no blocks", async () => {
    const { code, found } = await build([], ["Methodology notes only."]);
    expect(code).toBe(1);
    expect(found).toEqual([noData]);
  });

  it("builds with a fixed as-of date", async () => {
    const { code, found } = await build(
      ["period: { asOf: 2026-01-31, range: last_12_months, compare: previous_period }"],
      ["Revenue over the last 30 days.", "", ...leftOutKpi],
    );
    expect(code).toBe(0);
    expect(found).toEqual([["HM4023", "warning", "reports/monthly.md", expect.any(String)]]);
  });
});
