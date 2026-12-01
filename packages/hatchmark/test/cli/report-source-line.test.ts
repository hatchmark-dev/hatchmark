import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "../../src/cli/main.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const io = {
  stdout: () => {},
  stderr: () => {},
  cwd: "/",
  env: {},
  stdoutIsTTY: false,
  isAgent: async () => false,
};

describe("the source line", { timeout: 30_000 }, () => {
  it("stays on dashboards and leaves report pages", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-report-source-"));
    dirs.push(dir);
    expect(await run(["init", "shop", "--cwd", dir], io)).toBe(0);
    const root = path.join(dir, "shop");
    await mkdir(path.join(root, "reports"), { recursive: true });
    await writeFile(
      path.join(root, "reports/monthly.md"),
      [
        "---",
        "title: Monthly",
        "---",
        "",
        "Revenue so far.",
        "",
        "```hatchmark",
        "type: kpi",
        "metric: revenue",
        "```",
        "",
      ].join("\n"),
    );
    expect(await run(["build", "--cwd", root, "--out", path.join(root, "out")], io)).toBe(0);
    const dashboard = await readFile(path.join(root, "out/sales/index.html"), "utf8");
    const report = await readFile(path.join(root, "out/monthly/index.html"), "utf8");
    expect(dashboard).toContain(
      '<footer class="hm-footer"><span>Source: orders.csv</span></footer>',
    );
    expect(report).toContain('class="hm-page hm-report"');
    expect(report).not.toContain("Source:");
    expect(report).not.toContain("<footer");
  });
});
