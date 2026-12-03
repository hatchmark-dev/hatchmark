import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import type { BarListData, DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  combinedState,
  customRangeDashboard,
  runDashboard,
  runDashboardBindings,
  runPeriodData,
} from "../../src/compiler/index.js";
import {
  createDatabaseStore,
  createDuckDbExecutor,
  nodeProjectHost,
} from "../../src/node/index.js";
import { loadProject, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const ROWS: [string, string | null, string | null, number | null, string | null, string][] = [
  ["2026-11-03T10:00:00Z", "Chrome", "paid", 100, "Web", "c1"],
  ["2026-11-04T10:00:00Z", "Chrome", "paid", 50, "Retail", "c2"],
  ["2026-11-05T10:00:00Z", "Chrome", "refunded", 30, "Web", "c1"],
  ["2026-11-06T10:00:00Z", "Safari", "refunded", 20, "Web", "c3"],
  ["2026-11-12T10:00:00Z", "Edge", "paid", 10, "Web", "c4"],
  ["2026-11-13T10:00:00Z", "Edge", "paid", -10, "Web", "c5"],
  ["2026-11-14T10:00:00Z", "Opera", "paid", 0, "Retail", "c6"],
  ["2026-11-15T10:00:00Z", "Lynx", "paid", null, "Web", "c7"],
  ["2026-11-16T10:00:00Z", "Brave", "pending", 40, null, "c8"],
  ["2026-11-17T10:00:00Z", null, "paid", 5, "Web", "c9"],
  ["2026-10-17T10:00:00Z", "Arc", "paid", 60, "Web", "c10"],
  ["2026-11-18T10:00:00Z", "Arc", "refunded", 5, "Web", "c10"],
  ["2026-11-19T10:00:00Z", "Vivaldi", "paid", 70, "Retail", "c11"],
  ["2026-11-20T10:00:00Z", "Vivaldi", "refunded", 15, null, "c11"],
  ["2026-11-21T10:00:00Z", "Konq", null, 25, "Web", "c12"],
  ["2026-11-02T10:00:00Z", "Dillo", "paid", 33, "Web", "c13"],
  ["2026-11-25T10:00:00Z", "Dillo", "refunded", 1, "Web", "c13"],
  ["2026-11-26T10:00:00Z", "Lynx", "pending", 3, "Retail", "c7"],
  ["2026-12-10T10:00:00Z", "Zed", "paid", 9, "Web", "c99"],
];

const t = { type: "aggregate", table: "orders", time: "ordered_at" };
const PAID = [{ column: "status", op: "eq", value: "paid" }];
const sqlM = (sql: string, additive: boolean) =>
  metric({ type: "sql", table: "orders", time: "ordered_at", sql, additive, filters: PAID });
const METRICS: Record<string, unknown> = {
  rev: metric({ ...t, aggregate: "sum", column: "amount", filters: PAID }),
  paid_n: metric({ ...t, aggregate: "count", filters: PAID }),
  paid_amt_n: metric({ ...t, aggregate: "count", column: "amount", filters: PAID }),
  paid_avg: metric({ ...t, aggregate: "avg", column: "amount", filters: PAID }),
  paid_max: metric({ ...t, aggregate: "max", column: "amount", filters: PAID }),
  paid_cd: metric({ ...t, aggregate: "count_distinct", column: "customer", filters: PAID }),
  nonretail_n: metric({
    ...t,
    aggregate: "count",
    filters: [{ column: "channel", op: "neq", value: "Retail" }],
  }),
  notpaid_sum: metric({
    ...t,
    aggregate: "sum",
    column: "amount",
    filters: [{ column: "status", op: "neq", value: "paid" }],
  }),
  nullchan_n: metric({ ...t, aggregate: "count", filters: [{ column: "channel", op: "is_null" }] }),
  notin_n: metric({
    ...t,
    aggregate: "count",
    filters: [{ column: "status", op: "not_in", values: ["paid", "refunded"] }],
  }),
  mixed_n: metric({
    ...t,
    aggregate: "count",
    filters: [
      { column: "status", op: "in", values: ["paid", "pending"] },
      { column: "channel", op: "neq", value: "Retail" },
    ],
  }),
  orders: metric({ ...t, aggregate: "count" }),
  refunds: metric({
    ...t,
    aggregate: "count",
    filters: [{ column: "status", op: "eq", value: "refunded" }],
  }),
  refund_rate: metric(
    { type: "ratio", numerator: "refunds", denominator: "orders" },
    { type: "percent" },
  ),
  cross_rate: metric(
    { type: "ratio", numerator: "refunds", denominator: "paid_n" },
    { type: "percent" },
  ),
  cd_rate: metric(
    { type: "ratio", numerator: "paid_cd", denominator: "orders" },
    { type: "percent" },
  ),
  sql_add: sqlM("sum(amount)", true),
  sql_cnt: sqlM("count(*)", true),
  sql_non: sqlM("sum(amount)", false),
  sql_u1: sqlM("coalesce(sum(amount), 99)", true),
};
const READ: Record<string, string> = {
  rev: "status = 'paid'",
  paid_n: "status = 'paid'",
  paid_amt_n: "status = 'paid'",
  paid_avg: "status = 'paid'",
  paid_max: "status = 'paid'",
  paid_cd: "status = 'paid'",
  nonretail_n: "channel IS DISTINCT FROM 'Retail'",
  notpaid_sum: "status IS DISTINCT FROM 'paid'",
  nullchan_n: "channel IS NULL",
  notin_n: "(status IS NULL OR status NOT IN ('paid', 'refunded'))",
  mixed_n: "status IN ('paid', 'pending') AND channel IS DISTINCT FROM 'Retail'",
  orders: "TRUE",
  refunds: "status = 'refunded'",
  sql_add: "status = 'paid'",
  sql_cnt: "status = 'paid'",
  sql_non: "status = 'paid'",
  sql_u1: "status = 'paid'",
};
const VALUE: Record<string, string> = {
  rev: "coalesce(sum(amount), 0)",
  paid_n: "count(*)",
  paid_amt_n: "count(amount)",
  paid_avg: "avg(amount)",
  paid_max: "max(amount)",
  paid_cd: "count(DISTINCT customer)",
  nonretail_n: "count(*)",
  notpaid_sum: "coalesce(sum(amount), 0)",
  nullchan_n: "count(*)",
  notin_n: "count(*)",
  mixed_n: "count(*)",
  orders: "count(*)",
  refunds: "count(*)",
  sql_add: "sum(amount)",
  sql_cnt: "count(*)",
  sql_non: "sum(amount)",
  sql_u1: "coalesce(sum(amount), 99)",
};
const RATIOS: Record<string, [string, string]> = {
  refund_rate: ["refunds", "orders"],
  cross_rate: ["refunds", "paid_n"],
  cd_rate: ["paid_cd", "orders"],
};
const NAMES = Object.keys(METRICS);
const blocks = [
  ...NAMES.map((m) => ({ type: "bar_list", id: "d_" + m, metric: m, by: "browser", limit: 50 })),
  {
    type: "bar_list",
    id: "bottom_paid_n",
    metric: "paid_n",
    by: "browser",
    order: "asc",
    limit: 2,
  },
  { type: "bar_list", id: "bottom_rev", metric: "rev", by: "browser", order: "asc", limit: 2 },
  { type: "bar_list", id: "top_rev", metric: "rev", by: "browser", limit: 3 },
];
const PERIOD = { asOf: "2026-12-15", range: "last_complete_month", compare: "none" };
const periodFilter = {
  type: "period",
  id: "period",
  options: [{ last_complete: "month" }, "all_time"],
  default: { last_complete: "month" },
};
const DASH = {
  plain: { title: "Plain", period: PERIOD, filters: [periodFilter], blocks },
  sel: {
    title: "Sel",
    period: PERIOD,
    filters: [{ type: "select", id: "ch", column: "channel" }],
    blocks,
  },
  multi: {
    title: "Multi",
    period: PERIOD,
    filters: [{ type: "select", id: "ch", column: "channel", multiple: true }],
    blocks,
  },
};

type Key = string | null;
let oracle: Oracle;
let csv: string;
let root: string;
let project: Awaited<ReturnType<typeof writeProject>>["project"];

const NOV = { start: "2026-11-01", end: "2026-12-01" };
const LATE = { start: "2026-11-10", end: "2026-12-01" };
const ALL = { start: "2000-01-01", end: "2100-01-01" };

async function grouped(m: string, w: { start: string; end: string }, extra: string) {
  const rows = await oracle.rows(
    "SELECT browser AS k, CAST(" +
      VALUE[m] +
      " AS DOUBLE) AS v FROM orders_t WHERE ordered_at >= TIMESTAMPTZ '" +
      w.start +
      " 00:00:00+00' AND ordered_at < TIMESTAMPTZ '" +
      w.end +
      " 00:00:00+00' AND (" +
      extra +
      ") AND (" +
      READ[m] +
      ") GROUP BY 1",
  );
  return new Map(rows.map((r) => [r.k as Key, (r.v as number | null) ?? null]));
}
async function want(m: string, w: { start: string; end: string }, extra = "TRUE") {
  const r = RATIOS[m];
  if (r === undefined) return grouped(m, w, extra);
  const [a, b] = [await grouped(r[0], w, extra), await grouped(r[1], w, extra)];
  const out = new Map<Key, number | null>();
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    const n = a.get(k) ?? 0;
    const d = b.get(k) ?? 0;
    out.set(k, d === 0 ? null : n / d);
  }
  return out;
}
const near = (a: unknown, b: number | null) =>
  b === null
    ? a === null
    : typeof a === "number" && Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b));

const BROWSER_NULL = new Set(["paid_cd", "sql_non", "sql_u1", "cd_rate"]);
async function check(
  label: string,
  data: DashboardData | undefined,
  w: { start: string; end: string },
  extra = "TRUE",
  cube = false,
) {
  const problems: string[] = [];
  if (data === undefined) return [label + ": no data"];
  for (const m of NAMES) {
    const b = data.blocks.find((x) => x.id === "d_" + m) as BarListData | undefined;
    if (b === undefined) {
      problems.push(label + " " + m + " missing block");
      continue;
    }
    const exp = await want(m, w, extra);
    const got = new Map(b.rows.map((r) => [r.key as Key, r.value]));
    for (const [k, v] of exp) {
      if (!got.has(k)) problems.push(label + " " + m + " drops " + k + " (want " + v + ")");
      else if (!near(got.get(k), v) && !(cube && BROWSER_NULL.has(m) && got.get(k) === null))
        problems.push(label + " " + m + " " + k + " got " + got.get(k) + " want " + v);
    }
    for (const k of got.keys())
      if (!exp.has(k)) problems.push(label + " " + m + " extra " + k + " = " + got.get(k));
    if (b.more !== 0) problems.push(label + " " + m + " more " + b.more);
  }
  for (const [id, m, dir, n] of [
    ["bottom_paid_n", "paid_n", 1, 2],
    ["bottom_rev", "rev", 1, 2],
    ["top_rev", "rev", -1, 3],
  ] as const) {
    const b = data.blocks.find((x) => x.id === id) as BarListData;
    const exp = [...(await want(m, w, extra))].filter(([, v]) => v !== null) as [Key, number][];
    const total = (await want(m, w, extra)).size;
    exp.sort(
      ([ka, a], [kb, bv]) =>
        dir * (a - bv) || (ka === null ? 1 : kb === null ? -1 : ka < kb ? -1 : ka > kb ? 1 : 0),
    );
    const gotRows = b.rows.map((r) => [r.key, r.value]);
    if (JSON.stringify(gotRows) !== JSON.stringify(exp.slice(0, n)))
      problems.push(
        label +
          " " +
          id +
          " rows " +
          JSON.stringify(gotRows) +
          " want " +
          JSON.stringify(exp.slice(0, n)),
      );
    if (b.more !== total - b.rows.length)
      problems.push(label + " " + id + " more " + b.more + " want " + (total - b.rows.length));
  }
  return problems;
}

beforeAll(async () => {
  oracle = await Oracle.open();
  const written = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Filtered bar lists",
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => ["metrics/" + n + ".yaml", m])),
    ...Object.fromEntries(Object.entries(DASH).map(([n, d]) => ["dashboards/" + n + ".yaml", d])),
  });
  root = written.root;
  project = written.project;
  await mkdir(path.join(root, "data"), { recursive: true });
  csv = path.join(root, "data", "orders.csv");
  const cell = (v: unknown) => (v === null ? "" : String(v));
  await writeFile(
    csv,
    [
      "ordered_at,browser,status,amount,channel,customer",
      ...ROWS.map((r) => r.map(cell).join(",")),
    ].join("\n") + "\n",
  );
  await oracle.run(
    "CREATE TABLE orders_t AS SELECT * FROM read_csv('" +
      csv +
      "', types={'browser':'VARCHAR','status':'VARCHAR','channel':'VARCHAR','amount':'DOUBLE'})",
  );
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

describe("filtered bar lists against an independent SQL oracle", () => {
  it("static build", async () => {
    const built = await run(root, project, "plain");
    expect(built.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(await check("static", built.data, NOV)).toEqual([]);
  });

  it("custom range and all_time preset from cubes", async () => {
    const built = await run(root, project, "plain");
    const config = project.config.spec;
    if (config === undefined || built.data === undefined) throw new Error("no config");
    const ex = await createDuckDbExecutor({ root, config });
    try {
      const periods = await runPeriodData(project, "plain", ex, built.data);
      if (periods.data?.custom === undefined) throw new Error(JSON.stringify(periods.diagnostics));
      expect(periods.data.custom.span.start).toBe("2026-10-17");
      const custom = customRangeDashboard(periods.data.custom, periods.data.filter, LATE);
      const problems = await check("custom", custom, LATE, "TRUE", true);
      problems.push(
        ...(await check(
          "all_time",
          Object.entries(periods.data.presets).find(([k]) => k.includes("all"))?.[1],
          ALL,
        )),
      );
      expect(problems).toEqual([]);
    } finally {
      await ex.close();
    }
  });

  it("select filter bindings, fanned together", async () => {
    const config = project.config.spec;
    if (config === undefined) throw new Error("no config");
    const ex = await createDuckDbExecutor({ root, config });
    try {
      const sets = [{ ch: ["Web"] }, { ch: ["Retail"] }, {}];
      const runs = await runDashboardBindings(project, "sel", ex, sets);
      const problems = [
        ...(await check("Web", runs[0]?.data, NOV, "channel = 'Web'")),
        ...(await check("Retail", runs[1]?.data, NOV, "channel = 'Retail'")),
        ...(await check("all", runs[2]?.data, NOV)),
      ];
      expect([
        problems,
        runs.flatMap((r) => r.diagnostics.filter((d) => d.severity === "error")),
      ]).toEqual([[], []]);
    } finally {
      await ex.close();
    }
  });

  it("combined multi select in the browser", async () => {
    const site = await buildProject(root);
    if (site.code !== 0) throw new Error(JSON.stringify(site.report).slice(0, 2000));
    const html = await readFile(path.join(root, "dist", "multi", "index.html"), "utf8");
    const segs = readSegments(
      JSON.parse(
        html.match(
          /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s,
        )?.[1] ?? "null",
      ),
    );
    {
      const combine = segs.combine;
      if (combine === undefined) throw new Error("no combine");
      const problems: string[] = [];
      for (const chosen of [["Web"], ["Retail"], ["Web", "Retail"]]) {
        const state = combinedState(
          combine,
          Object.keys(combine.bases)[0] as string,
          { ch: chosen },
          { ch: chosen },
        );
        problems.push(
          ...(await check(
            "multi " + chosen,
            state?.data,
            NOV,
            "channel IN (" + chosen.map((c) => "'" + c + "'").join(",") + ")",
            true,
          )),
        );
      }
      expect(problems).toEqual([]);
    }
  });
});

const URL = process.env.HM_TEST_POSTGRES_URL;
describe.skipIf(URL === undefined)("filtered bar lists pushed down to PostgreSQL", () => {
  const table = "hm_bar_filtered_" + String(process.pid);
  let conn: Awaited<ReturnType<Awaited<ReturnType<typeof DuckDBInstance.create>>["connect"]>>;
  const lit = (s: string) => "'" + s.replaceAll("'", "''") + "'";
  beforeAll(async () => {
    conn = await (await DuckDBInstance.create(":memory:")).connect();
    await conn.run("INSTALL postgres");
    await conn.run("LOAD postgres");
    await conn.run("ATTACH " + lit(URL as string) + " AS remote (TYPE postgres)");
    const exec = (sql: string) => conn.run("CALL postgres_execute('remote', " + lit(sql) + ")");
    await exec("DROP TABLE IF EXISTS " + table);
    await exec(
      "CREATE TABLE " +
        table +
        " (ordered_at timestamptz, browser text, status text, amount numeric(12,2), channel text, customer text)",
    );
    const v = (x: unknown) =>
      x === null ? "NULL" : typeof x === "number" ? String(x) : lit(String(x));
    await exec(
      "INSERT INTO " +
        table +
        " VALUES " +
        ROWS.map((r) => "(" + r.map(v).join(", ") + ")").join(", "),
    );
  });
  afterAll(async () => {
    await conn.run("CALL postgres_execute('remote', " + lit("DROP TABLE IF EXISTS " + table) + ")");
    conn.closeSync();
  });

  for (const read of ["aggregate", "window"]) {
    it("matches the oracle with read " + read, async () => {
      const written = await writeProject({
        "hatchmark.yaml": {
          ...PROJECT_DEFAULTS,
          name: "Filtered bar lists pg",
          timezone: "UTC",
          sources: {
            orders: {
              type: "postgres",
              env: "HM_DB_URL",
              table,
              read,
              freshness: { through: "as_of" },
            },
          },
        },
        ...Object.fromEntries(
          Object.entries(METRICS).map(([n, m]) => ["metrics/" + n + ".yaml", m]),
        ),
        "dashboards/plain.yaml": DASH.plain,
        "dashboards/sel.yaml": DASH.sel,
      });
      const env = { HM_DB_URL: URL };
      const { project: loaded } = await loadProject(nodeProjectHost(written.root, env));
      const config = loaded?.config.spec;
      if (loaded === undefined || config === undefined) throw new Error("invalid project");
      const databases = createDatabaseStore({ root: written.root, env });
      const ex = await createDuckDbExecutor({ root: written.root, config, databases });
      try {
        const plain = await runDashboard(loaded, "plain", ex);
        const sel = await runDashboardBindings(loaded, "sel", ex, [{ ch: ["Web"] }, {}]);
        const problems = [
          ...(await check(read + " plain", plain.data, NOV)),
          ...(await check(read + " Web", sel[0]?.data, NOV, "channel = 'Web'")),
          ...(await check(read + " all", sel[1]?.data, NOV)),
        ];
        expect([problems, plain.diagnostics.filter((d) => d.severity === "error")]).toEqual([
          [],
          [],
        ]);
      } finally {
        await ex.close();
        await databases.close();
      }
    });
  }
});
