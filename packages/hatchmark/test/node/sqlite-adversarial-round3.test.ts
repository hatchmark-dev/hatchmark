import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DuckDBInstance } from "@duckdb/node-api";
import type { LineData, TableData } from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, describe, expect, it, vi } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { runDashboard } from "../../src/compiler/index.js";
import { createDuckDbExecutor, nodeProjectHost } from "../../src/node/index.js";
import { loadProject, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";

vi.setConfig({ testTimeout: 120_000 });

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const scratch = async (prefix: string) => {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
};

function exec(file: string, statements: string[]): void {
  const db = new DatabaseSync(file);
  try {
    for (const s of statements) db.exec(s);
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
  label: "M",
  format: { type: "number" },
  better: "up",
  type: "aggregate",
  table: "s",
  time: "at",
  ...body,
});

async function project(
  seed: (file: string) => Promise<void> | void,
  source: Record<string, unknown>,
  metrics: Record<string, unknown>,
  file = "shop.db",
) {
  const root = await scratch("hm-sqlite-");
  await mkdir(path.join(root, "data"));
  await seed(path.join(root, "data", file));
  const names = Object.keys(metrics);
  const files: Record<string, unknown> = {
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Shop",
      timezone: "UTC",
      sources: {
        s: { type: "sqlite", path: "data/" + file, freshness: { through: "as_of" }, ...source },
      },
    },
    "dashboards/t.yaml": {
      title: "T",
      period: { asOf: "2026-11-01", range: "all_time", compare: "none" },
      blocks: [
        { type: "table", id: "tot", by: ["g"], metrics: names },
        { type: "line", id: "monthly", metrics: [names[0]], grain: "month" },
        { type: "kpi", id: "k", metric: names[0] },
      ],
    },
    ...Object.fromEntries(Object.entries(metrics).map(([n, m]) => ["metrics/" + n + ".yaml", m])),
  };
  for (const [f, value] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, f)), { recursive: true });
    await writeFile(path.join(root, f), toYaml(value));
  }
  return root;
}

async function dashboard(root: string) {
  const { project: loaded } = await loadProject(nodeProjectHost(root, {}));
  const config = loaded?.config.spec;
  if (loaded === undefined || config === undefined) throw new Error("invalid project");
  const executor = await createDuckDbExecutor({ root, config });
  try {
    const { data, diagnostics } = await runDashboard(loaded, "t", executor);
    const errors = diagnostics.filter((d) => d.severity === "error");
    const total = (data?.blocks.find((b) => b.id === "tot") as TableData | undefined)?.total
      ?.values;
    const line = data?.blocks.find((b) => b.id === "monthly") as LineData | undefined;
    const months = Object.fromEntries(
      (line?.axis.buckets ?? []).flatMap((bucket, i) => {
        const value = line?.series[0]?.values[i];
        return typeof value === "number" && value !== 0 ? [[bucket, value]] : [];
      }),
    );
    return { errors, total, months };
  } catch (error) {
    return { errors: [error as { code?: string; message: string }], total: undefined, months: {} };
  } finally {
    await executor.close();
  }
}

async function cliJson(root: string, args: string[], env: Record<string, string> = {}) {
  let stdout = "";
  const code = await cli([...args, "--json", "--cwd", root], {
    stdout: (t) => {
      stdout += t;
    },
    stderr: () => {},
    cwd: root,
    env,
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, stdout, report: JSON.parse(stdout) };
}

const page = (root: string) =>
  readFile(path.join(root, "dist", "t", "index.html"), "utf8").catch(() => "");

const kpi = async (root: string) => {
  const html = await page(root);
  const m = /<[^>]*class="hm-kpi-value[^"]*"[^>]*>([^<]*)</.exec(html);
  return m === null ? undefined : (m[1] as string).replaceAll(",", "");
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

const copyDir = async (from: string, to: string) => {
  await mkdir(to, { recursive: true });
  for (const f of await readdir(from)) await copyFile(path.join(from, f), path.join(to, f));
};

describe("sqlite round 3: dotted names and empty columns", () => {
  const TABLES = [
    'CREATE TABLE "sales.2025" (id INTEGER, g TEXT, v INTEGER, at DATETIME)',
    "INSERT INTO \"sales.2025\" VALUES (1, 'a', 7, '2025-01-10 12:00:00')",
    "CREATE TABLE sales (id INTEGER, g TEXT, v INTEGER, at DATETIME)",
    "INSERT INTO sales VALUES (1, 'a', 11, '2025-01-10 12:00:00')",
  ];
  for (const [table, expected] of [
    ["sales.2025", "7"],
    ["SALES.2025", "7"],
    ["main.sales", "11"],
    ["MAIN.Sales", "11"],
    ["nope.sales", "HM2042"],
    ["main.nope", "HM2042"],
    ["sales.", "HM3005"],
    [".sales", "HM3005"],
  ] as const) {
    it("resolves table " + table + " to " + expected + " in check and build", async () => {
      const root = await project(
        (file) => exec(file, TABLES),
        { table },
        { sv: metric({ aggregate: "sum", column: "v" }) },
      );
      const checked = await cliJson(root, ["check"]);
      const built = await cliJson(root, ["build"]);
      const errs = (r: { report: { diagnostics: { code: string; severity: string }[] } }) =>
        r.report.diagnostics.filter((d) => d.severity === "error").map((d) => d.code);
      const seen = JSON.stringify({
        check: errs(checked),
        build: errs(built),
        value: await kpi(root),
      });
      if (expected.startsWith("HM")) {
        expect(errs(checked), seen).toContain(expected);
        expect(errs(built), seen).toContain(expected);
      } else {
        expect(errs(checked), seen).toEqual([]);
        expect(await kpi(root), seen).toBe(expected);
      }
    });
  }

  for (const [label, statements, metrics, wantCode] of [
    [
      "an all-NULL untyped column grouped by",
      [
        "CREATE TABLE t (id INTEGER, g, v INTEGER, at DATETIME)",
        "INSERT INTO t VALUES (1, NULL, 5, '2025-01-10 12:00:00'), (2, NULL, 6, '2025-01-11 12:00:00')",
      ],
      { sv: metric({ aggregate: "sum", column: "v" }) },
      0,
    ],
    [
      "an empty table with NUMERIC and REAL columns",
      ["CREATE TABLE t (id INTEGER, g TEXT, v NUMERIC, w REAL, at DATETIME)"],
      {
        sv: metric({ aggregate: "sum", column: "v" }),
        sw: metric({ aggregate: "sum", column: "w" }),
      },
      0,
    ],
    [
      "an all-NULL TEXT column summed",
      [
        "CREATE TABLE t (id INTEGER, g TEXT, v TEXT, at DATETIME)",
        "INSERT INTO t VALUES (1, 'a', NULL, '2025-01-10 12:00:00')",
      ],
      { sv: metric({ aggregate: "sum", column: "v" }) },
      "HM2043",
    ],
    [
      "an all-NULL untyped column next to stored values",
      [
        "CREATE TABLE t (id INTEGER, g TEXT, v, u, at DATETIME)",
        "INSERT INTO t VALUES (1, 'a', 5, NULL, '2025-01-10 12:00:00'), (2, 'a', 6, NULL, '2025-01-11 12:00:00')",
      ],
      {
        sv: metric({ aggregate: "sum", column: "v" }),
        su: metric({ aggregate: "sum", column: "u" }),
      },
      0,
    ],
  ] as const) {
    it("reads " + label + " as SQLite's sum, or answers " + wantCode, async () => {
      const root = await project(
        (file) => exec(file, [...statements]),
        { table: "t" },
        metrics as Record<string, unknown>,
      );
      const [truth] = oracle(path.join(root, "data", "shop.db"), "SELECT sum(v) AS s FROM t");
      const checked = await cliJson(root, ["check"]);
      const built = await cliJson(root, ["build"]);
      const got = await dashboard(root);
      const errs = built.report.diagnostics
        .filter((d: { severity: string }) => d.severity === "error")
        .map((d: { code: string; message: string }) => d.code + " " + d.message.slice(0, 120));
      const seen = JSON.stringify({
        truth: truth?.s === null ? null : Number(truth?.s),
        check: checked.code,
        build: built.code,
        errs,
        total: got.total,
      });
      if (wantCode === 0) {
        expect(built.code, seen).toBe(0);
        expect(got.total?.sv, seen).toBe(truth?.s === null ? 0 : Number(truth?.s));
      } else expect(errs.join(" "), seen).toContain(wantCode);
    });
  }
});
