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
  file?: string;
  pointer?: string;
}

const leftOut = (diagnostics: Found[]) =>
  diagnostics
    .filter((d) => d.code === "HM4023" || d.code === "HM4002")
    .map((d) => [d.code, d.file, d.pointer]);

async function trailingProject(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-left-out-"));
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
  await writeFile(
    path.join(root, "metrics/orders_30d.yaml"),
    [
      "label: Orders, last 30 days",
      "description: Orders placed in the 30 days before each date.",
      "type: aggregate",
      "table: orders",
      "aggregate: count",
      "time: ordered_at",
      "trailing: { days: 30 }",
      "format: { type: number }",
      "better: up",
      "",
    ].join("\n"),
  );
  await writeFile(
    path.join(root, "metrics/aov_30d.yaml"),
    [
      "label: Average order, last 30 days",
      "description: Revenue per order over the 30 days before each date.",
      "type: ratio",
      "numerator: revenue_30d",
      "denominator: orders_30d",
      "format: { type: currency, currency: USD }",
      "better: up",
      "",
    ].join("\n"),
  );
  const file = path.join(root, "dashboards/sales.yaml");
  await writeFile(
    file,
    `${await readFile(file, "utf8")}  - type: kpi\n    id: trailing\n    metric: revenue_30d\n  - type: kpi\n    id: share\n    metric: aov_30d\n`,
  );
  await mkdir(path.join(root, "reports"), { recursive: true });
  await writeFile(
    path.join(root, "reports/monthly.md"),
    [
      "---",
      "title: Monthly",
      "---",
      "",
      "```hatchmark",
      "type: kpi",
      "metric: revenue",
      "```",
      "",
      "```hatchmark",
      "type: kpi",
      "metric: revenue_30d",
      "```",
      "",
    ].join("\n"),
  );
  return root;
}

describe("check reports the blocks build leaves out", () => {
  it("reports HM4023 for trailing metrics on dashboards and reports exactly as build does", async () => {
    const root = await trailingProject();
    const checked = await cli(["check", "--json"], root);
    const built = await cli(["build", "--json", "--out", path.join(root, "out")], root);
    expect(built.code).toBe(0);
    expect(checked.code).toBe(0);
    const found = leftOut(checked.json().diagnostics);
    expect(found).toEqual(expect.arrayContaining(leftOut(built.json().diagnostics)));
    expect(found).toHaveLength(leftOut(built.json().diagnostics).length);
    expect(found).toEqual(
      expect.arrayContaining([
        ["HM4023", "dashboards/sales.yaml", "/blocks/9"],
        ["HM4023", "dashboards/sales.yaml", "/blocks/10"],
        ["HM4023", "reports/monthly.md", expect.any(String)],
      ]),
    );
  });

  it("reports each left-out block once with --sql and fails --strict", async () => {
    const root = await trailingProject();
    const sql = await cli(["check", "--json", "--sql"], root);
    expect(leftOut(sql.json().diagnostics)).toHaveLength(3);
    expect((await cli(["check", "--json", "--strict"], root)).code).toBe(1);
  });

  it("reports nothing build would not, when a file outside the checked paths has an error", async () => {
    const root = await trailingProject();
    await writeFile(path.join(root, "metrics/unused.yaml"), "{\n");
    const built = await cli(["build", "--json", "--out", path.join(root, "out")], root);
    expect(leftOut(built.json().diagnostics)).toEqual([]);
    const checked = await cli(["check", "--json", "--strict", "dashboards/sales.yaml"], root);
    expect(leftOut(checked.json().diagnostics)).toEqual([]);
  });

  it("reports only the files it is asked about", async () => {
    const root = await trailingProject();
    const checked = await cli(["check", "--json", "reports"], root);
    expect(leftOut(checked.json().diagnostics)).toEqual([
      ["HM4023", "reports/monthly.md", expect.any(String)],
    ]);
  });
});
