import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import type { TableData } from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, describe, expect, it, vi } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { runDashboard } from "../../src/compiler/index.js";
import {
  createDatabaseStore,
  createDuckDbExecutor,
  nodeProjectHost,
} from "../../src/node/index.js";
import { columnType } from "../../src/node/posthog.js";
import { type DatabaseSource, loadProject, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";
import { certificates, closeFakes, fake, fakeTls, type Seen, testProxy } from "./ambient.fakes.js";

vi.setConfig({ testTimeout: 60_000 });

const KEY = "phx_hmTestKey0123456789abcdefABCDEF";
const ENV = { POSTHOG_KEY: KEY };

const roots: string[] = [];
afterAll(async () => {
  await closeFakes();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const queryOf = (seen: Seen): string => JSON.parse(seen.body || "{}").query?.query ?? "";
const isProbe = (seen: Seen) => /\) LIMIT 0$/.test(queryOf(seen));
const json = (body: unknown, status = 200) => ({
  status,
  body: JSON.stringify(body),
  headers: { "content-type": "application/json" },
});

const table = (types: [string, string][], rows: unknown[][]) => (seen: Seen) =>
  isProbe(seen)
    ? json({ results: [], types, columns: types.map((t) => t[0]) })
    : json({
        results: rows,
        types: types.map(([name, type]) => {
          const read = columnType(type);
          return [name, "text" in read && read.text ? "Nullable(String)" : type];
        }),
        columns: types.map((t) => t[0]),
        hasMore: false,
      });

const source = (host: string) =>
  ({
    type: "posthog",
    env: "POSTHOG_KEY",
    host,
    project: 42,
    query: "SELECT * FROM daily",
  }) as DatabaseSource;

async function tempDir() {
  const root = await mkdtemp(path.join(tmpdir(), "hm-posthog-attacks-"));
  roots.push(root);
  return root;
}

async function attempt(from: DatabaseSource, env: Record<string, string> = ENV) {
  const store = createDatabaseStore({ root: await tempDir(), env });
  try {
    await store.copy("daily", from);
    return undefined;
  } catch (error) {
    return error as { code: string; message: string; help?: string };
  } finally {
    await store.close();
  }
}

const metric = (body: Record<string, unknown>) => ({
  label: "Metric",
  format: { type: "number" },
  better: "up",
  ...body,
});

async function project(
  posthog: DatabaseSource,
  metrics: Record<string, unknown>,
  dashboards: Record<string, unknown>,
  extra: Record<string, string> = {},
) {
  const root = await tempDir();
  const files: Record<string, unknown> = {
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Product",
      timezone: "America/New_York",
      sources: { daily: { freshness: { through: "as_of" }, ...posthog } },
    },
    ...Object.fromEntries(Object.entries(metrics).map(([n, m]) => [`metrics/${n}.yaml`, m])),
    ...Object.fromEntries(Object.entries(dashboards).map(([n, d]) => [`dashboards/${n}.yaml`, d])),
  };
  for (const [file, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), toYaml(body));
  }
  for (const [file, text] of Object.entries(extra)) await writeFile(path.join(root, file), text);
  return root;
}

async function cliRun(root: string, args: string[]) {
  let all = "";
  const code = await cli([...args, "--cwd", root], {
    stdout: (t) => {
      all += t;
    },
    stderr: (t) => {
      all += t;
    },
    cwd: root,
    env: ENV,
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, all };
}

async function filesUnder(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const at = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await filesUnder(at)));
    else found.push(at);
  }
  return found;
}

const allTime = { asOf: "2026-11-30", range: "all_time", compare: "none" };

describe("posthog key", () => {
  it("is not printed when a JSON error echoes it in a field other than detail", async () => {
    const server = await fake(() =>
      json({ type: "validation_error", code: "x", attr: `Bearer ${KEY}` }, 400),
    );
    const error = await attempt(source(server.url));
    expect(error?.code).toBe("HM2051");
    expect(error?.message).not.toContain(KEY);
  });

  it("is never written to the built site or the cache", async () => {
    const server = await fake(
      table(
        [
          ["day", "Date"],
          ["signups", "UInt64"],
        ],
        [["2026-11-01", "3"]],
      ),
    );
    const root = await project(
      source(server.url),
      {
        signups: metric({
          type: "aggregate",
          table: "daily",
          aggregate: "sum",
          column: "signups",
          time: "day",
        }),
      },
      { d: { title: "D", period: allTime, blocks: [{ type: "kpi", id: "k", metric: "signups" }] } },
    );
    const built = await cliRun(root, ["build", "--json"]);
    expect(built.code, built.all).toBe(0);
    expect(built.all).not.toContain(KEY);
    for (const file of await filesUnder(root)) {
      expect((await readFile(file)).toString("latin1").includes(KEY), file).toBe(false);
    }
  });
});

describe("posthog egress", () => {
  it("does not follow a redirect to another host", async () => {
    const other = await fake(() => json({ results: [], types: [], columns: [] }));
    const server = await fake(() => ({
      status: 307,
      headers: { location: `${other.url}/api/projects/42/query/` },
    }));
    const error = await attempt(source(server.url));
    expect(error?.code).toBe("HM2041");
    expect(other.log).toHaveLength(0);
  });

  it("sends an http host through http_proxy, and NO_PROXY bypasses it", async () => {
    const target = await fake(table([["a", "Int32"]], [[1]]));
    const proxy = await testProxy();
    expect(await attempt(source(target.url), { ...ENV, http_proxy: proxy.url })).toBeUndefined();
    expect(proxy.log.map((l) => l.line.split(" ")[0])).toEqual(["POST", "POST"]);
    const bypass = await attempt(source(target.url), {
      ...ENV,
      http_proxy: proxy.url,
      NO_PROXY: "127.0.0.1",
    });
    expect(bypass).toBeUndefined();
    expect(proxy.log).toHaveLength(2);
  });

  it("refuses an untrusted certificate, and trusts it through HATCHMARK_CA_FILE", async () => {
    const tls = await certificates();
    const server = await fakeTls(tls, table([["a", "Int32"]], [[1]]));
    const untrusted = await attempt(source(server.url));
    expect(untrusted?.code).toBe("HM2041");
    expect(server.log).toHaveLength(0);
    expect(
      await attempt(source(server.url), { ...ENV, HATCHMARK_CA_FILE: tls.ca }),
    ).toBeUndefined();
    expect(server.log).toHaveLength(2);
  });

  it("tunnels an https host through HTTPS_PROXY", async () => {
    const tls = await certificates();
    const server = await fakeTls(tls, table([["a", "Int32"]], [[1]]));
    const proxy = await testProxy();
    const reply = await attempt(source(server.url), {
      ...ENV,
      HTTPS_PROXY: proxy.url,
      HATCHMARK_CA_FILE: tls.ca,
    });
    expect(reply).toBeUndefined();
    expect(proxy.log.map((l) => l.line)).toEqual([
      `CONNECT ${server.host}`,
      `CONNECT ${server.host}`,
    ]);
  });
});

describe("posthog numbers", () => {
  it("matches an oracle for 49,999 rows: groups, NULL and empty-string groups and the total", async () => {
    const plans = [null, "", "pro", "free", "Pro"];
    const rows: unknown[][] = [];
    const oracle = new Map<string | null, bigint>();
    for (let i = 0; i < 49_999; i++) {
      const plan = plans[i % plans.length] ?? null;
      const amount = BigInt(i % 7 === 0 ? "9007199254740993" : String(i));
      rows.push([`2026-11-0${1 + (i % 9)}`, plan, String(amount)]);
      oracle.set(plan, (oracle.get(plan) ?? 0n) + amount);
    }
    const server = await fake(
      table(
        [
          ["day", "Date"],
          ["plan", "Nullable(String)"],
          ["amount", "Decimal(38, 0)"],
        ],
        rows,
      ),
    );
    const root = await project(
      source(server.url),
      {
        amount: metric({
          type: "aggregate",
          table: "daily",
          aggregate: "sum",
          column: "amount",
          time: "day",
        }),
      },
      {
        d: {
          title: "D",
          period: allTime,
          blocks: [{ type: "table", id: "t", by: ["plan"], metrics: ["amount"] }],
        },
      },
    );
    const { project: loaded } = await loadProject(nodeProjectHost(root, ENV));
    const config = loaded?.config.spec;
    if (loaded === undefined || config === undefined) throw new Error("invalid project");
    const databases = createDatabaseStore({ root, env: ENV });
    const executor = await createDuckDbExecutor({ root, config, databases });
    try {
      const built = await runDashboard(loaded, "d", executor);
      expect(built.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      const block = built.data?.blocks.find((b) => b.id === "t") as TableData;
      const groups = block.rows.filter((r) => r.kind === undefined);
      expect(groups.length).toBe(oracle.size);
      for (const [plan, sum] of oracle) {
        const row = groups.find((r) => r.keys[0] === plan);
        expect(String(row?.values.amount), String(plan)).toBe(String(Number(sum)));
      }
      const total = [...oracle.values()].reduce((a, b) => a + b, 0n);
      expect(String(block.total?.values.amount)).toBe(String(Number(total)));
    } finally {
      await executor.close();
      await databases.close();
    }
  });

  it("keeps NaN, infinities, NULL and -0 distinct", async () => {
    const server = await fake(
      table(
        [
          ["x", "Nullable(Float64)"],
          ["y", "Float32"],
        ],
        [
          ["nan", "0.1"],
          ["inf", "-inf"],
          [null, "-0"],
          ["-0", "3.4028235e38"],
        ],
      ),
    );
    const root = await tempDir();
    const store = createDatabaseStore({ root, env: ENV });
    try {
      const copy = await store.copy("daily", source(server.url));
      const instance = await DuckDBInstance.create(":memory:");
      const connection = await instance.connect();
      try {
        const rows = (
          await connection.runAndReadAll(
            `SELECT CAST(x AS VARCHAR), CAST(y AS VARCHAR), x IS NULL FROM read_parquet('${path.join(root, copy.file)}') ORDER BY x NULLS LAST, y`,
          )
        ).getRows();
        expect(rows).toEqual([
          ["-0.0", "3.4028235e+38", false],
          ["inf", "-inf", false],
          ["nan", "0.1", false],
          [null, "-0.0", true],
        ]);
      } finally {
        connection.closeSync();
        instance.closeSync();
      }
    } finally {
      await store.close();
    }
  });
});

describe("posthog metric tests", () => {
  it("run with the source swapped for a CSV fixture", async () => {
    const server = await fake(
      table(
        [
          ["day", "Date"],
          ["signups", "Int32"],
        ],
        [["2026-11-01", 3]],
      ),
    );
    const root = await project(
      source(server.url),
      {
        signups: metric({
          type: "aggregate",
          table: "daily",
          aggregate: "sum",
          column: "signups",
          time: "day",
          tests: [
            { window: ["2026-11-01", "2026-11-30"], data: { daily: "fixture.csv" }, expect: 5 },
          ],
        }),
      },
      {},
      { "fixture.csv": "day,signups\n2026-11-01,2\n2026-11-02,3\n" },
    );
    const ran = await cliRun(root, ["test"]);
    expect(ran.code, ran.all).toBe(0);
  });
});
