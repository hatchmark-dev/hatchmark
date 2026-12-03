import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { run } from "../../src/cli/main.js";
import { planDashboard } from "../../src/compiler/index.js";
import { createDuckDbExecutor, nodeMcpHost } from "../../src/node/index.js";
import { DEFAULT_ANCHORS, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";
import { loadAt, metric, removeProjects, writeProject } from "./fixture.js";

const MARK = /314,?159/;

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

async function project(sql: (root: string) => string) {
  const away = await mkdtemp(path.join(tmpdir(), "hatchmark-outside-"));
  outside.push(away);
  await mkdir(path.join(away, "data"));
  await mkdir(path.join(away, "near"));
  await mkdir(path.join(away, "far", "deeper"), { recursive: true });
  await writeFile(path.join(away, "data", "orders.csv"), "ordered_at,amount\n2026-01-15,314159\n");
  const fixture = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Links",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "data/orders.csv": "ordered_at,amount\n2026-01-15,1\n",
    "dashboards/probe.yaml": {
      title: "Probe",
      period: { asOf: "2026-02-28", range: "all_time", compare: "none" },
      blocks: [{ type: "kpi", metric: "probe" }],
    },
  });
  const root = fixture.root;
  await symlink(path.join(away, "near"), path.join(root, "near"));
  await mkdir(path.join(root, "nested"));
  await symlink(path.join(away, "far", "deeper"), path.join(root, "nested", "far"));
  await mkdir(path.join(root, "metrics"));
  await writeFile(
    path.join(root, "metrics", "probe.yaml"),
    toYaml(
      metric({ type: "sql", table: "orders", time: "ordered_at", sql: sql(root), additive: false }),
    ),
  );
  return root;
}

async function direct(root: string) {
  const { project: loaded } = await loadAt(root);
  const config = loaded.config.spec;
  const query = planDashboard(loaded, "probe").plan?.queries[0];
  if (config === undefined || query === undefined) throw new Error("no plan");
  const executor = await createDuckDbExecutor({ root, config });
  try {
    const result = await executor.execute(query, {
      asOf: "2026-02-28",
      timezone: "UTC",
      anchors: DEFAULT_ANCHORS,
      bindings: {},
    });
    return { rows: JSON.stringify(result.rows) };
  } catch (error) {
    return { code: (error as { code?: string }).code, message: String(error) };
  } finally {
    await executor.close();
  }
}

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
  const json = JSON.parse(stdout) as { diagnostics?: { code: string }[] };
  return { code, codes: (json.diagnostics ?? []).map((d) => d.code), leaked: MARK.test(stdout) };
}

async function holds(dir: string): Promise<boolean> {
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true }).catch(
    () => [],
  )) {
    if (!entry.isFile()) continue;
    const text = await readFile(path.join(entry.parentPath, entry.name), "utf8").catch(() => "");
    if (MARK.test(text)) return true;
  }
  return false;
}

const scalar = (from: string) => `count(*) * 0 + (${from})`;
const csv = (file: string) => scalar(`SELECT max(amount) FROM read_csv('${file}')`);

const READS: [string, (root: string) => string][] = [
  ["a folder link then ..", (root) => csv(`${root}/near/../data/orders.csv`)],
  ["a nested folder link then ../..", (root) => csv(`${root}/nested/far/../../data/orders.csv`)],
  ["a relative path through a folder link", () => csv("near/../data/orders.csv")],
  ["a file:// URL through a folder link", (root) => csv(`file://${root}/near/../data/orders.csv`)],
  [
    "read_text through a folder link",
    (root) =>
      scalar(
        `SELECT max(CAST(regexp_extract(content, '[0-9]{6}') AS BIGINT)) FROM read_text('${root}/near/../data/orders.csv')`,
      ),
  ],
];

describe.skipIf(!(await linksWork()))(
  "a sql metric reading a path through a folder link",
  { timeout: 120_000 },
  () => {
    it.each(READS)("reads nothing outside the project through %s", async (_, sql) => {
      const root = await project(sql);
      const home = process.cwd();
      process.chdir(root);
      try {
        const out = await direct(root);
        expect(out).toMatchObject({ code: "HM2015" });
        expect(JSON.stringify(out)).not.toMatch(MARK);
      } finally {
        process.chdir(home);
      }
    });

    it("keeps refusing a glob pattern through a folder link", async () => {
      const root = await project((r) => csv(`${r}/near/../data/orders.cs?`));
      const out = await direct(root);
      expect(out).toMatchObject({ code: "HM2015" });
      expect(JSON.stringify(out)).not.toMatch(MARK);
    });

    it("leaks nothing through query, a build without the cache or MCP answer", async () => {
      const root = await project((r) => csv(`${r}/near/../data/orders.csv`));
      const query = await cli(["query", "probe", "--json"], root);
      expect(query.code).not.toBe(0);
      expect([query.codes, query.leaked]).toEqual([["HM2015"], false]);
      const dist = path.join(root, "..", `${path.basename(root)}-dist`);
      outside.push(dist);
      const build = await cli(["build", "--json", "--no-cache", "--out", dist], root);
      expect(build.codes).toContain("HM2015");
      expect(build.leaked).toBe(false);
      expect(await holds(dist)).toBe(false);
      const answer = JSON.stringify(
        await nodeMcpHost(root, {}).session((s) => s.answer({ metrics: ["probe"] })),
      );
      expect(answer).not.toMatch(MARK);
      expect(answer).toContain("HM2015");
    });

    it("still reads the source by its table name", async () => {
      const root = await project(() => "max(amount)");
      expect(await direct(root)).toEqual({ rows: "[[1]]" });
    });
  },
);
