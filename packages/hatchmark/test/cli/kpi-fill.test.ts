import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { run } from "../../src/cli/main.js";
import { copyProject, EXAMPLE } from "../node/fixture.js";

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const DASHBOARD = `title: KPIs
period:
  asOf: latest_data
  range: last_12_months
  compare: previous_period
blocks:
  - type: kpi
    metric: revenue
    span: 1
  - type: kpi
    metric: orders
    span: 3
  - type: line
    metrics: [revenue]
    grain: month
    height: tall
    span: 8
`;

async function json(argv: string[]) {
  let stdout = "";
  await run(argv, {
    stdout: (t) => {
      stdout += t;
    },
    stderr: () => {},
    cwd: "/",
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return JSON.parse(stdout);
}

describe("HM5080 from the command line", { timeout: 60_000 }, () => {
  it("is the same warning in check and build", async () => {
    const dir = await copyProject(EXAMPLE, "hatchmark-kpi-fill-");
    const out = await mkdtemp(path.join(tmpdir(), "hatchmark-kpi-fill-out-"));
    dirs.push(dir, out);
    await writeFile(path.join(dir, "dashboards", "kpis.yaml"), DASHBOARD);
    const found = [];
    for (const argv of [
      ["check", "--cwd", dir, "--json"],
      ["build", "--cwd", dir, "--out", path.join(out, "site"), "--no-cache", "--json"],
    ]) {
      const report = await json(argv);
      found.push(report.diagnostics.filter((d: { code: string }) => d.code === "HM5080"));
    }
    expect(found[0]).toEqual([
      expect.objectContaining({
        file: "dashboards/kpis.yaml",
        pointer: "/blocks/0",
        severity: "warning",
      }),
    ]);
    expect(found[1]).toEqual(found[0]);
  });
});
