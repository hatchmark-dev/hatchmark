import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { planDashboard } from "../../src/compiler/index.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { DEFAULT_ANCHORS, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";
import { loadAt, metric, removeProjects, writeProject } from "./fixture.js";

const MARK = /314,?159/;
const LEDGER = "ordered_at,v\n2026-01-15,314159\n";

const outside: string[] = [];
afterAll(async () => {
  for (const dir of outside.splice(0)) await rm(dir, { recursive: true, force: true });
  await removeProjects();
});

async function linksWork(): Promise<boolean> {
  const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-links-probe-"));
  try {
    await writeFile(path.join(dir, "file"), "");
    await symlink("file", path.join(dir, "link"));
    return true;
  } catch {
    return false;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function readLedger(
  ledger: string,
  target: (root: string) => Promise<string>,
  read?: { table: string; sql: string },
) {
  const fixture = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Links",
      sources: {
        orders: { type: "csv", path: "data/orders.csv" },
        ledger: { type: "csv", path: ledger },
      },
    },
    "data/orders.csv": "ordered_at,amount\n2026-01-15,1\n",
    "dashboards/probe.yaml": {
      title: "Probe",
      period: { asOf: "2026-02-28", range: "all_time", compare: "none" },
      blocks: [{ type: "kpi", metric: "ledger" }],
    },
  });
  const file = path.join(fixture.root, "data", "ledger.csv");
  await symlink(await target(fixture.root), file);
  await mkdir(path.join(fixture.root, "metrics"));
  await writeFile(
    path.join(fixture.root, "metrics", "ledger.yaml"),
    toYaml(
      metric({
        type: "sql",
        table: read?.table ?? "orders",
        sql:
          read?.sql ??
          `count(*) * 0 + (SELECT max(v) FROM read_csv('${file.replaceAll("'", "''")}'))`,
        additive: false,
      }),
    ),
  );
  const { project } = await loadAt(fixture.root);
  const config = project.config.spec;
  const query = planDashboard(project, "probe").plan?.queries[0];
  if (config === undefined || query === undefined) throw new Error("no plan");
  const executor = await createDuckDbExecutor({ root: fixture.root, config });
  try {
    return await executor.execute(query, {
      asOf: "2026-02-28",
      timezone: "UTC",
      anchors: DEFAULT_ANCHORS,
      bindings: {},
    });
  } finally {
    await executor.close();
  }
}

const away = async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-outside-"));
  outside.push(dir);
  await writeFile(path.join(dir, "ledger.csv"), LEDGER);
  return path.join(dir, "ledger.csv");
};

describe.skipIf(!(await linksWork()))("the executor's read allow-list", () => {
  it.each([
    ["a source that leads outside through a link", "data/ledger.csv", "HM2074"],
    ["a glob source whose match leads outside", "data/ledger*.csv", "HM2016"],
  ])("grants no file of %s to a sql read of another source", async (_, ledger, code) => {
    const refused = await readLedger(ledger, away).then(
      (result) => JSON.stringify(result),
      (error: Error & { code?: string }) => error,
    );
    expect(refused).toMatchObject({ code });
    expect(String(refused)).not.toMatch(MARK);
  });

  it("reads a source whose link stays inside the project", async () => {
    const result = await readLedger(
      "data/ledger.csv",
      async (root) => {
        await mkdir(path.join(root, "vault"));
        await writeFile(path.join(root, "vault", "ledger.csv"), LEDGER);
        return path.join(root, "vault", "ledger.csv");
      },
      { table: "ledger", sql: "max(v)" },
    );
    expect(result.rows).toEqual([[314159]]);
  });
});
