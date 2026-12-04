import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DuckDBInstance, DuckDBTimestampTZValue } from "@duckdb/node-api";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { run } from "../../src/cli/main.js";
import { columnValues, openDataSession } from "../../src/node/index.js";
import type { ProjectConfig } from "../../src/spec/index.js";

let root = "";
let project = "";

async function cli(argv: string[], cwd = project, env: Record<string, string> = {}) {
  let stdout = "";
  const code = await run(argv, {
    stdout: (t) => {
      stdout += t;
    },
    stderr: () => {},
    cwd,
    env,
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, stdout, json: () => JSON.parse(stdout) };
}

function parseCsv(text: string): Record<string, string>[] {
  const [head = "", ...lines] = text.trim().split("\n");
  const names = head.split(",");
  return lines.map((line) => {
    const cells: string[] = [];
    let cell = "";
    let quoted = false;
    for (const ch of line) {
      if (ch === '"') quoted = !quoted;
      else if (ch === "," && !quoted) {
        cells.push(cell);
        cell = "";
      } else cell += ch;
    }
    cells.push(cell);
    return Object.fromEntries(names.map((n, i) => [n, cells[i] ?? ""]));
  });
}

async function withProject(fn: (dir: string) => Promise<void>, name = "p") {
  const dir = await mkdtemp(path.join(tmpdir(), "hatchmark-data-"));
  try {
    expect((await cli(["init", name], dir)).code).toBe(0);
    await fn(path.join(dir, name));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "hatchmark-data-"));
  expect((await cli(["init", "shop"], root)).code).toBe(0);
  project = path.join(root, "shop");
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("hatchmark data describe", { timeout: 30_000 }, () => {
  const offsetBefore = DuckDBTimestampTZValue.timezoneOffsetInMinutes;
  afterEach(() => {
    DuckDBTimestampTZValue.timezoneOffsetInMinutes = offsetBefore;
  });

  it("matches counts, nulls, distincts and ranges computed from the CSV", async () => {
    const rows = parseCsv(await readFile(path.join(project, "data/orders.csv"), "utf8"));
    const result = await cli(["data", "describe", "orders"]);
    expect(result.code).toBe(0);
    const out = result.json();
    expect(out).toMatchObject({ format_version: "1", source: "orders", type: "csv" });
    expect(out.row_count).toBe(rows.length);
    const byName = new Map<string, Record<string, unknown>>(
      out.columns.map((c: Record<string, unknown>) => [c.name, c]),
    );
    expect([...byName.keys()]).toEqual(Object.keys(rows[0] ?? {}));
    for (const [name, column] of byName) {
      const values = rows.map((r) => r[name] ?? "");
      expect(column.nulls, name).toBe(values.filter((v) => v === "").length);
      expect(column.distinct, name).toBe(new Set(values.filter((v) => v !== "")).size);
    }
    const dates = rows.map((r) => r.ordered_at ?? "").sort();
    expect(byName.get("ordered_at")).toMatchObject({
      type: "DATE",
      kind: "time",
      min: dates[0],
      max: dates.at(-1),
    });
    const amounts = rows.map((r) => Number(r.amount));
    expect(byName.get("amount")).toMatchObject({
      kind: "number",
      min: Math.min(...amounts),
      max: Math.max(...amounts),
    });
    expect(byName.get("region")).not.toHaveProperty("min");
    expect(out.sample.rows).toHaveLength(5);
    expect(out.sample.rows[0][0]).toBe(rows[0]?.order_id);
  });

  it("counts nulls and reads timestamps in UTC", async () => {
    await withProject(async (p) => {
      await writeFile(
        path.join(p, "data/orders.csv"),
        "order_id,ordered_at,amount\nA,2026-01-01T23:30:00-05:00,1\nB,,\nC,2026-01-03T00:00:00Z,3\n",
      );
      const out = (await cli(["data", "describe", "orders"], p)).json();
      expect(out.row_count).toBe(3);
      const [, at, amount] = out.columns;
      expect(at).toMatchObject({ kind: "time", nulls: 1, distinct: 2 });
      expect(at.min).toMatch(/^2026-01-02 04:30:00/);
      expect(amount).toMatchObject({ nulls: 1, min: 1, max: 3 });
      expect(out.sample.rows[1]).toEqual(["B", null, null]);
    });
  });

  it("writes timestamps in UTC on a host west of UTC", async () => {
    const host = DuckDBTimestampTZValue.timezoneOffsetInMinutes;
    DuckDBTimestampTZValue.timezoneOffsetInMinutes = -480;
    try {
      await withProject(async (p) => {
        await writeFile(
          path.join(p, "data/orders.csv"),
          "order_id,ordered_at,amount\nA,2026-01-01T23:30:00-05:00,1\nC,2026-01-03T00:00:00Z,3\n",
        );
        const described = (await cli(["data", "describe", "orders"], p)).json();
        expect(described.columns[1]).toMatchObject({
          min: "2026-01-02 04:30:00+00",
          max: "2026-01-03 00:00:00+00",
        });
        expect(described.sample.rows[0][1]).toBe("2026-01-02 04:30:00+00");
        const queried = (
          await cli(["data", "query", "SELECT max(ordered_at) AS latest FROM orders"], p)
        ).json();
        expect(queried.rows).toEqual([["2026-01-03 00:00:00+00"]]);
        const nested = (
          await cli(
            [
              "data",
              "query",
              "SELECT [t, NULL] AS list, {'t': t} AS object, MAP {t: t} AS map, TIMESTAMPTZ_NS '2026-01-01 00:00:00.123456789+00' AS ns, 'infinity'::TIMESTAMPTZ AS late, '-infinity'::TIMESTAMPTZ AS early FROM (SELECT TIMESTAMPTZ '2026-01-01 00:00:00.123456+00' AS t)",
            ],
            p,
          )
        ).json();
        const t = "2026-01-01 00:00:00.123456+00";
        expect(nested.rows).toEqual([
          [
            [t, null],
            { t },
            [{ key: t, value: t }],
            "2026-01-01 00:00:00.123456789+00",
            "infinity",
            "-infinity",
          ],
        ]);
      });
    } finally {
      DuckDBTimestampTZValue.timezoneOffsetInMinutes = host;
    }
  });

  it("takes --limit for sample rows, 0 included", async () => {
    expect((await cli(["data", "describe", "orders", "--limit", "0"])).json().sample.rows).toEqual(
      [],
    );
    expect(
      (await cli(["data", "describe", "orders", "--limit", "12"])).json().sample.rows,
    ).toHaveLength(12);
  });

  it("rejects an unknown source with the valid names", async () => {
    const result = await cli(["data", "describe", "order"]);
    expect(result.code).toBe(2);
    expect(result.json().diagnostics[0]).toMatchObject({
      code: "HM0002",
      expected: ["orders"],
      help: 'did you mean "orders"?',
    });
  });
});

describe("hatchmark data query", { timeout: 30_000 }, () => {
  it("returns the same counts as the CSV", async () => {
    const rows = parseCsv(await readFile(path.join(project, "data/orders.csv"), "utf8"));
    const expected = new Map<string, number>();
    for (const r of rows) expected.set(r.region ?? "", (expected.get(r.region ?? "") ?? 0) + 1);
    const result = await cli([
      "data",
      "query",
      "SELECT region, count(*) AS n FROM Orders GROUP BY region ORDER BY region",
    ]);
    expect(result.code).toBe(0);
    const out = result.json();
    expect(out.sources).toEqual(["orders"]);
    expect(out.columns).toEqual([
      { name: "region", type: "VARCHAR" },
      { name: "n", type: "BIGINT" },
    ]);
    expect(out.rows).toEqual([...expected].sort(([a], [b]) => (a < b ? -1 : 1)));
    expect(out.truncated).toBe(false);
  });

  it("stops at --limit and says whether rows were left out", async () => {
    const out = (await cli(["data", "query", "SELECT * FROM orders", "--limit", "3"])).json();
    expect(out.rows).toHaveLength(3);
    expect(out.truncated).toBe(true);
    const exact = (
      await cli(["data", "query", "SELECT 1 UNION ALL SELECT 2", "--limit", "2"])
    ).json();
    expect(exact.truncated).toBe(false);
  });

  it("keeps every digit of DECIMAL values", async () => {
    const sql =
      "SELECT 123456789012345.6789::DECIMAL(19,4) AS big, 0.10::DECIMAL(5,2) AS small, -0.05::DECIMAL(5,2) AS neg, 12345678901234567.8::DECIMAL(20,1) AS wide";
    expect((await cli(["data", "query", sql])).json().rows).toEqual([
      ["123456789012345.6789", 0.1, -0.05, "12345678901234567.8"],
    ]);
  });

  it("reports a missing source only when the query reads it", async () => {
    await withProject(async (p) => {
      const config = await readFile(path.join(p, "hatchmark.yaml"), "utf8");
      await writeFile(
        path.join(p, "hatchmark.yaml"),
        config.replace(
          "sources:\n",
          "sources:\n  missing:\n    type: csv\n    path: data/not-there.csv\n",
        ),
      );
      for (const sql of [
        "SELECT 'missing' AS label",
        "SELECT 1 AS missing -- FROM missing",
        "WITH missing AS (SELECT 1 AS x) SELECT * FROM missing",
        "SELECT count(*) AS n FROM orders AS missing",
      ]) {
        const result = await cli(["data", "query", sql], p);
        expect(result.code, sql).toBe(0);
      }
      const read = await cli(["data", "query", "SELECT * FROM (SELECT * FROM Missing)"], p);
      expect(read.code).toBe(3);
      expect(read.json().diagnostics[0].code).toBe("HM2010");
      const summarize = await cli(["data", "query", "SUMMARIZE orders"], p);
      expect(summarize.code).toBe(0);
      const recursive = await cli(
        [
          "data",
          "query",
          "WITH RECURSIVE missing(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM missing WHERE x < 3) SELECT * FROM missing ORDER BY x",
        ],
        p,
      );
      expect(recursive.json().rows).toEqual([[1], [2], [3]]);
      const shadow = await cli(
        ["data", "query", "WITH orders AS (SELECT 7 AS x) SELECT * FROM orders"],
        p,
      );
      expect(shadow.json().rows).toEqual([[7]]);
    });
  });

  it("resolves the names DuckDB accepts for a source table", async () => {
    for (const table of [
      "orders",
      "ORDERS",
      "main.orders",
      "temp.orders",
      "temp.main.orders",
      '"orders"',
    ]) {
      const result = await cli(["data", "query", `SELECT count(*) AS n FROM ${table}`]);
      expect(result.code, table).toBe(0);
      expect(result.json().rows, table).toEqual([[3200]]);
    }
  });

  it("reads a source named like a DuckDB catalog view instead of the view", async () => {
    await withProject(async (p) => {
      await writeFile(path.join(p, "data/catalog.csv"), "id,label\n41,apples\n");
      const config = await readFile(path.join(p, "hatchmark.yaml"), "utf8");
      await writeFile(
        path.join(p, "hatchmark.yaml"),
        config.replace(
          "sources:\n",
          "sources:\n  sqlite_master:\n    type: csv\n    path: data/catalog.csv\n  pg_tables:\n    type: csv\n    path: data/gone.csv\n  duckdb_tables:\n    type: parquet\n    path: data/catalog.csv\n",
        ),
      );
      const own = await cli(["data", "query", "SELECT * FROM sqlite_master"], p);
      expect(own.json().rows).toEqual([[41, "apples"]]);
      for (const sql of [
        "SELECT * FROM pg_tables",
        "SELECT count(*) FROM pg_tables",
        "SELECT id FROM pg_tables",
        "SELECT 1 FROM orders WHERE EXISTS (SELECT 1 FROM pg_tables)",
        "SELECT count(*) FROM orders o JOIN pg_tables t ON true",
        "SELECT count(*) FROM orders o LEFT JOIN (SELECT * FROM pg_tables) t ON false",
      ]) {
        const gone = await cli(["data", "query", sql], p);
        expect(gone.code, sql).toBe(3);
        expect(gone.json().diagnostics[0].code, sql).toBe("HM2010");
      }
      for (const sql of ["SELECT * FROM duckdb_tables", "SELECT count(*) FROM duckdb_tables"]) {
        const unreadable = await cli(["data", "query", sql], p);
        expect(unreadable.json().diagnostics[0].code, sql).toBe("HM2015");
      }
      const shadow = await cli(
        ["data", "query", "WITH pg_tables AS (SELECT 2 AS x) SELECT * FROM pg_tables"],
        p,
      );
      expect(shadow.json().rows).toEqual([[2]]);
      expect((await cli(["data", "query", "SELECT count(*) FROM orders"], p)).json().rows).toEqual([
        [3200],
      ]);
    });
  });

  it("runs queries that skip an unreadable source", async () => {
    await withProject(async (p) => {
      const config = await readFile(path.join(p, "hatchmark.yaml"), "utf8");
      await writeFile(
        path.join(p, "hatchmark.yaml"),
        config.replace(
          "sources:\n",
          "sources:\n  broken:\n    type: parquet\n    path: data/orders.csv\n",
        ),
      );
      const other = await cli(["data", "query", "SELECT count(*) FROM orders"], p);
      expect(other.json()).toMatchObject({ rows: [[3200]], sources: ["orders"] });
      const broken = await cli(["data", "query", "SELECT * FROM broken"], p);
      expect(broken.json().diagnostics[0].code).toBe("HM2015");
    });
  });

  it("keeps integers past 2^53 as strings and decimals as numbers", async () => {
    const sql =
      "SELECT 9007199254740993::BIGINT AS big, 7::BIGINT AS small, 1.50::DECIMAL(10,2) AS d";
    expect((await cli(["data", "query", sql])).json().rows).toEqual([["9007199254740993", 7, 1.5]]);
  });

  it.each([
    ["CREATE TABLE t AS SELECT 1", "not a SELECT"],
    ["SELECT 1; SELECT 2", "2 statements"],
    [" ; ", "empty"],
    ["COPY orders TO 'out.csv'", "not a SELECT"],
    ["SELECT * FROM read_csv('data/orders.csv')", "outside the project's sources"],
    ["ATTACH 'x.db'", "not a SELECT"],
    ["SET enable_external_access = true", "not a SELECT"],
    ["PRAGMA version", "not a SELECT"],
    ["PRAGMA show_tables", "not a SELECT"],
    ["CALL pragma_version()", "not a SELECT"],
  ])("refuses %s with HM0008", async (sql, message) => {
    const result = await cli(["data", "query", sql]);
    expect(result.code).toBe(2);
    expect(result.json().diagnostics[0].code).toBe("HM0008");
    expect(result.json().diagnostics[0].message).toContain(message);
  });

  it("writes nothing into the project", async () => {
    await cli(["data", "query", "COPY orders TO 'leak.csv'"]);
    await cli(["data", "query", "COPY orders TO '" + path.join(project, "leak.csv") + "'"]);
    await expect(readFile(path.join(project, "leak.csv"))).rejects.toThrow();
  });

  it("reports DuckDB errors as HM0009, with the source names for an unknown table", async () => {
    const result = await cli(["data", "query", "SELECT * FROM customers"]);
    expect(result.code).toBe(2);
    expect(result.json().diagnostics[0]).toMatchObject({ code: "HM0009", expected: ["orders"] });
    expect((await cli(["data", "query", "SELEC 1"])).json().diagnostics[0].code).toBe("HM0009");
  });
});

describe("data query and column values on DuckDB and SQLite files", { timeout: 30_000 }, () => {
  const tmpdirBefore = process.env.TMPDIR;
  afterEach(() => {
    if (tmpdirBefore === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = tmpdirBefore;
  });

  async function withFiles(fn: (p: string) => Promise<void>, name = "p") {
    await withProject(async (p) => {
      const instance = await DuckDBInstance.create(path.join(p, "data/sales.duckdb"));
      const connection = await instance.connect();
      await connection.run("CREATE SCHEMA crm");
      await connection.run(
        "CREATE TABLE crm.deals AS SELECT i AS id, ['won', 'lost', 'open'][1 + i % 3] AS stage, i * 10 AS amount FROM range(1, 301) t(i)",
      );
      connection.closeSync();
      instance.closeSync();
      const db = new DatabaseSync(path.join(p, "data/support.sqlite"));
      db.exec("CREATE TABLE tickets (id INTEGER, status TEXT)");
      const insert = db.prepare("INSERT INTO tickets VALUES (?, ?)");
      for (let i = 1; i <= 50; i++) insert.run(i, i % 5 === 0 ? "closed" : "open");
      db.close();
      const config = await readFile(path.join(p, "hatchmark.yaml"), "utf8");
      await writeFile(
        path.join(p, "hatchmark.yaml"),
        config.replace(
          "sources:\n",
          "sources:\n  deals:\n    type: duckdb\n    path: data/sales.duckdb\n    table: crm.deals\n  tickets:\n    type: sqlite\n    path: data/support.sqlite\n    table: tickets\n",
        ),
      );
      await fn(p);
    }, name);
  }

  it("reads each file, alone and joined with a CSV source", async () => {
    await withFiles(async (p) => {
      const deals = await cli(
        [
          "data",
          "query",
          "SELECT stage, count(*) AS n, sum(amount) AS total FROM deals GROUP BY 1 ORDER BY 1",
        ],
        p,
      );
      expect(deals.code).toBe(0);
      expect(deals.json().rows).toEqual([
        ["lost", 100, 149500],
        ["open", 100, 150500],
        ["won", 100, 151500],
      ]);
      const tickets = await cli(
        ["data", "query", "SELECT status, count(*) AS n FROM tickets GROUP BY 1 ORDER BY 1"],
        p,
      );
      expect(tickets.code).toBe(0);
      expect(tickets.json().rows).toEqual([
        ["closed", 10],
        ["open", 40],
      ]);
      const joined = await cli(
        [
          "data",
          "query",
          "SELECT count(*) AS n FROM deals JOIN tickets USING (id) CROSS JOIN (SELECT 1 FROM orders LIMIT 1)",
        ],
        p,
      );
      expect(joined.code).toBe(0);
      expect(joined.json().sources).toEqual(["deals", "orders", "tickets"]);
      expect(joined.json().rows).toEqual([[50]]);
      const config = {
        sources: {
          deals: { type: "duckdb", path: "data/sales.duckdb", table: "crm.deals" },
          tickets: { type: "sqlite", path: "data/support.sqlite", table: "tickets" },
        },
      } as unknown as ProjectConfig;
      const values = columnValues(() => openDataSession({ root: p, config }));
      expect(await values("deals", ["stage"], 10)).toEqual({
        stage: { values: ["lost", "open", "won"], more: false },
      });
      expect(await values("tickets", ["status"], 1)).toEqual({
        status: { values: ["closed"], more: true },
      });
    });
  });

  it("reads every source type when the project and temp folders hold glob characters", async () => {
    const own = await mkdtemp(path.join(tmpdir(), "hatchmark-tmp-"));
    const temp = path.join(own, "t[1]");
    await mkdir(temp);
    process.env.TMPDIR = temp;
    try {
      await withFiles(async (p) => {
        const sibling = path.join(path.dirname(p), "p1");
        await mkdir(path.join(sibling, "data"), { recursive: true });
        await writeFile(path.join(sibling, "data/orders.csv"), "region\nsibling\n");
        const rows = parseCsv(await readFile(path.join(p, "data/orders.csv"), "utf8")).length;
        const counts = await cli(
          [
            "data",
            "query",
            "SELECT (SELECT count(*) FROM orders) AS orders, (SELECT count(*) FROM deals) AS deals, (SELECT count(*) FROM tickets) AS tickets",
          ],
          p,
        );
        expect(counts.json().diagnostics ?? []).toEqual([]);
        expect(counts.code).toBe(0);
        expect(counts.json().rows).toEqual([[rows, 300, 50]]);
        const regions = await cli(["data", "query", "SELECT DISTINCT region FROM orders"], p);
        expect(regions.json().rows).not.toContainEqual(["sibling"]);
        for (const name of ["orders", "deals", "tickets"]) {
          expect((await cli(["data", "describe", name], p)).code, name).toBe(0);
        }
        const leak = await cli(
          ["data", "query", `SELECT * FROM read_csv('${path.join(sibling, "data/orders.csv")}')`],
          p,
        );
        expect(leak.json().ok).toBe(false);
      }, "p[1]");
      expect(await readdir(temp)).toEqual([]);
    } finally {
      await rm(own, { recursive: true, force: true });
    }
  });

  it("keeps other files out of reach and removes its copies", async () => {
    const own = await mkdtemp(path.join(tmpdir(), "hatchmark-tmp-"));
    process.env.TMPDIR = own;
    try {
      await withFiles(async (p) => {
        for (const read of [
          `read_text('${path.join(p, "hatchmark.yaml")}')`,
          `read_text('${path.join(own, "*", "*")}')`,
          `glob('${path.join(own, "**")}')`,
        ]) {
          const result = await cli(
            ["data", "query", `SELECT (SELECT count(*) FROM deals) AS n, * FROM ${read}`],
            p,
          );
          expect(result.json().ok, read).toBe(false);
        }
        expect((await cli(["data", "query", "SELECT count(*) FROM tickets"], p)).code).toBe(0);
        expect((await cli(["data", "describe", "deals"], p)).code).toBe(0);
      });
      expect((await readdir(own)).filter((name) => name.startsWith("hatchmark-"))).toEqual([]);
    } finally {
      await rm(own, { recursive: true, force: true });
    }
  });
});

describe("hatchmark data errors", { timeout: 30_000 }, () => {
  it("reports a missing data file as HM2010 and exits 3", async () => {
    await withProject(async (p) => {
      await rm(path.join(p, "data/orders.csv"));
      const result = await cli(["data", "describe", "orders"], p);
      expect(result.code).toBe(3);
      expect(result.json().diagnostics[0].code).toBe("HM2010");
      expect((await cli(["data", "query", "SELECT 42"], p)).json().rows).toEqual([[42]]);
    });
  });

  it("reports a file DuckDB cannot read as HM2015", async () => {
    await withProject(async (p) => {
      const config = await readFile(path.join(p, "hatchmark.yaml"), "utf8");
      await writeFile(path.join(p, "hatchmark.yaml"), config.replace("type: csv", "type: parquet"));
      const result = await cli(["data", "describe", "orders"], p);
      expect(result.json().diagnostics[0].code).toBe("HM2015");
      expect(result.code).toBe(1);
    });
  });

  it("checks subcommands, arguments and --limit", async () => {
    expect((await cli(["data"])).json().diagnostics[0].code).toBe("HM0003");
    expect((await cli(["data", "describ", "orders"])).json().diagnostics[0]).toMatchObject({
      code: "HM0002",
      help: 'did you mean "describe"?',
    });
    expect((await cli(["data", "query"])).json().diagnostics[0].code).toBe("HM0003");
    expect((await cli(["data", "query", "SELECT", "1"])).json().diagnostics[0].code).toBe("HM0002");
    for (const limit of ["0", "-1", "1.5", "10001", "x"]) {
      const result = await cli(["data", "query", "SELECT 1", "--limit", limit]);
      expect(result.json().diagnostics[0].code, limit).toBe("HM0002");
    }
  });
});

describe("data commands and source paths with glob characters", { timeout: 30_000 }, () => {
  it.each([
    ["*", "data/orders*.csv"],
    ["?", "data/orders?.csv"],
    ["[", "data/orders[1].csv"],
  ])("stop a local %s path with the HM2016 that check reports", async (_, glob) => {
    await withProject(async (p) => {
      await copyFile(path.join(p, "data/orders.csv"), path.join(p, "data/orders1.csv"));
      const config = await readFile(path.join(p, "hatchmark.yaml"), "utf8");
      await writeFile(
        path.join(p, "hatchmark.yaml"),
        config.replace("path: data/orders.csv", `path: "${glob}"`),
      );
      const checked = await cli(["check"], p);
      const expected = checked
        .json()
        .diagnostics.filter((d: { code: string }) => d.code === "HM2016")
        .map(({ suggest: _, ...d }: { suggest?: string }) => d);
      expect(expected).toMatchObject([
        { code: "HM2016", file: "hatchmark.yaml", pointer: "/sources/orders/path" },
      ]);
      for (const argv of [
        ["data", "describe", "orders"],
        ["data", "query", "SELECT count(*) FROM orders"],
        ["data", "query", "SELECT 1"],
      ]) {
        const result = await cli(argv, p);
        expect(result.json().diagnostics, argv.join(" ")).toEqual(expected);
        expect(result.code, argv.join(" ")).toBe(checked.code);
      }
    });
  });

  it("keeps the glob in a cloud storage path", async () => {
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(req.url ?? "");
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      await withProject(async (p) => {
        const config = await readFile(path.join(p, "hatchmark.yaml"), "utf8");
        await writeFile(
          path.join(p, "hatchmark.yaml"),
          config.replace(
            "sources:\n",
            [
              "sources:",
              "  remote:",
              "    type: parquet",
              '    path: "s3://hm-bucket/issues/*.parquet"',
              "    storage:",
              "      key_id_env: HM_KEY_ID",
              "      secret_env: HM_SECRET",
              `      endpoint: "127.0.0.1:${port}"`,
              "      url_style: path",
              "      use_ssl: false",
              "",
            ].join("\n"),
          ),
        );
        const env = { HM_KEY_ID: "id", HM_SECRET: "secret" };
        const described = await cli(["data", "describe", "remote"], p, env);
        const codes = described.json().diagnostics.map((d: { code: string }) => d.code);
        expect(codes).not.toContain("HM2016");
        expect(requests.some((url) => url.startsWith("/hm-bucket"))).toBe(true);
        expect((await cli(["data", "describe", "orders"], p, env)).code).toBe(0);
      });
    } finally {
      server.close();
    }
  });
});
