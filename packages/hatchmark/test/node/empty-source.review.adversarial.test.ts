import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, expect, it } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import {
  type ExecutionContext,
  type KpiData,
  type PlannedParam,
  type PlannedQuery,
  planDashboard,
  runDashboard,
  type TableData,
} from "../../src/compiler/index.js";
import type { DatabaseStore } from "../../src/node/database.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, removeProjects, run, writeProject } from "./fixture.js";

afterAll(removeProjects);
const defined = <T>(value: T | undefined): T => {
  if (value === undefined) throw new Error("expected a value");
  return value;
};
const csvSource = { type: "csv", path: "orders.csv" };
const agg = (aggregate: string, column?: string, extra = {}) =>
  metric({
    type: "aggregate",
    table: "orders",
    aggregate,
    ...(column === undefined ? {} : { column }),
    time: "ordered_at",
    ...extra,
  });
const kpi = (m: string) => ({ type: "kpi", id: m, metric: m });
const errors = (r: Awaited<ReturnType<typeof run>>) =>
  r.diagnostics.filter((d) => d.severity === "error").map((d) => [d.code, d.message]);
const values = (r: Awaited<ReturnType<typeof run>>) =>
  Object.fromEntries(
    r.data?.blocks.filter((b) => b.type === "kpi").map((b) => [b.id, (b as KpiData).value]) ?? [],
  );
const defs = {
  count: agg("count"),
  total: agg("sum", "amount"),
  least: agg("min", "amount"),
  most: agg("max", "amount"),
  mid: agg("median", "amount"),
  avg: agg("avg", "amount"),
  ratio: metric({ type: "ratio", numerator: "total", denominator: "count" }),
};
const headers = "ordered_at,shipped_at,region,amount\n";
async function fixture(
  data: string,
  metrics: Record<string, unknown>,
  blocks: object[],
  {
    orders = csvSource as Record<string, unknown>,
    sources = {},
    files = {},
    range = "last_30_days",
  } = {},
) {
  return writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Review",
      timezone: "UTC",
      sources: { orders, ...sources },
    },
    "orders.csv": data,
    ...files,
    ...Object.fromEntries(Object.entries(metrics).map(([n, m]) => [`metrics/${n}.yaml`, m])),
    "dashboards/d.yaml": {
      title: "D",
      period: { asOf: "2026-05-02", range, compare: "none" },
      blocks,
    },
  });
}
async function sql(file: string, statement: string) {
  const instance = await DuckDBInstance.create(file);
  const connection = await instance.connect();
  try {
    await connection.run(statement);
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}
it("scatter reads both window columns of one header-only source", async () => {
  const p = await fixture(
    headers,
    {
      orders_count: agg("count"),
      shipped_count: agg("count", undefined, { time: "shipped_at" }),
    },
    [{ type: "scatter", id: "scatter", x: "orders_count", y: "shipped_count", by: "region" }],
  );
  const r = await run(p.root, p.project, "d");
  expect(errors(r)).toEqual([]);
  expect(r.data?.blocks[0]).toMatchObject({ type: "scatter", points: [] });
});
it("snapshot avg on a header-only source is null", async () => {
  const p = await fixture(
    headers,
    { snapshot_avg: agg("avg", "amount", { over_time: "avg" }) },
    [kpi("snapshot_avg")],
    {
      orders: { ...csvSource, snapshot: "ordered_at" },
    },
  );
  const r = await run(p.root, p.project, "d");
  expect(errors(r)).toEqual([]);
  expect(values(r)).toEqual({ snapshot_avg: null });
});
it("a header-only CSV agrees with a typed empty relation for aggregates, ratio, and table totals", async () => {
  const names = Object.keys(defs);
  const blocks = [
    ...names.map(kpi),
    {
      type: "table",
      id: "table",
      by: ["region"],
      metrics: names,
      totals: true,
      percentOfTotal: ["total"],
    },
  ];
  const p = await fixture(headers, defs, blocks);
  const t = await fixture("", defs, blocks, {
    orders: { type: "duckdb", path: "orders.duckdb", table: "events" },
  });
  await sql(
    `${t.root}/orders.duckdb`,
    "CREATE TABLE events(ordered_at DATE, shipped_at DATE, region VARCHAR, amount DECIMAL(19,4))",
  );
  const [actual, typed] = await Promise.all([
    run(p.root, p.project, "d"),
    run(t.root, t.project, "d"),
  ]);
  const table = (r: typeof actual) =>
    r.data?.blocks.find((b) => b.id === "table") as TableData | undefined;
  expect(errors(actual)).toEqual([]);
  expect(errors(typed)).toEqual([]);
  expect(values(actual)).toEqual({
    count: 0,
    total: 0,
    least: null,
    most: null,
    mid: null,
    avg: null,
    ratio: null,
  });
  expect(values(actual)).toEqual(values(typed));
  expect(table(actual)?.rows).toEqual([]);
  expect({ rows: table(actual)?.rows, total: table(actual)?.total }).toEqual({
    rows: table(typed)?.rows,
    total: table(typed)?.total,
  });
});
it("typed empty source with declared text time column still rejects the invalid schema", async () => {
  const p = await fixture("", { count: defs.count }, [kpi("count")], {
    orders: { type: "duckdb", path: "orders.duckdb", table: "events" },
  });
  await sql(
    `${p.root}/orders.duckdb`,
    "CREATE TABLE events(ordered_at VARCHAR, amount DECIMAL(19,4))",
  );
  const r = await run(p.root, p.project, "d");
  expect(errors(r)).toEqual([["HM2015", expect.stringContaining("has type VARCHAR")]]);
});
it("typed copied empty VARCHAR key must still match a VARCHAR filter table", async () => {
  const p = await fixture(
    "",
    {
      biggest: agg("max", "label", {
        filters: [{ column: "label", op: "in_table", table: "labels", key: "label" }],
      }),
    },
    [kpi("biggest")],
    {
      orders: { type: "duckdb", path: "orders.duckdb", table: "events" },
      sources: { labels: { type: "csv", path: "labels.csv" } },
      files: { "labels.csv": "label\nwest\n" },
    },
  );
  await sql(`${p.root}/orders.duckdb`, "CREATE TABLE events(ordered_at DATE, label VARCHAR)");
  const r = await run(p.root, p.project, "d");
  expect(errors(r)).toEqual([]);
  expect(values(r)).toEqual({ biggest: null });
});
it("a remote query materialized to zero rows retains its declared VARCHAR type", async () => {
  const p = await fixture("", { count: defs.count }, [kpi("count")], {
    orders: {
      type: "postgres",
      env: "REVIEW_URL",
      query: "SELECT ordered_at FROM events WHERE designated_day >= DATE '2026-04-01'",
      read: "window",
    },
  });
  const config = p.project.config.spec;
  expect(config?.sources.orders).toMatchObject({ type: "postgres", read: "window" });
  await sql(
    ":memory:",
    `COPY (SELECT 'soon'::VARCHAR AS ordered_at FROM range(1) WHERE FALSE) TO '${p.root}/window.parquet' (FORMAT PARQUET)`,
  );
  const db = {
    copy: async () => ({ file: "window.parquet", copied: ["ordered_at"] }),
    verify: async () => {},
  } as unknown as DatabaseStore;
  const executor = await createDuckDbExecutor({
    root: p.root,
    config: defined(config),
    databases: db,
    threads: 1,
  });
  try {
    const r = await runDashboard(p.project, "d", executor);
    expect(errors(r)).toEqual([["HM2015", expect.stringContaining("has type VARCHAR")]]);
  } finally {
    await executor.close();
  }
});
it("a mixed-time funnel reads both window columns of one header-only source", async () => {
  const p = await fixture(
    headers,
    {
      orders_count: agg("count"),
      shipped_count: agg("count", undefined, { time: "shipped_at" }),
    },
    [{ type: "funnel", id: "funnel", steps: ["orders_count", "shipped_count"] }],
  );
  const r = await run(p.root, p.project, "d");
  expect(errors(r)).toEqual([]);
});
it("a populated DECIMAL and DOUBLE source stays typed with no filter, date range, or pick matches", async () => {
  const metrics = { dec: agg("sum", "amount"), flt: agg("sum", "flt") };
  const p = await fixture("", metrics, [kpi("dec"), kpi("flt")], {
    orders: { type: "duckdb", path: "orders.duckdb", table: "events" },
  });
  await sql(
    `${p.root}/orders.duckdb`,
    "CREATE TABLE events(ordered_at DATE, region VARCHAR, amount DECIMAL(19,4), flt DOUBLE); INSERT INTO events VALUES (DATE '2026-05-01','East',12.3456,2.375)",
  );
  const plan = defined(planDashboard(p.project, "d").plan);
  const executor = await createDuckDbExecutor({
    root: p.root,
    config: defined(p.project.config.spec),
    threads: 1,
  });
  const context: ExecutionContext = {
    asOf: "2026-05-02",
    timezone: "UTC",
    anchors: plan.anchors,
    bindings: {},
  };
  const flag: Extract<PlannedParam, { kind: "select" }> = {
    id: "region",
    kind: "select",
    source: "orders",
    column: "region",
    operator: "in",
    multiple: false,
    default: [],
  };
  try {
    const r = await run(p.root, p.project, "d");
    expect(errors(r)).toEqual([]);
    expect(values(r)).toEqual({ dec: 12.3456, flt: 2.375 });
    for (const original of plan.queries) {
      const variants: [PlannedQuery, ExecutionContext][] = [
        [{ ...original, params: [{ ...flag, default: ["absent"] }] }, context],
        [original, { ...context, asOf: "2026-02-01" }],
        [
          {
            ...original,
            among: { dimensions: [{ kind: "column", column: "region" }], rows: [] },
          },
          context,
        ],
        [{ ...original, noRows: true }, context],
      ];
      for (const [query, at] of variants) {
        const built = await executor.sql(query, at);
        expect(built.text).not.toContain("SELECT * REPLACE");
        expect(await executor.execute(query, at)).toMatchObject({ rows: [[0]] });
      }
    }
  } finally {
    await executor.close();
  }
});
it("a populated mistyped date is not excused by filters, date ranges, or chart picks", async () => {
  const p = await fixture(`${headers}soon,2026-05-01,East,12\n`, { count: defs.count }, [
    kpi("count"),
  ]);
  const plan = defined(planDashboard(p.project, "d").plan);
  const original = defined(plan.queries[0]);
  const ex = await createDuckDbExecutor({
    root: p.root,
    config: defined(p.project.config.spec),
    threads: 1,
  });
  const context: ExecutionContext = {
    asOf: "2026-05-02",
    timezone: "UTC",
    anchors: plan.anchors,
    bindings: {},
  };
  const flag: Extract<PlannedParam, { kind: "select" }> = {
    id: "region",
    kind: "select",
    source: "orders",
    column: "region",
    operator: "in",
    multiple: false,
    default: ["missing"],
  };
  try {
    const variants: [PlannedQuery, ExecutionContext][] = [
      [original, { ...context, asOf: "2026-02-01" }],
      [{ ...original, params: [{ ...flag, default: ["missing"] }] }, context],
      [
        {
          ...original,
          among: { dimensions: [{ kind: "column", column: "region" }], rows: [] },
        },
        context,
      ],
      [{ ...original, noRows: true }, context],
    ];
    for (const [query, at] of variants) {
      await expect(ex.execute(query, at)).rejects.toThrow("has type VARCHAR");
    }
  } finally {
    await ex.close();
  }
});
it("header-only CSV amount can sum with a DOUBLE allowlist", async () => {
  const amount = agg("sum", "amount", {
    filters: [{ column: "amount", op: "in_table", table: "allowlist", key: "allowed" }],
  });
  const options = {
    sources: { allowlist: { type: "csv", path: "allowlist.csv" } },
    files: { "allowlist.csv": "allowed\n1.375\n" },
  };
  const p = await fixture(headers, { amount }, [kpi("amount")], options);
  const t = await fixture("", { amount }, [kpi("amount")], {
    ...options,
    orders: { type: "duckdb", path: "orders.duckdb", table: "events" },
  });
  const nonempty = await fixture(
    `${headers}2026-05-01,2026-05-02,East,1.375\n`,
    { amount },
    [kpi("amount")],
    options,
  );
  await sql(`${t.root}/orders.duckdb`, "CREATE TABLE events(ordered_at DATE, amount DOUBLE)");
  const [a, b, c] = await Promise.all([
    run(p.root, p.project, "d"),
    run(t.root, t.project, "d"),
    run(nonempty.root, nonempty.project, "d"),
  ]);
  expect(errors(c)).toEqual([]);
  expect(values(c)).toEqual({ amount: 1.375 });
  expect(errors(b)).toEqual([]);
  expect(values(b)).toEqual({ amount: 0 });
  expect(errors(a)).toEqual([]);
  expect(values(a)).toEqual({ amount: 0 });
});
it("no phantom shares when table category groups come from another source", async () => {
  const denom = metric({
    type: "aggregate",
    table: "sessions",
    aggregate: "count",
    time: "ordered_at",
  });
  const cross = metric({ type: "ratio", numerator: "total", denominator: "sessions" });
  const names = ["total", "sessions", "cross"];
  const blocks = [
    ...names.map(kpi),
    {
      type: "table",
      id: "table",
      by: ["region"],
      metrics: names,
      totals: true,
      percentOfTotal: ["total", "sessions"],
    },
  ];
  const p = await fixture(headers, { total: defs.total, sessions: denom, cross }, blocks, {
    sources: { sessions: { type: "csv", path: "sessions.csv" } },
    files: {
      "sessions.csv": "ordered_at,region\n2026-05-01,East\n2026-05-01,East\n2026-05-01,West\n",
    },
  });
  const r = await run(p.root, p.project, "d");
  expect(errors(r)).toEqual([]);
  expect(values(r)).toEqual({ total: 0, sessions: 3, cross: 0 });
  const table = r.data?.blocks.find((b) => b.id === "table") as TableData;
  expect(table?.total?.values).toMatchObject({ total: 0, sessions: 3, cross: 0 });
  expect(table?.rows).toMatchObject([
    {
      keys: ["East"],
      values: { total: 0, sessions: 2, cross: 0 },
      share: { total: null, sessions: 2 / 3 },
    },
    {
      keys: ["West"],
      values: { total: 0, sessions: 1, cross: 0 },
      share: { total: null, sessions: 1 / 3 },
    },
  ]);
});

async function checkProject(root: string) {
  let out = "";
  const code = await cli(["check", "--json", "--cwd", root], {
    stdout: (text) => {
      out += text;
    },
    stderr: () => {},
    cwd: root,
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  const report = JSON.parse(out);
  return {
    code,
    errors: report.diagnostics
      .filter((d: { severity: string }) => d.severity === "error")
      .map((d: { code: string }) => d.code),
  };
}

it("temporal table-filter key and query time keep one compatible type", async () => {
  const count = agg("count", undefined, {
    filters: [{ column: "ordered_at", op: "in_table", table: "allowlist", key: "allowed" }],
  });
  const opts = {
    sources: { allowlist: { type: "csv", path: "allowlist.csv" } },
    files: { "allowlist.csv": "allowed\n2026-05-01T10:11:12Z\n" },
  };
  const p = await fixture(
    `${headers}2026-05-01T10:11:12Z,2026-05-02,East,1.375\n`,
    { count },
    [kpi("count")],
    opts,
  );
  const e = await fixture(headers, { count }, [kpi("count")], opts);
  const t = await fixture("", { count }, [kpi("count")], {
    ...opts,
    orders: { type: "duckdb", path: "orders.duckdb", table: "events" },
  });
  await sql(`${t.root}/orders.duckdb`, "CREATE TABLE events(ordered_at TIMESTAMP WITH TIME ZONE)");
  expect(p.project.columnTypes.get("orders")?.find((c) => c.name === "ordered_at")?.type).toBe(
    "TIMESTAMP WITH TIME ZONE",
  );
  const populated = await run(p.root, p.project, "d");
  expect(errors(populated)).toEqual([]);
  expect(values(populated)).toEqual({ count: 1 });
  const declared = await run(t.root, t.project, "d");
  expect(errors(declared)).toEqual([]);
  expect(values(declared)).toEqual({ count: 0 });
  const actual = await run(e.root, e.project, "d");
  expect(errors(actual)).toEqual([]);
  expect(values(actual)).toEqual({ count: 0 });
});

it.each([
  ["in_table", 0],
  ["not_in_table", 1],
])("a header-only right-hand lookup keeps the %s empty-set result", async (op, wanted) => {
  const count = agg("count", undefined, {
    filters: [{ column: "amount", op, table: "allowlist", key: "allowed" }],
  });
  const data = `${headers}2026-05-01,2026-05-02,East,1.375\n`;
  const csv = await fixture(data, { count }, [kpi("count")], {
    sources: { allowlist: { type: "csv", path: "allowlist.csv" } },
    files: { "allowlist.csv": "allowed\n" },
  });
  const typed = await fixture(data, { count }, [kpi("count")], {
    sources: { allowlist: { type: "duckdb", path: "allowed.duckdb", table: "allowed" } },
  });
  await sql(`${typed.root}/allowed.duckdb`, "CREATE TABLE allowed(allowed DOUBLE)");
  const expected = await run(typed.root, typed.project, "d");
  expect(errors(expected)).toEqual([]);
  expect(values(expected)).toEqual({ count: wanted });
  const check = await checkProject(csv.root);
  expect(check).toEqual({ code: 0, errors: [] });
  const actual = await run(csv.root, csv.project, "d");
  expect(errors(actual)).toEqual([]);
  expect(values(actual)).toEqual({ count: wanted });
});
it.each(["in_table", "not_in_table"])(
  "two inferred-empty CSVs preserve typed-empty sum with %s",
  async (op) => {
    const amount = agg("sum", "amount", {
      filters: [{ column: "amount", op, table: "allowlist", key: "allowed" }],
    });
    const typed = await fixture("", { amount }, [kpi("amount")], {
      orders: { type: "duckdb", path: "orders.duckdb", table: "events" },
      sources: { allowlist: { type: "duckdb", path: "orders.duckdb", table: "allowlist" } },
    });
    await sql(
      `${typed.root}/orders.duckdb`,
      "CREATE TABLE events(ordered_at DATE, amount DOUBLE); CREATE TABLE allowlist(allowed DOUBLE)",
    );
    const populated = await fixture(
      `${headers}2026-05-01,2026-05-02,East,1.375\n`,
      { amount },
      [kpi("amount")],
      {
        sources: { allowlist: { type: "csv", path: "allowlist.csv" } },
        files: { "allowlist.csv": "allowed\n1.375\n" },
      },
    );
    const inferred = await fixture(headers, { amount }, [kpi("amount")], {
      sources: { allowlist: { type: "csv", path: "allowlist.csv" } },
      files: { "allowlist.csv": "allowed\n" },
    });
    const before = await run(populated.root, populated.project, "d");
    expect(errors(before)).toEqual([]);
    expect(values(before)).toEqual({ amount: op === "in_table" ? 1.375 : 0 });
    const oracle = await run(typed.root, typed.project, "d");
    expect(errors(oracle)).toEqual([]);
    expect(values(oracle)).toEqual({ amount: 0 });
    expect(await checkProject(inferred.root)).toEqual({ code: 0, errors: [] });
    const got = await run(inferred.root, inferred.project, "d");
    expect(errors(got)).toEqual([]);
    expect(values(got)).toEqual({ amount: 0 });
  },
);
it("an inferred-empty key cannot erase the known type from another key", async () => {
  const amount = agg("sum", "amount", {
    filters: [
      { column: "amount", op: "in_table", table: "present", key: "allowed" },
      { column: "amount", op: "not_in_table", table: "absent", key: "allowed" },
    ],
  });
  const files = { "present.csv": "allowed\n1.375\n", "absent.csv": "allowed\n" };
  const present = { type: "csv", path: "present.csv" };
  const inferred = await fixture(headers, { amount }, [kpi("amount")], {
    sources: { present, absent: { type: "csv", path: "absent.csv" } },
    files,
  });
  const typed = await fixture("", { amount }, [kpi("amount")], {
    orders: { type: "duckdb", path: "orders.duckdb", table: "events" },
    sources: { present, absent: { type: "duckdb", path: "orders.duckdb", table: "allowlist" } },
    files,
  });
  await sql(
    `${typed.root}/orders.duckdb`,
    "CREATE TABLE events(ordered_at DATE, amount DOUBLE); CREATE TABLE allowlist(allowed DOUBLE)",
  );
  expect(await checkProject(typed.root)).toEqual({ code: 0, errors: [] });
  const oracle = await run(typed.root, typed.project, "d");
  expect(errors(oracle)).toEqual([]);
  expect(values(oracle)).toEqual({ amount: 0 });
  expect(await checkProject(inferred.root)).toEqual({ code: 0, errors: [] });
  const got = await run(inferred.root, inferred.project, "d");
  expect(errors(got)).toEqual([]);
  expect(values(got)).toEqual({ amount: 0 });
});
