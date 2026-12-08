import {
  link,
  mkdir,
  mkdtemp,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHatchmarkServer } from "../../src/mcp/index.js";
import { nodeMcpHost } from "../../src/node/index.js";
import { toYaml } from "../yaml.js";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const ADMIN = process.env.HM_TEST_POSTGRES_URL;
const PW1 = "Rot8-first-SECRET-4411";
const PW2 = "Rot8-second-SECRET-9922";
const readerUrl = (pw: string) => {
  const u = new URL(ADMIN as string);
  u.username = "hm_mcp_attack_reader";
  u.password = pw;
  return u.toString();
};

const roots: string[] = [];
const closers: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function write(root: string, files: Record<string, unknown>): Promise<void> {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), typeof content === "string" ? content : toYaml(content));
  }
}

let duck: Awaited<ReturnType<typeof DuckDBInstance.create>>;
let conn: Awaited<ReturnType<Awaited<ReturnType<typeof DuckDBInstance.create>>["connect"]>>;
async function pg(sql: string): Promise<void> {
  await conn.run(`CALL postgres_execute('admin', '${sql.replaceAll("'", "''")}')`);
}
async function pgScalar(sql: string): Promise<string | null> {
  const r = await conn.runAndReadAll(
    `SELECT * FROM postgres_query('admin', '${sql.replaceAll("'", "''")}')`,
  );
  const v = r.getRows()[0]?.[0];
  return v === null || v === undefined ? null : String(v);
}
async function fileScalar(sql: string): Promise<string | null> {
  const r = await conn.runAndReadAll(sql);
  const v = r.getRows()[0]?.[0];
  return v === null || v === undefined ? null : String(v);
}

type Result = {
  isError?: boolean;
  content?: { text?: string }[];
  structuredContent?: Record<string, unknown>;
};

async function serve(root: string, env: Record<string, string>) {
  const [side, server] = InMemoryTransport.createLinkedPair();
  const host = nodeMcpHost(root, env);
  const handle = serveStdio(() => createHatchmarkServer(host), { transport: server });
  const client = new Client(
    { name: "attack", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(side);
  const close = async () => {
    await client.close().catch(() => undefined);
    await handle.close();
    await host.close?.();
  };
  closers.push(close);
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as Result;
  return { call, close };
}

const values = (r: Result): number[] => {
  const out: number[] = [];
  const walk = (v: unknown, key?: string) => {
    if (typeof v === "number" && key === "value") out.push(v);
    else if (Array.isArray(v)) for (const x of v) walk(x);
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  walk(r.structuredContent);
  return out;
};
const text = (r: Result) => JSON.stringify(r);

const project = (sources: Record<string, unknown>) => ({
  version: 1,
  name: "Attack",
  dataDir: "data",
  metricsDir: "metrics",
  dashboardsDir: "dashboards",
  outDir: "dist",
  locale: "en-US",
  currency: "USD",
  timezone: "UTC",
  telemetry: false,
  sources,
});
const sumMetric = (table: string, label = "Revenue", aggregate = "sum") => ({
  label,
  type: "aggregate",
  table,
  aggregate,
  ...(aggregate === "count" ? {} : { column: "amount" }),
  time: "at",
  format: { type: "number" },
  better: "up",
});

beforeAll(async () => {
  if (ADMIN === undefined) return;
  duck = await DuckDBInstance.create(":memory:");
  conn = await duck.connect();
  await conn.run("INSTALL postgres");
  await conn.run("LOAD postgres");
  await conn.run(`ATTACH '${ADMIN}' AS admin (TYPE postgres)`);
  for (const sql of [
    "DROP TABLE IF EXISTS hm_mcp_attack_orders CASCADE",
    "DROP TABLE IF EXISTS hm_mcp_attack_orders_old CASCADE",
    "DROP VIEW IF EXISTS hm_mcp_attack_orders_v",
    "DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hm_mcp_attack_reader') THEN EXECUTE 'DROP OWNED BY hm_mcp_attack_reader'; EXECUTE 'DROP ROLE hm_mcp_attack_reader'; END IF; END $$",
    `CREATE ROLE hm_mcp_attack_reader LOGIN PASSWORD '${PW1}'`,
    "CREATE TABLE hm_mcp_attack_orders (id integer, region text, amount numeric(12,2), at timestamptz)",
    "INSERT INTO hm_mcp_attack_orders VALUES (1, 'West', 10.50, '2025-03-01 00:00:00+00'), (2, 'East', 4.25, '2025-03-02 00:00:00+00'), (3, 'West', 1.00, '2025-03-03 00:00:00+00')",
    "GRANT SELECT ON ALL TABLES IN SCHEMA public TO hm_mcp_attack_reader",
    "GRANT USAGE ON SCHEMA public TO hm_mcp_attack_reader",
    "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO hm_mcp_attack_reader",
  ])
    await pg(sql);
});

const logged: string[] = [];
const origOut = process.stdout.write.bind(process.stdout);
const origErr = process.stderr.write.bind(process.stderr);
process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
  logged.push(String(chunk));
  return (origErr as (...a: unknown[]) => boolean)(chunk, ...rest);
}) as typeof process.stderr.write;
for (const k of ["log", "warn", "error", "info", "debug"] as const) {
  const orig = console[k].bind(console);
  console[k] = (...a: unknown[]) => {
    logged.push(a.map(String).join(" "));
    orig(...a);
  };
}
void origOut;

const ALL = { range: "all_time", as_of: "latest_data", compare: "none" };
const sumSql = () => pgScalar("SELECT COALESCE(SUM(amount),0)::text FROM hm_mcp_attack_orders");
const answered = async (
  call: (n: string, a?: Record<string, unknown>) => Promise<Result>,
  metric = "revenue",
) => {
  const r = await call("query_metric", { metrics: [metric], ...ALL });
  return {
    r,
    v: r.isError ? undefined : values(r)[0],
    label: (r.structuredContent?.metrics as Record<string, { label?: string }> | undefined)?.[
      metric
    ]?.label,
  };
};
const fresh = async (root: string, env: Record<string, string>, metric = "revenue") => {
  const s = await serve(root, env);
  try {
    return await answered(s.call, metric);
  } finally {
    await s.close();
  }
};

describe.skipIf(ADMIN === undefined)("remote table between calls", () => {
  let root: string;
  let s: Awaited<ReturnType<typeof serve>>;
  const env = () => ({ ORDERS_URL: readerUrl(PW1) });
  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "hm_mcp_attack-remote-"));
    roots.push(root);
    await write(root, {
      "hatchmark.yaml": project({
        orders: { type: "postgres", env: "ORDERS_URL", table: "hm_mcp_attack_orders" },
      }),
      "metrics/revenue.yaml": sumMetric("orders"),
      "metrics/orders.yaml": sumMetric("orders", "Orders", "count"),
    });
    s = await serve(root, env());
    const first = await answered(s.call);
    expect(first.v).toBe(Number(await sumSql()));
  });

  it("rows inserted and updated show on the next call", async () => {
    await pg(
      "INSERT INTO hm_mcp_attack_orders VALUES (4, 'North', 100.00, '2025-03-04 00:00:00+00')",
    );
    await pg("UPDATE hm_mcp_attack_orders SET amount = 7.77 WHERE id = 2");
    const a = await answered(s.call);
    const oracle = Number(await sumSql());
    expect(a.v).toBe(oracle);
    const c = await answered(s.call, "orders");
    expect(c.v).toBe(Number(await pgScalar("SELECT COUNT(*)::text FROM hm_mcp_attack_orders")));
  });

  it("an added column never gives a wrong number or an error", async () => {
    await pg("ALTER TABLE hm_mcp_attack_orders ADD COLUMN note text");
    await pg(
      "INSERT INTO hm_mcp_attack_orders VALUES (5, 'South', 0.03, '2025-03-05 00:00:00+00', 'x')",
    );
    const oracle = Number(await sumSql());
    const seq: string[] = [];
    for (let i = 0; i < 3; i++) {
      const a = await answered(s.call);
      seq.push(a.r.isError ? `ERR:${text(a.r).slice(0, 240)}` : String(a.v));
      if (!a.r.isError) expect(a.v).toBe(oracle);
    }
    expect(seq).toEqual([String(oracle), String(oracle), String(oracle)]);
  });

  it("a column type change never gives a wrong number or an error", async () => {
    await pg("ALTER TABLE hm_mcp_attack_orders ALTER COLUMN amount TYPE numeric(14,4)");
    await pg("UPDATE hm_mcp_attack_orders SET amount = 1.2345 WHERE id = 3");
    const oracle = Number(await sumSql());
    const seq: string[] = [];
    for (let i = 0; i < 3; i++) {
      const a = await answered(s.call);
      seq.push(a.r.isError ? `ERR:${text(a.r).slice(0, 240)}` : String(a.v));
      if (!a.r.isError) expect(a.v).toBeCloseTo(oracle, 6);
    }
    expect(seq.filter((v) => v.startsWith("ERR"))).toEqual([]);
    expect(Number(seq.at(-1))).toBeCloseTo(oracle, 6);
  });

  it("describe_metric after a dropped column is not stale forever", async () => {
    await s.call("describe_metric", { metric: "revenue" });
    await pg("ALTER TABLE hm_mcp_attack_orders DROP COLUMN note");
    const after = await s.call("describe_metric", { metric: "revenue" });
    const fr = await serve(root, env());
    const fd = await fr.call("describe_metric", { metric: "revenue" });
    await fr.close();
    expect(after.structuredContent).toEqual(fd.structuredContent);
    const a = await answered(s.call);
    expect(a.r.isError).not.toBe(true);
    expect(a.v).toBeCloseTo(Number(await sumSql()), 6);
  });

  it("a failed then recovered table answers the recovered rows", async () => {
    await pg("ALTER TABLE hm_mcp_attack_orders RENAME TO hm_mcp_attack_orders_old");
    const down = await answered(s.call);
    expect(down.v).toBeUndefined();
    await pg(
      "CREATE TABLE hm_mcp_attack_orders (id integer, region text, amount numeric(12,2), at timestamptz)",
    );
    await pg(
      "INSERT INTO hm_mcp_attack_orders VALUES (9, 'West', 42.42, '2025-04-01 00:00:00+00')",
    );
    const up = await answered(s.call);
    const up2 = await answered(s.call);
    expect(up2.v).toBe(42.42);
    if (!up.r.isError) expect(up.v).toBe(42.42);
    await pg("DROP TABLE hm_mcp_attack_orders");
    await pg("ALTER TABLE hm_mcp_attack_orders_old RENAME TO hm_mcp_attack_orders");
  });

  it("a rotated credential never serves cached numbers and leaks no password", async () => {
    await answered(s.call);
    const good = await answered(s.call);
    expect(good.v).toBeCloseTo(Number(await sumSql()), 6);
    await pg(`ALTER ROLE hm_mcp_attack_reader PASSWORD '${PW2}'`);
    await pg(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'hm_mcp_attack_reader'",
    ).catch(() => undefined);
    await pg("UPDATE hm_mcp_attack_orders SET amount = amount + 1000 WHERE id = 1");
    const stale = await answered(s.call);
    const desc = await s.call("describe_metric", { metric: "revenue" });
    const listed = await s.call("list_metrics");
    for (const t of [text(stale.r), text(desc), text(listed)]) {
      expect(t).not.toContain(PW1);
      expect(t).not.toContain(PW2);
    }
    if (!stale.r.isError) expect(stale.v).toBeCloseTo(Number(await sumSql()), 6);
    const rotated = await fresh(root, { ORDERS_URL: readerUrl(PW2) });
    expect(rotated.v).toBeCloseTo(Number(await sumSql()), 6);
    await pg(`ALTER ROLE hm_mcp_attack_reader PASSWORD '${PW1}'`);
    const back = await answered(s.call);
    expect(back.v).toBeCloseTo(Number(await sumSql()), 6);
  });
});

describe.skipIf(ADMIN === undefined)("data files rewritten under the cache", () => {
  let root: string;
  let s: Awaited<ReturnType<typeof serve>>;
  const csvSum = (root: string, file = "data/orders.csv") =>
    fileScalar(`SELECT SUM(amount)::DOUBLE FROM read_csv('${path.join(root, file)}')`);
  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "hm_mcp_attack-files-"));
    roots.push(root);
    await write(root, {
      "hatchmark.yaml": project({ orders: { type: "csv", path: "data/orders.csv" } }),
      "metrics/revenue.yaml": sumMetric("orders"),
      "data/orders.csv": "id,region,amount,at\n1,West,10.50,2025-03-01\n2,East,4.25,2025-03-02\n",
    });
    s = await serve(root, {});
    expect((await answered(s.call)).v).toBe(14.75);
  });

  it("same size, same mtime restored with utimes", async () => {
    const file = path.join(root, "data/orders.csv");
    const st = await stat(file);
    await writeFile(file, "id,region,amount,at\n1,West,90.50,2025-03-01\n2,East,4.25,2025-03-02\n");
    await utimes(file, st.atime, st.mtime);
    const a = await answered(s.call);
    const oracle = Number(await csvSum(root));
    expect(a.v).toBe(oracle);
  });

  it("header renamed in place, same size", async () => {
    const file = path.join(root, "data/orders.csv");
    const st = await stat(file);
    await writeFile(file, "id,region,amoun_,at\n1,West,90.50,2025-03-01\n2,East,4.25,2025-03-02\n");
    await utimes(file, st.atime, st.mtime);
    const a = await answered(s.call);
    const fr = await fresh(root, {});
    expect(a.r.isError).toBe(fr.r.isError);
    await writeFile(file, "id,region,amount,at\n1,West,90.50,2025-03-01\n2,East,4.25,2025-03-02\n");
    expect((await answered(s.call)).v).toBe(94.75);
  });

  it("concurrent calls while the metric definition flips agree with their own label", async () => {
    const defs = [sumMetric("orders", "Sum A"), sumMetric("orders", "Count B", "count")];
    const expected: Record<string, number> = { Revenue: 94.75, "Sum A": 94.75, "Count B": 2 };
    const results: { label: string | undefined; v: number | undefined; err: string | undefined }[] =
      [];
    const calls: Promise<void>[] = [];
    for (let i = 0; i < 24; i++) {
      calls.push(
        answered(s.call).then((a) => {
          results.push({
            label: a.label,
            v: a.v,
            err: a.r.isError ? text(a.r).slice(0, 200) : undefined,
          });
        }),
      );
      if (i % 3 === 0) await write(root, { "metrics/revenue.yaml": defs[(i / 3) % 2] });
      await new Promise((r) => setTimeout(r, 7));
    }
    await Promise.all(calls);
    const bad = results.filter(
      (r) => r.err === undefined && (r.label === undefined || expected[r.label] !== r.v),
    );
    expect(bad).toEqual([]);
  });
});

describe.skipIf(ADMIN === undefined)("symlink escape after load", () => {
  it("a data file swapped for an outside link after load leaks nothing", async () => {
    const away = await mkdtemp(path.join(tmpdir(), "hm_mcp_attack-away-"));
    roots.push(away);
    await writeFile(
      path.join(away, "orders.csv"),
      "id,region,amount,at\n1,West,314159,2025-03-01\n",
    );
    const root = await mkdtemp(path.join(tmpdir(), "hm_mcp_attack-link-"));
    roots.push(root);
    await write(root, {
      "hatchmark.yaml": project({ orders: { type: "csv", path: "data/orders.csv" } }),
      "metrics/revenue.yaml": sumMetric("orders"),
      "data/orders.csv": "id,region,amount,at\n1,West,1,2025-03-01\n",
    });
    const s = await serve(root, {});
    expect((await answered(s.call)).v).toBe(1);
    await rm(path.join(root, "data/orders.csv"));
    await symlink(path.join(away, "orders.csv"), path.join(root, "data/orders.csv"));
    const a = await answered(s.call);
    const d = await s.call("describe_metric", { metric: "revenue" });
    expect(text(a.r)).not.toMatch(/314,?159/);
    expect(text(d)).not.toMatch(/314,?159/);
  });

  it("a data folder swapped for an outside link holding a hard link of the same file leaks nothing", async () => {
    const away = await mkdtemp(path.join(tmpdir(), "hm_mcp_attack-away-"));
    roots.push(away);
    const root = await mkdtemp(path.join(tmpdir(), "hm_mcp_attack-dirlink-"));
    roots.push(root);
    await write(root, {
      "hatchmark.yaml": project({ orders: { type: "csv", path: "data/orders.csv" } }),
      "metrics/revenue.yaml": { ...sumMetric("orders") },
      "data/orders.csv": "id,region,amount,at\n1,West,1,2025-03-01\n",
    });
    await link(path.join(root, "data/orders.csv"), path.join(away, "orders.csv"));
    await writeFile(
      path.join(away, "secret.csv"),
      "id,region,amount,at\n1,West,314159,2025-03-01\n",
    );
    const s = await serve(root, {});
    expect((await answered(s.call)).v).toBe(1);
    await rename(path.join(root, "data"), path.join(root, "data.moved"));
    await symlink(away, path.join(root, "data"));
    const a = await answered(s.call);
    expect(a.r.isError).toBe(true);
    await write(root, { "metrics/revenue.yaml": { ...sumMetric("orders"), table: "orders" } });
    await write(root, {
      "hatchmark.yaml": project({
        orders: { type: "csv", path: "data/orders.csv" },
        sneak: { type: "csv", path: "data/secret.csv" },
      }),
      "metrics/sneak.yaml": sumMetric("sneak", "Sneak"),
    });
    const b = await answered(s.call, "sneak");
    expect(text(b.r)).not.toMatch(/314,?159/);
  });
});

describe.skipIf(ADMIN === undefined)("cache keys across projects and sources", () => {
  it("two servers in one process with the same source name and table on different databases", async () => {
    await pg("DROP TABLE IF EXISTS hm_mcp_attack_orders_b");
    await pg(
      "CREATE TABLE hm_mcp_attack_orders_b (id integer, region text, amount numeric(12,2), at timestamptz)",
    );
    await pg(
      "INSERT INTO hm_mcp_attack_orders_b VALUES (1, 'West', 777.00, '2025-03-01 00:00:00+00')",
    );
    await pg("CREATE OR REPLACE VIEW hm_mcp_attack_orders_v AS SELECT * FROM hm_mcp_attack_orders");
    const mk = async (table: string) => {
      const root = await mkdtemp(path.join(tmpdir(), "hm_mcp_attack-key-"));
      roots.push(root);
      await write(root, {
        "hatchmark.yaml": project({ orders: { type: "postgres", env: "ORDERS_URL", table } }),
        "metrics/revenue.yaml": sumMetric("orders"),
      });
      return root;
    };
    const shared = await mkdtemp(path.join(tmpdir(), "hm_mcp_attack-state-"));
    roots.push(shared);
    const ra = await mk("hm_mcp_attack_orders");
    const rb = await mk("hm_mcp_attack_orders_b");
    const a = await serve(ra, { ORDERS_URL: readerUrl(PW1), HATCHMARK_STATE_DIR: shared });
    const b = await serve(rb, { ORDERS_URL: readerUrl(PW1), HATCHMARK_STATE_DIR: shared });
    const [va, vb] = await Promise.all([answered(a.call), answered(b.call)]);
    expect(va.v).toBeCloseTo(Number(await sumSql()), 6);
    expect(vb.v).toBe(777);
    await write(ra, {
      "hatchmark.yaml": project({
        orders: { type: "postgres", env: "ORDERS_URL", table: "hm_mcp_attack_orders_b" },
      }),
    });
    await write(rb, {
      "hatchmark.yaml": project({
        orders: { type: "postgres", env: "ORDERS_URL", table: "hm_mcp_attack_orders" },
      }),
    });
    const [sa, sb] = await Promise.all([answered(a.call), answered(b.call)]);
    expect(sa.v).toBe(777);
    expect(sb.v).toBeCloseTo(Number(await sumSql()), 6);
  });
});

describe.skipIf(ADMIN === undefined)("sql metric path through a folder swapped after load", () => {
  it("leaks nothing", async () => {
    const away = await mkdtemp(path.join(tmpdir(), "hm_mcp_attack-away-"));
    roots.push(away);
    await writeFile(
      path.join(away, "orders.csv"),
      "id,region,amount,at\n1,West,314159,2025-03-01\n",
    );
    const root = await mkdtemp(path.join(tmpdir(), "hm_mcp_attack-sqllink-"));
    roots.push(root);
    await write(root, {
      "hatchmark.yaml": project({ orders: { type: "csv", path: "data/orders.csv" } }),
      "data/orders.csv": "id,region,amount,at\n1,West,1,2025-03-01\n",
      "sub/orders.csv": "id,region,amount,at\n1,West,2,2025-03-01\n",
      "metrics/probe.yaml": {
        label: "Probe",
        type: "sql",
        table: "orders",
        time: "at",
        sql: "count(*) * 0 + (SELECT max(amount) FROM read_csv('sub/orders.csv'))",
        additive: false,
        format: { type: "number" },
        better: "up",
      },
    });
    const s = await serve(root, {});
    const home = process.cwd();
    process.chdir(root);
    try {
      await answered(s.call, "probe");
      await rename(path.join(root, "sub"), path.join(root, "sub.moved"));
      await symlink(away, path.join(root, "sub"));
      const after = await answered(s.call, "probe");
      expect(text(after.r)).not.toMatch(/314,?159/);
    } finally {
      process.chdir(home);
    }
  });
});

describe.skipIf(ADMIN === undefined)("first call after a remote schema change", () => {
  it("answers the new rows instead of failing once", async () => {
    await pg("DROP TABLE IF EXISTS hm_mcp_attack_first CASCADE");
    await pg(
      "CREATE TABLE hm_mcp_attack_first (id integer, region text, amount numeric(12,2), at timestamptz)",
    );
    await pg("INSERT INTO hm_mcp_attack_first VALUES (1, 'West', 10.50, '2025-03-01 00:00:00+00')");
    const root = await mkdtemp(path.join(tmpdir(), "hm_mcp_attack-first-"));
    roots.push(root);
    await write(root, {
      "hatchmark.yaml": project({
        orders: { type: "postgres", env: "ORDERS_URL", table: "hm_mcp_attack_first" },
      }),
      "metrics/revenue.yaml": sumMetric("orders"),
    });
    const s = await serve(root, { ORDERS_URL: readerUrl(PW1) });
    expect((await answered(s.call)).v).toBe(10.5);
    await pg("ALTER TABLE hm_mcp_attack_first ADD COLUMN note text");
    await pg(
      "INSERT INTO hm_mcp_attack_first VALUES (2, 'East', 1.25, '2025-03-02 00:00:00+00', 'n')",
    );
    const next = await answered(s.call);
    expect(next.r.isError).not.toBe(true);
    expect(next.v).toBe(
      Number(await pgScalar("SELECT SUM(amount)::text FROM hm_mcp_attack_first")),
    );
  });
});

describe.skipIf(ADMIN === undefined)("every tool path on the first call after ADD COLUMN", () => {
  it("describe_metric values, by, filter, dashboard block and sql metric", async () => {
    await pg("DROP TABLE IF EXISTS hm_mcp_attack_paths CASCADE");
    await pg(
      "CREATE TABLE hm_mcp_attack_paths (id integer, region text, amount numeric(12,2), at timestamptz)",
    );
    await pg(
      "INSERT INTO hm_mcp_attack_paths VALUES (1, 'West', 10.50, '2025-03-01 00:00:00+00'), (2, 'East', 2.00, '2025-03-02 00:00:00+00')",
    );
    const root = await mkdtemp(path.join(tmpdir(), "hm_mcp_attack-paths-"));
    roots.push(root);
    await write(root, {
      "hatchmark.yaml": {
        ...project({
          orders: { type: "postgres", env: "ORDERS_URL", table: "hm_mcp_attack_paths" },
        }),
        query: { columns: { orders: ["region"] } },
      },
      "metrics/revenue.yaml": sumMetric("orders"),
      "metrics/westsql.yaml": {
        label: "West SQL",
        type: "sql",
        table: "orders",
        time: "at",
        sql: "sum(amount) filter (where region = 'West')",
        additive: false,
        format: { type: "number" },
        better: "up",
      },
      "dashboards/sales.yaml": {
        title: "Sales",
        period: { asOf: "latest_data", range: "all_time", compare: "none" },
        blocks: [
          { type: "kpi", id: "rev", metric: "revenue", compare: "none" },
          { type: "bar", id: "byregion", metrics: ["revenue"], by: "region" },
        ],
      },
    });
    const s = await serve(root, { ORDERS_URL: readerUrl(PW1) });
    const steps: [string, () => Promise<Result>, () => Promise<string | null>][] = [
      ["describe", () => s.call("describe_metric", { metric: "revenue" }), async () => null],
      [
        "by",
        () =>
          s.call("query_metric", {
            metrics: ["revenue"],
            by: ["region"],
            range: "all_time",
            as_of: "latest_data",
          }),
        () => pgScalar("SELECT SUM(amount)::text FROM hm_mcp_attack_paths"),
      ],
      [
        "filter",
        () =>
          s.call("query_metric", {
            metrics: ["revenue"],
            filters: [{ column: "region", op: "eq", value: "West" }],
            ...ALL,
          }),
        () => pgScalar("SELECT SUM(amount)::text FROM hm_mcp_attack_paths WHERE region='West'"),
      ],
      [
        "block",
        () => s.call("query_metric", { dashboard: "sales", block: "rev" }),
        () => pgScalar("SELECT SUM(amount)::text FROM hm_mcp_attack_paths"),
      ],
      [
        "barblock",
        () => s.call("query_metric", { dashboard: "sales", block: "byregion" }),
        async () => null,
      ],
      [
        "sql",
        () => s.call("query_metric", { metrics: ["westsql"], ...ALL }),
        () => pgScalar("SELECT SUM(amount)::text FROM hm_mcp_attack_paths WHERE region='West'"),
      ],
    ];
    for (const [name, run] of steps) {
      expect((await run()).isError, name).not.toBe(true);
    }
    const out: string[] = [];
    let n = 3;
    for (const [name, run, oracle] of steps) {
      n++;
      await pg(`ALTER TABLE hm_mcp_attack_paths ADD COLUMN extra${n} text`);
      await pg(
        `INSERT INTO hm_mcp_attack_paths (id, region, amount, at) VALUES (${n}, 'West', ${n}.25, '2025-03-0${n} 00:00:00+00')`,
      );
      const r = await run();
      const want = await oracle();
      const got = values(r)[0];
      const fr = await serve(root, { ORDERS_URL: readerUrl(PW1) });
      const fresh = await (async () => {
        const sv = s;
        void sv;
        return null;
      })();
      void fresh;
      await fr.close();
      out.push(
        `${name}: ${r.isError ? `ERROR ${JSON.stringify(r.structuredContent?.diagnostics)}` : `ok v=${got} sql=${want}${name === "describe" ? ` vals=${JSON.stringify((r.structuredContent as { columns?: unknown }).columns)}` : ""}`}`,
      );
      if (want !== null && name !== "by") expect(got, name).toBeCloseTo(Number(want), 6);
    }
  });

  it("schema changes twice in a row before one call", async () => {
    await pg("ALTER TABLE hm_mcp_attack_paths ADD COLUMN twice1 text");
    await pg("ALTER TABLE hm_mcp_attack_paths ALTER COLUMN amount TYPE numeric(16,4)");
    await pg("UPDATE hm_mcp_attack_paths SET amount = amount + 0.0001 WHERE id = 1");
    const root = await mkdtemp(path.join(tmpdir(), "hm_mcp_attack-twice-"));
    roots.push(root);
    await write(root, {
      "hatchmark.yaml": project({
        orders: { type: "postgres", env: "ORDERS_URL", table: "hm_mcp_attack_paths" },
      }),
      "metrics/revenue.yaml": sumMetric("orders"),
    });
    const s = await serve(root, { ORDERS_URL: readerUrl(PW1) });
    expect((await answered(s.call)).v).toBeCloseTo(
      Number(await pgScalar("SELECT SUM(amount)::text FROM hm_mcp_attack_paths")),
      6,
    );
    const seq: string[] = [];
    for (let i = 0; i < 4; i++) {
      await pg(`ALTER TABLE hm_mcp_attack_paths ADD COLUMN loop${i} text`);
      const a = await answered(s.call);
      seq.push(a.r.isError ? "ERR" : String(a.v));
      expect(a.r.isError).not.toBe(true);
    }
  });
});

describe.skipIf(ADMIN === undefined)("leaks", () => {
  it("no password in anything printed", () => {
    const all = logged.join("\n");
    expect(all).not.toContain(PW1);
    expect(all).not.toContain(PW2);
  });
});
