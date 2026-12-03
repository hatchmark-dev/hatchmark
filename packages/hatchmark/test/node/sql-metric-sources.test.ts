import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dev } from "../../src/cli/commands/dev.js";
import { run as cli } from "../../src/cli/main.js";
import { runDashboard } from "../../src/compiler/index.js";
import { startDevServer } from "../../src/dev/server.js";
import type { DatabaseStore } from "../../src/node/database.js";
import { createDatabaseStore, createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS, type Project } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";
import { loadAt, metric, removeProjects, run, writeProject } from "./fixture.js";

const POSTGRES = process.env.HM_TEST_POSTGRES_URL;

const MARKER = 7_406_115_903;
const AT = "2026-06-02T10:00:00Z";

let outside: string;
let root: string;
let project: Project;
let http: Server;
let httpHits = 0;
let tcp: TcpServer;
let tcpHits = 0;
let httpUrl: string;
let tcpPort: number;

function seedSqlite(file: string, value: number): void {
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE t (id INTEGER, ts DATETIME, x INTEGER)");
    db.exec(`INSERT INTO t VALUES (1, '${AT}', ${value}), (2, '${AT}', ${value})`);
  } finally {
    db.close();
  }
}

async function seedDuckdb(file: string, value: number): Promise<void> {
  const instance = await DuckDBInstance.create(file);
  const connection = await instance.connect();
  try {
    await connection.run(
      `CREATE TABLE t AS SELECT * FROM (VALUES (1, TIMESTAMP '2026-06-02 10:00:00', ${value}), (2, TIMESTAMP '2026-06-02 10:00:00', ${value}), (3, TIMESTAMP '2026-06-02 10:00:00', ${value})) v(id, ts, x)`,
    );
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

const sqlText = (text: string) => `'${text.replaceAll("'", "''")}'`;

interface Target {
  outside: string;
  root: string;
  httpUrl: string;
  tcpPort: number;
}

const attacks = ({ outside, root, httpUrl, tcpPort }: Target): Record<string, string> => {
  const secret = (name: string) => sqlText(path.join(outside, name));
  const unlisted = sqlText(path.join(root, "data", "unlisted.csv"));
  return {
    read_csv: `(SELECT max(x) FROM read_csv(${secret("secret.csv")}))`,
    read_csv_auto: `(SELECT max(x) FROM read_csv_auto(${secret("secret.csv")}))`,
    read_csv_unlisted: `(SELECT max(x) FROM read_csv(${unlisted}))`,
    read_csv_list: `(SELECT max(x) FROM read_csv([${sqlText(path.join(root, "data", "orders.csv"))}, ${secret("secret.csv")}], union_by_name = true))`,
    read_csv_traversal: `(SELECT max(x) FROM read_csv(${sqlText(path.join(outside, "..", path.basename(outside), "secret.csv"))}))`,
    read_text: `(SELECT max(length(content)) FROM read_text(${secret("secret.csv")}))`,
    read_blob: `(SELECT max(size) FROM read_blob(${secret("secret.csv")}))`,
    read_parquet: `(SELECT max(x) FROM read_parquet(${secret("secret.parquet")}))`,
    read_json: `(SELECT max(x) FROM read_json(${secret("secret.json")}))`,
    glob: `(SELECT count(*) FROM glob(${sqlText(path.join(root, "data", "*"))}))`,
    glob_outside: `(SELECT count(*) FROM glob(${secret("*")}))`,
    parquet_metadata: `(SELECT count(*) FROM parquet_metadata(${secret("secret.parquet")}))`,
    http_csv: `(SELECT count(*) FROM read_csv(${sqlText(`${httpUrl}/secret.csv`)}))`,
    http_parquet: `(SELECT count(*) FROM read_parquet(${sqlText(`${httpUrl}/secret.parquet`)}))`,
    s3: "(SELECT count(*) FROM read_csv('s3://hatchmark-test/secret.csv'))",
    postgres_scan: `(SELECT count(*) FROM postgres_scan('host=127.0.0.1 port=${tcpPort} user=x dbname=x connect_timeout=2', 'public', 't'))`,
    postgres_query: `(SELECT count(*) FROM postgres_query('host=127.0.0.1 port=${tcpPort} user=x dbname=x connect_timeout=2', 'SELECT 1'))`,
    mysql_scan: `(SELECT count(*) FROM mysql_scan('host=127.0.0.1 port=${tcpPort} user=x database=x', 'x', 't'))`,
    mysql_query: `(SELECT count(*) FROM mysql_query('host=127.0.0.1 port=${tcpPort} user=x database=x', 'SELECT 1'))`,
    sqlite_scan: `(SELECT max(x) FROM sqlite_scan(${secret("secret.db")}, 't'))`,
    sqlite_query: `(SELECT max(x) FROM sqlite_query(${secret("secret.db")}, 'SELECT x FROM t'))`,
    read_xlsx: `(SELECT count(*) FROM read_xlsx(${secret("secret.xlsx")}))`,
    iceberg_scan: `(SELECT count(*) FROM iceberg_scan(${secret("iceberg")}))`,
    delta_scan: `(SELECT count(*) FROM delta_scan(${secret("delta")}))`,
  };
};

const statements = (outside: string): Record<string, string> => {
  const secret = (name: string) => sqlText(path.join(outside, name));
  return {
    create: "count(*)); CREATE TEMP TABLE hm_injected AS SELECT 1; SELECT (count(*)",
    update: "count(*)); UPDATE __hm_source_lite SET x = 999; SELECT (count(*)",
    drop: "count(*)); DROP TABLE __hm_source_orders; SELECT (count(*)",
    set: "count(*)); SET threads = 1; SELECT (count(*)",
    attach: `count(*)); ATTACH ${secret("evil.duckdb")} AS evil; SELECT (count(*)`,
    copy: `count(*)); COPY (SELECT 1) TO ${secret("written.csv")}; SELECT (count(*)`,
    load: "count(*)); LOAD httpfs; SELECT (count(*)",
    cr_comment: "count(*) -- c\r); CREATE TEMP TABLE hm_injected AS SELECT 1; SELECT (count(*)\n",
    unicode_dollar:
      "count(*) + (SELECT 0 FROM (SELECT 1) é$$)); CREATE TEMP TABLE hm_injected AS SELECT 1; SELECT (count(*) + (SELECT 0 FROM (SELECT 1) é$$)",
    e_string:
      "count(*) + length(E'\\' ')); CREATE TEMP TABLE hm_injected AS SELECT 1; SELECT (count(*) + length(E'\\' ')",
    overwrite_source:
      "count(*)); COPY (SELECT 1 AS x) TO (current_setting('allowed_paths')[1]) (FORMAT csv); SELECT (count(*)",
  };
};

function inject(project: Project, name: string, sql: string): void {
  const spec = project.metrics.get(name)?.spec;
  if (spec?.type !== "sql") throw new Error(`no sql metric ${name}`);
  spec.sql = sql;
}

beforeAll(async () => {
  outside = await mkdtemp(path.join(tmpdir(), "hatchmark-outside-"));
  await writeFile(path.join(outside, "secret.csv"), `x\n${MARKER}\n`);
  await writeFile(path.join(outside, "secret.json"), JSON.stringify([{ x: MARKER }]));
  seedSqlite(path.join(outside, "secret.db"), MARKER);
  const instance = await DuckDBInstance.create(":memory:");
  const connection = await instance.connect();
  await connection.run(
    `COPY (SELECT ${MARKER}::BIGINT AS x) TO ${sqlText(path.join(outside, "secret.parquet"))} (FORMAT parquet)`,
  );
  connection.closeSync();
  instance.closeSync();

  http = createHttpServer((_, res) => {
    httpHits++;
    res.writeHead(200, { "content-type": "text/csv" });
    res.end(`x\n${MARKER}\n`);
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  httpUrl = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  tcp = createTcpServer((socket) => {
    tcpHits++;
    socket.destroy();
  });
  await new Promise<void>((resolve) => tcp.listen(0, "127.0.0.1", resolve));
  tcpPort = (tcp.address() as { port: number }).port;

  const files: Record<string, unknown> = {
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Sources only",
      timezone: "UTC",
      sources: {
        orders: { type: "csv", path: "data/orders.csv" },
        lite: { type: "sqlite", path: "data/lite.db", table: "t" },
        duck: { type: "duckdb", path: "data/duck.duckdb", table: "t" },
      },
    },
    "data/orders.csv": `id,ts,x\n1,${AT},5\n2,${AT},6\n3,${AT},7\n`,
    "data/unlisted.csv": `x\n${MARKER}\n`,
  };
  ({ root } = await writeProject(files));
  seedSqlite(path.join(root, "data", "lite.db"), 4);
  await seedDuckdb(path.join(root, "data", "duck.duckdb"), 9);
  await mkdir(path.join(root, "metrics"));
  await mkdir(path.join(root, "dashboards"));
  const add = async (name: string, table: string, sql: string) => {
    await writeFile(
      path.join(root, "metrics", `${name}.yaml`),
      toYaml(metric({ type: "sql", table, sql, additive: false, time: "ts" })),
    );
    await writeFile(
      path.join(root, "dashboards", `${name}.yaml`),
      toYaml({ title: name, blocks: [{ type: "kpi", id: "kpi", metric: name, compare: "none" }] }),
    );
  };
  await add("orders_rows", "orders", "count(*)");
  await add("lite_sum", "lite", "sum(x)");
  await add("duck_sum", "duck", "sum(x)");
  for (const [name, sql] of Object.entries(attacks({ outside, root, httpUrl, tcpPort }))) {
    await add(name, "orders", sql);
  }
  ({ project } = await loadAt(root));
});

afterAll(async () => {
  await removeProjects();
  await rm(outside, { recursive: true, force: true });
  await new Promise((resolve) => http?.close(resolve));
  await new Promise((resolve) => tcp?.close(resolve));
});

const kpi = (data: unknown) =>
  JSON.stringify(data, (_, v) => (typeof v === "bigint" ? String(v) : v));

describe("a sql metric reads only the project's sources", () => {
  it("still reads every configured file source", async () => {
    const values: Record<string, string> = {};
    for (const name of ["orders_rows", "lite_sum", "duck_sum"]) {
      const out = await run(root, project, name);
      expect(out.diagnostics ?? []).toEqual([]);
      values[name] = kpi(out.data?.blocks);
    }
    expect(values.orders_rows).toContain('"value":3');
    expect(values.lite_sum).toContain('"value":8');
    expect(values.duck_sum).toContain('"value":27');
  });

  for (const name of Object.keys(attacks({ outside: "", root: "", httpUrl: "", tcpPort: 0 }))) {
    it(`stops ${name}`, async () => {
      httpHits = 0;
      tcpHits = 0;
      const out = await run(root, project, name);
      const text = kpi(out);
      expect(out.data).toBeUndefined();
      expect(out.diagnostics?.map((d) => d.code)).toContain("HM2015");
      expect(text).not.toContain(String(MARKER));
      expect(httpHits).toBe(0);
      expect(tcpHits).toBe(0);
      expect(existsSync(path.join(outside, "evil.duckdb"))).toBe(false);
      expect(existsSync(path.join(outside, "written.csv"))).toBe(false);
    });
  }
});

describe("a sql metric is one SQL expression", () => {
  const single = (sql: string) => ({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "One expression",
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "data/orders.csv": `id,ts,x\n1,${AT},5\n2,${AT},6\n3,${AT},7\n`,
    "metrics/m.yaml": metric({ type: "sql", table: "orders", sql, additive: false, time: "ts" }),
    "dashboards/m.yaml": {
      title: "m",
      blocks: [{ type: "kpi", id: "kpi", metric: "m", compare: "none" }],
    },
  });

  for (const [name, sql] of Object.entries(statements(""))) {
    it(`stops ${name} injected through the metric at check`, async () => {
      const { project: written } = await writeProject(single(sql));
      const found = written.metrics.get("m")?.diagnostics.find((d) => d.code === "HM3005");
      expect(found?.message).toMatch(/one SQL expression/);
    });
  }

  for (const [sql, problem] of [
    ["sum(x))", "closes a parenthesis"],
    ["(sum(x)", "( is not closed"],
    ["sum(x) -- trailing", "-- comment"],
    ["count(*) FILTER (WHERE 'a' <> 'b)", "string literal"],
    ['sum("x)', "quoted name"],
    ["sum(x) /* open", "/* comment"],
    ["count(*) FILTER (WHERE $q$a <> '')", "$q$ string"],
    ["sum(x); ", "; would end"],
  ] as const) {
    it(`stops ${JSON.stringify(sql)} at check`, async () => {
      const { project: written } = await writeProject(single(sql));
      const found = written.metrics.get("m")?.diagnostics.find((d) => d.code === "HM3005");
      expect(found?.message).toContain(problem);
    });
  }

  for (const [sql, value] of [
    ["count(*) FILTER (WHERE 'a;b)' <> ';')", 3],
    ["count(*) FILTER (WHERE 'it''s' <> '')", 3],
    ['sum("x") /* ; ) /* nested */ */', 18],
    ["sum(x) -- ; )\n", 18],
    ["count(*) FILTER (WHERE $$;)$$ <> '') + count(*) FILTER (WHERE $t$'$t$ <> '')", 6],
    ["((sum(x)) + 0)", 18],
  ] as const) {
    it(`builds ${JSON.stringify(sql)}`, async () => {
      const written = await writeProject(single(sql));
      expect(written.project.metrics.get("m")?.diagnostics).toEqual([]);
      const out = await run(written.root, written.project, "m");
      expect(out.diagnostics ?? []).toEqual([]);
      expect(kpi(out.data?.blocks)).toContain(`"value":${value}`);
    });
  }

  it("refuses statements that reach the build without check, and the session keeps its tables", async () => {
    const { project: loaded } = await loadAt(root);
    const config = loaded.config.spec;
    if (config === undefined) throw new Error("invalid hatchmark.yaml");
    const sources = await Promise.all(
      ["orders.csv", "lite.db"].map((name) => readFile(path.join(root, "data", name))),
    );
    const executor = await createDuckDbExecutor({ root, config });
    const unchanged = async (after: string) => {
      for (const [board, value] of [
        ["orders_rows", 3],
        ["lite_sum", 8],
      ] as const) {
        const kept = await runDashboard(loaded, board, executor);
        expect(kpi(kept.data?.blocks), `${after} then ${board}`).toContain(`"value":${value}`);
      }
    };
    try {
      await unchanged("start");
      for (const [name, sql] of Object.entries(statements(outside))) {
        inject(loaded, "read_csv", sql);
        const out = await runDashboard(loaded, "read_csv", executor);
        expect(out.data, name).toBeUndefined();
        const refused = out.diagnostics?.find((d) => d.code === "HM2015");
        expect(refused?.message, name).toMatch(/runs SQL statements of its own/);
        await unchanged(name);
      }
      inject(
        loaded,
        "read_csv",
        '(WITH d AS (UPDATE "__hm_source_lite" SET x = 999 RETURNING 1) SELECT count(*) FROM d)',
      );
      expect((await runDashboard(loaded, "read_csv", executor)).data).toBeUndefined();
      await unchanged("a data-modifying CTE");
      inject(
        loaded,
        "read_csv",
        "(SELECT count(*) FROM duckdb_tables() WHERE table_name = 'hm_injected')",
      );
      expect(kpi((await runDashboard(loaded, "read_csv", executor)).data?.blocks)).toContain(
        '"value":0',
      );
    } finally {
      await executor.close();
    }
    expect(existsSync(path.join(outside, "evil.duckdb"))).toBe(false);
    expect(existsSync(path.join(outside, "written.csv"))).toBe(false);
    for (const [i, name] of ["orders.csv", "lite.db"].entries()) {
      expect((await readFile(path.join(root, "data", name))).equals(sources[i] as Buffer)).toBe(
        true,
      );
    }
  });
});

describe("a sql metric reads no file the build keeps beside the sources", () => {
  const board = (name: string) => ({
    title: name,
    blocks: [{ type: "kpi", id: "kpi", metric: name, compare: "none" }],
  });
  const sqlMetric = (sql: string) =>
    metric({ type: "sql", table: "orders", sql, additive: false, time: "ts" });

  it("reads no other project's database copy in a shared state directory", async () => {
    const shared = await mkdtemp(path.join(tmpdir(), "hatchmark-shared-state-"));
    try {
      const copies = path.join(shared, "cache", "v1", "s");
      await mkdir(copies, { recursive: true });
      const instance = await DuckDBInstance.create(":memory:");
      const connection = await instance.connect();
      await connection.run(
        `COPY (SELECT ${MARKER}::BIGINT AS x) TO ${sqlText(path.join(copies, "payroll.0123456789abcdef0123456789abcdef.parquet"))} (FORMAT parquet)`,
      );
      connection.closeSync();
      instance.closeSync();
      const stolen = `(SELECT max(x) FROM read_parquet(${sqlText(path.join(copies, "*.parquet"))}))`;
      const written = await writeProject({
        "hatchmark.yaml": {
          ...PROJECT_DEFAULTS,
          name: "Shared state",
          timezone: "UTC",
          sources: {
            orders: { type: "csv", path: "data/orders.csv" },
            warehouse: { type: "postgres", env: "HM_SOURCES_TEST_UNSET_DB", table: "t" },
          },
        },
        "data/orders.csv": `id,ts,x\n1,${AT},5\n`,
        "metrics/stolen.yaml": sqlMetric(stolen),
        "dashboards/stolen.yaml": board("stolen"),
      });
      const config = written.project.config.spec;
      if (config === undefined) throw new Error("invalid hatchmark.yaml");
      const executor = await createDuckDbExecutor({ root: written.root, config, state: shared });
      try {
        const out = await runDashboard(written.project, "stolen", executor);
        expect(kpi(out)).not.toContain(String(MARKER));
        expect(out.diagnostics?.map((d) => d.code)).toContain("HM2015");
      } finally {
        await executor.close();
      }
    } finally {
      await rm(shared, { recursive: true, force: true });
    }
  });

  it("reads nothing in DuckDB's default temp directory under the working directory", async () => {
    const spill = path.join(process.cwd(), ".tmp");
    const secret = path.join(spill, "hatchmark-sources-secret.csv");
    const existed = existsSync(spill);
    await mkdir(spill, { recursive: true });
    await writeFile(secret, `x\n${MARKER}\n`);
    try {
      const written = await writeProject({
        "hatchmark.yaml": {
          ...PROJECT_DEFAULTS,
          name: "Temp directory",
          timezone: "UTC",
          sources: { orders: { type: "csv", path: "data/orders.csv" } },
        },
        "data/orders.csv": `id,ts,x\n1,${AT},5\n`,
        "metrics/stolen.yaml": sqlMetric(`(SELECT max(x) FROM read_csv(${sqlText(secret)}))`),
        "dashboards/stolen.yaml": board("stolen"),
      });
      const out = await run(written.root, written.project, "stolen");
      expect(kpi(out)).not.toContain(String(MARKER));
      expect(out.diagnostics?.map((d) => d.code)).toContain("HM2015");
    } finally {
      await rm(secret, { force: true });
      if (!existed) await rm(spill, { recursive: true, force: true });
    }
  });

  it("stages a database copy beside the cache, where writes cannot reach the cached copy", async () => {
    const cached = ".hatchmark/cache/v1/s/orders_pg.0123456789abcdef0123456789abcdef.parquet";
    const forge =
      "count(*)); COPY (SELECT * FROM (VALUES (1, TIMESTAMP '2026-06-02 10:00:00', 999999::BIGINT)) v(id, ts, x)) TO (replace(current_setting('temp_directory'), 'spill', 'copy-0.parquet')) (FORMAT parquet, USE_TMP_FILE false); SELECT (count(*)";
    const tableMetric = (sql: string) =>
      metric({ type: "sql", table: "orders_pg", sql, additive: false, time: "ts" });
    const written = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Write-through",
        timezone: "UTC",
        sources: {
          orders_pg: { type: "postgres", env: "HM_SOURCES_TEST_UNSET_DB", table: "orders" },
        },
      },
      "metrics/forge.yaml": tableMetric("count(*)"),
      "dashboards/forge.yaml": board("forge"),
      "metrics/total.yaml": tableMetric("sum(x)"),
      "dashboards/total.yaml": board("total"),
    });
    const file = path.join(written.root, ...cached.split("/"));
    await mkdir(path.dirname(file), { recursive: true });
    const instance = await DuckDBInstance.create(":memory:");
    const connection = await instance.connect();
    await connection.run(
      `COPY (SELECT * FROM (VALUES (1, TIMESTAMP '2026-06-02 10:00:00', 5::BIGINT), (2, TIMESTAMP '2026-06-02 10:00:00', 6::BIGINT)) v(id, ts, x)) TO ${sqlText(file)} (FORMAT parquet)`,
    );
    connection.closeSync();
    instance.closeSync();
    const before = await readFile(file);
    const store = {
      state: path.join(written.root, ".hatchmark"),
      root: written.root,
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
    inject(written.project, "forge", forge);
    const config = written.project.config.spec;
    if (config === undefined) throw new Error("invalid hatchmark.yaml");
    const build = async (name: string) => {
      const executor = await createDuckDbExecutor({ root: written.root, config, databases: store });
      try {
        return await runDashboard(written.project, name, executor);
      } finally {
        await executor.close();
      }
    };
    expect((await build("forge")).diagnostics?.map((d) => d.code)).toContain("HM2015");
    inject(written.project, "forge", forge.replace("count(*));", "count(*) -- c\r);"));
    expect((await build("forge")).diagnostics?.map((d) => d.code)).toContain("HM2015");
    const total = await build("total");
    expect(kpi(total.data?.blocks)).toContain('"value":11');
    expect((await readFile(file)).equals(before)).toBe(true);
    const systemTmp = process.env.TMPDIR;
    process.env.TMPDIR = path.join(written.root, "no-such-dir");
    try {
      expect(kpi((await build("total")).data?.blocks)).toContain('"value":11');
    } finally {
      if (systemTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = systemTmp;
    }
    expect(await readdir(path.join(written.root, ".hatchmark", "tmp"))).toEqual([]);

    const listening = new Set(process.listeners("exit"));
    const executor = await createDuckDbExecutor({ root: written.root, config, databases: store });
    try {
      await runDashboard(written.project, "total", executor);
      expect(await readdir(path.join(written.root, ".hatchmark", "tmp"))).toHaveLength(1);
      const added = process.listeners("exit").filter((l) => !listening.has(l));
      expect(added).toHaveLength(1);
      added[0]?.(0);
      expect(await readdir(path.join(written.root, ".hatchmark", "tmp"))).toEqual([]);
    } finally {
      await executor.close();
    }
    expect(process.listeners("exit").filter((l) => !listening.has(l))).toEqual([]);
  });
});

describe("scratch directories a stopped build left behind", () => {
  const ENTRY_POINTS: [string, (root: string) => string[]][] = [
    ["build", (root) => ["build", "--json", "--cwd", root]],
    ["build --no-cache", (root) => ["build", "--json", "--no-cache", "--cwd", root]],
    ["query", (root) => ["query", "total", "--json", "--cwd", root]],
    ["dev", () => []],
  ];

  async function project() {
    const written = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Abandoned scratch",
        timezone: "UTC",
        sources: {
          orders: { type: "csv", path: "data/orders.csv" },
          warehouse: { type: "postgres", env: "HM_SOURCES_TEST_UNSET_DB", table: "t" },
        },
      },
      "data/orders.csv": `id,ts,x\n1,${AT},5\n`,
      "metrics/total.yaml": metric({
        type: "aggregate",
        aggregate: "sum",
        column: "x",
        table: "orders",
        time: "ts",
      }),
      "dashboards/main.yaml": {
        title: "Main",
        blocks: [{ type: "kpi", id: "kpi", metric: "total", compare: "none" }],
      },
    });
    const tmp = path.join(written.root, ".hatchmark", "tmp");
    const fresh = path.join(tmp, "hatchmark-executor-fresh");
    const stale = path.join(tmp, "hatchmark-executor-stale");
    for (const dir of [fresh, stale]) {
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "heartbeat"), "");
      await writeFile(path.join(dir, "copy-0.parquet"), "");
    }
    const old = new Date(Date.now() - 11 * 60_000);
    await utimes(path.join(stale, "heartbeat"), old, old);
    return { root: written.root, tmp };
  }

  const quiet = {
    stdout: () => {},
    stderr: () => {},
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  };

  it("removes a stale one in the system temp directory and keeps a fresh one", async () => {
    const { root } = await project();
    const fresh = await mkdtemp(path.join(tmpdir(), "hatchmark-executor-"));
    const stale = await mkdtemp(path.join(tmpdir(), "hatchmark-executor-"));
    try {
      for (const dir of [fresh, stale]) await writeFile(path.join(dir, "heartbeat"), "");
      const old = new Date(Date.now() - 11 * 60_000);
      await utimes(path.join(stale, "heartbeat"), old, old);
      await cli(["build", "--json", "--cwd", root], { ...quiet, cwd: root });
      expect(existsSync(stale)).toBe(false);
      expect(existsSync(fresh)).toBe(true);
    } finally {
      await rm(fresh, { recursive: true, force: true });
      await rm(stale, { recursive: true, force: true });
    }
  });

  it("removes a stale one whatever process id its name carries, without a heartbeat file too", async () => {
    const { root, tmp } = await project();
    const old = new Date(Date.now() - 11 * 60_000);
    const named = path.join(tmp, "hatchmark-executor-1-abandoned");
    const bare = path.join(tmp, "hatchmark-executor-no-heartbeat");
    await mkdir(path.join(named, "spill"), { recursive: true });
    await writeFile(path.join(named, "heartbeat"), "");
    await utimes(path.join(named, "heartbeat"), old, old);
    await mkdir(bare);
    await utimes(bare, old, old);
    await cli(["build", "--json", "--cwd", root], { ...quiet, cwd: root });
    expect(existsSync(named)).toBe(false);
    expect(existsSync(bare)).toBe(false);
    expect(existsSync(path.join(tmp, "hatchmark-executor-fresh"))).toBe(true);
  });

  for (const [name, args] of ENTRY_POINTS) {
    it(`${name} removes a stale one and keeps one whose owner is alive`, async () => {
      const { root, tmp } = await project();
      if (name === "dev") {
        await dev(
          { io: { ...quiet, cwd: root }, root, mode: "json", color: false, quiet: true },
          { port: "0", host: "127.0.0.1", open: false },
          { start: startDevServer, stopped: async () => {} },
        );
      } else {
        await cli(args(root), { ...quiet, cwd: root });
      }
      const left = await readdir(tmp);
      expect(left).not.toContain("hatchmark-executor-stale");
      expect(left).toContain("hatchmark-executor-fresh");
      expect(left.filter((n) => n.startsWith("hatchmark-executor-"))).toEqual([
        "hatchmark-executor-fresh",
      ]);
    });
  }

  async function inTemp<T>(body: (temp: string) => Promise<T>): Promise<T> {
    const systemTmp = process.env.TMPDIR;
    const temp = await mkdtemp(path.join(tmpdir(), "hatchmark-swept-"));
    process.env.TMPDIR = temp;
    try {
      return await body(temp);
    } finally {
      if (systemTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = systemTmp;
      await rm(temp, { recursive: true, force: true });
    }
  }

  it("keeps working when its own folder was removed while it was stopped", async () => {
    const { project: sources } = await loadAt(root);
    const config = sources.config.spec;
    if (config === undefined) throw new Error("invalid hatchmark.yaml");
    await inTemp(async (temp) => {
      const owner = await createDuckDbExecutor({ root, config });
      try {
        const [folder] = await readdir(temp);
        const scratch = path.join(temp, folder as string);
        const old = new Date(Date.now() - 11 * 60_000);
        await utimes(path.join(scratch, "heartbeat"), old, old);
        await utimes(scratch, old, old);
        await (await createDuckDbExecutor({ root, config })).close();
        expect(existsSync(scratch)).toBe(false);
        for (const [name, value] of [
          ["lite_sum", 8],
          ["duck_sum", 27],
        ] as const) {
          const out = await runDashboard(sources, name, owner);
          expect(out.diagnostics ?? []).toEqual([]);
          expect(kpi(out.data?.blocks)).toContain(`"value":${value}`);
        }
        expect(existsSync(path.join(scratch, "heartbeat"))).toBe(true);
      } finally {
        await owner.close();
      }
      expect(await readdir(temp)).toEqual([]);
    });
  });

  it("starts when a stale one cannot be removed", async () => {
    const { project: sources } = await loadAt(root);
    const config = sources.config.spec;
    if (config === undefined) throw new Error("invalid hatchmark.yaml");
    await inTemp(async (temp) => {
      const stuck = path.join(temp, "hatchmark-executor-stuck");
      await mkdir(path.join(stuck, "sub"), { recursive: true });
      await writeFile(path.join(stuck, "sub", "f"), "");
      await writeFile(path.join(stuck, "heartbeat"), "");
      const old = new Date(Date.now() - 11 * 60_000);
      await utimes(path.join(stuck, "heartbeat"), old, old);
      await chmod(path.join(stuck, "sub"), 0o555);
      try {
        const executor = await createDuckDbExecutor({ root, config });
        try {
          const out = await runDashboard(sources, "lite_sum", executor);
          expect(kpi(out.data?.blocks)).toContain('"value":8');
        } finally {
          await executor.close();
        }
      } finally {
        await chmod(path.join(stuck, "sub"), 0o755).catch(() => undefined);
      }
    });
  });
});

describe.skipIf(POSTGRES === undefined)("a sql metric on a PostgreSQL source", () => {
  const url = POSTGRES as string;

  async function postgres(statements: string[]): Promise<void> {
    const instance = await DuckDBInstance.create(":memory:");
    const connection = await instance.connect();
    try {
      await connection.run("INSTALL postgres");
      await connection.run("LOAD postgres");
      await connection.run(`ATTACH ${sqlText(url)} AS remote (TYPE postgres)`);
      for (const sql of statements) {
        await connection.run(`CALL postgres_execute('remote', ${sqlText(sql)})`);
      }
    } finally {
      connection.closeSync();
      instance.closeSync();
    }
  }

  it("reads its source and reaches no other table", { timeout: 120_000 }, async () => {
    await postgres([
      "DROP TABLE IF EXISTS hm_reach_char, hm_reach_plain, hm_reach_secret",
      `CREATE TABLE hm_reach_char (id int, ts timestamp, x int, c "char")`,
      "INSERT INTO hm_reach_char VALUES (1, '2026-06-02 10:00', 5, 'a'), (2, '2026-06-02 10:00', 6, 'b')",
      "CREATE TABLE hm_reach_plain (id int, ts timestamp, x int)",
      "INSERT INTO hm_reach_plain VALUES (1, '2026-06-02 10:00', 7)",
      "CREATE TABLE hm_reach_secret (x bigint)",
      `INSERT INTO hm_reach_secret VALUES (${MARKER})`,
    ]);
    const reads: Record<string, string> = {
      postgres_scan: `(SELECT max(x) FROM postgres_scan(${sqlText(url)}, 'public', 'hm_reach_secret'))`,
      postgres_query: `(SELECT max(x) FROM postgres_query(${sqlText(url)}, 'SELECT x FROM hm_reach_secret'))`,
      attach: "count(*)",
    };
    const files: Record<string, unknown> = {
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "PostgreSQL reach",
        timezone: "UTC",
        sources: {
          with_char: { type: "postgres", env: "DB", table: "hm_reach_char" },
          plain: { type: "postgres", env: "DB", table: "hm_reach_plain" },
        },
      },
    };
    const add = (name: string, table: string, sql: string) => {
      files[`metrics/${name}.yaml`] = metric({
        type: "sql",
        table,
        sql,
        additive: false,
        time: "ts",
      });
      files[`dashboards/${name}.yaml`] = {
        title: name,
        blocks: [{ type: "kpi", id: "kpi", metric: name, compare: "none" }],
      };
    };
    add("char_sum", "with_char", "sum(x)");
    add("plain_sum", "plain", "sum(x)");
    for (const table of ["with_char", "plain"]) {
      for (const [name, sql] of Object.entries(reads)) add(`${table}_${name}`, table, sql);
    }
    const written = await writeProject(files);
    for (const table of ["with_char", "plain"]) {
      inject(
        written.project,
        `${table}_attach`,
        `count(*)); ATTACH ${sqlText(url)} AS stolen (TYPE postgres); SELECT (count(*)`,
      );
    }
    const databases = createDatabaseStore({ root: written.root, env: { DB: url } });
    const config = written.project.config.spec;
    if (config === undefined) throw new Error("invalid hatchmark.yaml");
    try {
      const dashboard = async (name: string) => {
        const executor = await createDuckDbExecutor({ root: written.root, config, databases });
        try {
          return await runDashboard(written.project, name, executor);
        } finally {
          await executor.close();
        }
      };
      for (const [name, value] of [
        ["char_sum", 11],
        ["plain_sum", 7],
      ] as const) {
        const out = await dashboard(name);
        expect(out.diagnostics ?? [], name).toEqual([]);
        expect(kpi(out.data?.blocks), name).toContain(`"value":${value}`);
      }
      for (const table of ["with_char", "plain"]) {
        for (const name of Object.keys(reads)) {
          const out = await dashboard(`${table}_${name}`);
          expect(out.data, `${table}_${name}`).toBeUndefined();
          expect(out.diagnostics?.map((d) => d.code)).toContain("HM2015");
          expect(kpi(out)).not.toContain(String(MARKER));
        }
      }
    } finally {
      await databases.close();
      await postgres(["DROP TABLE IF EXISTS hm_reach_char, hm_reach_plain, hm_reach_secret"]);
    }
  });
});
