import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, describe, expect, it, vi } from "vitest";
import { authority, sendThrough } from "../../src/node/credentials.js";
import { singleStatement } from "../../src/node/database.js";
import { startEgressGuard } from "../../src/node/egress.js";
import { createDatabaseStore } from "../../src/node/index.js";
import type { SnowflakeRowType, SnowflakeSource } from "../../src/node/snowflake.js";

vi.setConfig({ testTimeout: 60_000 });

const FULL_SWEEP = process.env.HM_SWEEP === "full";

const RSA = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

type Handler = (req: {
  method: string;
  path: string;
  headers: Record<string, unknown>;
  body: Record<string, unknown>;
}) => {
  status?: number;
  json?: unknown;
  text?: string;
  gzip?: boolean;
  headers?: Record<string, string>;
};

const closers: (() => void)[] = [];
const roots: string[] = [];
afterAll(async () => {
  for (const c of closers.splice(0)) c();
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
});

async function mock(handler: Handler) {
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => {
      raw += c;
    });
    req.on("end", () => {
      let body: Record<string, unknown> = {};
      try {
        if (raw) body = JSON.parse(raw);
      } catch {}
      const r = handler({
        method: req.method ?? "",
        path: req.url ?? "",
        headers: req.headers,
        body,
      });
      const payload = r.text ?? JSON.stringify(r.json ?? {});
      if (r.gzip) {
        res.writeHead(r.status ?? 200, {
          "content-type": "application/json",
          "content-encoding": "gzip",
          ...(r.headers ?? {}),
        });
        res.end(gzipSync(Buffer.from(payload)));
      } else {
        res.writeHead(r.status ?? 200, {
          "content-type": "application/json",
          ...(r.headers ?? {}),
        });
        res.end(payload);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => server.close());
  return { host: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const BASE = {
  type: "snowflake",
  env: "SNOWFLAKE_KEY",
  account: "acme-analytics",
  user: "READER",
  warehouse: "WH",
  table: "t",
  read: "copy",
} as const;

function tableServer(
  rowType: SnowflakeRowType[],
  partitions: (string | null)[][][],
  extra?: (req: { method: string; path: string }) => ReturnType<Handler> | undefined,
) {
  return mock((req) => {
    const hit = extra?.(req);
    if (hit) return hit;
    const sql = String(req.body.statement ?? "");
    if (req.method === "POST" && sql.endsWith("LIMIT 0")) {
      return {
        json: {
          statementHandle: "p",
          resultSetMetaData: { numRows: 0, rowType, partitionInfo: [{ rowCount: 0 }] },
          data: [],
        },
      };
    }
    if (req.method === "POST") {
      return {
        json: {
          statementHandle: "h",
          resultSetMetaData: {
            numRows: partitions.flat().length,
            rowType,
            partitionInfo: partitions.map((p) => ({ rowCount: p.length })),
          },
          data: partitions[0],
        },
      };
    }
    const m = /partition=(\d+)/.exec(req.path);
    if (m) return { gzip: true, json: { data: partitions[Number(m[1])] } };
    return { status: 404, json: { message: "?" } };
  });
}

async function copyAsText(source: SnowflakeSource) {
  const root = await mkdtemp(path.join(tmpdir(), "hm-sf-adv-"));
  roots.push(root);
  const store = createDatabaseStore({ root, env: { SNOWFLAKE_KEY: RSA.privateKey } });
  try {
    const copy = await store.copy("t", source);
    const instance = await DuckDBInstance.create(":memory:");
    const conn = await instance.connect();
    try {
      await conn.run("SET TimeZone = 'UTC'");
      const file = path.join(root, copy.file);
      const types = (await conn.runAndReadAll(`DESCRIBE SELECT * FROM read_parquet('${file}')`))
        .getRows()
        .map((r) => [String(r[0]), String(r[1])]);
      const cols = types.map(([n]) => `CAST("${n}" AS VARCHAR)`).join(", ");
      const rows = (
        await conn.runAndReadAll(`SELECT ${cols} FROM read_parquet('${file}')`)
      ).getRows();
      return { types, rows: rows.map((r) => r.map((v) => (v === null ? null : String(v)))) };
    } finally {
      conn.closeSync();
      instance.closeSync();
    }
  } finally {
    await store.close();
  }
}

const norm = (v: string | null) =>
  v === null ? null : /^-?\d+\.\d+$/.test(v) ? v.replace(/\.?0+$/, "").replace(/^-0$/, "0") : v;

describe("snowflake adversarial: numeric fidelity", () => {
  it("keeps fixed, real, boolean and variant values exactly through store.copy", async () => {
    const rowType: SnowflakeRowType[] = [
      { name: "K", type: "fixed", precision: 18, scale: 0 },
      { name: "I18", type: "fixed", precision: 18, scale: 0 },
      { name: "I38", type: "fixed", precision: 38, scale: 0 },
      { name: "D38_10", type: "fixed", precision: 38, scale: 10 },
      { name: "D38_37", type: "fixed", precision: 38, scale: 37 },
      { name: "D10_2", type: "fixed", precision: 10, scale: 2 },
      { name: "F", type: "real" },
      { name: "B", type: "boolean" },
      { name: "V", type: "variant" },
    ];
    const rows = [
      [
        "1",
        "999999999999999999",
        "99999999999999999999999999999999999999",
        "1234567890123456789012345678.0123456789",
        "9.9999999999999999999999999999999999999",
        "-0.01",
        "1.7976931348623157e+308",
        "true",
        '{"a":1}',
      ],
      [
        "2",
        "-999999999999999999",
        "-99999999999999999999999999999999999999",
        "-0.0000000001",
        "-0.0000000000000000000000000000000000001",
        "99999999.99",
        "NaN",
        "false",
        "[1,2]",
      ],
      ["3", "9007199254740993", "9007199254740993", "0", "0", "0", "inf", "1", null],
      ["4", null, null, null, null, null, "-inf", "0", "null"],
      ["5", null, null, null, null, null, "4.9e-324", "TRUE", '"s"'],
    ];
    const s = await tableServer(rowType, [rows]);
    const out = await copyAsText({ ...BASE, host: s.host } as SnowflakeSource);
    expect(out.types.map((t) => t[1])).toEqual([
      "BIGINT",
      "BIGINT",
      "DECIMAL(38,0)",
      "DECIMAL(38,10)",
      "DECIMAL(38,37)",
      "DECIMAL(10,2)",
      "DOUBLE",
      "BOOLEAN",
      "VARCHAR",
    ]);
    const got = [...out.rows].sort((x, y) => Number(x[0]) - Number(y[0]));
    expect(got.map((r) => r.slice(0, 6).map(norm))).toEqual(
      rows.map((r) => r.slice(0, 6).map(norm)),
    );
    expect(got.map((r) => Number(String(r[6]).replace(/^(-?)inf$/, "$1Infinity")))).toEqual(
      rows.map((r) => Number(String(r[6]).replace(/^(-?)inf$/, "$1Infinity"))),
    );
    expect(got.map((r) => r[7])).toEqual(["true", "false", "true", "false", "true"]);
    expect(got.map((r) => r[8])).toEqual(rows.map((r) => r[8]));
  });
});

describe("snowflake adversarial: time fidelity", () => {
  const rowType: SnowflakeRowType[] = [
    { name: "K", type: "fixed", precision: 18, scale: 0 },
    { name: "D", type: "date" },
    { name: "NTZ", type: "timestamp_ntz", scale: 9 },
    { name: "LTZ", type: "timestamp_ltz", scale: 9 },
    { name: "TZ", type: "timestamp_tz", scale: 9 },
    { name: "TM", type: "time", scale: 9 },
  ];
  const run = async (cases: [string, string, string, string][]) => {
    const rows = cases.map(([day, e], i) => [String(i), day, e, e, `${e} 1980`, "82919.000000000"]);
    const s = await tableServer(rowType, [rows]);
    const out = await copyAsText({ ...BASE, host: s.host } as SnowflakeSource);
    return [...out.rows].sort((x, y) => Number(x[0]) - Number(y[0]));
  };

  it("converts DATE, TIMESTAMP_NTZ/LTZ/TZ, TIME and floors negative sub-microsecond epochs", async () => {
    const cases: [string, string, string, string][] = [
      ["19723", "1616173619.123456789", "2024-01-01", "2021-03-19 17:06:59.123456"],
      ["-1", "253402300799.999999999", "1969-12-31", "9999-12-31 23:59:59.999999"],
      ["2932896", "-12219292800.000000000", "9999-12-31", "1582-10-15 00:00:00"],
      ["-141427", "-1.500000000", "1582-10-15", "1969-12-31 23:59:58.5"],
      ["0", "0.000000000", "1970-01-01", "1970-01-01 00:00:00"],
      ["0", "-0.000000500", "1970-01-01", "1969-12-31 23:59:59.999999"],
      ["0", "-86400.000000001", "1970-01-01", "1969-12-30 23:59:59.999999"],
    ];
    const got = await run(cases);
    expect(got.map((r) => r[1])).toEqual(cases.map((c) => c[2]));
    expect(got.map((r) => r[2])).toEqual(cases.map((c) => c[3]));
    expect(got.map((r) => r[3])).toEqual(cases.map((c) => `${c[3]}+00`));
    expect(got.map((r) => r[4])).toEqual(cases.map((c) => `${c[3]}+00`));
    expect(got.map((r) => r[5])).toEqual(cases.map(() => "23:01:59"));
  });
});

describe("snowflake adversarial: multi-partition integrity", () => {
  const rowType: SnowflakeRowType[] = [{ name: "AMOUNT", type: "fixed", precision: 18, scale: 0 }];

  it("rejects a partition answered without data", async () => {
    const s = await tableServer(
      rowType,
      [
        [["1"], ["2"]],
        [["3"], ["4"]],
      ],
      (req) => (req.path.includes("partition=1") ? { gzip: true, json: {} } : undefined),
    );
    await expect(copyAsText({ ...BASE, host: s.host } as SnowflakeSource)).rejects.toMatchObject({
      code: "HM2041",
    });
  });

  it("re-requests ?partition=1 when partition 1 answers 202", async () => {
    let n = 0;
    const s = await tableServer(
      rowType,
      [
        [["1"], ["2"]],
        [["3"], ["4"]],
      ],
      (req) =>
        req.path.includes("partition=1") && n++ === 0
          ? {
              status: 202,
              json: { statementHandle: "h", statementStatusUrl: "/api/v2/statements/h" },
            }
          : req.method === "GET" && req.path === "/api/v2/statements/h"
            ? {
                json: {
                  resultSetMetaData: { rowType, partitionInfo: [{ rowCount: 2 }, { rowCount: 2 }] },
                  data: [["1"], ["2"]],
                },
              }
            : undefined,
    );
    const out = await copyAsText({ ...BASE, host: s.host } as SnowflakeSource);
    expect(out.rows.map((r) => r[0]).sort()).toEqual(["1", "2", "3", "4"]);
  });

  it("re-requests ?partition=1 when partition 1 answers 429 QueryStatus", async () => {
    let n = 0;
    const s = await tableServer(
      rowType,
      [
        [["1"], ["2"]],
        [["3"], ["4"]],
      ],
      (req) =>
        req.path.includes("partition=1") && n++ === 0
          ? {
              status: 429,
              json: {
                code: "333334",
                statementHandle: "h",
                statementStatusUrl: "/api/v2/statements/h",
                message: "Asynchronous execution in progress.",
              },
            }
          : req.method === "GET" && req.path === "/api/v2/statements/h"
            ? {
                json: {
                  resultSetMetaData: {
                    numRows: 4,
                    rowType,
                    partitionInfo: [{ rowCount: 2 }, { rowCount: 2 }],
                  },
                  data: [["1"], ["2"]],
                },
              }
            : undefined,
    );
    const out = await copyAsText({ ...BASE, host: s.host } as SnowflakeSource);
    expect(out.rows.map((r) => r[0]).sort()).toEqual(["1", "2", "3", "4"]);
  });

  it("rejects when numRows exceeds delivered rows", async () => {
    const s = await mock((req) => {
      const sql = String(req.body.statement ?? "");
      if (sql.endsWith("LIMIT 0")) {
        return {
          json: { resultSetMetaData: { rowType, partitionInfo: [{ rowCount: 0 }] }, data: [] },
        };
      }
      return {
        json: {
          statementHandle: "h",
          resultSetMetaData: { numRows: 3, rowType, partitionInfo: [{ rowCount: 3 }] },
          data: [["1"]],
        },
      };
    });
    await expect(copyAsText({ ...BASE, host: s.host } as SnowflakeSource)).rejects.toMatchObject({
      code: "HM2041",
    });
  });
});

describe("snowflake adversarial: secrets, egress, and SQL lexing", () => {
  it("never prints the bearer JWT when echoed in error messages or truncated text bodies", async () => {
    for (const reply of [
      (auth: string) => ({ status: 400, json: { message: `bad request: ${auth}` } }),
      (auth: string) => ({ status: 500, text: `${"x".repeat(250)}${auth}` }),
    ]) {
      const s = await mock((req) => reply(String(req.headers.authorization ?? "")));
      const root = await mkdtemp(path.join(tmpdir(), "hm-sf-adv-"));
      roots.push(root);
      const store = createDatabaseStore({ root, env: { SNOWFLAKE_KEY: RSA.privateKey } });
      const err = await store.describe("t", { ...BASE, host: s.host } as SnowflakeSource).then(
        () => "ok",
        (e: Error) => `${e.message} | ${String((e as { help?: string }).help)}`,
      );
      await store.close();
      expect(err).not.toMatch(/eyJ/);
    }
  });

  it("refuses link-local hosts before sending credentials", async () => {
    for (const host of ["http://169.254.169.254", "http://[fe80::1]", "http://[fd00:ec2::254]"]) {
      const root = await mkdtemp(path.join(tmpdir(), "hm-sf-adv-"));
      roots.push(root);
      const store = createDatabaseStore({ root, env: { SNOWFLAKE_KEY: RSA.privateKey } });
      await expect(store.describe("t", { ...BASE, host } as SnowflakeSource)).rejects.toMatchObject(
        { code: "HM2041" },
      );
      await store.close();
    }
  });

  it("matches Snowflake lexical rules in singleStatement", () => {
    const cases: [string, boolean][] = [
      ["SELECT a$$b FROM t", true],
      ["SELECT $$a;b$$ AS x", true],
      ["SELECT 'it\\'s; ok' AS x", true],
      ['SELECT "a;b" FROM t', true],
      ["SELECT 1 // c; x\nFROM t", true],
      ["SELECT 1 /* a /* b */ ; SELECT 2", false],
      ["SELECT 1; DROP TABLE t", false],
      ["SELECT 1 -- ;\n", true],
      ["SELECT 'a\\\\'; SELECT 2", false],
    ];
    for (const [q, single] of cases) {
      expect(singleStatement("snowflake", q) !== undefined, q).toBe(single);
    }
  });
});

describe("snowflake adversarial: gzip amplification cap", () => {
  it("rejects gzip responses that expand past maxBytes cleanly", async () => {
    const bomb = gzipSync(Buffer.alloc(64 * 1024, 120));
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
      res.end(bomb);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    closers.push(() => server.close());
    const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/part`);
    const guard = await startEgressGuard([authority(url)], {}, { blockLinkLocal: true });
    try {
      await expect(sendThrough(guard, undefined)({ url, maxBytes: 4096 })).rejects.toThrow(
        /exceeded 4096 bytes/,
      );
    } finally {
      await guard.close();
    }
  });

  it.skipIf(!FULL_SWEEP)(
    "rejects a 140 MB gzip partition against the default cap with HM2041",
    async () => {
      const rowType: SnowflakeRowType[] = [{ name: "N", type: "text" }];
      const bomb = gzipSync(
        Buffer.concat([
          Buffer.from('{"data":[["'),
          Buffer.alloc(140_000_000, 120),
          Buffer.from('"]]}'),
        ]),
      );
      const server = createServer((req, res) => {
        let raw = "";
        req.on("data", (c) => {
          raw += c;
        });
        req.on("end", () => {
          if (req.url?.includes("partition=1")) {
            res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
            res.end(bomb);
            return;
          }
          const sql = raw ? String(JSON.parse(raw).statement) : "";
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify(
              sql.endsWith("LIMIT 0")
                ? { resultSetMetaData: { rowType, partitionInfo: [{ rowCount: 0 }] }, data: [] }
                : {
                    statementHandle: "h",
                    resultSetMetaData: {
                      numRows: 2,
                      rowType,
                      partitionInfo: [{ rowCount: 1 }, { rowCount: 1 }],
                    },
                    data: [["a"]],
                  },
            ),
          );
        });
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      closers.push(() => server.close());
      const host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      await expect(copyAsText({ ...BASE, host } as SnowflakeSource)).rejects.toMatchObject({
        code: "HM2041",
      });
    },
  );
});

describe("snowflake adversarial: Retry-After floor on 429 QueryStatus polls", () => {
  const rowType: SnowflakeRowType[] = [{ name: "AMOUNT", type: "fixed", precision: 18, scale: 0 }];
  const retryServer = (retryAfter: string, at: number[]) => {
    let n = 0;
    return mock((req) => {
      const sql = String(req.body.statement ?? "");
      if (req.method === "POST" && sql.endsWith("LIMIT 0")) {
        return {
          json: {
            resultSetMetaData: { numRows: 0, rowType, partitionInfo: [{ rowCount: 0 }] },
            data: [],
          },
        };
      }
      if (req.method === "POST") {
        return {
          status: 202,
          json: { statementHandle: "h", statementStatusUrl: "/api/v2/statements/h" },
        };
      }
      at.push(Date.now());
      if (n++ === 0) {
        return {
          status: 429,
          headers: { "retry-after": retryAfter },
          json: {
            code: "333334",
            statementHandle: "h",
            statementStatusUrl: "/api/v2/statements/h",
          },
        };
      }
      return {
        json: {
          statementHandle: "h",
          resultSetMetaData: { numRows: 1, rowType, partitionInfo: [{ rowCount: 1 }] },
          data: [["7"]],
        },
      };
    });
  };

  it("waits at least Retry-After: 3 before polling again", async () => {
    const at: number[] = [];
    const s = await retryServer("3", at);
    const out = await copyAsText({ ...BASE, host: s.host } as SnowflakeSource);
    expect(out.rows).toEqual([["7"]]);
    expect((at[1] ?? 0) - (at[0] ?? 0)).toBeGreaterThanOrEqual(2900);
  });

  it("fails cleanly with HM2041 without a second poll when Retry-After exceeds the deadline", async () => {
    const at: number[] = [];
    const s = await retryServer("600", at);
    const t0 = Date.now();
    await expect(copyAsText({ ...BASE, host: s.host } as SnowflakeSource)).rejects.toMatchObject({
      code: "HM2041",
    });
    expect(at).toHaveLength(1);
    expect(Date.now() - t0).toBeLessThan(10_000);
  });
});
