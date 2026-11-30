import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { afterAll } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { runDashboard } from "../../src/compiler/index.js";
import {
  createDatabaseStore,
  createDuckDbExecutor,
  nodeProjectHost,
} from "../../src/node/index.js";
import { loadProject, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";

export const PROJECT = process.env.BQ_PROJECT ?? "";
export const DATASET = process.env.BQ_DATASET ?? "hatchmark_ci";
export const TOKEN = process.env.HM_TEST_BIGQUERY_TOKEN ?? "";
export const LIVE = PROJECT !== "" && TOKEN !== "";

export const lit = (s: string) => `'${s.replaceAll("'", "''")}'`;
export const plain = (v: unknown) =>
  JSON.parse(JSON.stringify(v, (_, x) => (typeof x === "bigint" ? String(x) : x))) as unknown;

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

export async function tempDir(prefix = "hm-bq-"): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

export const RUN = `${process.env.GITHUB_RUN_ID ?? "local"}_${process.env.GITHUB_RUN_ATTEMPT ?? "1"}_${process.pid}`;

export class Sandbox {
  private readonly created: string[] = [];

  private constructor(
    private readonly instance: DuckDBInstance,
    private readonly connection: DuckDBConnection,
  ) {}

  static async open(): Promise<Sandbox> {
    const instance = await DuckDBInstance.create(":memory:", { allow_persistent_secrets: "false" });
    const connection = await instance.connect();
    await connection.run("INSTALL bigquery FROM community");
    await connection.run("LOAD bigquery");
    await connection.run(
      `CREATE SECRET hm_fixture (TYPE bigquery, SCOPE ${lit(`bq://${PROJECT}`)}, ACCESS_TOKEN ${lit(TOKEN)})`,
    );
    await connection.run(
      `ATTACH ${lit(`project=${PROJECT}`)} AS fixture (TYPE bigquery, SECRET hm_fixture)`,
    );
    return new Sandbox(instance, connection);
  }

  name(suffix: string): string {
    return `${DATASET}.hm_${RUN}_${suffix}`;
  }

  async execute(sql: string): Promise<void> {
    await this.connection.run(`CALL bigquery_execute('fixture', ${lit(sql)})`);
  }

  async table(suffix: string, select: string, clauses = ""): Promise<string> {
    const name = this.name(suffix);
    this.created.push(`TABLE \`${PROJECT}.${name}\``);
    await this.execute(
      `CREATE OR REPLACE TABLE \`${PROJECT}.${name}\` ${clauses} OPTIONS (expiration_timestamp = TIMESTAMP_ADD(CURRENT_TIMESTAMP(), INTERVAL 1 DAY)) AS ${select}`,
    );
    return name;
  }

  async view(suffix: string, select: string): Promise<string> {
    const name = this.name(suffix);
    this.created.unshift(`VIEW \`${PROJECT}.${name}\``);
    await this.execute(
      `CREATE OR REPLACE VIEW \`${PROJECT}.${name}\` OPTIONS (expiration_timestamp = TIMESTAMP_ADD(CURRENT_TIMESTAMP(), INTERVAL 1 DAY)) AS ${select}`,
    );
    return name;
  }

  async query(sql: string): Promise<unknown[][]> {
    const reader = await this.connection.runAndReadAll(
      `SELECT * FROM bigquery_query('fixture', ${lit(sql)})`,
    );
    return plain(reader.getRows()) as unknown[][];
  }

  async exists(name: string): Promise<boolean> {
    const [dataset, table] = name.split(".");
    const rows = await this.query(
      `SELECT COUNT(*) FROM \`${PROJECT}.${dataset}\`.INFORMATION_SCHEMA.TABLES WHERE table_name = '${table}'`,
    );
    return Number(rows[0]?.[0]) > 0;
  }

  async close(): Promise<void> {
    for (const object of this.created.splice(0)) {
      await this.execute(`DROP ${object.replace(" ", " IF EXISTS ")}`).catch(() => undefined);
    }
    this.connection.closeSync();
    this.instance.closeSync();
  }
}

export const metric = (body: Record<string, unknown>) => ({
  label: "Metric",
  format: { type: "number" },
  better: "up",
  ...body,
});

export const ALL_TIME = { asOf: "2026-11-01", range: "all_time", compare: "none" };

export async function project(
  source: Record<string, unknown>,
  metrics: Record<string, unknown>,
  dashboards: Record<string, unknown>,
  timezone = "America/New_York",
): Promise<string> {
  const root = await tempDir();
  const files: Record<string, unknown> = {
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Shop",
      timezone,
      sources: {
        sales: {
          type: "bigquery",
          env: "HM_BQ_CREDENTIAL",
          project: PROJECT === "" ? "acme-analytics" : PROJECT,
          freshness: { through: "as_of" },
          ...source,
        },
      },
    },
    ...Object.fromEntries(Object.entries(metrics).map(([n, m]) => [`metrics/${n}.yaml`, m])),
    ...Object.fromEntries(Object.entries(dashboards).map(([n, d]) => [`dashboards/${n}.yaml`, d])),
  };
  for (const [file, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), toYaml(body));
  }
  return root;
}

export const credential = (value: string = TOKEN) => ({ HM_BQ_CREDENTIAL: value });

export async function dashboard(
  root: string,
  name: string,
  env: Record<string, string | undefined> = credential(),
) {
  const { project: loaded } = await loadProject(nodeProjectHost(root, env));
  const config = loaded?.config.spec;
  if (loaded === undefined || config === undefined) throw new Error("invalid project");
  const databases = createDatabaseStore({ root, env });
  const executor = await createDuckDbExecutor({ root, config, databases });
  try {
    return await runDashboard(loaded, name, executor);
  } finally {
    await executor.close();
    await databases.close();
  }
}

export const errors = (r: { diagnostics: { severity: string; code: string; message: string }[] }) =>
  r.diagnostics.filter((d) => d.severity === "error").map((d) => `${d.code} ${d.message}`);

export async function cliRun(
  root: string,
  args: string[],
  env: Record<string, string | undefined>,
) {
  let stdout = "";
  let stderr = "";
  const code = await cli([...args, "--cwd", root], {
    stdout: (t) => {
      stdout += t;
    },
    stderr: (t) => {
      stderr += t;
    },
    cwd: root,
    env,
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, stdout, stderr, all: stdout + stderr };
}
