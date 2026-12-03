import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, describe, expect, it } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { namedOnly } from "../../src/node/database.js";
import { redact } from "../../src/node/index.js";
import { checkReferences, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { projectFrom } from "../spec/helpers.js";
import { toYaml } from "../yaml.js";

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const metric = (body: Record<string, unknown>) => ({
  label: "Metric",
  format: { type: "number" },
  better: "up",
  type: "aggregate",
  table: "orders",
  time: "ordered_at",
  ...body,
});

async function project(source: Record<string, unknown>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "hatchmark-db-unit-"));
  roots.push(root);
  const files: Record<string, unknown> = {
    "hatchmark.yaml": { ...PROJECT_DEFAULTS, name: "Shop", sources: { orders: source } },
    "metrics/revenue.yaml": metric({ aggregate: "sum", column: "amount" }),
    "dashboards/sales.yaml": {
      title: "Sales",
      period: { asOf: "2026-01-31", range: "all_time", compare: "none" },
      blocks: [{ type: "kpi", id: "revenue", metric: "revenue" }],
    },
  };
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), toYaml(content));
  }
  return root;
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
  return {
    code,
    stdout,
    report: JSON.parse(stdout) as {
      diagnostics: { code: string; severity: string; pointer?: string; message: string }[];
    },
  };
}

describe("redact", () => {
  it("removes the connection string and every password form from a message", () => {
    const cases: [string, string, string[], "postgres" | "mysql"][] = [
      [
        "postgresql://reader:s3cr3t@db.example.com:5432/shop",
        "s3cr3t",
        ["reader", "db.example.com"],
        "postgres",
      ],
      [
        "postgresql://reader:p%40ss%3Aword@db.example.com/shop",
        "p@ss:word",
        ["db.example.com"],
        "postgres",
      ],
      [
        "postgresql://db.example.com/shop?user=reader&password=hunter22",
        "hunter22",
        ["db.example.com"],
        "postgres",
      ],
      [
        "host=db.example.com user=reader password=hunter22 database=shop",
        "hunter22",
        ["db.example.com"],
        "mysql",
      ],
      ["host=db port=3306 password='two words' database=shop", "two words", ["db"], "mysql"],
    ];
    for (const [connection, password, kept, type] of cases) {
      const message =
        'IO Error: Unable to connect at "' +
        connection +
        '": password ' +
        password +
        " was refused; retry " +
        connection;
      const out = redact(message, connection, type);
      expect(out, connection).not.toContain(password);
      expect(out, connection).not.toContain(connection);
      expect(out).toContain("***");
      for (const k of kept) expect(redact("server " + k, connection, type)).toContain(k);
    }
  });

  it("hides a spaced Pwd= value whole without hiding words that share its first word", () => {
    const cases: [string, string][] = [
      ["Server=db,1433;User Id=sa;Pwd=  sp aced pw  ;Encrypt=no", "sp aced pw"],
      ["Server=db,1433;User Id=sa;Password=s p;Encrypt=no", "s p"],
      ["Server=db,1433;User Id=sa;Pwd={ sp aced };Encrypt=no", "{ sp aced }"],
    ];
    for (const [connection, password] of cases) {
      const out = redact(
        `Login failed for user 'sa' {state 1}: the server response named "${password}" `,
        connection,
        "sqlserver",
      );
      expect(out, connection).toBe(
        `Login failed for user 'sa' {state 1}: the server response named "***" `,
      );
    }
    expect(
      redact("password hunter22 sent", "host=db password=hunter22 user=reader", "postgres"),
    ).toBe("password *** sent");
  });

  it("keeps hiding a password that another option's text repeats, and quoted ADO values", () => {
    const cases: [string, string, "postgres" | "mysql" | "sqlserver"][] = [
      [
        "host=db password=fakePrefix application_name='tag;pwd=fakePrefix tail'",
        "fakePrefix",
        "postgres",
      ],
      [
        'host=db user=r password=fakePrefix database="tag;pwd=fakePrefix tail"',
        "fakePrefix",
        "mysql",
      ],
      [
        "Server=db;Password='fake'' spaced fixture';Encrypt=no",
        "fake' spaced fixture",
        "sqlserver",
      ],
      [
        'Server=db;pAsSwOrD="fake;inside=""fixture"" spaces";Encrypt=no',
        'fake;inside="fixture" spaces',
        "sqlserver",
      ],
    ];
    for (const [connection, password, type] of cases) {
      expect(redact(`auth failed: ${password}`, connection, type), connection).toBe(
        "auth failed: ***",
      );
    }
  });

  it("hides every URL password parameter and quoted or escaped keyword passwords", () => {
    const cases: [string, string, "postgres" | "mysql"][] = [
      ["postgresql://db/shop?password=fakeFirst&password=fakeLast", "fakeLast", "postgres"],
      ["postgresql://db/shop?password=fakeFirst&password=fakeLast", "fakeFirst", "postgres"],
      ["postgresql://db/shop?password=fake+fixture&sslmode=disable", "fake+fixture", "postgres"],
      [
        "postgresql://db/shop?password=fake%2Bplus%20sp&sslmode=disable",
        "fake+plus sp",
        "postgres",
      ],
      [
        'host=db port=3306 password="fake spaced fixture" database=shop',
        "fake spaced fixture",
        "mysql",
      ],
      ["host=db password=fake\\ fixture user=reader", "fake fixture", "postgres"],
      ["host=db password='fake\\'s fixture' user=reader", "fake's fixture", "postgres"],
      ["postgresql://db/shop?%70assword=fake+fixture&sslmode=disable", "fake+fixture", "postgres"],
    ];
    for (const [connection, password, type] of cases) {
      expect(redact(`auth failed: ${password}`, connection, type), connection).toBe(
        "auth failed: ***",
      );
    }
  });

  it("reads a backslash in a semicolon-delimited password literally, and a quoted keyword value only when it ends there", () => {
    expect(
      redact(
        "source fixture remains available",
        String.raw`Server=db;Password=fi\xture`,
        "sqlserver",
      ),
    ).toBe("source fixture remains available");
    expect(
      redact(
        "source fixture remains available",
        String.raw`Server=db;Password="fi\xture";Database=shop`,
        "sqlserver",
      ),
    ).toBe("source fixture remains available");
    expect(redact('auth failed: password="fixture"tail', undefined, "postgres")).toBe(
      "auth failed: password=***",
    );
  });

  it("leaves no part of a password in libpq's own parse errors", async () => {
    const cases: [string, string][] = [
      ["postgresql://reader:fake%zz?tailFAKESECRET@127.0.0.1:1/shop", "tailFAKESECRET"],
      ["postgresql://reader:fake%zz#tailFAKESECRET@127.0.0.1:1/shop", "tailFAKESECRET"],
      [
        'host=127.0.0.1 port=1 password="fake middleFAKESECRET last" dbname=shop',
        "middleFAKESECRET",
      ],
      [
        'password="fake middleFAKESECRET last" host=127.0.0.1 port=1 dbname=shop',
        "middleFAKESECRET",
      ],
      ["host=127.0.0.1 port=1 dbname=shop password=fake tailFAKESECRET", "tailFAKESECRET"],
      [
        'password="fake; middleFAKESECRET last" host=127.0.0.1 port=1 dbname=shop',
        "middleFAKESECRET",
      ],
      ['password="fake midFAKESECRET x;y" host=127.0.0.1 port=1 dbname=shop', "midFAKESECRET"],
      [
        'password="fake midFAKESECRET last" host=127.0.0.1 port=1 dbname=shop application_name=a;b',
        "midFAKESECRET",
      ],
      ['host=127.0.0.1 port=1 password="fake leakFAKESECRET=x last" dbname=shop', "leakFAKESECRET"],
      ["host=127.0.0.1 port=1 dbname=shop password=fake leakFAKESECRET=x", "leakFAKESECRET"],
      ["host=127.0.0.1 port=1 password='fake' leakFAKESECRET=x dbname=shop", "leakFAKESECRET"],
      ["host=127.0.0.1 port=1 dbname=shop sslpassword=fake leakFAKESECRET", "leakFAKESECRET"],
      [
        'host=127.0.0.1 port=1 sslpassword="fake leakFAKESECRET last" dbname=shop',
        "leakFAKESECRET",
      ],
      ["oauth_client_secret=fake leakFAKESECRET host=127.0.0.1 port=1", "leakFAKESECRET"],
      ["postgresql://reader@127.0.0.1:1/shop?sslpassword=fake%zzleakFAKESECRET", "leakFAKESECRET"],
      [
        "postgresql://reader@127.0.0.1:1/shop?oauth_client_secret=fake%zzleakFAKESECRET",
        "leakFAKESECRET",
      ],
      [
        'host=127.0.0.1 port=1 password="fake mid"leakFAKESECRET last dbname=shop',
        "leakFAKESECRET",
      ],
      ["host=127.0.0.1 port=1 password=fake\tleakFAKESECRET\tdbname=shop", "leakFAKESECRET"],
      [
        "host=127.0.0.1 port=1 password=fake host=127.0.0.1 password=x leakFAKESECRET",
        "leakFAKESECRET",
      ],
      [
        "postgresql://reader@127.0.0.1:1/shop?password=fake%zzFAKESECRET&password=fake%zzLastFAKESECRET",
        "FAKESECRET",
      ],
    ];
    const instance = await DuckDBInstance.create(":memory:");
    const connection = await instance.connect();
    try {
      for (const [dsn, piece] of cases) {
        const text = await connection
          .run(`ATTACH '${dsn.replaceAll("'", "''")}' AS d (TYPE postgres, READ_ONLY)`)
          .then(
            () => "",
            (error: unknown) => String((error as Error).message),
          );
        expect(text, dsn).toContain(piece);
        expect(redact(text, dsn, "postgres"), dsn).not.toContain(piece);
      }
    } finally {
      connection.closeSync();
      instance.closeSync();
    }
  }, 60_000);

  it("refuses to guess how to read a connection string without its source type", () => {
    const untyped = redact as (message: string, connection: string | undefined) => string;
    expect(() =>
      untyped(
        'missing "=" after "midFAKESECRET"',
        'password="fake midFAKESECRET last" host=127.0.0.1 application_name=a;b',
      ),
    ).toThrow(TypeError);
    expect(() => untyped("ordinary diagnostic", undefined)).toThrow(TypeError);
  });

  it("masks URL and keyword passwords even from another connection string", () => {
    const out = redact(
      "tried postgresql://admin:other-pw@10.0.0.1/db and password=other-pw2 too",
      "postgresql://reader:mine@db/shop",
      "postgres",
    );
    expect(out).not.toContain("other-pw");
    expect(out).toBe("tried postgresql://admin:***@10.0.0.1/db and password=*** too");
  });
});

describe("database source config", () => {
  it("fails check and build when a source names no type", async () => {
    const root = await project({ env: "PG_URL", table: "orders" });
    for (const command of ["check", "build"]) {
      const { code, report } = await cliJson(root, [command], {
        PG_URL: "postgresql://reader:s3cr3t@127.0.0.1:1/shop",
      });
      expect(code, command).toBe(2);
      expect(report.diagnostics[0], command).toMatchObject({
        code: "HM3001",
        pointer: "/sources/orders/type",
        message: 'missing required property "type"',
      });
    }
  });

  it("takes an environment variable name, never a connection string", async () => {
    const root = await project({
      type: "postgres",
      env: "postgresql://reader:s3cr3t@db.example.com/shop",
      table: "orders",
    });
    const { code, stdout, report } = await cliJson(root, ["check"]);
    expect(code).toBe(2);
    expect(report.diagnostics[0]?.pointer).toBe("/sources/orders/env");
    expect(report.diagnostics[0]?.message).toMatch(/name of an environment variable/);
    expect(stdout).not.toContain("s3cr3t");
  });

  it("needs exactly one of table and query, and a plain table name", async () => {
    const both = await cliJson(
      await project({ type: "mysql", env: "SHOP_URL", table: "orders", query: "SELECT 1" }),
      ["check"],
    );
    expect(both.report.diagnostics.map((d) => d.code)).toContain("HM3007");
    const neither = await cliJson(await project({ type: "mysql", env: "SHOP_URL" }), ["check"]);
    expect(neither.report.diagnostics.map((d) => d.code)).toContain("HM3001");
    for (const table of ["a.b.c", "o'rders", 'public."orders"', "my orders"]) {
      const bad = await cliJson(await project({ type: "postgres", env: "SHOP_URL", table }), [
        "check",
      ]);
      expect(bad.report.diagnostics[0]?.pointer, table).toBe("/sources/orders/table");
    }
  });

  it("warns in check and fails build when the variable is not set", async () => {
    const root = await project({ type: "postgres", env: "SHOP_URL", table: "public.orders" });
    const checked = await cliJson(root, ["check"]);
    expect(checked.code).toBe(0);
    expect(checked.report.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "HM2040",
        severity: "warning",
        pointer: "/sources/orders/env",
      }),
    );
    expect((await cliJson(root, ["check", "--strict"])).code).toBe(1);
    const built = await cliJson(root, ["build"]);
    expect(built.code).toBe(3);
    expect(built.report.diagnostics).toContainEqual(
      expect.objectContaining({ code: "HM2040", severity: "error" }),
    );
    const explained = await cliJson(root, ["explain", "revenue"]);
    expect(explained.report.diagnostics.map((d) => d.code)).toContain("HM2040");
  });
});

describe("database column types", () => {
  const config = {
    ...PROJECT_DEFAULTS,
    name: "Shop",
    sources: { orders: { type: "postgres", env: "SHOP_URL", table: "orders" } },
  };
  const columns = [
    { name: "ordered_at", type: "TIMESTAMP WITH TIME ZONE" },
    { name: "amount", type: "DECIMAL(12,2)" },
    { name: "price", type: "DOUBLE" },
    { name: "region", type: "VARCHAR" },
    { name: "wait", type: "INTERVAL" },
    { name: "tags", type: "VARCHAR[]" },
    { name: "day_number", type: "INTEGER" },
  ];
  const check = (metrics: Record<string, unknown>) =>
    checkReferences(
      projectFrom({
        config,
        metrics,
        columns: { orders: columns.map((c) => c.name) },
        columnTypes: { orders: columns },
        databases: { orders: { columns, decimals: ["price"], origin: "database" } },
      }),
    ).map((d) => d.code + " " + d.file + " " + d.pointer + " " + d.severity);

  it("rejects types a metric cannot use and warns about decimals read as floats", () => {
    const found = check({
      revenue: metric({ aggregate: "sum", column: "amount" }),
      prices: metric({ aggregate: "avg", column: "price" }),
      price_count: metric({ aggregate: "count", column: "price" }),
      text_sum: metric({ aggregate: "sum", column: "region" }),
      waits: metric({ aggregate: "max", column: "wait" }),
      tagged: metric({ aggregate: "count", filters: [{ column: "tags", op: "eq", value: "a" }] }),
      by_day: metric({ aggregate: "count", time: "day_number" }),
      regions: metric({ aggregate: "count_distinct", column: "region" }),
    });
    expect(found).toContain("HM4080 metrics/prices.yaml /column warning");
    expect(found).toContain("HM2043 metrics/text_sum.yaml /column error");
    expect(found).toContain("HM2043 metrics/waits.yaml /column error");
    expect(found).toContain("HM2043 metrics/tagged.yaml /filters/0/column error");
    expect(found).toContain("HM2043 metrics/by_day.yaml /time error");
    for (const ok of ["revenue", "price_count", "regions"]) {
      expect(
        found.filter((f) => f.includes("metrics/" + ok + ".yaml") && /HM2043|HM4080/.test(f)),
      ).toEqual([]);
    }
  });
});

describe("connection strings handed to the drivers", () => {
  const declarations = (s: string) => (s.match(/(^|[\s?&:])password=|:[^:@/]*@/g) ?? []).length;
  for (const dsn of [
    "host=db user=r password='' dbname=shop",
    "postgresql://r:@db/shop",
    "postgresql://r@db/shop?password=",
    "host=db user=r dbname=shop",
  ]) {
    it("adds no password to a PostgreSQL string: " + dsn, () => {
      const out = namedOnly("postgres", dsn);
      expect(out.startsWith(dsn)).toBe(true);
      expect(out.slice(dsn.length)).not.toMatch(/password/i);
      expect(out).toContain("passfile=");
    });
  }
  for (const [dsn, expected] of [
    ['host=db user=r password="" database=shop', 'host=db user=r password="" database=shop'],
    ["host=db user=r password='' database=shop", 'host=db user=r password="" database=shop'],
    ["host=db user=r database=shop", 'host=db user=r database=shop password=""'],
    ["mysql://r:@db/shop", "mysql://r:@db/shop"],
    ["mysql://r@db/shop", "mysql://r:@db/shop"],
  ] as const) {
    it("gives MySQL exactly one empty password: " + dsn, () => {
      expect(namedOnly("mysql", dsn)).toBe(expected);
    });
  }
});
