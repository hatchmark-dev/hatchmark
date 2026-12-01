import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, describe, expect, it, vi } from "vitest";
import { runDashboard } from "../../src/compiler/index.js";
import {
  createDatabaseStore,
  createDuckDbExecutor,
  nodeProjectHost,
} from "../../src/node/index.js";
import { type DatabaseSource, loadProject, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";
import {
  expectSeedDashboard,
  SEED_DASHBOARDS,
  SEED_METRICS,
  SEED_QUERY,
  seedEvents,
} from "./posthog-fixture.js";

vi.setConfig({ testTimeout: 180_000 });

const KEY = process.env.POSTHOG_CI_API_KEY ?? "";
const PROJECT = Number(process.env.POSTHOG_CI_PROJECT_ID ?? "");
const HOST = process.env.POSTHOG_CI_HOST || "https://us.posthog.com";
const LIVE = KEY !== "" && Number.isInteger(PROJECT) && PROJECT > 0;
const ENV = { POSTHOG_KEY: KEY };

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function tempDir() {
  const root = await mkdtemp(path.join(tmpdir(), "hm-posthog-live-"));
  roots.push(root);
  return root;
}

const source = (query: string) =>
  ({ type: "posthog", env: "POSTHOG_KEY", host: HOST, project: PROJECT, query }) as DatabaseSource;

async function copy(query: string, env: Record<string, string> = ENV) {
  const root = await tempDir();
  const store = createDatabaseStore({ root, env });
  try {
    const copied = await store.copy("live", source(query));
    return path.join(root, copied.file);
  } finally {
    await store.close();
  }
}

async function read(file: string, select: string) {
  const instance = await DuckDBInstance.create(":memory:");
  const connection = await instance.connect();
  try {
    await connection.run("SET TimeZone = 'UTC'");
    const reader = await connection.runAndReadAll(`SELECT ${select} FROM read_parquet('${file}')`);
    return {
      types: reader.columnTypes().map(String),
      rows: reader.getRows().map((r) => r.map((v) => (typeof v === "bigint" ? String(v) : v))),
    };
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

const failure = (query: string, env: Record<string, string> = ENV) =>
  copy(query, env).then(
    () => undefined,
    (error: unknown) => error as { code: string; message: string },
  );

describe.skipIf(!LIVE)("posthog live", () => {
  it("copies ClickHouse values exactly: 64-bit integers, wide decimals, NaN, instants and arrays", async () => {
    const file = await copy(`SELECT
  toDate('2026-11-01') AS day,
  toUInt64('18446744073709551615') AS big,
  toInt64('-9223372036854775808') AS small,
  toDecimal128('12345678901234567.89', 2) AS amount,
  toFloat64('nan') AS ratio,
  toFloat64('0.1') AS tenth,
  toDateTime64('2026-03-08 06:30:00.123456', 6, 'UTC') AS at,
  toTimeZone(toDateTime64('2026-03-08 07:30:00', 6, 'UTC'), 'America/New_York') AS local_at,
  ['a', 'b'] AS tags,
  CAST(NULL AS Nullable(Int64)) AS gap,
  true AS paid,
  'naïve ☕' AS text`);
    const { rows } = await read(
      file,
      'CAST(day AS VARCHAR), CAST(big AS VARCHAR), CAST(small AS VARCHAR), CAST(amount AS VARCHAR), CAST(ratio AS VARCHAR), CAST(tenth AS VARCHAR), epoch_us("at"), epoch_us(local_at), tags, gap, paid, "text"',
    );
    expect(rows).toEqual([
      [
        "2026-11-01",
        "18446744073709551615",
        "-9223372036854775808",
        "12345678901234567.89",
        "nan",
        "0.1",
        String(Date.parse("2026-03-08T06:30:00.123Z") * 1000 + 456),
        String(Date.parse("2026-03-08T07:30:00Z") * 1000),
        "['a','b']",
        null,
        true,
        "naïve ☕",
      ],
    ]);
  });

  it("reads 49,999 rows and refuses 50,000 instead of cutting them short", async () => {
    const full = await copy("SELECT number AS n FROM numbers(49999)");
    expect((await read(full, "count(*), sum(n)")).rows).toEqual([
      ["49999", String((49998 * 49999) / 2)],
    ]);
    const over = await failure("SELECT number AS n FROM numbers(50000)");
    expect(over?.code).toBe("HM2051");
    expect(over?.message).toMatch(/more than 49,999 rows/);
  });

  it("reports a query PostHog rejects and a refused key, without printing the key", async () => {
    const rejected = await failure("SELECT no_such_column FROM events");
    expect(rejected?.code).toBe("HM2051");
    expect(rejected?.message).toMatch(/fails in PostHog/);
    const wrong = `phx_${"0".repeat(43)}`;
    const refused = await failure("SELECT 1 AS a", { POSTHOG_KEY: wrong });
    expect(refused?.code).toBe("HM2041");
    expect(refused?.message).not.toContain(wrong);
  });

  it("matches the seeded signups: groups, distinct users, revenue and New York days", async () => {
    const root = await tempDir();
    const files: Record<string, unknown> = {
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Product",
        timezone: "America/New_York",
        sources: {
          daily: { ...source(SEED_QUERY), freshness: { through: "as_of" } },
        },
      },
      ...Object.fromEntries(Object.entries(SEED_METRICS).map(([n, m]) => [`metrics/${n}.yaml`, m])),
      ...Object.fromEntries(
        Object.entries(SEED_DASHBOARDS).map(([n, d]) => [`dashboards/${n}.yaml`, d]),
      ),
    };
    for (const [file, body] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), toYaml(body));
    }
    const { project } = await loadProject(nodeProjectHost(root, ENV));
    const config = project?.config.spec;
    if (project === undefined || config === undefined) throw new Error("invalid project");
    const databases = createDatabaseStore({ root, env: ENV });
    const executor = await createDuckDbExecutor({ root, config, databases });
    try {
      const built = await runDashboard(project, "signups", executor);
      expect(built.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      const table = built.data?.blocks.find((b) => b.id === "by_plan") as
        | { total?: { values: Record<string, unknown> } }
        | undefined;
      expect(
        table?.total?.values.signups,
        "the test project holds the seeded signups: run packages/hatchmark/scripts/posthog-seed.ts once",
      ).toBe(seedEvents().length);
      expectSeedDashboard(built.data?.blocks);
    } finally {
      await executor.close();
      await databases.close();
    }
  });
});
