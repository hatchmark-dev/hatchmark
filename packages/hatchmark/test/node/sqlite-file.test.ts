import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { LineData, TableData } from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, describe, expect, it, vi } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { runDashboard } from "../../src/compiler/index.js";
import { createDuckDbExecutor, nodeProjectHost } from "../../src/node/index.js";
import { loadProject, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";

vi.setConfig({ testTimeout: 60_000 });

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const REGIONS = ["West", "East", "North"];

function seed(file: string, extra: string[] = []): void {
  const db = new DatabaseSync(file);
  try {
    db.exec(
      "CREATE TABLE sales (id INTEGER PRIMARY KEY, region TEXT, amount REAL, qty INTEGER, customer TEXT, at DATETIME)",
    );
    const insert = db.prepare("INSERT INTO sales VALUES (?, ?, ?, ?, ?, ?)");
    db.exec("BEGIN");
    for (let i = 1; i <= 3000; i++) {
      const at = new Date(Date.UTC(2025, 0, 1) + i * 9_876_543)
        .toISOString()
        .slice(0, 19)
        .replace("T", " ");
      insert.run(
        i,
        i % 13 === 0 ? null : (REGIONS[(i * 7) % 3] as string),
        ((i * 7919) % 1000003) / 100,
        i <= 3 ? 9_007_199_254_740_000 : i,
        "c" + (i % 97),
        at,
      );
    }
    db.exec("COMMIT");
    db.exec("CREATE VIEW west AS SELECT * FROM sales WHERE region = 'West'");
    for (const sql of extra) db.exec(sql);
  } finally {
    db.close();
  }
}

function oracle(file: string, sql: string): Record<string, unknown>[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const statement = db.prepare(sql);
    statement.setReadBigInts(true);
    return statement.all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

const metric = (body: Record<string, unknown>) => ({
  label: "Metric",
  format: { type: "number" },
  better: "up",
  type: "aggregate",
  table: "sales",
  time: "at",
  ...body,
});

const METRICS = {
  revenue: metric({ aggregate: "sum", column: "amount" }),
  orders: metric({ aggregate: "count" }),
  avg_amount: metric({ aggregate: "avg", column: "amount" }),
  customers: metric({ aggregate: "count_distinct", column: "customer" }),
  units: metric({ aggregate: "sum", column: "qty" }),
};

const DASHBOARD = {
  title: "Totals",
  period: { asOf: "2026-11-01", range: "all_time", compare: "none" },
  blocks: [
    { type: "table", id: "by_region", by: ["region"], metrics: Object.keys(METRICS) },
    { type: "line", id: "monthly", metrics: ["orders"], grain: "month" },
  ],
};

async function project(
  source: Record<string, unknown>,
  metrics: Record<string, unknown> = METRICS,
  extra: string[] = [],
) {
  const root = await mkdtemp(path.join(tmpdir(), "hatchmark-sqlite-file-"));
  roots.push(root);
  await mkdir(path.join(root, "data"));
  seed(path.join(root, "data", "shop.db"), extra);
  const files: Record<string, unknown> = {
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Shop",
      timezone: "UTC",
      sources: {
        sales: { type: "sqlite", path: "data/shop.db", freshness: { through: "as_of" }, ...source },
      },
    },
    "dashboards/totals.yaml": DASHBOARD,
    ...Object.fromEntries(Object.entries(metrics).map(([n, m]) => ["metrics/" + n + ".yaml", m])),
  };
  for (const [file, value] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), toYaml(value));
  }
  return root;
}

async function dashboard(root: string) {
  const { project: loaded } = await loadProject(nodeProjectHost(root, {}));
  const config = loaded?.config.spec;
  if (loaded === undefined || config === undefined) throw new Error("invalid project");
  const executor = await createDuckDbExecutor({ root, config });
  try {
    return await runDashboard(loaded, "totals", executor);
  } finally {
    await executor.close();
  }
}

async function cliJson(root: string, args: string[]) {
  let stdout = "";
  const code = await cli([...args, "--json", "--cwd", root], {
    stdout: (t) => {
      stdout += t;
    },
    stderr: () => {},
    cwd: root,
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, report: JSON.parse(stdout) };
}

const fifteen = (v: unknown) => Number(Number(v).toPrecision(15));

describe("sqlite file sources", () => {
  for (const [label, table] of [
    ["a table", "sales"],
    ["a view", "west"],
    ["a table named in another case", "SALES"],
  ] as const) {
    it("match SQLite's own GROUP BY and totals, reading " + label, async () => {
      const root = await project({ table });
      const { data, diagnostics } = await dashboard(root);
      expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      const file = path.join(root, "data", "shop.db");
      const select =
        "SELECT sum(amount) AS revenue, count(*) AS orders, count(DISTINCT customer) AS customers, sum(qty) AS units FROM " +
        table;
      const groups = oracle(file, "SELECT region, " + select.slice(7) + " GROUP BY region");
      const [total] = oracle(file, select);
      const block = data?.blocks.find((b) => b.id === "by_region") as TableData;
      const same = (values: Record<string, number | null>, o: Record<string, unknown>) => {
        expect(values.revenue).toBe(fifteen(o.revenue));
        expect(values.orders).toBe(Number(o.orders));
        expect(values.avg_amount).toBeCloseTo(Number(o.revenue) / Number(o.orders), 9);
        expect(values.customers).toBe(Number(o.customers));
        expect(values.units).toBe(Number(o.units));
      };
      expect(block.rows.filter((r) => r.kind === undefined)).toHaveLength(groups.length);
      for (const o of groups) {
        const row = block.rows.find(
          (r) => r.kind === undefined && r.keys[0] === (o.region ?? null),
        );
        same(row?.values as Record<string, number | null>, o);
      }
      same(block.total?.values as Record<string, number | null>, total as Record<string, unknown>);
    });
  }

  it("buckets DATETIME text by month as SQLite's strftime does", async () => {
    const root = await project({ table: "sales" });
    const { data } = await dashboard(root);
    const expected = oracle(
      path.join(root, "data", "shop.db"),
      "SELECT strftime('%Y-%m-01', at) AS month, count(*) AS n FROM sales GROUP BY 1 ORDER BY 1",
    );
    const line = data?.blocks.find((b) => b.id === "monthly") as LineData;
    const got = Object.fromEntries(
      line.axis.buckets.flatMap((bucket, i) => {
        const value = line.series[0]?.values[i];
        return typeof value === "number" && value !== 0 ? [[bucket, value]] : [];
      }),
    );
    expect(got).toEqual(Object.fromEntries(expected.map((o) => [String(o.month), Number(o.n)])));
  });

  it("reports a missing table in check and build", async () => {
    const root = await project({ table: "nope" });
    const checked = await cliJson(root, ["check"]);
    expect(checked.report.diagnostics).toContainEqual(
      expect.objectContaining({ code: "HM2042", pointer: "/sources/sales/table" }),
    );
    expect(
      (await cliJson(root, ["build"])).report.diagnostics.map((d: { code: string }) => d.code),
    ).toContain("HM2042");
  });

  it("stops with HM2043 naming the column when a value does not fit its declared type", async () => {
    const root = await project({ table: "sales" }, METRICS, [
      "INSERT INTO sales VALUES (5000, 'West', 1.5, 'two', 'c1', '2025-06-01 00:00:00')",
    ]);
    const built = await cliJson(root, ["build"]);
    expect(built.code).not.toBe(0);
    const diagnostic = built.report.diagnostics.find((d: { code: string }) => d.code === "HM2043");
    expect(diagnostic?.message).toContain('column "qty"');
  });

  it("reads stored and virtual generated columns, in check and build", async () => {
    const root = await project(
      { table: "ledger" },
      {
        net: metric({ aggregate: "sum", column: "net" }),
        bucket: metric({ aggregate: "sum", column: "bucket" }),
      },
      [
        "CREATE TABLE ledger (id INTEGER PRIMARY KEY, region TEXT, amount REAL, at DATETIME, net REAL GENERATED ALWAYS AS (amount * 0.9) STORED, bucket INTEGER GENERATED ALWAYS AS (id % 7) VIRTUAL)",
        "INSERT INTO ledger (id, region, amount, at) SELECT id, region, amount, at FROM sales",
        "CREATE TABLE pragma_table_xinfo (id INTEGER)",
        "CREATE TABLE pragma_table_info (id INTEGER)",
      ],
    );
    await writeFile(
      path.join(root, "dashboards", "totals.yaml"),
      toYaml({
        ...DASHBOARD,
        blocks: [{ type: "table", id: "by_region", by: ["region"], metrics: ["net", "bucket"] }],
      }),
    );
    const checked = await cliJson(root, ["check"]);
    expect(
      checked.report.diagnostics.filter((d: { severity: string }) => d.severity === "error"),
    ).toEqual([]);
    const { data, diagnostics } = await dashboard(root);
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const file = path.join(root, "data", "shop.db");
    const block = data?.blocks.find((b) => b.id === "by_region") as TableData;
    const groups = oracle(
      file,
      "SELECT region, sum(net) AS net, sum(bucket) AS bucket FROM ledger GROUP BY region",
    );
    expect(groups.length).toBeGreaterThan(1);
    for (const o of groups) {
      const row = block.rows.find((r) => r.kind === undefined && r.keys[0] === (o.region ?? null));
      expect(row?.values, String(o.region)).toEqual({
        net: fifteen(o.net),
        bucket: Number(o.bucket),
      });
    }
    const [total] = oracle(file, "SELECT sum(net) AS net, sum(bucket) AS bucket FROM ledger");
    expect(block.total?.values).toEqual({
      net: fifteen(total?.net),
      bucket: Number(total?.bucket),
    });
  });

  it("reports a stored value that does not fit its declared type in check, as build does", async () => {
    const root = await project({ table: "sales" }, METRICS, [
      "INSERT INTO sales VALUES (5000, 'West', 1.5, 'two', 'c1', '2025-06-01 00:00:00')",
    ]);
    const checked = await cliJson(root, ["check"]);
    expect(checked.code).not.toBe(0);
    const built = await cliJson(root, ["build"]);
    const fromBuild = built.report.diagnostics.find((d: { code: string }) => d.code === "HM2043");
    expect(fromBuild?.help).toBeDefined();
    expect(checked.report.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "HM2043",
        pointer: "/sources/sales/table",
        message: expect.stringMatching(
          /^column "qty" of SQLite source .+ is declared INTEGER but holds the text value "two"$/,
        ),
        help: fromBuild.help,
      }),
    );
  });

  it("builds while the proxy variables hold values Hatchmark cannot use", async () => {
    const root = await project({ table: "sales" });
    expect((await cliJson(root, ["build"])).code).toBe(0);
    const unusable = {
      HTTPS_PROXY: "socks5://127.0.0.1:1080",
      http_proxy: "https://proxy.example.com",
    };
    const saved = Object.fromEntries(Object.keys(unusable).map((k) => [k, process.env[k]]));
    Object.assign(process.env, unusable);
    try {
      expect((await cliJson(root, ["build", "--no-cache"])).code).toBe(0);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("reuses the cache until the file changes, and matches --no-cache", async () => {
    const root = await project({ table: "sales" });
    expect((await cliJson(root, ["build"])).code).toBe(0);
    const html = () => readFile(path.join(root, "dist", "totals", "index.html"), "utf8");
    const cold = await html();
    const warm = await cliJson(root, ["build"]);
    expect(warm.report.cache.misses).toBe(0);
    expect(await html()).toBe(cold);
    const db = new DatabaseSync(path.join(root, "data", "shop.db"));
    db.exec("INSERT INTO sales VALUES (9999, 'West', 1.5, 1, 'c1', '2025-06-01 12:00:00')");
    db.close();
    const changed = await cliJson(root, ["build"]);
    expect(changed.report.cache.misses).toBeGreaterThan(0);
    const cached = await html();
    expect(cached).not.toBe(cold);
    expect((await cliJson(root, ["build", "--no-cache"])).code).toBe(0);
    expect(await html()).toBe(cached);
  });

  it("runs a metric test against a CSV fixture in place of the SQLite file", async () => {
    const root = await project({ table: "sales" });
    await mkdir(path.join(root, "tests"), { recursive: true });
    await writeFile(
      path.join(root, "tests", "sales.csv"),
      "id,region,amount,qty,customer,at\n1,West,2.5,1,c1,2025-03-01 10:00:00\n2,East,4,2,c2,2025-03-02 10:00:00\n",
    );
    const write = (expected: number) =>
      writeFile(
        path.join(root, "metrics", "revenue.yaml"),
        toYaml({
          ...METRICS.revenue,
          tests: [
            {
              window: ["2025-01-01", "2025-12-31"],
              expect: expected,
              data: { sales: "tests/sales.csv" },
            },
          ],
        }),
      );
    await write(6.5);
    const passed = await cliJson(root, ["test"]);
    expect(passed.code, JSON.stringify(passed.report)).toBe(0);
    await write(7);
    const failed = await cliJson(root, ["test"]);
    expect(failed.code).not.toBe(0);
    expect(JSON.stringify(failed.report)).toContain("HM4030");
  });
  it("reads the rows a crashed writer left in the -wal file, cold and warm, as SQLite does", async () => {
    const root = await project({ table: "sales" });
    const target = path.join(root, "data", "shop.db");
    const live = path.join(root, "live.db");
    await copyFile(target, live);
    const writer = new DatabaseSync(live);
    writer.exec("PRAGMA journal_mode = WAL");
    writer.exec("PRAGMA wal_autocheckpoint = 0");
    writer.exec("INSERT INTO sales VALUES (9001, 'West', 1000000, 1, 'c1', '2025-06-01 12:00:00')");
    const build = async () => {
      const built = await cliJson(root, ["build"]);
      expect(built.code, JSON.stringify(built.report)).toBe(0);
      const { data } = await dashboard(root);
      const block = data?.blocks.find((b) => b.id === "by_region") as TableData | undefined;
      return block?.total?.values.orders;
    };
    expect(await build()).toBe(3000);
    for (const suffix of ["", "-wal", "-shm"]) await copyFile(live + suffix, target + suffix);
    writer.close();
    const [native] = oracle(target, "SELECT count(*) AS n FROM sales");
    expect(Number(native?.n)).toBe(3001);
    expect(await build()).toBe(3001);
    const html = await readFile(path.join(root, "dist", "totals", "index.html"), "utf8");
    expect((await cliJson(root, ["build", "--no-cache"])).code).toBe(0);
    expect(await readFile(path.join(root, "dist", "totals", "index.html"), "utf8")).toBe(html);
  });
});
