import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import type { KpiData, TableData } from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, describe, expect, it, vi } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { runDashboard } from "../../src/compiler/index.js";
import { singleStatement } from "../../src/node/database.js";
import {
  createDatabaseStore,
  createDuckDbExecutor,
  nodeProjectHost,
} from "../../src/node/index.js";
import { columnType, retryAfterSeconds } from "../../src/node/posthog.js";
import {
  type DatabaseSource,
  loadProject,
  PROJECT_DEFAULTS,
  projectConfigSchema,
} from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";
import {
  expectSeedDashboard,
  SEED_DASHBOARDS,
  SEED_METRICS,
  SEED_QUERY,
  seedEvents,
} from "./posthog-fixture.js";

vi.setConfig({ testTimeout: 60_000 });

const KEY = "phx_hmTestKey0123456789abcdefABCDEF";
const ENV = { POSTHOG_KEY: KEY };

interface Request {
  path: string;
  headers: IncomingHttpHeaders;
  body: {
    query: { kind: string; query: string; limit?: number; modifiers?: Record<string, unknown> };
    refresh?: string;
    name?: string;
  };
}

interface Reply {
  status?: number;
  json?: unknown;
  text?: string;
  headers?: Record<string, string>;
}

const servers: { close(): void }[] = [];
const roots: string[] = [];
afterAll(async () => {
  for (const server of servers.splice(0)) server.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fake(answer: (request: Request) => Reply) {
  const requests: Request[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", () => {
      const request = { path: req.url ?? "", headers: req.headers, body: JSON.parse(raw || "{}") };
      requests.push(request);
      const reply = answer(request);
      res.writeHead(reply.status ?? 200, {
        "content-type": "application/json",
        ...(reply.headers ?? {}),
      });
      res.end(reply.text ?? JSON.stringify(reply.json ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return { host: `http://127.0.0.1:${port}`, requests };
}

const isProbe = (request: Request) => /\) LIMIT 0$/.test(request.body.query.query);

/** PostHog's answers to the probe and to the read, given the read's rows as PostHog writes them. */
const table =
  (types: [string, string][], rows: unknown[][]) =>
  (request: Request): Reply =>
    isProbe(request)
      ? { json: { results: [], types, columns: types.map((t) => t[0]) } }
      : {
          json: {
            results: rows,
            types: types.map(([name, type]) => [
              name,
              "text" in columnType(type) && (columnType(type) as { text: boolean }).text
                ? "Nullable(String)"
                : type,
            ]),
            columns: types.map((t) => t[0]),
            hasMore: false,
            limit: request.body.query.limit,
          },
        };

const source = (host: string, extra: Record<string, unknown> = {}) =>
  ({
    type: "posthog",
    env: "POSTHOG_KEY",
    host,
    project: 42,
    query: "SELECT day, plan, signups, revenue FROM daily",
    ...extra,
  }) as DatabaseSource;

async function tempDir() {
  const root = await mkdtemp(path.join(tmpdir(), "hm-posthog-"));
  roots.push(root);
  return root;
}

const metric = (body: Record<string, unknown>) => ({
  label: "Metric",
  format: { type: "number" },
  better: "up",
  ...body,
});

async function project(
  posthog: Record<string, unknown>,
  metrics: Record<string, unknown> = {},
  dashboards: Record<string, unknown> = {},
) {
  const root = await tempDir();
  const files: Record<string, unknown> = {
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Product",
      timezone: "America/New_York",
      sources: {
        daily: { freshness: { through: "as_of" }, ...posthog },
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

async function cliRun(root: string, args: string[], env: Record<string, string | undefined>) {
  let all = "";
  const code = await cli([...args, "--cwd", root], {
    stdout: (t) => {
      all += t;
    },
    stderr: (t) => {
      all += t;
    },
    cwd: root,
    env,
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, all };
}

async function dashboard(root: string, name: string, env: Record<string, string> = ENV) {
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

async function copyRows(root: string, host: string, extra: Record<string, unknown> = {}) {
  const store = createDatabaseStore({ root, env: ENV });
  try {
    const copy = await store.copy("daily", source(host, extra));
    const instance = await DuckDBInstance.create(":memory:");
    const connection = await instance.connect();
    try {
      await connection.run("SET TimeZone = 'UTC'");
      const file = path.join(root, copy.file);
      const types = (
        await connection.runAndReadAll(`DESCRIBE SELECT * FROM read_parquet('${file}')`)
      )
        .getRows()
        .map((r) => [String(r[0]), String(r[1])]);
      return { copy, types, connection, instance, file };
    } catch (error) {
      connection.closeSync();
      instance.closeSync();
      throw error;
    }
  } finally {
    await store.close();
  }
}

async function failure(answer: (request: Request) => Reply, extra: Record<string, unknown> = {}) {
  const server = await fake(answer);
  const root = await tempDir();
  const store = createDatabaseStore({ root, env: ENV });
  try {
    await store.copy("daily", source(server.host, extra));
    return { error: undefined, requests: server.requests };
  } catch (error) {
    return {
      error: error as { code: string; message: string; help?: string },
      requests: server.requests,
    };
  } finally {
    await store.close();
  }
}

const TYPES: [string, string][] = [
  ["day", "Date"],
  ["plan", "LowCardinality(Nullable(String))"],
  ["signups", "UInt64"],
  ["revenue", "Decimal(38, 2)"],
  ["ratio", "Float64"],
  ["paid", "Bool"],
  ["at", "DateTime64(6, 'UTC')"],
  ["local_at", "DateTime64(6, 'America/New_York')"],
  ["tags", "Array(String)"],
  ["delta", "Int32"],
  ["gap", "Nullable(Int64)"],
  ["id", "UUID"],
];

describe("posthog source config", () => {
  const parse = (extra: Record<string, unknown>) =>
    projectConfigSchema.safeParse({
      ...PROJECT_DEFAULTS,
      name: "Product",
      timezone: "UTC",
      sources: {
        s: { type: "posthog", env: "POSTHOG_KEY", project: 42, query: "SELECT 1 AS a", ...extra },
      },
    });

  it("takes a key variable, a project id and a HogQL query, with US Cloud as the default host", () => {
    expect(parse({}).success).toBe(true);
    expect(parse({ host: "https://eu.posthog.com" }).success).toBe(true);
    expect(parse({ host: "http://posthog.internal:8000/analytics/" }).success).toBe(true);
    expect(parse({ max_age: { hours: 1 }, timezone: "America/New_York" }).success).toBe(true);
  });

  it("refuses an ingestion host, a URL with credentials or a query string, a project name, a table and no query", () => {
    expect(parse({ host: "https://us.i.posthog.com" }).success).toBe(false);
    expect(parse({ host: "https://reader:secret@posthog.example.com" }).success).toBe(false);
    expect(parse({ host: "https://posthog.example.com/?x=1" }).success).toBe(false);
    expect(parse({ host: "ftp://posthog.example.com" }).success).toBe(false);
    expect(parse({ host: "us.posthog.com" }).success).toBe(false);
    expect(parse({ project: "acme" }).success).toBe(false);
    expect(parse({ project: 0 }).success).toBe(false);
    expect(parse({ table: "events" }).success).toBe(false);
    expect(parse({ read: "aggregate" }).success).toBe(false);
    expect(parse({ query: undefined }).success).toBe(false);
    expect(parse({ env: "phx_abc def" }).success).toBe(false);
  });

  it("warns in check and fails build when the key variable is not set", async () => {
    const root = await project(
      source("https://us.posthog.com") as Record<string, unknown>,
      { days: metric({ type: "aggregate", table: "daily", aggregate: "count", time: "day" }) },
      {
        d: {
          title: "D",
          period: { asOf: "2026-11-30", range: "all_time", compare: "none" },
          blocks: [{ type: "kpi", id: "days", metric: "days" }],
        },
      },
    );
    const checked = await cliRun(root, ["check", "--json"], {});
    expect(checked.code).toBe(0);
    expect(checked.all).toContain("HM2040");
    const built = await cliRun(root, ["build", "--json"], {});
    expect(built.code).toBe(3);
    expect(built.all).toContain("HM2040");
  });
});

describe("posthog queries are one statement", () => {
  it("reads ClickHouse comments, backslash escapes and quoted names, and drops a final semicolon", () => {
    const cases: [string, string | undefined][] = [
      ["SELECT 1 AS a;", "SELECT 1 AS a"],
      ["SELECT 'a;b' AS a -- c;\n;", "SELECT 'a;b' AS a"],
      ["SELECT 'it\\'s; fine' AS a", "SELECT 'it\\'s; fine' AS a"],
      ["SELECT `a;` FROM t /* ; */", "SELECT `a;` FROM t"],
      ['SELECT "a\\";" FROM t', 'SELECT "a\\";" FROM t'],
      ["SELECT 1; SELECT 2", undefined],
    ];
    for (const [query, expected] of cases)
      expect(singleStatement("posthog", query), query).toBe(expected);
  });
});

describe("posthog column types", () => {
  it("maps ClickHouse types and asks for text where JSON would lose digits", () => {
    expect(columnType("LowCardinality(Nullable(String))")).toEqual({
      type: "VARCHAR",
      text: false,
    });
    expect(columnType("UInt64")).toEqual({ type: "UBIGINT", text: true });
    expect(columnType("Int32")).toEqual({ type: "INTEGER", text: false });
    expect(columnType("Decimal(18, 4)")).toEqual({ type: "DECIMAL(18,4)", text: true });
    expect(columnType("Decimal64(2)")).toEqual({ type: "DECIMAL(18,2)", text: true });
    expect(columnType("Decimal128(10)")).toEqual({ type: "DECIMAL(38,10)", text: true });
    expect(columnType("Float32")).toEqual({ type: "FLOAT", text: true });
    expect(columnType("DateTime64(6, 'UTC')")).toEqual({
      type: "TIMESTAMP WITH TIME ZONE",
      text: false,
    });
    expect(columnType("DateTime")).toEqual({ type: "TIMESTAMP WITH TIME ZONE", text: false });
    expect(columnType("Date32")).toEqual({ type: "DATE", text: false });
    expect(columnType("Enum8('a' = 1, 'b' = 2)")).toEqual({ type: "VARCHAR", text: false });
    expect(columnType("Map(String, UInt64)")).toEqual({ type: "VARCHAR", text: true });
    expect(columnType("Decimal(76, 2)")).toHaveProperty("unreadable");
    expect(columnType("Int256")).toHaveProperty("unreadable");
  });

  it("reads Retry-After as seconds or as an HTTP date", () => {
    expect(retryAfterSeconds("37")).toBe(37);
    expect(
      retryAfterSeconds("Tue, 01 Dec 2026 08:00:30 GMT", Date.parse("2026-12-01T08:00:00Z")),
    ).toBe(30);
    expect(retryAfterSeconds("soon")).toBeUndefined();
    expect(retryAfterSeconds(undefined)).toBeUndefined();
  });
});

describe("posthog source reads", () => {
  const ROWS = [
    [
      "2026-11-01",
      "pro",
      "18446744073709551615",
      "12345678901234567.89",
      "0.1",
      true,
      "2026-03-08T06:30:00.123456Z",
      "2026-03-08T03:30:00-04:00",
      "['a','b']",
      -5,
      null,
      "0193b8a2-0000-7000-8000-000000000001",
    ],
    [
      "2026-11-02",
      null,
      "0",
      "-0.01",
      "nan",
      false,
      "2026-03-08T04:59:59.999999Z",
      "2026-03-08T01:30:00-05:00",
      "[]",
      2147483647,
      "-9223372036854775808",
      "0193b8a2-0000-7000-8000-000000000002",
    ],
    ["2026-11-03", "free", "7", "0.00", "-inf", null, null, null, null, null, "1", null],
  ];

  it("copies every type exactly, with instants in UTC and decimals and 64-bit integers as text", async () => {
    const server = await fake(table(TYPES, ROWS));
    const root = await tempDir();
    const { types, connection, instance, file } = await copyRows(root, server.host);
    try {
      expect(Object.fromEntries(types)).toEqual({
        day: "DATE",
        plan: "VARCHAR",
        signups: "UBIGINT",
        revenue: "DECIMAL(38,2)",
        ratio: "DOUBLE",
        paid: "BOOLEAN",
        at: "TIMESTAMP WITH TIME ZONE",
        local_at: "TIMESTAMP WITH TIME ZONE",
        tags: "VARCHAR",
        delta: "INTEGER",
        gap: "BIGINT",
        id: "VARCHAR",
      });
      const rows = (
        await connection.runAndReadAll(
          `SELECT CAST(day AS VARCHAR), plan, CAST(signups AS VARCHAR), CAST(revenue AS VARCHAR), CAST(ratio AS VARCHAR), paid, epoch_us("at"), epoch_us(local_at), tags, delta, CAST(gap AS VARCHAR), id FROM read_parquet('${file}') ORDER BY day`,
        )
      ).getRows();
      expect(rows.map((r) => r.map((v) => (typeof v === "bigint" ? String(v) : v)))).toEqual([
        [
          "2026-11-01",
          "pro",
          "18446744073709551615",
          "12345678901234567.89",
          "0.1",
          true,
          String(Date.parse("2026-03-08T06:30:00.123Z") * 1000 + 456),
          String(Date.parse("2026-03-08T07:30:00Z") * 1000),
          "['a','b']",
          -5,
          null,
          "0193b8a2-0000-7000-8000-000000000001",
        ],
        [
          "2026-11-02",
          null,
          "0",
          "-0.01",
          "nan",
          false,
          String(Date.parse("2026-03-08T04:59:59.999Z") * 1000 + 999),
          String(Date.parse("2026-03-08T06:30:00Z") * 1000),
          "[]",
          2147483647,
          "-9223372036854775808",
          "0193b8a2-0000-7000-8000-000000000002",
        ],
        ["2026-11-03", "free", "7", "0.00", "-inf", null, null, null, null, null, "1", null],
      ]);
    } finally {
      connection.closeSync();
      instance.closeSync();
    }
    const [probe, read] = server.requests;
    expect(server.requests).toHaveLength(2);
    for (const request of [probe, read]) {
      expect(request?.path).toBe("/api/projects/42/query/");
      expect(request?.headers.authorization).toBe(`Bearer ${KEY}`);
      expect(request?.body.query.kind).toBe("HogQLQuery");
      expect(request?.body.query.modifiers).toEqual({ convertToProjectTimezone: false });
      expect(request?.body.refresh).toBe("force_blocking");
    }
    expect(probe?.body.query.query).toBe(
      "SELECT * FROM (\nSELECT day, plan, signups, revenue FROM daily\n) LIMIT 0",
    );
    expect(probe?.body.query.limit).toBeUndefined();
    expect(read?.body.query.limit).toBe(49_999);
    expect(read?.body.query.query).toBe(
      "SELECT `day`, `plan`, accurateCast(`signups`, 'Nullable(String)') AS `signups`, accurateCast(`revenue`, 'Nullable(String)') AS `revenue`, accurateCast(`ratio`, 'Nullable(String)') AS `ratio`, `paid`, `at`, `local_at`, accurateCast(`tags`, 'Nullable(String)') AS `tags`, `delta`, accurateCast(`gap`, 'Nullable(String)') AS `gap`, `id` FROM (\nSELECT day, plan, signups, revenue FROM daily\n)",
    );
  });

  it("reads the whole result with SELECT * when no column needs text", async () => {
    const server = await fake(
      table(
        [
          ["day", "Date"],
          ["plan", "String"],
        ],
        [["2026-11-01", "pro"]],
      ),
    );
    await copyRows(await tempDir(), server.host).then(({ connection, instance }) => {
      connection.closeSync();
      instance.closeSync();
    });
    expect(server.requests[1]?.body.query.query).toBe(
      "SELECT * FROM (\nSELECT day, plan, signups, revenue FROM daily\n)",
    );
  });

  const SIMPLE: [string, string][] = [
    ["day", "Date"],
    ["plan", "Nullable(String)"],
    ["signups", "UInt64"],
    ["revenue", "Decimal(18, 2)"],
  ];
  const DAILY = [
    ["2026-11-01", "pro", "3", "30.00"],
    ["2026-11-01", "free", "10", "0.00"],
    ["2026-11-02", "pro", "2", "19.98"],
    ["2026-11-02", null, "4", "0.50"],
    ["2026-11-03", "team", "1", "99.00"],
    ["2026-11-03", "free", "0", "0.00"],
  ];
  const METRICS = {
    signups: metric({
      type: "aggregate",
      table: "daily",
      aggregate: "sum",
      column: "signups",
      time: "day",
    }),
    revenue: metric({
      type: "aggregate",
      table: "daily",
      aggregate: "sum",
      column: "revenue",
      time: "day",
      format: { type: "currency", currency: "USD" },
    }),
    paying_days: metric({
      type: "aggregate",
      table: "daily",
      aggregate: "count",
      time: "day",
      filters: [{ column: "plan", op: "in", values: ["pro", "team"] }],
    }),
  };
  const DASHBOARDS = {
    totals: {
      title: "Totals",
      period: { asOf: "2026-11-30", range: "all_time", compare: "none" },
      blocks: [
        { type: "table", id: "by_plan", by: ["plan"], metrics: ["signups", "revenue"] },
        { type: "kpi", id: "paying", metric: "paying_days" },
      ],
    },
  };

  it("builds a dashboard whose groups, null group and total match sums computed from the rows", async () => {
    const server = await fake(table(SIMPLE, DAILY));
    const root = await project(source(server.host) as Record<string, unknown>, METRICS, DASHBOARDS);
    const built = await dashboard(root, "totals");
    expect(built.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const cents = (v: unknown) => Math.round(Number(v) * 100);
    const oracle = new Map<string | null, { signups: number; revenue: number }>();
    for (const [, plan, signups, revenue] of DAILY) {
      const key = (plan as string | null) ?? null;
      const row = oracle.get(key) ?? { signups: 0, revenue: 0 };
      row.signups += Number(signups);
      row.revenue += cents(revenue);
      oracle.set(key, row);
    }
    const block = built.data?.blocks.find((b) => b.id === "by_plan") as TableData;
    const groups = block.rows.filter((r) => r.kind === undefined);
    expect(groups).toHaveLength(oracle.size);
    for (const [plan, expected] of oracle) {
      const row = groups.find((r) => r.keys[0] === plan);
      expect(row?.values.signups, String(plan)).toBe(expected.signups);
      expect(cents(row?.values.revenue), String(plan)).toBe(expected.revenue);
    }
    expect(block.total?.values.signups).toBe(DAILY.reduce((s, r) => s + Number(r[2]), 0));
    expect(cents(block.total?.values.revenue)).toBe(DAILY.reduce((s, r) => s + cents(r[3]), 0));
    const paying = built.data?.blocks.find((b) => b.id === "paying") as KpiData;
    expect(paying.value).toBe(DAILY.filter((r) => r[1] === "pro" || r[1] === "team").length);
  });

  it("checks columns with the probe alone, and reuses a copy younger than max_age", async () => {
    const server = await fake(table(SIMPLE, DAILY));
    const root = await project(
      source(server.host, { max_age: { hours: 1 } }) as Record<string, unknown>,
      METRICS,
      DASHBOARDS,
    );
    const checked = await cliRun(root, ["check", "--json"], ENV);
    expect(checked.code).toBe(0);
    expect(server.requests.every(isProbe)).toBe(true);
    expect(server.requests.length).toBeGreaterThan(0);
    const first = await cliRun(root, ["build", "--json"], ENV);
    expect(first.code, first.all).toBe(0);
    const reads = server.requests.filter((r) => !isProbe(r)).length;
    expect(reads).toBe(1);
    const second = await cliRun(root, ["build", "--json"], ENV);
    expect(second.code, second.all).toBe(0);
    expect(server.requests.filter((r) => !isProbe(r)).length).toBe(reads);
  });
});

describe("posthog seeded signups", () => {
  it("buckets instants into New York days across the change to daylight time", async () => {
    const server = await fake(
      table(
        [
          ["id", "UUID"],
          ["user", "String"],
          ["at", "DateTime64(6, 'UTC')"],
          ["plan", "Nullable(String)"],
          ["revenue", "Nullable(Decimal(18, 2))"],
        ],
        seedEvents().map((e) => [
          e.uuid,
          e.distinct_id,
          e.timestamp,
          e.plan ?? null,
          e.revenue === undefined ? null : Number(e.revenue).toFixed(2),
        ]),
      ),
    );
    const root = await project(
      source(server.host, { query: SEED_QUERY }) as Record<string, unknown>,
      SEED_METRICS,
      SEED_DASHBOARDS,
    );
    const built = await dashboard(root, "signups");
    expect(built.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expectSeedDashboard(built.data?.blocks);
  });
});

describe("posthog failures", () => {
  const echo =
    (status: number, headers: Record<string, string> = {}) =>
    (): Reply => ({
      status,
      headers,
      json: { type: "error", detail: `rejected ${KEY} for this request` },
    });

  it("maps PostHog's answers to diagnostics and never prints the key", async () => {
    const cases: [string, (request: Request) => Reply, string, RegExp][] = [
      ["401", echo(401), "HM2041", /refused the API key in POSTHOG_KEY/],
      ["403", echo(403), "HM2041", /does not let the API key in POSTHOG_KEY query project 42/],
      ["404", echo(404), "HM2041", /has no project 42/],
      ["400", echo(400), "HM2051", /fails in PostHog: rejected \*\*\* for this request/],
      ["429 seconds", echo(429, { "retry-after": "37" }), "HM2059", /retry after 37 s/],
      ["429 without a wait", echo(429), "HM2059", /limiting queries for source "daily"/],
      ["500", echo(500), "HM2041", /answered 500/],
      [
        "not JSON",
        () => ({ text: "<html>sign in</html>" }),
        "HM2041",
        /did not answer .* with JSON/,
      ],
      [
        "no rows",
        () => ({ json: { query_status: { complete: false } } }),
        "HM2041",
        /without rows and column types/,
      ],
    ];
    for (const [label, answer, code, pattern] of cases) {
      const { error } = await failure(answer);
      expect(error?.code, label).toBe(code);
      expect(error?.message, label).toMatch(pattern);
      expect(`${error?.message} ${error?.help}`, label).not.toContain(KEY);
    }
  });

  it("refuses a result that PostHog cut short or does not say is complete", async () => {
    const cut = await failure((request) => {
      const reply = table([["day", "Date"]], [["2026-11-01"]])(request);
      return isProbe(request) ? reply : { json: { ...(reply.json as object), hasMore: true } };
    });
    expect(cut.error?.code).toBe("HM2051");
    expect(cut.error?.message).toMatch(/more than 49,999 rows/);
    const silent = await failure((request) => {
      const reply = table([["day", "Date"]], [["2026-11-01"]])(request);
      if (isProbe(request)) return reply;
      const { hasMore: _, ...rest } = reply.json as Record<string, unknown>;
      return { json: rest };
    });
    expect(silent.error?.code).toBe("HM2041");
    expect(silent.error?.message).toMatch(/did not say whether/);
  });

  it("refuses columns it cannot read or tell apart", async () => {
    const cases: [[string, string][], string, RegExp][] = [
      [[["a", "Int256"]], "HM2043", /column "a" .* Int256/],
      [[["a", "Decimal(76, 2)"]], "HM2043", /more than the 38 digits/],
      [
        [
          ["Plan", "String"],
          ["plan", "String"],
        ],
        "HM2051",
        /two columns named "Plan" and "plan"/,
      ],
      [[["", "String"]], "HM2051", /without a name/],
      [[], "HM2051", /no columns/],
    ];
    for (const [types, code, pattern] of cases) {
      const { error, requests } = await failure(table(types, []));
      expect(error?.code, JSON.stringify(types)).toBe(code);
      expect(error?.message).toMatch(pattern);
      expect(requests.filter((r) => !isProbe(r))).toHaveLength(0);
    }
  });

  it("refuses the columns changing between the probe and the read", async () => {
    const { error } = await failure((request) =>
      table(isProbe(request) ? [["day", "Date"]] : [["week", "Date"]], [["2026-11-01"]])(request),
    );
    expect(error?.code).toBe("HM2015");
  });

  it("sends nothing for a key with a line break or a query with two statements", async () => {
    const server = await fake(table([["day", "Date"]], []));
    const root = await tempDir();
    const broken = createDatabaseStore({ root, env: { POSTHOG_KEY: `${KEY}\n` } });
    const keyError = await broken
      .copy("daily", source(server.host))
      .catch((e: unknown) => e as { code: string; message: string });
    await broken.close();
    expect(keyError).toMatchObject({ code: "HM2041" });
    expect((keyError as { message: string }).message).not.toContain(KEY);
    const { error } = await failure(table([["day", "Date"]], []), { query: "SELECT 1; SELECT 2" });
    expect(error?.code).toBe("HM2015");
    expect(server.requests).toHaveLength(0);
  });

  it("reports an unreachable host and an unusable proxy", async () => {
    const closed = await fake(() => ({}));
    servers.at(-1)?.close();
    const root = await tempDir();
    const store = createDatabaseStore({ root, env: ENV });
    const unreachable = await store
      .copy("daily", source(closed.host))
      .catch((e: unknown) => e as { code: string; message: string });
    await store.close();
    expect(unreachable).toMatchObject({ code: "HM2041" });
    expect((unreachable as { message: string }).message).toMatch(/cannot reach PostHog/);
    const proxied = createDatabaseStore({
      root,
      env: { ...ENV, http_proxy: "socks5://proxy.example.com:1080" },
    });
    const proxy = await proxied
      .copy("daily", source("http://posthog.example.com"))
      .catch((e: unknown) => e as { code: string });
    await proxied.close();
    expect(proxy).toMatchObject({ code: "HM2056" });
  });
});

describe("posthog inconsistent answers", () => {
  it("refuses 128-bit integers, which a copied column cannot keep exactly", async () => {
    for (const type of ["Int128", "UInt128"]) {
      const reply = await failure(table([["n", type]], [["1"]]));
      expect(reply.error?.code).toBe("HM2043");
    }
  });

  it("refuses a column whose type changed between the probe and the read", async () => {
    const reply = await failure((request) =>
      isProbe(request)
        ? { json: { columns: ["amount"], types: [["amount", "Int32"]], results: [] } }
        : {
            json: {
              columns: ["amount"],
              types: [["amount", "Float64"]],
              results: [[1.5]],
              hasMore: false,
            },
          },
    );
    expect(reply.error?.code).toBe("HM2015");
  });

  it("refuses a read that is not text where the query asked for text", async () => {
    const reply = await failure((request) =>
      isProbe(request)
        ? { json: { columns: ["n"], types: [["n", "UInt64"]], results: [] } }
        : { json: { columns: ["n"], types: [["n", "UInt64"]], results: [[1]], hasMore: false } },
    );
    expect(reply.error?.code).toBe("HM2015");
  });

  it("checks a source offline only against a copy from the same project", async () => {
    const server = await fake(table([["old_only", "Int32"]], [[42]]));
    const root = await tempDir();
    const connected = createDatabaseStore({ root, env: ENV });
    try {
      await connected.copy("daily", source(server.host, { project: 42 }));
    } finally {
      await connected.close();
    }
    const offline = createDatabaseStore({ root, env: {} });
    try {
      await expect(
        offline.describe("daily", source(server.host, { project: 42 })),
      ).resolves.toMatchObject({
        origin: "copy",
        columns: [{ name: "old_only", type: "INTEGER" }],
      });
      await expect(
        offline.describe("daily", source(server.host, { project: 43 })),
      ).rejects.toMatchObject({
        code: "HM2040",
      });
      await expect(
        offline.describe("daily", source("http://127.0.0.2:1", { project: 42 })),
      ).rejects.toMatchObject({ code: "HM2040" });
    } finally {
      await offline.close();
    }
  });

  it("refuses 50,000 rows even when the answer says the result is complete", async () => {
    const reply = await failure(
      table(
        [["n", "Int32"]],
        Array.from({ length: 50_000 }, (_, i) => [i]),
      ),
    );
    expect(reply.error?.code).toBe("HM2051");
  });

  it("reports an answer that is JSON but not an object as a protocol failure", async () => {
    for (const text of ["null", "[]", "1"]) {
      const reply = await failure(() => ({ text }));
      expect(reply.error?.code).toBe("HM2041");
    }
  });

  it("redacts the key from the help of a diagnostic", async () => {
    const reply = await failure(table([[KEY, "Int256"]], []));
    expect(reply.error?.code).toBe("HM2043");
    expect(reply.error?.help).not.toContain(KEY);
  });
});

describe("posthog secrets and egress", () => {
  it("does not print part of the key when an error body echoes it across the cut", async () => {
    const body = `<html>${"x".repeat(227)}Authorization: Bearer ${KEY}</html>`;
    const reply = await failure(() => ({
      status: 502,
      text: body,
      headers: { "content-type": "text/html" },
    }));
    expect(reply.error?.code).toBe("HM2041");
    expect(reply.error?.message).not.toContain(KEY.slice(0, 12));
  });

  it("refuses a link-local host without connecting", async () => {
    const reply = await failure(() => ({ json: {} }), { host: "http://169.254.169.254" });
    expect(reply.error?.code).toBe("HM2041");
    expect(reply.error?.message).toMatch(/link-local/);
    expect(reply.requests).toHaveLength(0);
  });

  it("rounds a fractional Retry-After up to whole seconds", () => {
    expect(retryAfterSeconds("1.5")).toBe(2);
  });
});

describe("posthog type drift behind a text cast", () => {
  const drift = (probe: string, value: string) =>
    failure((request) =>
      isProbe(request)
        ? { json: { columns: ["n"], types: [["n", probe]], results: [] } }
        : {
            json: {
              columns: ["n"],
              types: [["n", "Nullable(String)"]],
              results: [[value]],
              hasMore: false,
            },
          },
    );

  it("refuses text that the probe's integer or decimal type would round", async () => {
    for (const [probe, value] of [
      ["UInt64", "1.5"],
      ["Int64", "1e3"],
      ["Decimal(10, 2)", "1.505"],
      ["Decimal(4, 2)", "123.4"],
      ["Decimal(18, 0)", "2.5"],
    ] as const) {
      const reply = await drift(probe, value);
      expect(reply.error?.code, `${probe} ${value}`).toBe("HM2015");
    }
  });

  it("copies text that fits the probe's type exactly", async () => {
    for (const [probe, value] of [
      ["UInt64", "18446744073709551615"],
      ["Int64", "-9223372036854775808"],
      ["Decimal(10, 2)", "-12.5"],
      ["Decimal(4, 2)", "0.05"],
      ["Decimal(18, 0)", "7"],
    ] as const) {
      const reply = await drift(probe, value);
      expect(reply.error, `${probe} ${value}`).toBeUndefined();
    }
  });
});
