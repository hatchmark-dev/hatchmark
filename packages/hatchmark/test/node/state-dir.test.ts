import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import {
  createCachedExecutor,
  createDatabaseStore,
  createDuckDbExecutor,
  DATABASE_DIR,
} from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { fromYaml, toYaml } from "../yaml.js";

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
    cache?: { enabled: boolean; dir: string; written: number; hits: number };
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

  it("reads its own cache from a state directory whose path holds glob characters", async () => {
    const root = await project(false);
    const out = await temporary("hm-state-out-");
    const warmHits = async (state: string, beside?: string) => {
      const cold = await hatchmark(root, ["build", "--out", out], { HATCHMARK_STATE_DIR: state });
      expect(cold.codes).toEqual([]);
      if (beside !== undefined) {
        for (const entry of await readdir(state, { recursive: true, withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith(".parquet")) continue;
          const file = path.join(beside, path.relative(state, entry.parentPath), entry.name);
          await mkdir(path.dirname(file), { recursive: true });
          await writeFile(file, "not a cache entry");
        }
      }
      const warm = await hatchmark(root, ["build", "--out", out], { HATCHMARK_STATE_DIR: state });
      expect(warm.codes).toEqual([]);
      return warm.report.cache?.hits;
    };
    const plain = await warmHits(await temporary("hm-state-plain-"));
    const parent = await temporary("hm-state-glob-");
    const globbed = await warmHits(path.join(parent, "state[x]"), path.join(parent, "statex"));
    expect(plain).toBeGreaterThan(0);
    expect(globbed).toBe(plain);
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

  it("keeps a read-only store's copies in a heartbeat folder and sweeps one a killed command left", async () => {
    const root = await project(true);
    const state = await temporary("hm-state-dir-");
    const stateTmp = path.join(state, "tmp");
    const killed = path.join(stateTmp, "hatchmark-db-killed");
    await mkdir(killed, { recursive: true });
    await writeFile(path.join(killed, "sales.parquet"), "x");
    await writeFile(path.join(killed, "heartbeat"), "");
    const old = new Date(Date.now() - 11 * 60_000);
    await utimes(path.join(killed, "heartbeat"), old, old);
    const env = { HM_DB_URL: PG, HATCHMARK_STATE_DIR: state };
    const store = createDatabaseStore({ root, env, readOnly: true });
    try {
      await store.copy("sales", { type: "postgres", env: "HM_DB_URL", table } as never);
      const own = (await readdir(stateTmp)).filter((n) => n !== "hatchmark-db-killed");
      expect(own).toHaveLength(1);
      const folder = path.join(stateTmp, own[0] as string);
      expect((await readdir(folder)).sort()).toEqual(["copies", "heartbeat"]);
      expect(await readdir(path.join(folder, "copies"))).toEqual(["sales.parquet"]);
    } finally {
      await store.close();
    }
    expect(await readdir(stateTmp)).toEqual(["hatchmark-db-killed"]);
    const queried = await hatchmark(
      root,
      ["data", "query", "SELECT count(*) AS n FROM sales"],
      env,
    );
    expect(queried.code).toBe(0);
    expect(await readdir(stateTmp)).toEqual([]);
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

describe("HATCHMARK_STATE_DIR boundaries", () => {
  it("keeps authored .hatchmark input rooted at the project", async () => {
    const root = await temporary("hm-state-project-");
    const state = await temporary("hm-state-dir-");
    await mkdir(path.join(root, ".hatchmark"));
    await writeFile(path.join(root, ".hatchmark/events.csv"), "at\n2025-01-01\n");
    await writeFile(path.join(state, "events.csv"), "at\n2025-03-01\n");
    const config = {
      ...PROJECT_DEFAULTS,
      name: "Shop",
      sources: { events: { type: "csv", path: ".hatchmark/events.csv" } },
    } as never;
    const databases = createDatabaseStore({ root, env: { HATCHMARK_STATE_DIR: state } });
    const baseline = await createDuckDbExecutor({ root, config, databases });
    const executor = await createCachedExecutor({
      root,
      config,
      databases,
      createInner: (root, _, state) => createDuckDbExecutor({ root, config, databases, state }),
    });
    try {
      const column = { source: "events", column: "at" };
      expect(await executor.horizon(column)).toEqual(await baseline.horizon(column));
    } finally {
      await executor.close();
      await baseline.close();
      await databases.close();
    }
  });

  it("only treats an unavailable source as unknown, not as covering a filter column", async () => {
    const root = await project(true);
    await writeFile(path.join(root, "data/targets.csv"), "segment,target,at\nWest,12,2025-01-01\n");
    const dashboard = path.join(root, "dashboards/totals.yaml");
    const contents = fromYaml(await readFile(dashboard, "utf8"));
    contents.blocks[0].by = ["segment"];
    await writeFile(dashboard, toYaml(contents));
    const checked = await hatchmark(root, ["check"], {});
    expect(
      checked.report.diagnostics?.filter((d) => ["HM2040", "HM2013"].includes(d.code)),
    ).toEqual([expect.objectContaining({ code: "HM2040" })]);
  });

  it("keeps working with a pre-existing two-argument snapshot executor", async () => {
    const root = await temporary("hm-state-project-");
    const file = path.posix.join(DATABASE_DIR, "events.parquet");
    const live = path.join(root, file);
    await mkdir(path.dirname(live), { recursive: true });
    const instance = await DuckDBInstance.create(":memory:");
    const conn = await instance.connect();
    const writeParquet = async (date: string) => {
      await conn.run(`COPY (SELECT DATE '${date}' AS at) TO '${live}' (FORMAT PARQUET)`);
    };
    const config = {
      ...PROJECT_DEFAULTS,
      name: "Shop",
      sources: {
        events: { type: "postgres", env: "HM_DB_URL", table: "events", read: "copy" },
      },
    } as never;
    const store = createDatabaseStore({ root, env: {} });
    const databases = {
      ...store,
      copy: async () => ({
        file,
        stored_at: "2025-04-01",
        origin: "copy" as const,
        columns: [{ name: "at", type: "DATE" }],
      }),
    } as never;
    await writeParquet("2025-01-01");
    const executor = await createCachedExecutor({
      root,
      config,
      databases,
      createInner: async (root) => {
        await writeParquet("2025-03-01");
        return createDuckDbExecutor({ root, config, databases });
      },
    });
    try {
      expect((await executor.horizon({ source: "events", column: "at" })).latest).toBe(
        "2025-01-01",
      );
    } finally {
      await executor.close();
      await store.close();
      conn.closeSync();
      instance.closeSync();
    }
  });
});

describe.skipIf(PG === undefined)("HATCHMARK_STATE_DIR boundaries with a database source", () => {
  beforeAll(async () => {
    await postgres("DROP TABLE IF EXISTS " + table);
    await postgres(
      "CREATE TABLE " + table + " (region text, amount numeric(12,2), at timestamptz)",
    );
    await postgres("INSERT INTO " + table + " VALUES ('West', 10.50, '2025-01-05')");
  });
  afterAll(async () => {
    await postgres("DROP TABLE IF EXISTS " + table);
  });

  it("can describe a database source with external state", async () => {
    const root = await project(true);
    const state = await temporary("hm-state-dir-");
    const onRoot = await hatchmark(root, ["data", "describe", "sales"], { HM_DB_URL: PG });
    expect(onRoot.code, JSON.stringify(onRoot.report)).toBe(0);
    const relocated = await hatchmark(root, ["data", "describe", "sales"], {
      HM_DB_URL: PG,
      HATCHMARK_STATE_DIR: state,
    });
    expect(relocated.code, JSON.stringify(relocated.report)).toBe(0);
  });

  it("reuses the same Postgres copy and query keys after moving the state tree", async () => {
    const root = await project(true);
    const config = path.join(root, "hatchmark.yaml");
    const contents = fromYaml(await readFile(config, "utf8"));
    contents.sources.sales.max_age = { hours: 1 };
    await writeFile(config, toYaml(contents));
    const state = path.join(await temporary("hm-state-dir-"), "moved");
    const out = await temporary("hm-state-out-");
    const cold = await hatchmark(root, ["build", "--out", out], { HM_DB_URL: PG });
    expect(cold.code, JSON.stringify(cold.report)).toBe(0);
    const old = path.join(root, ".hatchmark");
    const snapshot = async (at: string) =>
      Promise.all(
        ["q", "h", "s"].map(async (kind) =>
          (await readdir(path.join(at, "cache", "v1", kind)).catch(() => [])).sort(),
        ),
      );
    const before = await snapshot(old);
    await rename(old, state);
    const warm = await hatchmark(root, ["build", "--out", out], {
      HM_DB_URL: PG,
      HATCHMARK_STATE_DIR: state,
    });
    expect(warm.code, JSON.stringify(warm.report)).toBe(0);
    expect(warm.report.cache).toMatchObject({ enabled: true, misses: 0, written: 0 });
    expect(await snapshot(state)).toEqual(before);
    expect(await readdir(root)).not.toContain(".hatchmark");
  });
});

describe("HATCHMARK_STATE_DIR copies and snapshots", () => {
  it("preserves proven HM2013 when only a third source is unreadable", async () => {
    const root = await project(true);
    const configFile = path.join(root, "hatchmark.yaml");
    const config = fromYaml(await readFile(configFile, "utf8"));
    config.sources.unsegmented = { type: "csv", path: "data/unsegmented.csv" };
    await writeFile(configFile, toYaml(config));
    await writeFile(
      path.join(root, "data/unsegmented.csv"),
      "other,target,at\nWest,12,2025-01-01\n",
    );
    await writeFile(
      path.join(root, "metrics/unsegmented.yaml"),
      toYaml(metric("unsegmented", "target")),
    );
    const dashboard = path.join(root, "dashboards/totals.yaml");
    const contents = fromYaml(await readFile(dashboard, "utf8"));
    contents.blocks = [{ type: "text", markdown: "{{revenue}} {{target}} {{unsegmented}}" }];
    await writeFile(dashboard, toYaml(contents));
    const checked = await hatchmark(root, ["check"], {});
    expect(checked.codes).toContain("HM2040");
    expect(checked.report.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "HM2013",
        message: expect.stringContaining("would apply to targets but not to unsegmented"),
      }),
    );
  });

  async function copies() {
    const root = await temporary("hm-state-project-");
    const state = await temporary("hm-state-dir-");
    const file = path.posix.join(DATABASE_DIR, "events.parquet");
    const live = path.join(state, file.replace(/^\.hatchmark\//, ""));
    const local = path.join(root, file);
    const instance = await DuckDBInstance.create(":memory:");
    const connection = await instance.connect();
    const put = async (file: string, date: string) => {
      await mkdir(path.dirname(file), { recursive: true });
      await connection.run(`COPY (SELECT DATE '${date}' AS at) TO '${file}' (FORMAT PARQUET)`);
    };
    await put(live, "2025-03-01");
    const store = createDatabaseStore({ root, env: { HATCHMARK_STATE_DIR: state } });
    const databases = {
      ...store,
      copy: async () => ({
        file,
        stored_at: "2025-04-01",
        origin: "copy" as const,
        columns: [{ name: "at", type: "DATE" }],
        decimals: [],
      }),
    };
    const events = { type: "postgres", env: "HM_DB_URL", table: "events", read: "copy" } as const;
    return {
      root,
      file,
      local,
      put,
      databases,
      events,
      async close() {
        await store.close();
        connection.closeSync();
        instance.closeSync();
      },
    };
  }

  it("supports a two-argument factory when the cache bypasses snapshotting", async () => {
    const fixture = await copies();
    const { root, databases, events } = fixture;
    const config = { ...PROJECT_DEFAULTS, name: "Shop", sources: { events } } as never;
    const make = (at: string, store: typeof databases | undefined) =>
      createDuckDbExecutor({
        root: at,
        config,
        ...(store === undefined ? {} : { databases: store }),
      });
    const executor = await createCachedExecutor({
      root,
      config,
      databases,
      readOnly: true,
      createInner: (at, store) => make(at, store as typeof databases | undefined),
    });
    try {
      expect((await executor.horizon({ source: "events", column: "at" })).latest).toBe(
        "2025-03-01",
      );
    } finally {
      await executor.close();
      await fixture.close();
    }
  });

  it("snapshots authored and generated files with the same logical path separately", async () => {
    const fixture = await copies();
    const { root, databases, events, file, local } = fixture;
    await fixture.put(local, "2025-01-01");
    const config = {
      ...PROJECT_DEFAULTS,
      name: "Shop",
      sources: { events, authored: { type: "parquet", path: file } },
    } as never;
    const executor = await createCachedExecutor({
      root,
      config,
      databases,
      createInner: (root, _, state) => createDuckDbExecutor({ root, config, databases, state }),
    });
    try {
      expect((await executor.horizon({ source: "authored", column: "at" })).latest).toBe(
        "2025-01-01",
      );
      expect((await executor.horizon({ source: "events", column: "at" })).latest).toBe(
        "2025-03-01",
      );
    } finally {
      await executor.close();
      await fixture.close();
    }
  });
});

describe("HATCHMARK_STATE_DIR inside the project", () => {
  it("keeps distinct snapshot slots when authored and generated paths reach one file", async () => {
    const root = await temporary("hm-state-project-");
    const state = path.join(root, "state");
    const file = path.posix.join(DATABASE_DIR, "events.parquet");
    const authored = file.replace(/^\.hatchmark\//, "state/");
    const full = path.join(root, authored);
    await mkdir(path.dirname(full), { recursive: true });
    const instance = await DuckDBInstance.create(":memory:");
    const conn = await instance.connect();
    await conn.run(`COPY (SELECT DATE '2025-03-01' AS at) TO '${full}' (FORMAT PARQUET)`);
    const store = createDatabaseStore({ root, env: { HATCHMARK_STATE_DIR: state } });
    const databases = {
      ...store,
      copy: async () => ({
        file,
        stored_at: "2025-04-01",
        origin: "copy" as const,
        columns: [{ name: "at", type: "DATE" }],
        decimals: [],
      }),
    };
    const config = {
      ...PROJECT_DEFAULTS,
      name: "Shop",
      sources: {
        authored: { type: "parquet", path: authored },
        events: { type: "postgres", env: "HM_DB_URL", table: "events", read: "copy" },
      },
    } as never;
    const executor = await createCachedExecutor({
      root,
      config,
      databases,
      createInner: (root, _, state) => createDuckDbExecutor({ root, config, databases, state }),
    });
    try {
      expect((await executor.horizon({ source: "authored", column: "at" })).latest).toBe(
        "2025-03-01",
      );
      expect((await executor.horizon({ source: "events", column: "at" })).latest).toBe(
        "2025-03-01",
      );
    } finally {
      await executor.close();
      await store.close();
      conn.closeSync();
      instance.closeSync();
    }
  });
});
