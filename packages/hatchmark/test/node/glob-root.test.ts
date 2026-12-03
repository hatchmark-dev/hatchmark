import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { planDashboard } from "../../src/compiler/index.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { DEFAULT_ANCHORS, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";
import { loadAt, metric, run } from "./fixture.js";

const AT = "2026-06-02T10:00:00Z";
const PERIOD = { asOf: "2026-06-02", range: "all_time", compare: "none" };

let base: string;

async function project(dir: string, source: Record<string, unknown>, x: number, sql: string) {
  const root = path.join(base, dir);
  const files: Record<string, string> = {
    "hatchmark.yaml": toYaml({
      ...PROJECT_DEFAULTS,
      name: dir,
      timezone: "UTC",
      sources: { s: source },
    }),
    "data/s.csv": `id,ts,x\n1,${AT},${x}\n`,
    "parts/a.csv": `id,ts,x\n1,${AT},${x}\n`,
    "metrics/total.yaml": toYaml(
      metric({ type: "aggregate", aggregate: "sum", column: "x", table: "s", time: "ts" }),
    ),
    "metrics/stolen.yaml": toYaml(
      metric({ type: "sql", table: "s", sql, additive: false, time: "ts" }),
    ),
  };
  for (const name of ["total", "stolen"]) {
    files[`dashboards/${name}.yaml`] = toYaml({
      title: name,
      period: PERIOD,
      blocks: [{ type: "kpi", id: "kpi", metric: name, compare: "none" }],
    });
  }
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
  return root;
}

const kpi = (data: unknown) =>
  JSON.stringify(data, (_, v) => (typeof v === "bigint" ? String(v) : v));

beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), "hatchmark-glob-root-"));
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("a project folder whose path holds glob characters", () => {
  it("reads its own source, not a sibling folder the path matches as a pattern", async () => {
    const csv = { type: "csv", path: "data/s.csv" };
    const sibling = sqlText(path.join(base, "plainx", "data", "s.csv"));
    const root = await project("plain[x]", csv, 5, `(SELECT max(x) FROM read_csv(${sibling}))`);
    await project("plainx", csv, 1000, "count(*)");
    const { project: loaded } = await loadAt(root);
    const total = await run(root, loaded, "total");
    expect(total.diagnostics ?? []).toEqual([]);
    expect(kpi(total.data?.blocks)).toContain('"value":5');
    expect((await run(root, loaded, "stolen")).diagnostics?.map((d) => d.code)).toContain("HM2015");
  });

  it("allows no escaped path of a source file that is missing", async () => {
    const csv = { type: "csv", path: "data/s.csv" };
    const missing = path.join(base, "missing[x]", "data", "later.csv").replace(/[*?[]/g, "[$&]");
    const root = await project(
      "missing[x]",
      csv,
      5,
      `(SELECT max(x) FROM read_csv(${sqlText(missing)}))`,
    );
    const config = (await loadAt(root)).project.config.spec as Record<string, unknown>;
    await writeFile(
      path.join(root, "hatchmark.yaml"),
      toYaml({ ...config, sources: { s: csv, later: { type: "csv", path: "data/later.csv" } } }),
    );
    const literal = path.join(base, "missing[[]x]", "data");
    await mkdir(literal, { recursive: true });
    await writeFile(path.join(literal, "later.csv"), `id,ts,x\n1,${AT},4000\n`);
    const { project: loaded } = await loadAt(root);
    const stolen = await run(root, loaded, "stolen");
    expect(kpi(stolen)).not.toContain("4000");
    expect(stolen.diagnostics?.map((d) => d.code)).toContain("HM2015");
  });

  it("expands only the source's own pattern, and allows no file of the sibling", async () => {
    const parts = { type: "csv", path: "parts/*.csv" };
    const sibling = sqlText(path.join(base, "globx", "parts", "a.csv"));
    const root = await project("glob[x]", parts, 7, `(SELECT max(x) FROM read_csv(${sibling}))`);
    await project("globx", parts, 2000, "count(*)");
    const { project: loaded } = await loadAt(root);
    const config = loaded.config.spec;
    if (config === undefined) throw new Error("invalid hatchmark.yaml");
    const context = {
      asOf: "2026-06-02",
      timezone: "UTC",
      anchors: { ...DEFAULT_ANCHORS, week: "monday" } as const,
      bindings: {},
    };
    const executor = await createDuckDbExecutor({ root, config });
    try {
      const query = (name: string) => {
        const found = planDashboard(loaded, name).plan?.queries[0];
        if (found === undefined) throw new Error(`no plan for ${name}`);
        return found;
      };
      expect(kpi((await executor.execute(query("total"), context)).rows)).toBe("[[7]]");
      await expect(executor.execute(query("stolen"), context)).rejects.toThrow(
        /not one of the project's sources/,
      );
    } finally {
      await executor.close();
    }
  });
});

const sqlText = (text: string) => `'${text.replaceAll("'", "''")}'`;
