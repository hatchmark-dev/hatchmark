import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const PG = process.env.HM_TEST_POSTGRES_URL;
const table = "hm_state_dir_" + String(process.pid);
const dirs: string[] = [];

async function temporary(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function setMode(root: string, mode: number): Promise<void> {
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) await chmod(path.join(entry.parentPath, entry.name), mode);
  }
  await chmod(root, mode);
}

afterAll(async () => {
  for (const dir of dirs.splice(0)) {
    await setMode(dir, 0o755).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

const metric = (table: string, column: string) => ({
  label: column,
  format: { type: "number" },
  better: "up",
  type: "aggregate",
  table,
  aggregate: "sum",
  column,
  time: "at",
});

async function project(withDatabase: boolean): Promise<string> {
  const root = await temporary("hm-state-project-");
  const files: Record<string, unknown> = {
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Shop",
      timezone: "America/New_York",
      sources: {
        ...(withDatabase
          ? {
              sales: { type: "postgres", env: "HM_DB_URL", table, freshness: { through: "as_of" } },
            }
          : {}),
        targets: { type: "csv", path: "data/targets.csv", freshness: { through: "as_of" } },
      },
    },
    "data/targets.csv": "region,target,at\nWest,12,2025-01-01\nEast,5,2025-01-01\n",
    "metrics/target.yaml": metric("targets", "target"),
    ...(withDatabase ? { "metrics/revenue.yaml": metric("sales", "amount") } : {}),
    "dashboards/totals.yaml": {
      title: "Totals",
      period: { asOf: "2025-02-01", range: "all_time", compare: "none" },
      filters: [{ type: "select", id: "region", label: "Region", column: "region" }],
      blocks: [
        {
          type: "table",
          id: "by_region",
          by: ["region"],
          metrics: withDatabase ? ["revenue", "target"] : ["target"],
        },
      ],
    },
  };
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, typeof content === "string" ? content : toYaml(content));
  }
  return root;
}

async function hatchmark(root: string, args: string[], env: Record<string, string | undefined>) {
  let stdout = "";
  const code = await cli([...args, "--cwd", root, "--json"], {
    stdout: (t) => {
      stdout += t;
    },
    stderr: () => {},
    cwd: root,
    env,
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  const report = JSON.parse(stdout) as {
    diagnostics?: { code: string; message: string }[];
    cache?: { enabled: boolean; dir: string; written: number };
  };
  return { code, report, codes: (report.diagnostics ?? []).map((d) => d.code) };
}

async function postgres(sql: string): Promise<void> {
  const instance = await DuckDBInstance.create(":memory:");
  const connection = await instance.connect();
  try {
    await connection.run("INSTALL postgres");
    await connection.run("LOAD postgres");
    await connection.run(
      "ATTACH '" + (PG as string).replaceAll("'", "''") + "' AS remote (TYPE postgres)",
    );
    await connection.run("CALL postgres_execute('remote', '" + sql.replaceAll("'", "''") + "')");
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

describe("HATCHMARK_STATE_DIR", () => {
  it("keeps the build cache of a read-only project in the state directory", async () => {
    const root = await project(false);
    const state = await temporary("hm-state-dir-");
    const out = await temporary("hm-state-out-");
    await setMode(root, 0o555);
    const built = await hatchmark(root, ["build", "--out", out], { HATCHMARK_STATE_DIR: state });
    expect(built.codes).toEqual([]);
    expect(built.code).toBe(0);
    expect(built.report.cache).toMatchObject({ enabled: true, dir: path.join(state, "cache") });
    expect(built.report.cache?.written).toBeGreaterThan(0);
    expect(await readdir(root)).not.toContain(".hatchmark");
    expect(await readdir(path.join(state, "cache", "v1", "q"))).not.toEqual([]);
    expect(await readdir(path.join(state, "tmp"))).toEqual([]);
  });

  it("reports the source it cannot read instead of a filter error on every block", async () => {
    const root = await project(true);
    const checked = await hatchmark(root, ["check"], {});
    expect(checked.codes).toEqual(["HM2040"]);
  });
});

describe.skipIf(PG === undefined)("HATCHMARK_STATE_DIR with a database source", () => {
  beforeAll(async () => {
    await postgres("DROP TABLE IF EXISTS " + table);
    await postgres(
      "CREATE TABLE " + table + " (region text, amount numeric(12,2), at timestamptz)",
    );
    await postgres(
      "INSERT INTO " +
        table +
        " VALUES ('West', 10.50, '2025-01-05'), ('East', 4.25, '2025-01-06')",
    );
  });
  afterAll(async () => {
    await postgres("DROP TABLE IF EXISTS " + table);
  });

  it("builds a read-only project with the copy key and copies in the state directory", async () => {
    const root = await project(true);
    const state = await temporary("hm-state-dir-");
    const out = await temporary("hm-state-out-");
    await setMode(root, 0o555);
    const env = { HM_DB_URL: PG, HATCHMARK_STATE_DIR: state };
    const built = await hatchmark(root, ["build", "--out", out], env);
    expect(built.codes).toEqual([]);
    expect(built.code).toBe(0);
    expect(await readdir(root)).not.toContain(".hatchmark");
    expect(await readFile(path.join(state, "copy-key"), "utf8")).toMatch(/^[0-9a-f]{64}$/);
    expect(
      (await readdir(path.join(state, "cache", "v1", "s"))).filter((f) => f.endsWith(".parquet")),
    ).toHaveLength(1);
    expect(await readdir(path.join(state, "tmp"))).toEqual([]);
    const again = await hatchmark(root, ["build", "--out", out], env);
    expect(again.code).toBe(0);
    expect(await readdir(root)).not.toContain(".hatchmark");
  });

  it("reports the real error once when the state directory cannot be written", async () => {
    const root = await project(true);
    const state = await temporary("hm-state-dir-");
    const out = await temporary("hm-state-out-");
    await setMode(state, 0o555);
    const built = await hatchmark(root, ["build", "--out", out], {
      HM_DB_URL: PG,
      HATCHMARK_STATE_DIR: state,
    });
    expect(built.code).not.toBe(0);
    expect(built.codes).not.toContain("HM2013");
    expect(built.codes).toContain("HM2015");
    for (const d of built.report.diagnostics ?? []) expect(d.message).toContain("EACCES");
    expect(await readdir(root)).not.toContain(".hatchmark");
  });
});
