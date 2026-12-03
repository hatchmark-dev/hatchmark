import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { runDashboard } from "../../src/compiler/index.js";
import { startDevServer } from "../../src/dev/server.js";
import {
  createDatabaseStore,
  createDuckDbExecutor,
  type DatabaseStore,
  nodeProjectHost,
} from "../../src/node/index.js";
import { loadProject, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const URL = process.env.HM_TEST_POSTGRES_URL;
const roots: string[] = [];
afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";
const ident = (value: string) => '"' + value.replaceAll('"', '""') + '"';

const m = (aggregate: string, column?: string, extra: Record<string, unknown> = {}) => ({
  label: "M",
  format: { type: "number" },
  better: "up",
  type: "aggregate",
  table: "sales",
  aggregate,
  ...(column === undefined ? {} : { column }),
  time: "at",
  ...extra,
});

interface Spec {
  table?: string;
  query?: string;
  timezone?: string;
  url?: string;
  source?: Record<string, unknown>;
  config?: Record<string, unknown>;
  metrics: Record<string, unknown>;
  dashboards: Record<string, unknown>;
  segments?: Record<string, unknown>;
}

async function project(spec: Spec, read: string): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "hm-push-"));
  roots.push(root);
  const files: Record<string, unknown> = {
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Shop",
      timezone: spec.timezone ?? "America/New_York",
      ...spec.config,
      sources: {
        sales: {
          type: "postgres",
          env: "HM_DB_URL",
          ...(spec.query !== undefined ? { query: spec.query } : { table: spec.table }),
          read,
          freshness: { through: "as_of" },
          ...spec.source,
        },
      },
    },
    ...Object.fromEntries(
      Object.entries(spec.metrics).map(([n, b]) => ["metrics/" + n + ".yaml", b]),
    ),
    ...Object.fromEntries(
      Object.entries(spec.dashboards).map(([n, d]) => ["dashboards/" + n + ".yaml", d]),
    ),
    ...Object.fromEntries(
      Object.entries(spec.segments ?? {}).map(([n, s]) => ["segments/" + n + ".yaml", s]),
    ),
  };
  for (const [file, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), toYaml(body));
  }
  return root;
}

async function loaded(root: string, url: string) {
  const env = { HM_DB_URL: url };
  const { project: p, diagnostics } = await loadProject(nodeProjectHost(root, env));
  const config = p?.config.spec;
  if (p === undefined || config === undefined)
    throw new Error("invalid project " + JSON.stringify(diagnostics).slice(0, 800));
  return { p, config, env };
}

async function dashboard(
  root: string,
  name: string,
  url: string,
  bindings: Record<string, unknown> = {},
  wrap: (s: DatabaseStore) => DatabaseStore = (s) => s,
) {
  const { p, config, env } = await loaded(root, url);
  const databases = createDatabaseStore({ root, env });
  const executor = await createDuckDbExecutor({ root, config, databases: wrap(databases) });
  try {
    return await runDashboard(p, name, executor, undefined, bindings);
  } finally {
    await executor.close();
    await databases.close();
  }
}

async function many(root: string, names: string[], url: string) {
  const { p, config, env } = await loaded(root, url);
  const databases = createDatabaseStore({ root, env });
  const executor = await createDuckDbExecutor({ root, config, databases });
  try {
    const out = [];
    for (const name of names) out.push(await runDashboard(p, name, executor));
    return out;
  } finally {
    await executor.close();
    await databases.close();
  }
}

async function cliRun(root: string, args: string[], url: string) {
  let out = "";
  const code = await cli([...args, "--cwd", root], {
    stdout: (t) => {
      out += t;
    },
    stderr: (t) => {
      out += t;
    },
    cwd: root,
    env: { HM_DB_URL: url },
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, out };
}

const copies = async (root: string) =>
  (
    (await readdir(path.join(root, ".hatchmark"), { recursive: true }).catch(() => [])) as string[]
  ).filter((f) => f.endsWith(".parquet"));

async function routes(root: string, spec: Spec, url: string) {
  const out: string[] = [];
  for (const [name, d] of Object.entries(spec.dashboards)) {
    for (const b of (d as { blocks: { id: string }[] }).blocks) {
      const r = await cliRun(root, ["explain", "--dashboard", name, "--block", b.id], url);
      const lines = r.out.match(/-- runs[^\\"]*/g) ?? [r.out.slice(0, 300)];
      out.push(name + "/" + b.id + ": " + [...new Set(lines)].join(" | "));
    }
  }
  return out;
}

const errors = (r: { diagnostics: { severity: string; code: string; message: string }[] }) =>
  r.diagnostics.filter((d) => d.severity === "error").map((d) => d.code + " " + d.message);

describe.skipIf(URL === undefined)("read: aggregate adversarial", () => {
  const url = URL as string;
  let close = () => {};
  let execute = async (_sql: string) => {};
  let query = async (_sql: string): Promise<unknown[][]> => [];
  const tables: string[] = [];

  beforeAll(async () => {
    const instance = await DuckDBInstance.create(":memory:");
    const connection = await instance.connect();
    await connection.run("INSTALL postgres");
    await connection.run("LOAD postgres");
    await connection.run("ATTACH " + literal(url) + " AS remote (TYPE postgres)");
    execute = async (sql) => {
      await connection.run("CALL postgres_execute('remote', " + literal(sql) + ")");
    };
    query = async (sql) =>
      (
        await connection.runAndReadAll(
          "SELECT * FROM postgres_query('remote', " + literal(sql) + ")",
        )
      ).getRows();
    close = () => connection.closeSync();
  });
  afterAll(async () => {
    for (const t of tables) await execute("DROP TABLE IF EXISTS " + t + " CASCADE");
    close();
  });

  const make = async (name: string, ddl: string, insert: string) => {
    const t = ident(name);
    tables.push(t);
    await execute("DROP TABLE IF EXISTS " + t + " CASCADE");
    await execute("CREATE TABLE " + t + " (" + ddl + ")");
    if (insert !== "") await execute("INSERT INTO " + t + " " + insert);
    return name;
  };

  const differential = async (
    label: string,
    spec: Spec,
    bindings: Record<string, unknown> = {},
  ) => {
    const u = spec.url ?? url;
    const w = await project(spec, "window");
    const a = await project(spec, "aggregate");
    const route = await routes(a, spec, u);
    console.log("[" + label + "] routes\n  " + route.join("\n  "));
    for (const name of Object.keys(spec.dashboards)) {
      const copied = await dashboard(w, name, u, bindings);
      const pushed = await dashboard(a, name, u, bindings);
      console.log(
        "[" +
          label +
          "/" +
          name +
          "] window errors " +
          JSON.stringify(errors(copied)) +
          " aggregate errors " +
          JSON.stringify(errors(pushed)),
      );
      if (JSON.stringify(errors(pushed)) !== JSON.stringify(errors(copied))) {
        console.log(
          "[" +
            label +
            "/" +
            name +
            "] aggregate data " +
            String(
              JSON.stringify(
                pushed.data?.blocks.map((b) => [
                  b.id,
                  (b as { value?: unknown }).value ??
                    (b as { rows?: unknown }).rows ??
                    (b as { series?: unknown }).series,
                ]),
              ),
            ).slice(0, 1500),
        );
        console.log(
          "[" +
            label +
            "/" +
            name +
            "] window data " +
            String(
              JSON.stringify(
                copied.data?.blocks.map((b) => [
                  b.id,
                  (b as { value?: unknown }).value ??
                    (b as { rows?: unknown }).rows ??
                    (b as { series?: unknown }).series,
                ]),
              ),
            ).slice(0, 1500) +
            " diags " +
            JSON.stringify(copied.diagnostics).slice(0, 600),
        );
      }
      expect(errors(pushed), label + "/" + name + " aggregate errors").toEqual(errors(copied));
      expect(pushed.diagnostics, label + "/" + name + " diagnostics").toEqual(copied.diagnostics);
      for (const [i, b] of (copied.data?.blocks ?? []).entries()) {
        const p = pushed.data?.blocks[i];
        if (JSON.stringify(p) !== JSON.stringify(b)) {
          console.log(
            "[" +
              label +
              "/" +
              name +
              "/" +
              b.id +
              "] DIFF\n  window    " +
              JSON.stringify(b).slice(0, 1800) +
              "\n  aggregate " +
              JSON.stringify(p).slice(0, 1800),
          );
        }
      }
      expect(JSON.stringify(pushed.data), label + "/" + name + " data").toBe(
        JSON.stringify(copied.data),
      );
    }
    return { w, a, route };
  };

  const ALL = { asOf: "2025-06-15", range: "all_time", compare: "none" };
  const textCase = (table: string) => ({
    table,
    metrics: {
      revenue: m("sum", "amount"),
      orders: m("count"),
      customers: m("count_distinct", "cust"),
      west: m("sum", "amount", { filters: [{ column: "k", op: "eq", value: "West" }] }),
      notwest: m("count", undefined, { filters: [{ column: "k", op: "neq", value: "West" }] }),
    },
    dashboards: {
      t: {
        title: "T",
        period: ALL,
        blocks: [
          {
            type: "table",
            id: "by_k",
            by: ["k"],
            metrics: ["revenue", "orders", "customers", "west", "notwest"],
          },
          { type: "kpi", id: "cust", metric: "customers" },
          { type: "kpi", id: "west", metric: "west" },
        ],
      },
    },
  });
  const rows = (k: string, cust: string) =>
    "SELECT i, " +
    k +
    ", " +
    cust +
    ", ((i * 104729) % 100000) / 100.0, i % 13, timestamptz '2025-01-01 00:00:00+00' + (i * 5381 % 14000000) * interval '1 second', date '2025-01-01' + (i * 31 % 160) FROM generate_series(1, 400) AS i";
  const base = (k: string, cust: string) =>
    "id integer, k " +
    k +
    ", cust " +
    cust +
    ", amount numeric(12,2), qty bigint, at timestamptz, day date";

  it("A1 char(n) text columns: labels, equality filter and distinct count", async () => {
    const t = await make(
      "hm_bpchar",
      base("char(6)", "char(5)"),
      rows("(ARRAY['West','East','', NULL])[1 + i % 4]", "'c' || (i % 7)"),
    );
    await differential("A1 char(n)", textCase(t));
  });

  it("A2 citext columns", async () => {
    await execute("CREATE EXTENSION IF NOT EXISTS citext");
    const t = await make(
      "hm_citext",
      base("citext", "citext"),
      rows("(ARRAY['West','west','WEST','East'])[1 + i % 4]", "(ARRAY['c1','C1','c2'])[1 + i % 3]"),
    );
    await differential("A2 citext", textCase(t));
  });

  it("A3 nondeterministic ICU collation", async () => {
    await execute(
      "DO $$ BEGIN CREATE COLLATION hm_ci (provider = icu, locale = 'und-u-ks-level2', deterministic = false); EXCEPTION WHEN duplicate_object THEN NULL; END $$",
    );
    const t = await make(
      "hm_icu",
      base("text COLLATE hm_ci", "text COLLATE hm_ci"),
      rows("(ARRAY['West','west','WEST','East'])[1 + i % 4]", "(ARRAY['c1','C1','c2'])[1 + i % 3]"),
    );
    await differential("A3 icu", textCase(t));
  });

  it("A3b nondeterministic ICU collation without a filter", async () => {
    const t = "hm_icu";
    const spec = textCase(t);
    spec.metrics = { revenue: m("sum", "amount"), customers: m("count_distinct", "cust") } as never;
    spec.dashboards = {
      t: {
        title: "T",
        period: ALL,
        blocks: [
          { type: "table", id: "by_k", by: ["k"], metrics: ["revenue", "customers"] },
          { type: "kpi", id: "cust", metric: "customers" },
        ],
      },
    } as never;
    await differential("A3b icu", spec);
  });

  it("A4 enum with an apostrophe label", async () => {
    await execute(
      "DO $$ BEGIN CREATE TYPE hm_dept AS ENUM ('men''s', 'women''s', 'West'); EXCEPTION WHEN duplicate_object THEN NULL; END $$",
    );
    const t = await make(
      "hm_enum",
      base("hm_dept", "text"),
      rows("(ARRAY['men''s','women''s','West'])[1 + i % 3]::hm_dept", "'c' || (i % 7)"),
    );
    await differential("A4 enum", textCase(t));
  });

  it("A5 columns differing only by case", async () => {
    const t = await make(
      "hm_case",
      '"ID" integer, ' + base("text", "text"),
      "SELECT i, i, 'k' || (i % 3), 'c' || (i % 7), i / 4.0, i % 13, timestamptz '2025-01-01 00:00:00+00' + i * interval '1 hour', date '2025-01-01' + (i % 160) FROM generate_series(1, 400) AS i",
    );
    await differential("A5 case dup", textCase(t));
  });

  it("A6 infinite and NULL time values", async () => {
    const t = await make(
      "hm_inf",
      base("text", "text"),
      rows("'k' || (i % 3)", "'c' || (i % 7)") +
        " UNION ALL SELECT 1001, 'k0', 'c1', 5, 1, 'infinity', 'infinity' UNION ALL SELECT 1002, 'k1', 'c2', 7, 1, '-infinity', '-infinity' UNION ALL SELECT 1003, 'k2', 'c3', 9, 1, NULL, NULL",
    );
    await differential("A6 infinity", {
      table: t,
      metrics: {
        revenue: m("sum", "amount"),
        orders: m("count"),
        units: m("sum", "qty", { time: "day" }),
      },
      dashboards: {
        all: {
          title: "A",
          period: ALL,
          blocks: [
            { type: "kpi", id: "rev", metric: "revenue" },
            { type: "line", id: "monthly", metrics: ["orders", "revenue"], grain: "month" },
            { type: "line", id: "daily_units", metrics: ["units"], grain: "week" },
            { type: "table", id: "by_day", by: ["day"], metrics: ["orders"] },
          ],
        },
        latest: {
          title: "L",
          period: { asOf: "latest_data", range: "last_30_days", compare: "previous_period" },
          blocks: [{ type: "kpi", id: "rev", metric: "revenue" }],
        },
      },
    });
  });

  for (const zone of [
    "America/Santiago",
    "Australia/Lord_Howe",
    "Asia/Katmandu",
    "Europe/London",
  ]) {
    it("A7 DST and odd offsets in " + zone, async () => {
      const t = await make(
        "hm_dst_" + zone.replace(/\W/g, "_").toLowerCase(),
        base("text", "text"),
        "SELECT i, 'k' || (i % 3), 'c' || (i % 11), (i % 997) / 4.0, i % 13, ts, (ts AT TIME ZONE " +
          literal(zone.replace("Katmandu", "Kathmandu")) +
          ")::date FROM (SELECT row_number() OVER () AS i, ts FROM (" +
          "SELECT generate_series(timestamptz '2025-03-25 00:00+00', timestamptz '2025-04-15 00:00+00', interval '20 minutes') AS ts UNION ALL " +
          "SELECT generate_series(timestamptz '2025-08-28 00:00+00', timestamptz '2025-10-31 00:00+00', interval '20 minutes') UNION ALL " +
          "SELECT (d::timestamp AT TIME ZONE " +
          literal(zone.replace("Katmandu", "Kathmandu")) +
          ") + o * interval '1 microsecond' FROM generate_series(date '2025-03-25', date '2025-10-31', interval '1 day') AS d, (VALUES (-1), (0), (1)) AS v(o)" +
          ") AS s) AS q",
      );
      const spec: Spec = {
        table: t,
        timezone: zone,
        config: { anchors: { week: "wednesday" } },
        metrics: {
          revenue: m("sum", "amount"),
          orders: m("count"),
          customers: m("count_distinct", "cust"),
          units: m("sum", "qty", { time: "day" }),
        },
        dashboards: {
          lines: {
            title: "L",
            period: { asOf: "2025-11-01", range: "all_time", compare: "none" },
            blocks: [
              { type: "line", id: "daily", metrics: ["orders"], grain: "day" },
              { type: "line", id: "weekly", metrics: ["orders", "customers"], grain: "week" },
              { type: "line", id: "monthly", metrics: ["revenue"], grain: "month" },
              { type: "line", id: "quarterly", metrics: ["units"], grain: "quarter" },
            ],
          },
          fall: {
            title: "F",
            period: { asOf: "2025-04-06", range: "last_7_days", compare: "previous_period" },
            blocks: [
              { type: "kpi", id: "rev", metric: "revenue" },
              { type: "kpi", id: "cust", metric: "customers" },
              { type: "kpi", id: "units", metric: "units" },
              { type: "line", id: "daily", metrics: ["orders"], grain: "day" },
            ],
          },
          spring: {
            title: "S",
            period: { asOf: "2025-09-07", range: "month_to_date", compare: "previous_period" },
            blocks: [
              { type: "kpi", id: "rev", metric: "revenue" },
              { type: "kpi", id: "orders", metric: "orders" },
              { type: "line", id: "daily", metrics: ["orders"], grain: "day" },
            ],
          },
          oct: {
            title: "O",
            period: { asOf: "2025-10-05", range: "last_30_days", compare: "previous_year" },
            blocks: [
              { type: "kpi", id: "rev", metric: "revenue" },
              { type: "kpi", id: "orders", metric: "orders" },
            ],
          },
        },
      };
      const { a } = await differential("A7 " + zone, spec);
      const r = await dashboard(a, "lines", url);
      const line = r.data?.blocks.find((b) => b.id === "daily") as {
        axis: { buckets: string[] };
        series: { values: (number | null)[] }[];
      };
      const got: Record<string, number> = {};
      line.axis.buckets.forEach((bucket, i) => {
        const v = line.series[0]?.values[i];
        if (typeof v === "number" && v !== 0) got[bucket] = v;
      });
      const native = await query(
        "SELECT to_char((at AT TIME ZONE " +
          literal(zone.replace("Katmandu", "Kathmandu")) +
          ")::date, 'YYYY-MM-DD'), count(*) FROM " +
          ident(t) +
          " GROUP BY 1",
      );
      expect(got, "native daily counts " + zone).toEqual(
        Object.fromEntries(native.map(([d, n]) => [String(d), Number(n)])),
      );
    });
  }

  it("A8 bigints past 2^53, wide decimals and unconstrained numeric", async () => {
    const t = await make(
      "hm_big",
      "id integer, k text, cust bigint, amount numeric(38,4), qty bigint, raw numeric, at timestamptz, day date",
      "SELECT i, 'k' || (i % 3), 9007199254740993 + (i % 5), CAST('1234567890123456789012345678901.2345' AS numeric) * (i % 3), CASE WHEN i % 2 = 0 THEN 4611686018427387904 ELSE 9007199254740993 + i END, (i % 10) / 10.0, timestamptz '2025-01-01 00:00+00' + i * interval '7 hours', date '2025-01-01' + (i % 160) FROM generate_series(1, 300) AS i",
    );
    await differential("A8 big", {
      table: t,
      metrics: {
        qty_sum: m("sum", "qty"),
        qty_min: m("min", "qty"),
        qty_max: m("max", "qty"),
        amount_sum: m("sum", "amount"),
        amount_max: m("max", "amount"),
        raw_sum: m("sum", "raw"),
        raw_distinct: m("count_distinct", "raw"),
        big_distinct: m("count_distinct", "cust"),
        big_eq: m("count", undefined, {
          filters: [{ column: "cust", op: "eq", value: Number("9007199254740993") }],
        }),
      },
      dashboards: {
        n: {
          title: "N",
          period: ALL,
          blocks: [
            {
              type: "table",
              id: "by_k",
              by: ["k"],
              metrics: [
                "qty_sum",
                "qty_min",
                "qty_max",
                "amount_sum",
                "amount_max",
                "big_distinct",
                "big_eq",
              ],
            },
            { type: "kpi", id: "raw", metric: "raw_sum" },
            { type: "kpi", id: "rawd", metric: "raw_distinct" },
            { type: "table", id: "by_cust", by: ["cust"], metrics: ["qty_sum"] },
          ],
        },
      },
    });
  });

  it("A8b numeric NaN in a numeric(12,2) column", async () => {
    const t = await make(
      "hm_nan",
      base("text", "text"),
      rows("'k' || (i % 3)", "'c' || (i % 7)") +
        " UNION ALL SELECT 1001, 'k0', 'c1', 'NaN', 1, timestamptz '2025-02-01 00:00+00', date '2025-02-01'",
    );
    await differential("A8b NaN", {
      table: t,
      metrics: { revenue: m("sum", "amount"), top: m("max", "amount") },
      dashboards: {
        n: {
          title: "N",
          period: ALL,
          blocks: [{ type: "table", id: "by_k", by: ["k"], metrics: ["revenue", "top"] }],
        },
      },
    });
  });

  it("A9 two dimensions, empty strings, 'NULL' text, booleans, segments and select values", async () => {
    const t = await make(
      "hm_dims",
      "id integer, k text, flag boolean, cust text, amount numeric(12,2), qty bigint, at timestamptz, day date",
      "SELECT i, (ARRAY['', 'NULL', NULL, 'it''s \\ x', 'West', 'é', 'é'])[1 + i % 7], (ARRAY[true, false, NULL])[1 + i % 3], 'c' || (i % 9), (i % 1000) / 8.0, i % 13, timestamptz '2025-01-01 00:00+00' + i * interval '5 hours', date '2025-01-01' + (i % 160) FROM generate_series(1, 700) AS i",
    );
    const spec: Spec = {
      table: t,
      metrics: {
        revenue: m("sum", "amount"),
        orders: m("count"),
        customers: m("count_distinct", "cust"),
        flagged: m("count", undefined, { filters: [{ column: "flag", op: "eq", value: true }] }),
        notin: m("count", undefined, {
          filters: [{ column: "k", op: "not_in", values: ["", "West"] }],
        }),
        isnull: m("count", undefined, { filters: [{ column: "k", op: "is_null" }] }),
        qtyin: m("sum", "amount", { filters: [{ column: "qty", op: "in", values: [1, 2, 3] }] }),
      },
      segments: {
        tricky: {
          label: "Tricky",
          filters: [{ column: "k", op: "in", values: ["it's \\ x", "é", ""] }],
        },
        notflag: { label: "Not", filters: [{ column: "flag", op: "neq", value: true }] },
      },
      dashboards: {
        two: {
          title: "Two",
          period: ALL,
          filters: [
            { type: "select", id: "kf", label: "K", column: "k", multiple: true },
            { type: "segment", id: "seg", label: "S", segments: ["tricky", "notflag"] },
          ],
          blocks: [
            {
              type: "table",
              id: "kf",
              by: ["k", "flag"],
              metrics: ["revenue", "orders", "customers", "flagged", "notin", "isnull", "qtyin"],
            },
            { type: "table", id: "by_qty", by: ["qty"], metrics: ["orders"] },
            { type: "line", id: "weekly", metrics: ["orders"], grain: "week", split: "flag" },
            { type: "kpi", id: "c", metric: "customers" },
          ],
        },
      },
    };
    await differential("A9 none", spec);
    await differential("A9 seg", spec, { seg: ["tricky"] });
    await differential("A9 seg2", spec, { seg: ["tricky", "notflag"] });
    await differential("A9 select", spec, { kf: ["it's \\ x", "", "NULL"] });
    await differential("A9 select+seg", spec, { kf: ["West", "é"], seg: ["notflag"] });
  });

  it("A10 naive timestamps with a UTC and a non-UTC source time zone", async () => {
    const t = await make(
      "hm_naive",
      "id integer, k text, cust text, amount numeric(12,2), qty bigint, at timestamp, day date",
      "SELECT i, 'k' || (i % 3), 'c' || (i % 9), i / 8.0, i % 13, timestamp '2025-03-01 00:00' + i * interval '97 minutes', date '2025-01-01' + (i % 160) FROM generate_series(1, 2000) AS i",
    );
    const spec = (tz?: string): Spec => ({
      table: t,
      ...(tz === undefined ? {} : { source: { timezone: tz } }),
      metrics: { revenue: m("sum", "amount"), orders: m("count") },
      dashboards: {
        n: {
          title: "N",
          period: { asOf: "2025-03-15", range: "last_7_days", compare: "previous_period" },
          blocks: [
            { type: "kpi", id: "rev", metric: "revenue" },
            { type: "line", id: "daily", metrics: ["orders"], grain: "day" },
          ],
        },
        l: {
          title: "L",
          period: { asOf: "latest_data", range: "month_to_date", compare: "previous_period" },
          blocks: [{ type: "kpi", id: "rev", metric: "revenue" }],
        },
      },
    });
    await differential("A10 naive UTC", spec());
    await differential("A10 naive Chicago", spec("America/Chicago"));
  });

  it("A11 an empty table and an all-NULL time column", async () => {
    const e = await make("hm_empty", base("text", "text"), "");
    const n = await make(
      "hm_nullts",
      base("text", "text"),
      "SELECT i, 'k' || (i % 3), 'c', i, 1, NULL, NULL FROM generate_series(1, 50) AS i",
    );
    for (const t of [e, n]) {
      await differential("A11 " + t, {
        table: t,
        metrics: {
          revenue: m("sum", "amount"),
          orders: m("count"),
          customers: m("count_distinct", "cust"),
        },
        dashboards: {
          a: {
            title: "A",
            period: ALL,
            blocks: [
              { type: "table", id: "by_k", by: ["k"], metrics: ["revenue", "orders", "customers"] },
              { type: "kpi", id: "rev", metric: "revenue" },
              { type: "line", id: "monthly", metrics: ["orders"], grain: "month" },
            ],
          },
          b: {
            title: "B",
            period: { asOf: "2025-06-15", range: "last_30_days", compare: "previous_period" },
            blocks: [{ type: "kpi", id: "rev", metric: "revenue" }],
          },
        },
      });
    }
  });

  it("A17 a query that fails in PostgreSQL sends the rest of the build to the copy", async () => {
    await execute("CREATE SCHEMA IF NOT EXISTS hm_trap");
    await execute(
      "CREATE OR REPLACE FUNCTION hm_trap.boom(bigint, integer) RETURNS bigint LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'trapped sum'; END $$",
    );
    await execute(
      "DO $$ BEGIN CREATE AGGREGATE hm_trap.sum(integer) (sfunc = hm_trap.boom, stype = bigint); EXCEPTION WHEN duplicate_function THEN NULL; END $$",
    );
    try {
      const t = await make(
        "hm_abort",
        base("text", "text"),
        rows("'k' || (i % 3)", "'c' || (i % 7)"),
      );
      const { route } = await differential("A17 aborted", {
        table: t,
        url: url + "?options=-csearch_path%3Dhm_trap%2Cpg_catalog%2Cpublic",
        metrics: {
          ids: m("sum", "id"),
          units: m("sum", "qty", { time: "day" }),
        },
        dashboards: {
          all: {
            title: "A",
            period: ALL,
            blocks: [
              { type: "kpi", id: "ids", metric: "ids" },
              { type: "line", id: "weekly_units", metrics: ["units"], grain: "week" },
            ],
          },
        },
      });
      expect(route.join("\n")).toContain("runs in PostgreSQL");
    } finally {
      await execute("DROP SCHEMA hm_trap CASCADE");
    }
  });

  it('A18 a PostgreSQL "char" column stops the build with HM2043 on both routes', async () => {
    const t = await make(
      "hm_char",
      base('"char"', "text"),
      rows("(ARRAY['a','B',' '])[1 + i % 3]", "'c' || (i % 7)"),
    );
    for (const read of ["window", "aggregate"]) {
      const root = await project(textCase(t), read);
      expect(errors(await dashboard(root, "t", url))).toEqual([
        'HM2043 column "k" of database source "sales" is a PostgreSQL "char", whose space value DuckDB\'s postgres extension reads as an empty string',
      ]);
    }
    const { table: _table, ...cased } = textCase(t);
    await differential("A18 cast", {
      ...cased,
      query: "SELECT id, k::text AS k, cust, amount, qty, at, day FROM " + ident(t),
    });
  });

  it("A19 a horizon read after a pushed query aborted the transaction falls back to the copy", async () => {
    await execute("CREATE SCHEMA IF NOT EXISTS hm_trap");
    await execute(
      "CREATE OR REPLACE FUNCTION hm_trap.boom(bigint, integer) RETURNS bigint LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'trapped sum'; END $$",
    );
    await execute(
      "DO $$ BEGIN CREATE AGGREGATE hm_trap.sum(integer) (sfunc = hm_trap.boom, stype = bigint); EXCEPTION WHEN duplicate_function THEN NULL; END $$",
    );
    try {
      const t = await make("hm_hz", base("text", "text"), rows("'k' || (i % 3)", "'c' || (i % 7)"));
      const u = url + "?options=-csearch_path%3Dhm_trap%2Cpg_catalog%2Cpublic";
      const spec: Spec = {
        table: t,
        url: u,
        source: { freshness: { column: "at" } },
        metrics: { ids: m("sum", "id"), units: m("sum", "qty"), orders: m("count") },
        dashboards: {
          a: { title: "A", period: ALL, blocks: [{ type: "kpi", id: "ids", metric: "ids" }] },
          b: {
            title: "B",
            period: { asOf: "latest_data", range: "last_30_days", compare: "previous_period" },
            blocks: [
              { type: "kpi", id: "units", metric: "units" },
              { type: "kpi", id: "orders", metric: "orders" },
              { type: "line", id: "weekly", metrics: ["orders"], grain: "week" },
            ],
          },
        },
      };
      const w = await many(await project(spec, "window"), ["a", "b"], u);
      const a = await many(await project(spec, "aggregate"), ["a", "b"], u);
      for (const [i, name] of ["a", "b"].entries()) {
        console.log(
          "[A19 " +
            name +
            "] window " +
            JSON.stringify(errors(w[i] as never)) +
            " aggregate " +
            JSON.stringify(errors(a[i] as never)) +
            " horizons " +
            JSON.stringify((a[i]?.data as { horizons?: unknown } | undefined)?.horizons) +
            " vs " +
            JSON.stringify((w[i]?.data as { horizons?: unknown } | undefined)?.horizons),
        );
        expect(errors(a[i] as never), "A19 " + name).toEqual(errors(w[i] as never));
        expect(JSON.stringify(a[i]?.data), "A19 data " + name).toBe(JSON.stringify(w[i]?.data));
      }
      expect(errors(w[1] as never)).toEqual([]);
      const built = await cliRun(await project(spec, "aggregate"), ["build"], u);
      console.log("[A19 build] " + built.code + " " + built.out.slice(0, 400));
      expect(built.code).toBe(0);
    } finally {
      await execute("DROP SCHEMA hm_trap CASCADE");
    }
  });

  it('A20 a "char" column read through a query source with an equality filter', async () => {
    const t = await make(
      "hm_qchar",
      base('"char"', "text"),
      rows("(ARRAY['a','B',' '])[1 + i % 3]", "'c' || (i % 7)"),
    );
    const { table: _t, ...cased } = textCase(t);
    (cased.metrics as Record<string, unknown>).west = m("sum", "amount", {
      filters: [{ column: "k", op: "eq", value: " " }],
    });
    (cased.metrics as Record<string, unknown>).notwest = m("count", undefined, {
      filters: [{ column: "k", op: "in", values: [" ", "a"] }],
    });
    const { a } = await differential("A20 query char", {
      ...cased,
      query: "SELECT * FROM " + ident(t),
    });
    expect(errors(await dashboard(a, "t", url))).toEqual([
      'HM2043 column "k" of database source "sales" is a PostgreSQL "char", whose space value DuckDB\'s postgres extension reads as an empty string',
    ]);
  });

  it('A21 an unused "char" column on a table source', async () => {
    const t = await make(
      "hm_unused",
      base("text", "text") + ', flag "char"',
      "SELECT i, 'k' || (i % 3), 'c' || (i % 7), i / 4.0, i % 13, timestamptz '2025-01-01 00:00+00' + i * interval '9 hours', date '2025-01-01' + (i % 160), 'x' FROM generate_series(1, 120) AS i",
    );
    await differential("A21 unused char", textCase(t));
  });

  it('A22 a domain over "char" and a view of a "char" column', async () => {
    await execute(
      'DO $$ BEGIN CREATE DOMAIN hm_chardom AS "char"; EXCEPTION WHEN duplicate_object THEN NULL; END $$',
    );
    const d = await make(
      "hm_dchar",
      base("hm_chardom", "text"),
      rows("(ARRAY['a','B',' '])[1 + i % 3]", "'c' || (i % 7)"),
    );
    await differential("A22 domain char", textCase(d));
    const t = await make(
      "hm_vchar_base",
      base('"char"', "text"),
      rows("(ARRAY['a','B',' '])[1 + i % 3]", "'c' || (i % 7)"),
    );
    await execute("CREATE OR REPLACE VIEW hm_vchar AS SELECT * FROM " + ident(t));
    await differential("A22 view char", textCase("hm_vchar"));
  });

  it('A23 a "char" column under a nested domain', async () => {
    await execute(
      'DO $$ BEGIN CREATE DOMAIN hm_c1 AS "char"; EXCEPTION WHEN duplicate_object THEN NULL; END $$',
    );
    await execute(
      "DO $$ BEGIN CREATE DOMAIN hm_c2 AS hm_c1; EXCEPTION WHEN duplicate_object THEN NULL; END $$",
    );
    const t = await make(
      "hm_nested",
      base("hm_c2", "text"),
      rows("(ARRAY['a','B',' '])[1 + i % 3]", "'c' || (i % 7)"),
    );
    const spec = textCase(t);
    (spec.metrics as Record<string, unknown>).west = m("sum", "amount", {
      filters: [{ column: "k", op: "eq", value: " " }],
    });
    await differential("A23 nested domain table", spec);
    const { table: _t, ...cased } = spec;
    await differential("A23 nested domain query", { ...cased, query: "SELECT * FROM " + ident(t) });
  });

  it('A24 a "char" column under three domains, and a text domain over a domain', async () => {
    await execute(
      'DO $$ BEGIN CREATE DOMAIN hm_d1 AS "char"; EXCEPTION WHEN duplicate_object THEN NULL; END $$',
    );
    await execute(
      "DO $$ BEGIN CREATE DOMAIN hm_d2 AS hm_d1; EXCEPTION WHEN duplicate_object THEN NULL; END $$",
    );
    await execute(
      "DO $$ BEGIN CREATE DOMAIN hm_d3 AS hm_d2 CHECK (VALUE IS NULL OR VALUE <> 'z'); EXCEPTION WHEN duplicate_object THEN NULL; END $$",
    );
    await execute(
      "DO $$ BEGIN CREATE DOMAIN hm_t1 AS text; EXCEPTION WHEN duplicate_object THEN NULL; END $$",
    );
    await execute(
      "DO $$ BEGIN CREATE DOMAIN hm_t2 AS hm_t1; EXCEPTION WHEN duplicate_object THEN NULL; END $$",
    );
    const t = await make(
      "hm_deep",
      base("hm_d3", "hm_t2"),
      rows("(ARRAY['a','B',' '])[1 + i % 3]", "'c' || (i % 7)"),
    );
    const spec = textCase(t);
    (spec.metrics as Record<string, unknown>).west = m("sum", "amount", {
      filters: [{ column: "k", op: "eq", value: " " }],
    });
    await differential("A24 deep table", spec);
    const { table: _t, ...cased } = spec;
    await differential("A24 deep query", { ...cased, query: "SELECT * FROM " + ident(t) });
    await differential("A24 deep query cast", {
      ...cased,
      query: "SELECT id, k::text AS k, cust, amount, qty, at, day FROM " + ident(t),
    });
  });

  it('A25 a "char" column bound through a select control with no default', async () => {
    const t = await make(
      "hm_sel",
      base('"char"', "text"),
      rows("(ARRAY['a','B',' '])[1 + i % 3]", "'c' || (i % 7)"),
    );
    const spec: Spec = {
      table: t,
      metrics: { revenue: m("sum", "amount"), orders: m("count") },
      dashboards: {
        s: {
          title: "S",
          period: ALL,
          filters: [{ type: "select", id: "kf", label: "K", column: "k", multiple: true }],
          blocks: [
            { type: "kpi", id: "rev", metric: "revenue" },
            { type: "kpi", id: "orders", metric: "orders" },
          ],
        },
      },
    };
    await differential("A25 unbound", spec);
    await differential("A25 bound space", spec, { kf: [" "] });
    await differential("A25 bound empty", spec, { kf: [""] });
    for (const read of ["window", "aggregate"]) {
      const b = await cliRun(await project(spec, read), ["build"], url);
      console.log("[A25 build " + read + "] code " + b.code + " " + b.out.slice(0, 300));
    }
  });

  const spaceDecides = async (column: string, sql: string) => {
    const instance = await DuckDBInstance.create(":memory:");
    const connection = await instance.connect();
    const value = async (first: string) => {
      await connection.run(
        'CREATE OR REPLACE TABLE "__hm_source_sales" AS SELECT * FROM (VALUES ' +
          [first, "''"]
            .map(
              (k) =>
                "(1, " +
                k +
                ", 'c1', 2.50, 1, TIMESTAMPTZ '2025-02-01 00:00:00+00', DATE '2025-02-01')",
            )
            .join(", ") +
          ") AS v(id, " +
          ident(column) +
          ', cust, amount, qty, "at", day)',
      );
      return JSON.stringify(
        (
          await connection.runAndReadAll(
            "SELECT CAST((" +
              sql +
              ') AS VARCHAR) FROM (SELECT * FROM "__hm_source_sales") AS "hm_rows"',
          )
        ).getRows(),
      );
    };
    try {
      return (await value("' '")) !== (await value("''"));
    } catch {
      return undefined;
    } finally {
      connection.closeSync();
      instance.closeSync();
    }
  };
  const sqlSpec = (table: string, sql: string): Spec => ({
    table,
    metrics: {
      raw: {
        label: "M",
        format: { type: "number" },
        better: "up",
        type: "sql",
        table: "sales",
        sql,
        time: "at",
        additive: true,
      },
    },
    dashboards: {
      d: { title: "D", period: ALL, blocks: [{ type: "kpi", id: "raw", metric: "raw" }] },
    },
  });
  const sqlChar = async () => {
    const t = await make(
      "hm_sqlchar",
      base('"char"', "text"),
      rows("(ARRAY['a','B',' '])[1 + i % 3]", "'c' || (i % 7)"),
    );
    await execute("DROP TABLE IF EXISTS hm_sqlchar_u");
    await execute(
      'CREATE TABLE hm_sqlchar_u AS SELECT id, k AS "código", cust, amount, qty, at, day FROM ' +
        ident(t),
    );
    tables.push("hm_sqlchar_u");
    for (const [name, column] of Object.entries(AWKWARD)) {
      await execute("DROP TABLE IF EXISTS " + name);
      await execute(
        "CREATE TABLE " +
          name +
          " AS SELECT id, k AS " +
          ident(column) +
          ", cust, amount, qty, at, day FROM " +
          ident(t),
      );
      tables.push(name);
    }
    return t;
  };
  const AWKWARD = {
    hm_sqlchar_nl: "k\nx",
    hm_sqlchar_long: "code_" + "x".repeat(58),
    hm_sqlchar_quote: 'k"q',
  };
  const charError = (column: string) =>
    'HM2043 column "' +
    column +
    '" of database source "sales" is a PostgreSQL "char", whose space value DuckDB\'s postgres extension reads as an empty string';

  it('A26 a sql metric that reaches a "char" column stops, however its SQL reaches the column', async () => {
    const t = await sqlChar();
    const cases: [string, string, string][] = [
      [t, "k", "count(DISTINCT k)"],
      [t, "k", 'count(DISTINCT "K")'],
      [t, "k", 'count(DISTINCT "k")'],
      [t, "k", "count(*) FILTER (WHERE COLUMNS('^[j-l]$') = ' ')"],
      [t, "k", "sum(CASE WHEN COLUMNS('^[j-l]$') = ' ' THEN amount ELSE 0 END)"],
      [t, "k", "count(DISTINCT COLUMNS(lambda c: length(c) = 1))"],
      [t, "k", "max(length(concat_ws('|', COLUMNS(*))))"],
      [t, "k", "sum(amount) FILTER (WHERE k = ' ')"],
      [t, "k", "sum(CASE WHEN hm_rows.k = ' ' THEN amount ELSE 0 END)"],
      [t, "k", 'sum(CASE WHEN "HM_ROWS"."K" = \' \' THEN amount ELSE 0 END)'],
      [t, "k", "count(DISTINCT hm_rows)"],
      [t, "k", 'count(DISTINCT "Hm_Rows")'],
      [t, "k", "max(length(CAST(hm_rows AS VARCHAR)))"],
      [t, "k", "count(DISTINCT (SELECT x FROM (SELECT hm_rows.*) AS x))"],
      [t, "k", "count(DISTINCT (SELECT x FROM (SELECT * FROM (SELECT hm_rows.*)) AS x))"],
      [
        t,
        "k",
        "sum((SELECT count(*) FROM (SELECT hm_rows.k) AS a NATURAL JOIN (SELECT ' ' AS k) AS b))",
      ],
      [
        t,
        "k",
        "sum((SELECT count(*) FROM (SELECT hm_rows.k) AS a JOIN (SELECT ' ' AS k) AS b USING (k)))",
      ],
      [t, "k", "sum((WITH c AS (SELECT hm_rows.k AS v) SELECT count(*) FROM c WHERE v = ' '))"],
      [t, "k", "sum((SELECT CASE WHEN x = ' ' THEN 1 ELSE 0 END FROM (SELECT k AS x) AS s))"],
      [t, "k", "sum((SELECT count(*) FROM (SELECT k AS amount) AS s WHERE amount = ' '))"],
      [t, "k", 'max((SELECT count(DISTINCT k) FROM "__hm_source_sales"))'],
      ["hm_sqlchar_u", "código", "count(DISTINCT código)"],
      ["hm_sqlchar_u", "código", "sum(CASE WHEN código = ' ' THEN amount ELSE 0 END)"],
      ["hm_sqlchar_u", "código", "sum(CASE WHEN \"CÓDIGO\" = ' ' THEN amount ELSE 0 END)"],
      ["hm_sqlchar_u", "código", "count(DISTINCT hm_rows)"],
      ...Object.entries(AWKWARD).flatMap(([table, column]): [string, string, string][] => [
        [table, column, "count(DISTINCT " + ident(column) + ")"],
        [table, column, "sum(amount) FILTER (WHERE " + ident(column) + " = ' ')"],
        [table, column, "count(DISTINCT hm_rows)"],
      ]),
    ];
    for (const [table, column, sql] of cases) {
      const decides = await spaceDecides(column, sql);
      console.log("[A26 oracle] " + sql + " -> " + String(decides));
      expect(decides, "oracle " + sql).toBe(sql.includes("CÓDIGO") ? undefined : true);
      for (const read of ["window", "aggregate"]) {
        const got = errors(await dashboard(await project(sqlSpec(table, sql), read), "d", url));
        if (decides === undefined) {
          expect(got, read + " " + sql).toEqual([expect.stringMatching(/^HM2015 .*Binder Error/)]);
        } else {
          expect(got, read + " " + sql).toEqual([charError(column)]);
        }
      }
    }
  });

  it('A27 a sql metric that never reads the "char" column runs, and matches PostgreSQL', async () => {
    const t = await sqlChar();
    const cases: [string, string, string][] = [
      [t, "sum(amount)", "sum(amount)"],
      [t, "sum(#4)", "sum(amount)"],
      [t, "sum(#4) FILTER (WHERE #3 = 'c1')", "sum(amount) FILTER (WHERE cust = 'c1')"],
      ["hm_sqlchar_nl", "sum(amount)", "sum(amount)"],
      ["hm_sqlchar_long", "sum(amount)", "sum(amount)"],
      ["hm_sqlchar_quote", "sum(amount)", "sum(amount)"],
      [
        t,
        "sum(CASE WHEN cust = 'k' THEN amount ELSE qty END)",
        "sum(CASE WHEN cust = 'k' THEN amount ELSE qty END)",
      ],
      [
        t,
        "count(*) FILTER (WHERE cust = 'c3') + count(DISTINCT cust)",
        "count(*) FILTER (WHERE cust = 'c3') + count(DISTINCT cust)",
      ],
      [t, "sum(amount * 2) + (SELECT count(*) FROM range(3))", "sum(amount * 2) + 3"],
      [t, 'sum(hm_rows.qty) - count("HM_ROWS".id)', "sum(qty) - count(id)"],
      [
        "hm_sqlchar_u",
        "sum(amount) FILTER (WHERE cust <> 'código')",
        "sum(amount) FILTER (WHERE cust <> 'código')",
      ],
    ];
    for (const [table, sql, postgres] of cases) {
      const column =
        table === t
          ? "k"
          : table === "hm_sqlchar_u"
            ? "código"
            : AWKWARD[table as keyof typeof AWKWARD];
      expect(await spaceDecides(column, sql), "oracle " + sql).toBe(false);
      const [[expected]] = (await query(
        "SELECT (" + postgres + ")::float8 FROM " + ident(table),
      )) as [[number]];
      for (const read of ["window", "aggregate"]) {
        const result = await dashboard(await project(sqlSpec(table, sql), read), "d", url);
        expect(errors(result), read + " " + sql).toEqual([]);
        const block = result.data?.blocks[0] as { value?: unknown } | undefined;
        expect(Number(block?.value), read + " " + sql).toBeCloseTo(Number(expected), 6);
      }
    }
  });

  const isolatedCreates = () => {
    const create = DuckDBInstance.create.bind(DuckDBInstance);
    const calls: string[] = [];
    let refuse = false;
    const spy = vi
      .spyOn(DuckDBInstance, "create")
      .mockImplementation(async (file?: string, options?: Record<string, string>) => {
        if (new Error().stack?.includes("openIsolated")) {
          calls.push(String(file));
          if (refuse) throw new Error("isolated instance refused");
        }
        return create(file, options);
      });
    return {
      calls,
      refuse: () => {
        refuse = true;
      },
      restore: () => spy.mockRestore(),
    };
  };
  const sqlMetrics = (table: string, sqls: string[]): Spec => ({
    table,
    metrics: Object.fromEntries(
      sqls.map((sql, i) => [
        "raw" + i,
        {
          label: "M",
          format: { type: "number" },
          better: "up",
          type: "sql",
          table: "sales",
          sql,
          time: "at",
          additive: true,
        },
      ]),
    ),
    dashboards: {
      d: {
        title: "D",
        period: ALL,
        blocks: sqls.map((_, i) => ({ type: "kpi", id: "raw" + i, metric: "raw" + i })),
      },
    },
  });

  it('A28 a sql metric on a "char" source stops when its isolated instance does not open', async () => {
    const t = await sqlChar();
    const planner = isolatedCreates();
    planner.refuse();
    try {
      for (const sql of ["count(DISTINCT k)", "sum(amount)"]) {
        for (const read of ["window", "aggregate"]) {
          expect(
            errors(await dashboard(await project(sqlSpec(t, sql), read), "d", url)),
            read + " " + sql,
          ).toEqual([charError("k")]);
        }
      }
      expect(planner.calls.length).toBeGreaterThan(0);
    } finally {
      planner.restore();
    }
  });

  it('A29 no isolated instance opens without a "char" column, and one serves every query', async () => {
    const plain = await make(
      "hm_sqlplain",
      base("text", "text"),
      rows("'k' || (i % 3)", "'c' || (i % 7)"),
    );
    const sqls = Array.from({ length: 12 }, (_, i) => "sum(qty) + " + i);
    const planner = isolatedCreates();
    try {
      const root = await project(sqlMetrics(plain, sqls), "window");
      const checked = await cliRun(root, ["check", "--sql"], url);
      expect(checked.code, checked.out).toBe(0);
      expect(errors(await dashboard(root, "d", url))).toEqual([]);
      expect(planner.calls).toEqual([]);
      const t = await sqlChar();
      expect(
        errors(await dashboard(await project(sqlMetrics(t, sqls), "window"), "d", url)),
      ).toEqual([]);
      expect(planner.calls).toHaveLength(1);
    } finally {
      planner.restore();
    }
  });

  it('A30 check --sql and build agree on a sql metric over a "char" source', async () => {
    const empty = await make("hm_sqlchar_empty", base('"char"', "text"), "");
    for (const read of ["window", "aggregate"]) {
      for (const sql of ["sum(amount)", "count(DISTINCT k)"]) {
        const root = await project(sqlSpec(empty, sql), read);
        const checked = await cliRun(root, ["check", "--sql"], url);
        expect(checked.code, read + " " + sql + " " + checked.out).toBe(0);
        expect(errors(await dashboard(root, "d", url)), read + " " + sql).toEqual([]);
      }
    }
    const t = await sqlChar();
    for (const read of ["window", "aggregate"]) {
      const ok = await cliRun(
        await project(sqlSpec(t, "sum(amount)"), read),
        ["check", "--sql"],
        url,
      );
      expect(ok.code, read + " " + ok.out).toBe(0);
      const stop = await cliRun(
        await project(sqlSpec(t, "count(DISTINCT k)"), read),
        ["check", "--sql"],
        url,
      );
      expect(stop.out, read).toContain("HM2043");
    }
  });

  it("A12 a write that commits between pushed statements of one build is not seen", async () => {
    const t = await make("hm_snap", base("text", "text"), rows("'k' || (i % 3)", "'c' || (i % 7)"));
    const spec = textCase(t);
    spec.dashboards.t.blocks.push({
      type: "line",
      id: "monthly",
      metrics: ["revenue"],
      grain: "month",
    } as never);
    const before = await dashboard(await project(spec, "window"), "t", url);
    let wrote = 0;
    const wrap = (inner: DatabaseStore): DatabaseStore => ({
      ...inner,
      async session(n, s) {
        const real = await inner.session(n, s);
        return {
          relation: real.relation,
          close: () => real.close(),
          async query(sql) {
            const r = await real.query(sql);
            if (wrote === 0) {
              wrote++;
              await execute(
                "UPDATE " + t + " SET amount = amount + 1000, cust = 'zz' || id WHERE id % 2 = 0",
              );
              await execute(
                "INSERT INTO " +
                  t +
                  " SELECT 5000, 'k9', 'new', 1, 1, timestamptz '2025-03-01 00:00+00', date '2025-03-01'",
              );
            }
            return r;
          },
        };
      },
    });
    try {
      const during = await dashboard(await project(spec, "aggregate"), "t", url, {}, wrap);
      expect(wrote).toBe(1);
      expect(JSON.stringify(during.data)).toBe(JSON.stringify(before.data));
      const after = await dashboard(await project(spec, "window"), "t", url);
      expect(JSON.stringify(after.data)).not.toBe(JSON.stringify(before.data));
    } finally {
      await execute("DELETE FROM " + t + " WHERE id = 5000");
      await execute(
        "UPDATE " + t + " SET amount = amount - 1000, cust = 'c' || (id % 7) WHERE id % 2 = 0",
      );
    }
  });

  it("A12b the session is REPEATABLE READ and READ ONLY, and closes with the store", async () => {
    const t = await make("hm_iso", base("text", "text"), rows("'k'", "'c'"));
    const root = await project(textCase(t), "aggregate");
    const { config, env } = await loaded(root, url);
    const store = createDatabaseStore({ root, env });
    const source = config.sources.sales as never;
    const session = await store.session("sales", source);
    const { rows: got } = await session.query(
      "SELECT * FROM postgres_query('hm_db', 'SELECT current_setting(''transaction_isolation''), current_setting(''transaction_read_only''), (SELECT count(*) FROM pg_stat_activity WHERE pid = pg_backend_pid() AND xact_start IS NOT NULL)')",
    );
    console.log(
      "[A12b] session " + JSON.stringify(got, (_k, v) => (typeof v === "bigint" ? String(v) : v)),
    );
    expect(got[0]?.slice(0, 2)).toEqual(["repeatable read", "on"]);
    await store.close();
    const open = await query(
      "SELECT count(*) FROM pg_stat_activity WHERE state LIKE 'idle in transaction%' AND datname = current_database() AND pid <> pg_backend_pid()",
    );
    console.log("[A12b] idle in transaction after close: " + String(open[0]?.[0]));
    expect(Number(open[0]?.[0])).toBe(0);
  });

  it("A13 identifiers, literals and a query source with quotes", async () => {
    const weird = "hm_weird";
    const col = "k\"'x";
    await execute("DROP TABLE IF EXISTS hm_canary");
    await execute("CREATE TABLE hm_canary (x int)");
    tables.push("hm_canary");
    const t = await make(
      weird,
      "id integer, " +
        ident(col) +
        " text, cust text, amount numeric(12,2), qty bigint, at timestamptz, day date",
      rows(
        "(ARRAY['x''); DROP TABLE hm_canary; --', 'a\\b', '$$q$$', 'West'])[1 + i % 4]",
        "'c' || (i % 7)",
      ),
    );
    const metrics = {
      revenue: m("sum", "amount"),
      hit: m("count", undefined, {
        filters: [
          { column: col, op: "in", values: ["x'); DROP TABLE hm_canary; --", "a\\b", "$$q$$"] },
        ],
      }),
    };
    const dashboards = {
      q: {
        title: "Q",
        period: ALL,
        filters: [{ type: "select", id: "kf", label: "K", column: col, multiple: true }],
        blocks: [
          { type: "table", id: "by_k", by: [col], metrics: ["revenue", "hit"] },
          { type: "line", id: "monthly", metrics: ["revenue"], grain: "month" },
        ],
      },
    };
    await differential(
      "A13 table",
      { table: t, metrics, dashboards },
      { kf: ["x'); DROP TABLE hm_canary; --", "West"] },
    );
    await differential("A13 query", {
      query: "SELECT * FROM " + ident(weird) + " WHERE " + ident(col) + " <> 'it''s'",
      metrics,
      dashboards,
    });
    expect((await query("SELECT count(*) FROM hm_canary"))[0]?.[0]).toBe(0n);
  });

  it("A14 a pushed error names no secret", async () => {
    const secret = "S3cretPw_zq";
    await execute(
      "DO $$ BEGIN CREATE ROLE hm_reader LOGIN PASSWORD '" +
        secret +
        "'; EXCEPTION WHEN duplicate_object THEN NULL; END $$",
    );
    await execute("GRANT SELECT ON ALL TABLES IN SCHEMA public TO hm_reader");
    const u = url.replace(/\/\/[^@]+@/, "//hm_reader:" + secret + "@");
    const t = await make(
      "hm_err",
      base("text", "text"),
      rows("'k' || (i % 3)", "'c'") +
        " UNION ALL SELECT 1001, 'k0', 'c1', 'NaN', 1, timestamptz '2025-02-01 00:00+00', date '2025-02-01'",
    );
    await execute("GRANT SELECT ON " + t + " TO hm_reader");
    const root = await project(
      {
        table: t,
        metrics: { revenue: m("sum", "amount") },
        dashboards: {
          n: { title: "N", period: ALL, blocks: [{ type: "kpi", id: "rev", metric: "revenue" }] },
        },
      },
      "aggregate",
    );
    const r = await dashboard(root, "n", u);
    const text = JSON.stringify(r);
    console.log("[A14] " + JSON.stringify(errors(r)));
    expect(text.includes(secret)).toBe(false);
    const b = await cliRun(root, ["build"], u);
    console.log("[A14 build] code " + b.code + " " + b.out.slice(0, 600));
    expect(b.out.includes(secret)).toBe(false);
  });

  it("A15 hatchmark dev: a median added later and the pushed sum come from one moment", async () => {
    const t = await make("hm_dev", base("text", "text"), rows("'k' || (i % 3)", "'c' || (i % 7)"));
    const spec: Spec = {
      table: t,
      metrics: { revenue: m("sum", "amount"), typical: m("median", "amount") },
      dashboards: {
        d: { title: "D", period: ALL, blocks: [{ type: "kpi", id: "revenue", metric: "revenue" }] },
      },
    };
    const root = await project(spec, "aggregate");
    const seen: { data?: unknown }[] = [];
    const started = await startDevServer({
      root,
      port: 0,
      open: false,
      log: () => {},
      env: { HM_DB_URL: url },
      deps: {
        createExecutor: createDuckDbExecutor,
        runDashboard: async (...args: Parameters<typeof runDashboard>) => {
          const r = await runDashboard(...args);
          seen.push(r);
          return r;
        },
      },
    });
    if (!("server" in started)) throw new Error(JSON.stringify(started.report));
    const server = started.server;
    try {
      await server.idle();
      const fetchPage = await fetch(new globalThis.URL("/d/", server.url).toString()).catch(
        () => undefined,
      );
      await fetchPage?.text();
      await server.idle();
      console.log("[A15] builds before edit " + seen.length);
      await execute("UPDATE " + t + " SET amount = amount + 1000");
      const withMedian = {
        title: "D",
        period: ALL,
        blocks: [
          { type: "kpi", id: "revenue", metric: "revenue" },
          { type: "kpi", id: "typical", metric: "typical" },
        ],
      };
      await writeFile(path.join(root, "dashboards", "d.yaml"), toYaml(withMedian));
      const end = Date.now() + 30_000;
      while (Date.now() < end) {
        const last = seen.at(-1) as { data?: { blocks: unknown[] } } | undefined;
        if (last?.data?.blocks.length === 2) break;
        await new Promise((r) => setTimeout(r, 300));
      }
      await server.idle();
      const dev = seen.at(-1) as { data?: { blocks: { id: string; value: unknown }[] } };
      const fresh = await dashboard(
        await project({ ...spec, dashboards: { d: withMedian } }, "window"),
        "d",
        url,
      );
      const pick = (d: unknown) =>
        (d as { blocks: { id: string; value: unknown }[] }).blocks.map((b) => [b.id, b.value]);
      console.log(
        "[A15] dev " +
          JSON.stringify(pick(dev.data)) +
          " fresh window " +
          JSON.stringify(pick(fresh.data)),
      );
      expect(JSON.stringify(pick(dev.data))).toBe(JSON.stringify(pick(fresh.data)));
    } finally {
      await server.close();
      await execute("UPDATE " + t + " SET amount = amount - 1000");
    }
  });

  it("A16 hatchmark dev with idle_in_transaction_session_timeout on the role", async () => {
    const secret = "S3cretPw_zq";
    await execute(
      "DO $$ BEGIN CREATE ROLE hm_reader LOGIN PASSWORD '" +
        secret +
        "'; EXCEPTION WHEN duplicate_object THEN NULL; END $$",
    );
    await execute("ALTER ROLE hm_reader PASSWORD '" + secret + "'");
    await execute("ALTER ROLE hm_reader SET idle_in_transaction_session_timeout = '3s'");
    const u = url.replace(/\/\/[^@]+@/, "//hm_reader:" + secret + "@");
    const t = await make("hm_idle", base("text", "text"), rows("'k' || (i % 3)", "'c' || (i % 7)"));
    await execute("GRANT SELECT ON " + t + " TO hm_reader");
    const spec: Spec = {
      table: t,
      metrics: { revenue: m("sum", "amount"), orders: m("count") },
      dashboards: {
        d: { title: "D", period: ALL, blocks: [{ type: "kpi", id: "revenue", metric: "revenue" }] },
      },
    };
    for (const read of ["window", "aggregate"]) {
      const root = await project(spec, read);
      const seen: {
        diagnostics: { severity: string; code: string; message: string }[];
        data?: unknown;
      }[] = [];
      const started = await startDevServer({
        root,
        port: 0,
        open: false,
        log: () => {},
        env: { HM_DB_URL: u },
        deps: {
          createExecutor: createDuckDbExecutor,
          runDashboard: async (...args: Parameters<typeof runDashboard>) => {
            const r = await runDashboard(...args);
            seen.push(r as never);
            return r;
          },
        },
      });
      if (!("server" in started)) throw new Error(JSON.stringify(started.report));
      try {
        await started.server.idle();
        await new Promise((r) => setTimeout(r, 5000));
        const n = seen.length;
        await writeFile(
          path.join(root, "dashboards", "d.yaml"),
          toYaml({
            title: "D",
            period: ALL,
            blocks: [
              { type: "kpi", id: "revenue", metric: "revenue" },
              { type: "kpi", id: "orders", metric: "orders" },
            ],
          }),
        );
        const end = Date.now() + 30_000;
        while (Date.now() < end && seen.length === n) await new Promise((r) => setTimeout(r, 300));
        await started.server.idle();
        const last = seen.at(-1);
        console.log(
          "[A16 " +
            read +
            "] builds " +
            seen.length +
            " errors " +
            JSON.stringify(last === undefined ? "none" : errors(last as never)),
        );
        expect(last === undefined ? ["no build"] : errors(last as never)).toEqual([]);
      } finally {
        await started.server.close();
      }
    }
    await execute("ALTER ROLE hm_reader RESET idle_in_transaction_session_timeout");
  });

  for (const [label, expr, sample] of [
    [
      "inet",
      "(ARRAY['10.0.0.1','10.0.0.1/32','::ffff:10.0.0.1', NULL])[1 + i % 4]::inet",
      "10.0.0.1",
    ],
    ["cidr", "(ARRAY['10.0.0.0/8','10.0.0.0/16', NULL])[1 + i % 3]::cidr", "10.0.0.0/8"],
    [
      "macaddr",
      "(ARRAY['08:00:2b:01:02:03','08-00-2B-01-02-04'])[1 + i % 2]::macaddr",
      "08:00:2b:01:02:03",
    ],
    ["name", "(ARRAY['West','west','é'])[1 + i % 3]::name", "West"],
    [
      "uuid",
      "(ARRAY['A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11','a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a12'])[1 + i % 2]::uuid",
      "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
    ],
    ["json", "(ARRAY['{\"a\": 1}','{\"a\":1}','[1, 2]'])[1 + i % 3]::json", '{"a": 1}'],
    ["jsonb", "(ARRAY['{\"a\": 1}','{\"a\":1}','[1, 2]'])[1 + i % 3]::jsonb", '{"a": 1}'],
    ["textarr", "(ARRAY['{a,b}','{\"a b\",c}','{}'])[1 + i % 3]::text[]", "{a,b}"],
    ["interval", "(ARRAY['1 day','24 hours','1 mon'])[1 + i % 3]::interval", "1 day"],
    ["money", "((i % 5) * 1.25)::money", "$1.25"],
    ["varbit", "(ARRAY['101','0101'])[1 + i % 2]::varbit", "101"],
    ["tsvector", "(ARRAY['a fat cat','cat fat a','rat'])[1 + i % 3]::tsvector", "'a' 'cat' 'fat'"],
    ["int4range", "(ARRAY['[1,5)','[1,4]','empty'])[1 + i % 3]::int4range", "[1,5)"],
    ["domain", "(ARRAY['West','west'])[1 + i % 2]::hm_dom", "West"],
    ["xml", "(ARRAY['<a>x</a>','<a>y</a>'])[1 + i % 2]::xml", "<a>x</a>"],
    ["bpchar3", "(ARRAY['ab','ab ','a'])[1 + i % 3]::char(3)", "ab"],
    [
      "varchar_c",
      "(ARRAY['West','west','WEST','é','é'])[1 + i % 5]::varchar(10) COLLATE \"en-x-icu\"",
      "West",
    ],
  ] as [string, string, string][]) {
    it("R1 column type " + label + ": dimension, distinct count and equality filter", async () => {
      await execute(
        "DO $$ BEGIN CREATE DOMAIN hm_dom AS text COLLATE hm_ci; EXCEPTION WHEN duplicate_object THEN NULL; END $$",
      );
      const pgType = (
        await query(
          "SELECT pg_typeof(" +
            expr.replaceAll("i % ", "1 % ").replaceAll("i)", "1)") +
            ")::text FROM (SELECT 1) AS z",
        )
      )[0]?.[0];
      const t = await make(
        "hm_type_" + label,
        "id integer, k " +
          (label === "bpchar3" ? "char(3)" : String(pgType)) +
          (label === "varchar_c" ? ' COLLATE "en-x-icu"' : "") +
          ", cust " +
          (label === "bpchar3" ? "char(3)" : String(pgType)) +
          (label === "varchar_c" ? ' COLLATE "en-x-icu"' : "") +
          ", amount numeric(12,2), qty bigint, at timestamptz, day date",
        "SELECT i, " +
          expr +
          ", " +
          expr +
          ", (i % 97) / 4.0, i % 13, timestamptz '2025-01-01 00:00+00' + i * interval '9 hours', date '2025-01-01' + (i % 160) FROM generate_series(1, 120) AS i",
      );
      const spec = textCase(t);
      (spec.metrics as Record<string, unknown>).west = m("sum", "amount", {
        filters: [{ column: "k", op: "eq", value: sample }],
      });
      (spec.metrics as Record<string, unknown>).notwest = m("count", undefined, {
        filters: [{ column: "k", op: "in", values: [sample, "zz"] }],
      });
      await differential("R1 " + label + " (" + String(pgType) + ")", spec);
    });
  }
});
