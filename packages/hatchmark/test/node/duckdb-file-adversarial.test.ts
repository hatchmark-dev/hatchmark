import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, describe, expect, it, vi } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";

vi.setConfig({ testTimeout: 120_000 });

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function sql(file: string, statements: string[], options: Record<string, string> = {}) {
  const instance = await DuckDBInstance.create(file, options);
  const connection = await instance.connect();
  try {
    const out: unknown[][][] = [];
    for (const s of statements) out.push((await connection.runAndReadAll(s)).getRows());
    return out;
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

async function cliRun(root: string, args: string[], env: Record<string, string | undefined> = {}) {
  let out = "";
  const code = await cli([...args, "--cwd", root], {
    stdout: (t) => {
      out += t;
    },
    stderr: (t) => {
      out += t;
    },
    cwd: root,
    env,
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, out };
}

const metric = (body: Record<string, unknown>) => ({
  label: "M",
  format: { type: "number" },
  better: "up",
  type: "aggregate",
  table: "s",
  time: "at",
  ...body,
});

async function project(
  source: Record<string, unknown>,
  metrics: Record<string, unknown>,
  blocks: unknown[],
  seed?: (root: string) => Promise<void>,
) {
  const root = await mkdtemp(path.join(tmpdir(), "hm-duckdb-adv-"));
  roots.push(root);
  await mkdir(path.join(root, "data"), { recursive: true });
  if (seed) await seed(root);
  const files: Record<string, unknown> = {
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Shop",
      timezone: "America/New_York",
      sources: { s: { freshness: { through: "as_of" }, ...source } },
    },
    "dashboards/t.yaml": {
      title: "T",
      period: { asOf: "2025-06-01", range: "all_time", compare: "none" },
      blocks,
    },
    ...Object.fromEntries(Object.entries(metrics).map(([n, m]) => ["metrics/" + n + ".yaml", m])),
  };
  for (const [f, value] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, f)), { recursive: true });
    await writeFile(path.join(root, f), toYaml(value));
  }
  return root;
}

const kpis = async (root: string, args: string[] = []) => {
  const out = path.join(root, "dist");
  const built = await cliRun(root, ["build", "--out", out, ...args]);
  if (built.code !== 0) return { code: built.code, out: built.out, values: [] as string[] };
  const html = await readFile(path.join(out, "t", "index.html"), "utf8");
  const values = [...html.matchAll(/<[^>]*class="hm-kpi-value[^"]*"[^>]*>([^<]*)</g)].map(
    (m) => m[1] as string,
  );
  return { code: built.code, out: built.out, values, html };
};

const digest = async (dir: string) => {
  const out: Record<string, string> = {};
  for (const f of (await readdir(dir)).sort()) {
    const p = path.join(dir, f);
    if ((await stat(p)).isFile())
      out[f] = createHash("sha256")
        .update(await readFile(p))
        .digest("hex");
  }
  return out;
};

const SUM = { rev: metric({ aggregate: "sum", column: "v" }) };
const KPI = [{ type: "kpi", id: "k", metric: "rev" }];

async function leaveWal(file: string, statements: string[]) {
  const instance = await DuckDBInstance.create(file);
  const connection = await instance.connect();
  await connection.run("PRAGMA disable_checkpoint_on_shutdown");
  await connection.run("SET wal_autocheckpoint = '1TB'");
  for (const s of statements) await connection.run(s);
  connection.closeSync();
  instance.closeSync();
}

describe("duckdb file sources: what the cache key does not see", () => {
  it("never serves numbers that leave out the file's .wal, warm or cold", async () => {
    const root = await project(
      { type: "duckdb", path: "data/shop.duckdb", table: "t" },
      SUM,
      KPI,
      async (r) => {
        await sql(path.join(r, "data", "shop.duckdb"), [
          "CREATE TABLE t AS SELECT 1::INTEGER AS v, TIMESTAMP '2025-01-10 12:00:00' AS at",
          "CHECKPOINT",
        ]);
      },
    );
    const db = path.join(root, "data", "shop.duckdb");
    const warm = await kpis(root);
    expect(warm.code, warm.out).toBe(0);
    await leaveWal(db, ["INSERT INTO t VALUES (100, TIMESTAMP '2025-01-11 12:00:00')"]);
    expect((await readdir(path.join(root, "data"))).sort()).toEqual([
      "shop.duckdb",
      "shop.duckdb.wal",
    ]);
    const [[[truth]]] = (
      await sql(":memory:", [
        "ATTACH '" + db + "' AS x (TYPE duckdb, READ_ONLY)",
        "SELECT sum(v)::VARCHAR FROM x.t",
      ])
    ).slice(1) as [[[string]]];
    const before = await digest(path.join(root, "data"));
    const cached = await kpis(root);
    const uncached = await kpis(root, ["--no-cache"]);
    await rm(path.join(root, ".hatchmark"), { recursive: true, force: true });
    const cold = await kpis(root);
    expect(await digest(path.join(root, "data"))).toEqual(before);
    const seen = {
      truth,
      warm: warm.values[0],
      cached: cached.values[0],
      uncached: uncached.values[0],
      cold: cold.values[0],
    };
    for (const run of [cached, uncached, cold]) {
      if (run.code === 0) expect(run.values[0], JSON.stringify(seen)).toBe(truth);
      else expect(run.out).toMatch(/wal/i);
    }
  });

  it("refuses a view that reads another file, in check and build", async () => {
    const root = await project(
      { type: "duckdb", path: "data/shop.duckdb", table: "v" },
      SUM,
      KPI,
      async (r) => {
        await writeFile(path.join(r, "data", "rows.csv"), "v,at\n1,2025-01-10T12:00:00\n");
        await sql(path.join(r, "data", "shop.duckdb"), [
          "CREATE VIEW v AS SELECT * FROM read_csv('" + path.join(r, "data", "rows.csv") + "')",
        ]);
      },
    );
    const built = await kpis(root);
    expect(built.code).not.toBe(0);
    expect(built.out).toContain("HM2015");
    expect(built.out).toContain('\\"v\\" of DuckDB source');
    let checked = "";
    const code = await cli(["check", "--json", "--cwd", root], {
      stdout: (t) => {
        checked += t;
      },
      stderr: () => {},
      cwd: root,
      env: {},
      stdoutIsTTY: false,
      isAgent: async () => false,
    });
    expect(code).not.toBe(0);
    expect(JSON.parse(checked).diagnostics).toContainEqual(
      expect.objectContaining({ code: "HM2015", pointer: "/sources/s/table" }),
    );
  });

  it("never reaches the network from a view at build time", async () => {
    let hits = 0;
    const server = createServer((_, res) => {
      hits += 1;
      res.end("v,at\n5,2025-01-10T12:00:00\n");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const root = await project(
        { type: "duckdb", path: "data/shop.duckdb", table: "v" },
        SUM,
        KPI,
        async (r) => {
          await sql(path.join(r, "data", "shop.duckdb"), [
            "INSTALL httpfs",
            "LOAD httpfs",
            "CREATE VIEW v AS SELECT * FROM read_csv('http://127.0.0.1:" +
              port +
              "/rows.csv?token=hm-view-url-marker')",
          ]);
        },
      );
      hits = 0;
      const built = await kpis(root);
      expect({ code: built.code, hits, value: built.values[0] }).toEqual(
        expect.objectContaining({ hits: 0 }),
      );
      expect(built.out).toContain("HM2015");
      expect(built.out).not.toContain("hm-view-url-marker");
    } finally {
      server.close();
    }
  });
  it("never sends credentials from DuckDB's persistent secrets in the home directory", async () => {
    const headers: string[] = [];
    const server = createServer((req, res) => {
      headers.push(String(req.headers.authorization ?? ""));
      res.end("v,at\n5,2025-01-10T12:00:00\n");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const home = await mkdtemp(path.join(tmpdir(), "hm-duckdb-home-"));
    roots.push(home);
    const realHome = process.env.HOME;
    process.env.HOME = home;
    try {
      await sql(":memory:", [
        "INSTALL httpfs",
        "LOAD httpfs",
        "CREATE PERSISTENT SECRET ambient (TYPE s3, KEY_ID 'AMBIENTKEYID', SECRET 'ambientsecret', REGION 'us-east-1', ENDPOINT '127.0.0.1:" +
          port +
          "', URL_STYLE 'path', USE_SSL false, SCOPE 's3://hm-bucket')",
      ]);
      const root = await project(
        { type: "duckdb", path: "data/shop.duckdb", table: "v" },
        SUM,
        KPI,
        async (r) => {
          await sql(path.join(r, "data", "shop.duckdb"), [
            "LOAD httpfs",
            "CREATE VIEW v AS SELECT * FROM read_csv('s3://hm-bucket/rows.csv')",
          ]);
        },
      );
      headers.length = 0;
      const built = await kpis(root);
      expect({
        code: built.code,
        value: built.values[0],
        signed: headers.filter((h) => h.includes("AMBIENTKEYID")).length,
      }).toEqual(expect.objectContaining({ signed: 0 }));
      expect(headers).toEqual([]);
      expect(built.out).toContain("HM2015");
    } finally {
      process.env.HOME = realHome;
      server.close();
    }
  });
  it("never sends a bearer token from DuckDB's persistent secrets to an http view", async () => {
    const headers: string[] = [];
    const server = createServer((req, res) => {
      headers.push(String(req.headers.authorization ?? ""));
      res.end("v,at\n5,2025-01-10T12:00:00\n");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const home = await mkdtemp(path.join(tmpdir(), "hm-duckdb-home-"));
    roots.push(home);
    const realHome = process.env.HOME;
    process.env.HOME = home;
    try {
      await sql(":memory:", [
        "INSTALL httpfs",
        "LOAD httpfs",
        "CREATE PERSISTENT SECRET ambient (TYPE http, BEARER_TOKEN 'AMBIENTKEYID', SCOPE 'http://127.0.0.1:" +
          port +
          "')",
      ]);
      const root = await project(
        { type: "duckdb", path: "data/shop.duckdb", table: "v" },
        SUM,
        KPI,
        async (r) => {
          await sql(path.join(r, "data", "shop.duckdb"), [
            "LOAD httpfs",
            "CREATE VIEW v AS SELECT * FROM read_csv('http://127.0.0.1:" + port + "/rows.csv')",
          ]);
        },
      );
      headers.length = 0;
      const built = await kpis(root);
      expect({
        code: built.code,
        value: built.values[0],
        signed: headers.filter((h) => h.includes("AMBIENTKEYID")).length,
      }).toEqual(expect.objectContaining({ signed: 0 }));
      expect(headers).toEqual([]);
      expect(built.out).toContain("HM2015");
    } finally {
      process.env.HOME = realHome;
      server.close();
    }
  });
});

describe("duckdb file sources: same data as Parquet", () => {
  it("filters and orders an ENUM column the same as DuckDB's SQL and as Parquet", async () => {
    const seed = async (r: string) => {
      await sql(path.join(r, "data", "shop.duckdb"), [
        "CREATE TYPE tier AS ENUM ('zeta', 'alpha')",
        'CREATE TABLE t (region tier, v INTEGER, "at" TIMESTAMP)',
        "INSERT INTO t VALUES ('zeta', 10, TIMESTAMP '2025-01-10 12:00:00'), ('alpha', 1, TIMESTAMP '2025-01-11 12:00:00')",
        "COPY t TO '" + path.join(r, "data", "t.parquet") + "' (FORMAT parquet)",
      ]);
    };
    const metrics = {
      rev: metric({ aggregate: "sum", column: "v" }),
      late: metric({
        aggregate: "sum",
        column: "v",
        filters: [{ column: "region", op: "gt", value: "alpha" }],
      }),
    };
    const blocks = [
      { type: "kpi", id: "k", metric: "rev" },
      { type: "kpi", id: "l", metric: "late" },
      { type: "bar", id: "b", metrics: ["rev"], by: "region" },
    ];
    const duck = await project(
      { type: "duckdb", path: "data/shop.duckdb", table: "t" },
      metrics,
      blocks,
      seed,
    );
    const pq = await project({ type: "parquet", path: "data/t.parquet" }, metrics, blocks, seed);
    const [d, p] = [await kpis(duck), await kpis(pq)];
    const [[[native]]] = (await sql(
      path.join(duck, "data", "shop.duckdb"),
      ["SELECT coalesce(sum(v), 0)::VARCHAR FROM t WHERE region > 'alpha'"],
      {
        access_mode: "READ_ONLY",
      },
    )) as [[[string]]];
    const bars = (html?: string) =>
      [...(html ?? "").matchAll(/"headers":\[([^\]]*)\]/g)].map((m) => m[1]);
    expect(d.code, d.out).toBe(0);
    expect(p.code, p.out).toBe(0);
    const seen = {
      duckdb: d.values,
      parquet: p.values,
      native,
      duckBars: bars(d.html),
      parquetBars: bars(p.html),
    };
    expect(d.values, JSON.stringify(seen)).toEqual(p.values);
    expect(d.values[1], JSON.stringify(seen)).toBe(native);
    expect(bars(d.html), JSON.stringify(seen)).toEqual(bars(p.html));
  });
  it("builds the same page from a DuckDB table as from its Parquet export", async () => {
    const seed = async (r: string) => {
      await sql(path.join(r, "data", "shop.duckdb"), [
        "CREATE TABLE t AS SELECT CASE WHEN i % 11 = 0 THEN NULL ELSE ['West', 'East'][1 + i % 2] END AS region, CAST(((i * 7919) % 1000003) * 0.0000000001 + 12345678901234567 AS DECIMAL(38,10)) AS v, CAST(i * 1000003 AS BIGINT) AS n, CAST(TIMESTAMP '2025-03-08 00:00:00' + to_microseconds(i * 3600000000) AS TIMESTAMP_NS) + INTERVAL 123 MICROSECOND AS at FROM range(1, 2001) r(i)",
        "COPY t TO '" + path.join(r, "data", "t.parquet") + "' (FORMAT parquet)",
      ]);
    };
    const metrics = {
      rev: metric({ aggregate: "sum", column: "v" }),
      n: metric({ aggregate: "sum", column: "n" }),
      avg: metric({ aggregate: "avg", column: "v" }),
      d: metric({ aggregate: "count_distinct", column: "region" }),
    };
    const blocks = [
      { type: "kpi", id: "k", metric: "rev" },
      { type: "kpi", id: "kn", metric: "n" },
      { type: "line", id: "m", metrics: ["rev"], grain: "month" },
      { type: "table", id: "r", by: ["region"], metrics: ["rev", "n", "avg", "d"] },
    ];
    const duck = await project(
      { type: "duckdb", path: "data/shop.duckdb", table: "t" },
      metrics,
      blocks,
      seed,
    );
    const pq = await project({ type: "parquet", path: "data/t.parquet" }, metrics, blocks, seed);
    const [d, p] = [await kpis(duck), await kpis(pq)];
    expect(d.code, d.out).toBe(0);
    expect(p.code, p.out).toBe(0);
    const [[[total]]] = (await sql(
      path.join(duck, "data", "shop.duckdb"),
      ["SELECT sum(v)::VARCHAR FROM t"],
      { access_mode: "READ_ONLY" },
    )) as [[[string]]];
    expect(d.html?.replace("Source: shop.duckdb", "Source: t.parquet")).toBe(p.html);
    expect(Number(total)).toBeGreaterThan(0);
  });
});

describe("duckdb file sources: round 2 isolation", () => {
  const tmp = tmpdir();
  it("never lets a view climb out of the private load directory", async () => {
    const secret = path.join(tmp, "fixture-secret-" + process.pid + ".csv");
    const decoy = await mkdtemp(path.join(tmp, "hatchmark-duckdb-"));
    roots.push(decoy);
    const marker = `private-row-${randomUUID()}`;
    expect(secret).not.toContain(marker);
    await writeFile(secret, "v,at,marker\n999,2025-01-10T12:00:00," + marker + "\n");
    try {
      const root = await project(
        { type: "duckdb", path: "data/shop.duckdb", table: "v" },
        SUM,
        KPI,
        async (r) => {
          await sql(path.join(r, "data", "shop.duckdb"), [
            "CREATE VIEW v AS SELECT * FROM read_csv('" +
              path.join(tmp, "hatchmark-duckdb-*") +
              "/../" +
              path.basename(secret) +
              "')",
          ]);
        },
      );
      const built = await kpis(root);
      expect({ code: built.code, value: built.values[0] }).not.toEqual({ code: 0, value: "999" });
      expect(built.out).not.toContain(marker);
      expect(built.html ?? "").not.toContain(marker);
    } finally {
      await rm(secret, { force: true });
    }
  });

  for (const [label, view] of [
    [
      "a directory listing",
      "SELECT 1 AS v, TIMESTAMP '2025-01-10 12:00:00' AS at, (SELECT string_agg(file, ',') FROM glob('/Users/*')) AS leak",
    ],
    [
      "a setting",
      "SELECT 1 AS v, TIMESTAMP '2025-01-10 12:00:00' AS at, current_setting('home_directory') || current_setting('temp_directory') AS leak",
    ],
  ] as const) {
    it("never puts " + label + " read by a view into the page", async () => {
      process.env.HM_TEST_SECRET = "fixture-env-secret";
      try {
        const root = await project(
          { type: "duckdb", path: "data/shop.duckdb", table: "v" },
          SUM,
          [...KPI, { type: "bar", id: "b", metrics: ["rev"], by: "leak" }],
          async (r) => {
            await sql(path.join(r, "data", "shop.duckdb"), ["CREATE VIEW v AS " + view]).catch(
              async () => {
                await sql(path.join(r, "data", "shop.duckdb"), [
                  "CREATE VIEW v AS SELECT 1 AS v, TIMESTAMP '2025-01-10 12:00:00' AS at, 'n/a' AS leak",
                ]);
              },
            );
          },
        );
        const built = await kpis(root);
        const html = built.html ?? "";
        expect(html).not.toContain("fixture-env-secret");
        expect(html).not.toMatch(/\/Users\/[^"<]*,/);
        expect(html).not.toContain(process.env.HOME ?? "\u0000");
      } finally {
        delete process.env.HM_TEST_SECRET;
      }
    });
  }

  it("leaves no load directory behind, after a build and after a refused view", async () => {
    const scratch = await mkdtemp(path.join(tmpdir(), "hm-duckdb-scratch-"));
    roots.push(scratch);
    const realTmp = process.env.TMPDIR;
    process.env.TMPDIR = scratch;
    try {
      const ok = await project(
        { type: "duckdb", path: "data/shop.duckdb", table: "t" },
        SUM,
        KPI,
        async (r) => {
          await sql(path.join(r, "data", "shop.duckdb"), [
            "CREATE TABLE t AS SELECT 1 AS v, TIMESTAMP '2025-01-10 12:00:00' AS at",
          ]);
        },
      );
      expect((await kpis(ok)).code).toBe(0);
      const bad = await project(
        { type: "duckdb", path: "data/shop.duckdb", table: "v" },
        SUM,
        KPI,
        async (r) => {
          await writeFile(path.join(r, "data", "rows.csv"), "v,at\n1,2025-01-10T12:00:00\n");
          await sql(path.join(r, "data", "shop.duckdb"), [
            "CREATE VIEW v AS SELECT * FROM read_csv('" + path.join(r, "data", "rows.csv") + "')",
          ]);
        },
      );
      expect((await kpis(bad)).code).not.toBe(0);
      expect((await readdir(scratch)).filter((f) => f.startsWith("hatchmark-duckdb-"))).toEqual([]);
    } finally {
      if (realTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = realTmp;
    }
  });

  it("keeps float row order through the isolated copy, like its Parquet export", async () => {
    const values = [8e32, 7, -2e32, 5, -8e32, -7, 2e32, 12];
    const seed = async (r: string) => {
      await sql(path.join(r, "data", "shop.duckdb"), [
        'CREATE TABLE t (v DOUBLE, "at" TIMESTAMP)',
        "INSERT INTO t VALUES " +
          values
            .map((v, i) => "(" + v + ", TIMESTAMP '2025-01-0" + (i + 1) + " 12:00:00')")
            .join(", "),
        "COPY t TO '" + path.join(r, "data", "t.parquet") + "' (FORMAT parquet)",
      ]);
    };
    const duck = await project(
      { type: "duckdb", path: "data/shop.duckdb", table: "t" },
      SUM,
      KPI,
      seed,
    );
    const pq = await project({ type: "parquet", path: "data/t.parquet" }, SUM, KPI, seed);
    const [d, p] = [await kpis(duck), await kpis(pq)];
    expect(d.values).toEqual(p.values);
    expect(d.html?.replace("Source: shop.duckdb", "Source: t.parquet")).toBe(p.html);
  });

  it("equals DuckDB's own read with a WAL that appears, grows and is checkpointed between warm builds", async () => {
    const root = await project(
      { type: "duckdb", path: "data/shop.duckdb", table: "t" },
      SUM,
      KPI,
      async (r) => {
        await sql(path.join(r, "data", "shop.duckdb"), [
          "CREATE TABLE t AS SELECT 1::INTEGER AS v, TIMESTAMP '2025-01-10 12:00:00' AS at",
          "CHECKPOINT",
        ]);
      },
    );
    const db = path.join(root, "data", "shop.duckdb");
    const truth = async () =>
      String(
        (
          (
            await sql(":memory:", [
              "ATTACH '" + db + "' AS x (TYPE duckdb, READ_ONLY)",
              "SELECT sum(v) FROM x.t",
            ])
          )[1] as unknown[][]
        )[0]?.[0],
      );
    const steps: Record<string, unknown>[] = [];
    const check = async (step: string) => {
      const cached = await kpis(root);
      const uncached = await kpis(root, ["--no-cache"]);
      const plain = (v?: string) => v?.replaceAll(",", "");
      const seen = {
        step,
        truth: await truth(),
        cached: plain(cached.values[0]),
        uncached: plain(uncached.values[0]),
      };
      steps.push(seen);
      expect(seen.cached, JSON.stringify(steps)).toBe(seen.truth);
      expect(seen.uncached, JSON.stringify(steps)).toBe(seen.truth);
    };
    await check("checkpointed");
    await leaveWal(db, ["INSERT INTO t VALUES (100, TIMESTAMP '2025-01-11 12:00:00')"]);
    await check("wal appears");
    await leaveWal(db, ["INSERT INTO t VALUES (1000, TIMESTAMP '2025-01-12 12:00:00')"]);
    await check("wal grows");
    await sql(db, ["CHECKPOINT"]);
    await check("checkpointed again");
    await leaveWal(db, ["UPDATE t SET v = v + 1 WHERE v = 1"]);
    await check("same-size wal edit");
  });
});

describe("duckdb file sources: round 2 extensions", () => {
  it("never loads an installed extension for a view, in build, and leaves the file untouched", async () => {
    const root = await project(
      { type: "duckdb", path: "data/shop.duckdb", table: "v" },
      SUM,
      KPI,
      async (r) => {
        const lite = path.join(r, "data", "rows.sqlite");
        await sql(":memory:", [
          "INSTALL sqlite",
          "LOAD sqlite",
          "ATTACH '" + lite + "' AS l (TYPE sqlite)",
          "CREATE TABLE l.t AS SELECT 4242 AS v, '2025-01-10 12:00:00' AS ts",
          "DETACH l",
        ]);
        await sql(path.join(r, "data", "shop.duckdb"), [
          "LOAD sqlite",
          "CREATE VIEW v AS SELECT v, CAST(ts AS TIMESTAMP) AS at FROM sqlite_scan('" +
            lite +
            "', 't')",
          "CHECKPOINT",
        ]);
      },
    );
    const db = path.join(root, "data", "shop.duckdb");
    const [[[truth]]] = (
      await sql(":memory:", [
        "LOAD sqlite",
        "ATTACH '" + db + "' AS x (READ_ONLY)",
        "SELECT sum(v)::VARCHAR FROM x.v",
      ])
    ).slice(2) as [[[string]]];
    expect(truth).toBe("4242");
    const before = await digest(path.join(root, "data"));
    const checked = await cliRun(root, ["check", "--json"]);
    const built = await kpis(root);
    const uncached = await kpis(root, ["--no-cache"]);
    expect(await digest(path.join(root, "data"))).toEqual(before);
    expect(built.code, built.out).not.toBe(0);
    expect(uncached.code, uncached.out).not.toBe(0);
    expect(built.out + uncached.out + checked.out).not.toContain("4242");
    expect(built.out).toContain("HM2015");
    expect(built.out).toContain("sqlite_scanner extension");
    expect(built.out).not.toContain("autoinstall");
    expect(checked.code).not.toBe(0);
    expect(JSON.parse(checked.out).diagnostics).toContainEqual(
      expect.objectContaining({ code: "HM2015", pointer: "/sources/s/table" }),
    );
  });

  it("names the view when it lists DuckDB's extensions", async () => {
    const root = await project(
      { type: "duckdb", path: "data/shop.duckdb", table: "v" },
      SUM,
      KPI,
      async (r) => {
        await sql(path.join(r, "data", "shop.duckdb"), [
          "CREATE VIEW v AS SELECT 1 AS v, TIMESTAMP '2025-01-10 12:00:00' AS at FROM duckdb_extensions() LIMIT 1",
        ]);
      },
    );
    const built = await kpis(root);
    expect(built.code).not.toBe(0);
    expect(built.out).toContain("HM2015");
    expect(built.out).toContain("DuckDB's extensions");
    expect(built.out).not.toContain("reads a file or URL");
  });
});
