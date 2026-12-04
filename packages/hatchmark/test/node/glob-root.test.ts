import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { planDashboard, runDashboard } from "../../src/compiler/index.js";
import type { DatabaseStore } from "../../src/node/database.js";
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

  it.each([
    ["a database", "db[x]", { type: "postgres", env: "HM_GLOB_ROOT_UNSET_DB", table: "t" }],
    [
      "object storage",
      "objects[x]",
      {
        type: "parquet",
        path: "s3://hatchmark-test/s.parquet",
        storage: { key_id_env: "HM_GLOB_ROOT_UNSET_KEY", secret_env: "HM_GLOB_ROOT_UNSET_SECRET" },
      },
    ],
  ] as const)(
    "reads %s copy kept in a state directory whose path holds glob characters",
    async (_, dir, source) => {
      const cached = ".hatchmark/cache/v1/s/s.0123456789abcdef0123456789abcdef.parquet";
      const root = await project(dir, source, 0, "count(*)");
      const file = path.join(root, ...cached.split("/"));
      await mkdir(path.dirname(file), { recursive: true });
      const instance = await DuckDBInstance.create(":memory:");
      const connection = await instance.connect();
      await connection.run(
        `COPY (SELECT * FROM (VALUES (1, TIMESTAMP '2026-06-02 10:00:00', 5::BIGINT), (2, TIMESTAMP '2026-06-02 10:00:00', 6::BIGINT)) v(id, ts, x)) TO ${sqlText(file)} (FORMAT parquet)`,
      );
      connection.closeSync();
      instance.closeSync();
      const store = {
        state: path.join(root, ".hatchmark"),
        root,
        copy: async () => ({
          file: cached,
          stored_at: AT,
          columns: [],
          decimals: {},
          origin: "cached",
        }),
        verify: async () => {},
        checkChars: () => {},
        chars: async () => [],
        project: () => {},
        close: async () => {},
      } as unknown as DatabaseStore;
      const { project: loaded } = await loadAt(root);
      const config = loaded.config.spec;
      if (config === undefined) throw new Error("invalid hatchmark.yaml");
      const executor = await createDuckDbExecutor({ root, config, databases: store });
      try {
        const out = await runDashboard(loaded, "total", executor);
        expect(out.diagnostics?.filter((d) => d.severity === "error") ?? []).toEqual([]);
        expect(kpi(out.data?.blocks)).toContain('"value":11');
      } finally {
        await executor.close();
      }
    },
  );

  it("builds cached, warm and without the cache with several file sources and [ in the project folder or state directory", async () => {
    const files: Record<string, string> = {
      "hatchmark.yaml": toYaml({
        ...PROJECT_DEFAULTS,
        name: "Cached",
        timezone: "UTC",
        sources: { a: { type: "csv", path: "data/a.csv" }, b: { type: "csv", path: "data/b.csv" } },
      }),
      "dashboards/r.yaml": toYaml({
        title: "R",
        period: PERIOD,
        blocks: ["a", "b"].map((s) => ({ type: "kpi", id: s, metric: s, compare: "none" })),
      }),
    };
    for (const s of ["a", "b"]) {
      files[`data/${s}.csv`] = `id,ts,x\n1,${AT},5\n2,${AT},7\n`;
      files[`metrics/${s}.yaml`] = toYaml(
        metric({ type: "aggregate", aggregate: "sum", column: "x", table: s, time: "ts" }),
      );
    }
    for (const [dir, state] of [
      ["cached[x]", undefined],
      ["cached-plain", path.join(base, "cached-state[y]", "state")],
    ] as const) {
      const root = path.join(base, dir);
      for (const [file, content] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await writeFile(path.join(root, file), content);
      }
      for (const pass of ["cold", "warm", "--no-cache"]) {
        let stdout = "";
        const code = await cli(
          [
            "build",
            "--json",
            ...(pass === "--no-cache" ? [pass] : []),
            "--out",
            path.join(base, `${dir}-out`),
            "--cwd",
            root,
          ],
          {
            stdout: (text) => {
              stdout += text;
            },
            stderr: () => {},
            cwd: root,
            env: state === undefined ? {} : { HATCHMARK_STATE_DIR: state },
            stdoutIsTTY: false,
            isAgent: async () => false,
          },
        );
        const report = JSON.parse(stdout) as { diagnostics?: { severity: string }[] };
        expect(
          report.diagnostics?.filter((d) => d.severity === "error") ?? [],
          `${dir} ${pass}`,
        ).toEqual([]);
        expect(code, `${dir} ${pass}`).toBe(0);
      }
    }
  });

  it("refuses to read a glob source, and allows no file of the sibling", async () => {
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
      await expect(executor.execute(query("total"), context)).rejects.toMatchObject({
        code: "HM2016",
      });
      await expect(executor.execute(query("stolen"), context)).rejects.toMatchObject({
        code: "HM2016",
      });
    } finally {
      await executor.close();
    }
  });
});

const sqlText = (text: string) => `'${text.replaceAll("'", "''")}'`;

const DATABASES = {
  postgres: process.env.HM_TEST_POSTGRES_URL,
  mysql: process.env.HM_TEST_MYSQL_URL,
};

async function remote(type: string, url: string, statements: string[]): Promise<void> {
  const instance = await DuckDBInstance.create(":memory:");
  const connection = await instance.connect();
  try {
    await connection.run(`INSTALL ${type}`);
    await connection.run(`LOAD ${type}`);
    await connection.run(`ATTACH ${sqlText(url)} AS remote (TYPE ${type})`);
    for (const statement of statements) await connection.run(statement);
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

for (const [type, url] of Object.entries(DATABASES)) {
  describe.skipIf(url === undefined)(`a ${type} source with glob characters in its paths`, () => {
    it("builds with [ in the project folder and in HATCHMARK_STATE_DIR", {
      timeout: 120_000,
    }, async () => {
      const table = `hm_glob_root_${process.pid}`;
      await remote(type, url as string, [
        `DROP TABLE IF EXISTS remote.${table}`,
        `CREATE TABLE remote.${table} AS SELECT * FROM (VALUES (1, TIMESTAMP '2026-06-02 10:00:00', 5), (2, TIMESTAMP '2026-06-02 10:00:00', 6)) v(id, ts, x)`,
      ]);
      try {
        for (const [dir, state] of [
          [`${type}[x]`, undefined],
          [`${type}-plain`, path.join(base, `${type}-state[y]`, "state")],
        ] as const) {
          const root = await project(dir, { type, env: "HM_GLOB_ROOT_DB", table }, 0, "count(*)");
          let stdout = "";
          const code = await cli(
            ["build", "--json", "--out", path.join(base, `${dir}-out`), "--cwd", root],
            {
              stdout: (text) => {
                stdout += text;
              },
              stderr: () => {},
              cwd: root,
              env: {
                HM_GLOB_ROOT_DB: url,
                ...(state === undefined ? {} : { HATCHMARK_STATE_DIR: state }),
              },
              stdoutIsTTY: false,
              isAgent: async () => false,
            },
          );
          const report = JSON.parse(stdout) as { diagnostics?: { severity: string }[] };
          expect(report.diagnostics?.filter((d) => d.severity === "error") ?? [], dir).toEqual([]);
          expect(code, dir).toBe(0);
        }
      } finally {
        await remote(type, url as string, [`DROP TABLE IF EXISTS remote.${table}`]);
      }
    });
  });
}
