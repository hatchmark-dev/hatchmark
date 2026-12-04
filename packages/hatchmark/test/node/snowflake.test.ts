import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, describe, expect, it, vi } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { authority, sendThrough } from "../../src/node/credentials.js";
import { singleStatement } from "../../src/node/database.js";
import { startEgressGuard } from "../../src/node/egress.js";
import { createDatabaseStore } from "../../src/node/index.js";
import {
  formatSnowflakeValue,
  parseSnowflakeCredential,
  type SnowflakeRowType,
  type SnowflakeSource,
  signSnowflakeJwt,
  snowflakeColumnType,
  snowflakeJwtAccount,
  snowflakeOrigin,
  snowflakeQuote,
  snowflakeTableRef,
} from "../../src/node/snowflake.js";
import { PROJECT_DEFAULTS, projectConfigSchema } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";

vi.setConfig({ testTimeout: 60_000 });

const RSA = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const ENCRYPTED_PASSPHRASE = "hm-test-passphrase-2026";
const RSA_ENCRYPTED = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: {
    type: "pkcs8",
    format: "pem",
    cipher: "aes-256-cbc",
    passphrase: ENCRYPTED_PASSPHRASE,
  },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const EC = generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

interface MockRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
}

interface MockReply {
  status?: number;
  json?: unknown;
  text?: string;
  gzip?: boolean;
  headers?: Record<string, string>;
}

const servers: { close(): void }[] = [];
const roots: string[] = [];
afterAll(async () => {
  for (const server of servers.splice(0)) server.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function tempDir() {
  const root = await mkdtemp(path.join(tmpdir(), "hm-snowflake-"));
  roots.push(root);
  return root;
}

async function mockSnowflake(handler: (req: MockRequest) => MockReply) {
  const requests: MockRequest[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", () => {
      let body: Record<string, unknown> = {};
      try {
        if (raw.length > 0) body = JSON.parse(raw) as Record<string, unknown>;
      } catch {}
      const request: MockRequest = {
        method: req.method ?? "GET",
        path: req.url ?? "",
        headers: req.headers,
        body,
      };
      requests.push(request);
      const reply = handler(request);
      const payload = reply.text ?? JSON.stringify(reply.json ?? {});
      if (reply.gzip) {
        const compressed = gzipSync(Buffer.from(payload, "utf8"));
        res.writeHead(reply.status ?? 200, {
          "content-type": "application/json",
          "content-encoding": "gzip",
          ...(reply.headers ?? {}),
        });
        res.end(compressed);
      } else {
        res.writeHead(reply.status ?? 200, {
          "content-type": "application/json",
          ...(reply.headers ?? {}),
        });
        res.end(payload);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return { host: `http://127.0.0.1:${port}`, requests };
}

const BASE_SOURCE = {
  type: "snowflake",
  env: "SNOWFLAKE_KEY",
  account: "acme-analytics",
  user: "HATCHMARK_READER",
  warehouse: "ANALYTICS_WH",
  database: "PROD",
  schema: "PUBLIC",
  role: "ANALYST",
} as const;

describe("snowflake source config", () => {
  const parse = (source: Record<string, unknown>) =>
    projectConfigSchema.safeParse({
      ...PROJECT_DEFAULTS,
      name: "Shop",
      timezone: "UTC",
      sources: { s: { ...BASE_SOURCE, ...source } },
    });

  it("accepts table (1, 2 or 3 parts) or query, optional user/warehouse/database/schema/role/host, and read window/copy", () => {
    expect(parse({ table: "orders" }).success).toBe(true);
    expect(parse({ table: "PUBLIC.ORDERS" }).success).toBe(true);
    expect(parse({ table: "PROD.PUBLIC.ORDERS" }).success).toBe(true);
    expect(parse({ query: "SELECT 1 AS a", read: "copy", max_age: { hours: 1 } }).success).toBe(
      true,
    );
    expect(
      projectConfigSchema.safeParse({
        ...PROJECT_DEFAULTS,
        name: "Shop",
        timezone: "UTC",
        sources: {
          s: {
            type: "snowflake",
            env: "SNOWFLAKE_KEY",
            account: "xy12345.us-east-1.aws",
            table: "orders",
          },
        },
      }).success,
    ).toBe(true);
  });

  it("rejects invalid account, table, host, read: aggregate, and missing/both table and query", () => {
    expect(parse({ table: "a.b.c.d" }).success).toBe(false);
    expect(parse({ table: "orders", account: "bad account" }).success).toBe(false);
    expect(parse({ table: "orders", account: "bad;drop" }).success).toBe(false);
    expect(parse({ table: "orders", query: "SELECT 1" }).success).toBe(false);
    expect(parse({}).success).toBe(false);
    expect(parse({ table: "orders", read: "aggregate" }).success).toBe(false);
    expect(parse({ table: "orders", warehouse: "WH;DROP" }).success).toBe(false);
    expect(parse({ table: "orders", host: "https://user:pass@example.com" }).success).toBe(false);
    expect(parse({ table: "orders", host: "https://example.com?a=1" }).success).toBe(false);
  });
});

describe("snowflake SQL dialect and helpers", () => {
  it("parses single statements with Snowflake comments, dollar quotes and escapes", () => {
    const cases: [string, string | undefined][] = [
      ["SELECT 1 AS a;", "SELECT 1 AS a"],
      ["// line comment\nSELECT 1 AS a -- end\n;", "// line comment\nSELECT 1 AS a"],
      ["SELECT 'a;b' AS a", "SELECT 'a;b' AS a"],
      ["SELECT 'it\\'s; ok' AS a", "SELECT 'it\\'s; ok' AS a"],
      ["SELECT $$a;b$$ AS a", "SELECT $$a;b$$ AS a"],
      ['SELECT 1 AS "a;b"', 'SELECT 1 AS "a;b"'],
      ["SELECT 1 /* ; */ AS a", "SELECT 1 /* ; */ AS a"],
      ["SELECT 1; DROP TABLE x", undefined],
      ["SELECT $$ok$$; DELETE FROM x", undefined],
    ];
    for (const [query, expected] of cases) {
      expect(singleStatement("snowflake", query), query).toBe(expected);
    }
  });

  it("builds origins, JWT account identifiers, and table/column quotes", () => {
    expect(snowflakeOrigin({ account: "ORG_NAME-ACCT_1" })).toBe(
      "https://org-name-acct-1.snowflakecomputing.com",
    );
    expect(snowflakeOrigin({ account: "acme", host: "http://127.0.0.1:8080/" })).toBe(
      "http://127.0.0.1:8080",
    );
    expect(snowflakeJwtAccount("xy12345.us-east-1.aws")).toBe("XY12345");
    expect(snowflakeJwtAccount("orgname-account_1")).toBe("ORGNAME-ACCOUNT_1");
    expect(snowflakeTableRef("orders")).toBe("orders");
    expect(snowflakeTableRef("PROD.PUBLIC.ORDERS")).toBe("PROD.PUBLIC.ORDERS");
    expect(snowflakeTableRef("my-db.PUBLIC.orders")).toBe('"my-db".PUBLIC.orders');
    expect(snowflakeQuote('a"b')).toBe('"a""b"');
  });
});

describe("snowflake key-pair JWT signing and credential parsing", () => {
  it("mints a verifiable RS256 JWT with SHA256 public key fingerprint", async () => {
    const cred = await parseSnowflakeCredential(
      "orders",
      { ...BASE_SOURCE, account: "xy12345.us-east-1.aws", table: "orders" },
      RSA.privateKey,
    );
    const jwt = signSnowflakeJwt({
      account: "xy12345.us-east-1.aws",
      user: cred.user,
      privateKey: cred.privateKey,
      nowSeconds: 1_700_000_000,
      lifetimeSeconds: 300,
    });
    const parts = jwt.split(".");
    expect(parts).toHaveLength(3);
    const [hPart = "", pPart = "", sPart = ""] = parts;
    const header = JSON.parse(Buffer.from(hPart, "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(pPart, "base64url").toString("utf8"));
    expect(header).toEqual({ alg: "RS256", typ: "JWT" });
    expect(payload.sub).toBe("XY12345.HATCHMARK_READER");
    expect(payload.iss).toMatch(/^XY12345\.HATCHMARK_READER\.SHA256:[A-Za-z0-9+/=]+$/);
    expect(payload.iat).toBe(1_700_000_000);
    expect(payload.exp).toBe(1_700_000_300);

    const ok = verify(
      "RSA-SHA256",
      Buffer.from(`${hPart}.${pPart}`),
      createPublicKey(RSA.publicKey),
      Buffer.from(sPart, "base64url"),
    );
    expect(ok).toBe(true);
  });

  it("reads PEM files, escaped-newline PEM strings, encrypted JSON credentials, and private_key_path", async () => {
    const dir = await tempDir();
    const pemPath = path.join(dir, "rsa_key.p8");
    await writeFile(pemPath, RSA.privateKey);
    const jsonPath = path.join(dir, "cred.json");
    await writeFile(jsonPath, JSON.stringify({ user: "JSON_USER", private_key_path: pemPath }));

    const fromPath = await parseSnowflakeCredential(
      "orders",
      { ...BASE_SOURCE, table: "orders" },
      pemPath,
    );
    expect(fromPath.user).toBe("HATCHMARK_READER");

    const fromEscaped = await parseSnowflakeCredential(
      "orders",
      { ...BASE_SOURCE, table: "orders" },
      RSA.privateKey.replaceAll("\n", "\\n"),
    );
    expect(fromEscaped.user).toBe("HATCHMARK_READER");

    const { user: _u, ...withoutUser } = BASE_SOURCE;
    const fromJsonFile = await parseSnowflakeCredential(
      "orders",
      { ...withoutUser, table: "orders" },
      jsonPath,
    );
    expect(fromJsonFile.user).toBe("JSON_USER");

    const fromEncrypted = await parseSnowflakeCredential(
      "orders",
      { ...withoutUser, table: "orders" },
      JSON.stringify({
        user: "ENC_USER",
        private_key: RSA_ENCRYPTED.privateKey,
        passphrase: ENCRYPTED_PASSPHRASE,
      }),
    );
    expect(fromEncrypted.user).toBe("ENC_USER");
    expect(fromEncrypted.hidden).toContain(ENCRYPTED_PASSPHRASE);
  });

  it("refuses invalid credentials with HM2041 without leaking secrets", async () => {
    const { user: _u, ...withoutUser } = BASE_SOURCE;
    await expect(
      parseSnowflakeCredential("orders", { ...withoutUser, table: "orders" }, RSA.privateKey),
    ).rejects.toMatchObject({ code: "HM2041" });

    await expect(
      parseSnowflakeCredential("orders", { ...BASE_SOURCE, table: "orders" }, EC.privateKey),
    ).rejects.toMatchObject({ code: "HM2041" });

    await expect(
      parseSnowflakeCredential(
        "orders",
        { ...BASE_SOURCE, table: "orders" },
        "/nonexistent/path/rsa_key.p8",
      ),
    ).rejects.toMatchObject({ code: "HM2041" });

    const secretMarker = "super-secret-passphrase-9999";
    try {
      await parseSnowflakeCredential(
        "orders",
        { ...BASE_SOURCE, table: "orders" },
        JSON.stringify({
          private_key: RSA_ENCRYPTED.privateKey,
          passphrase: secretMarker,
        }),
      );
      expect.unreachable();
    } catch (error) {
      const err = error as { code: string; message: string };
      expect(err.code).toBe("HM2041");
      expect(err.message).not.toContain(secretMarker);
    }
  });
});

describe("snowflake type mapping and wire value conversion", () => {
  it("maps Snowflake rowType descriptors to DuckDB types", () => {
    expect(snowflakeColumnType({ name: "id", type: "fixed", precision: 18, scale: 0 })).toEqual({
      type: "BIGINT",
    });
    expect(snowflakeColumnType({ name: "big", type: "fixed", precision: 38, scale: 0 })).toEqual({
      type: "DECIMAL(38,0)",
    });
    expect(snowflakeColumnType({ name: "amt", type: "fixed", precision: 18, scale: 2 })).toEqual({
      type: "DECIMAL(18,2)",
    });
    expect(snowflakeColumnType({ name: "tiny", type: "fixed", precision: 3, scale: 5 })).toEqual({
      type: "DECIMAL(5,5)",
    });
    expect(snowflakeColumnType({ name: "huge", type: "fixed", precision: 40, scale: 0 })).toEqual({
      unreadable: expect.stringContaining("38 digits"),
    });
    expect(snowflakeColumnType({ name: "r", type: "real" })).toEqual({ type: "DOUBLE" });
    expect(snowflakeColumnType({ name: "b", type: "boolean" })).toEqual({ type: "BOOLEAN" });
    expect(snowflakeColumnType({ name: "d", type: "date" })).toEqual({ type: "DATE" });
    expect(snowflakeColumnType({ name: "ntz", type: "timestamp_ntz" })).toEqual({
      type: "TIMESTAMP",
    });
    expect(snowflakeColumnType({ name: "ltz", type: "timestamp_ltz" })).toEqual({
      type: "TIMESTAMP WITH TIME ZONE",
    });
    expect(snowflakeColumnType({ name: "tz", type: "timestamp_tz" })).toEqual({
      type: "TIMESTAMP WITH TIME ZONE",
    });
    expect(snowflakeColumnType({ name: "bin", type: "binary" })).toEqual({
      type: "BLOB",
      binary: true,
    });
    expect(snowflakeColumnType({ name: "t", type: "time" })).toEqual({ type: "VARCHAR" });
    expect(snowflakeColumnType({ name: "v", type: "variant" })).toEqual({ type: "VARCHAR" });
  });

  it("formats Snowflake epoch wire values including negative fractional epochs and TZ offsets", () => {
    expect(formatSnowflakeValue(null, "date")).toBeNull();
    expect(formatSnowflakeValue("19723", "date")).toBe("2024-01-01");
    expect(formatSnowflakeValue("-1", "date")).toBe("1969-12-31");
    expect(formatSnowflakeValue("2024-05-01", "date")).toBe("2024-05-01");

    expect(formatSnowflakeValue("1704067200.123456000", "timestamp_ntz")).toBe(
      "2024-01-01 00:00:00.123456",
    );
    expect(formatSnowflakeValue("-0.500000000", "timestamp_ntz")).toBe(
      "1969-12-31 23:59:59.500000",
    );
    expect(formatSnowflakeValue("-86400.000000000", "timestamp_ntz")).toBe("1969-12-31 00:00:00");
    expect(formatSnowflakeValue("1704067200.000000000", "timestamp_ltz")).toBe(
      "2024-01-01 00:00:00+00:00",
    );
    expect(formatSnowflakeValue("1704067200.123456000 1980", "timestamp_tz")).toBe(
      "2024-01-01 00:00:00.123456+00:00",
    );
    expect(formatSnowflakeValue("45296.123000000", "time")).toBe("12:34:56.123");
    expect(formatSnowflakeValue("0.000000000", "time")).toBe("00:00:00");
  });
});

describe("snowflake SQL REST API v2 mock server", () => {
  const ROW_TYPE: SnowflakeRowType[] = [
    { name: "ORDER_DATE", type: "date" },
    { name: "REGION", type: "text" },
    { name: "AMOUNT", type: "fixed", precision: 18, scale: 2 },
    { name: "CREATED_AT", type: "timestamp_tz" },
    { name: "NOTES", type: "text" },
  ];

  const ALL_ROWS: (string | null)[][] = [
    ["19723", "West", "100.50", "1704067200.000000000 1440", "first wide note"],
    ["19724", "East", "200.25", "1704153600.000000000 1440", "second wide note"],
    ["19725", "West", "50.00", "1704240000.000000000 1440", null],
  ];

  it("handles 202 async polling, multi-partition pagination with gzip, and verifies JWT headers", async () => {
    let pollCount = 0;
    const server = await mockSnowflake((req) => {
      expect(req.headers["x-snowflake-authorization-token-type"]).toBe("KEYPAIR_JWT");
      const auth = String(req.headers.authorization ?? "");
      expect(auth.startsWith("Bearer ")).toBe(true);
      const token = auth.slice(7);
      const [h = "", p = "", s = ""] = token.split(".");
      expect(
        verify(
          "RSA-SHA256",
          Buffer.from(`${h}.${p}`),
          createPublicKey(RSA.publicKey),
          Buffer.from(s, "base64url"),
        ),
      ).toBe(true);

      if (req.method === "POST" && req.path.startsWith("/api/v2/statements")) {
        const sql = String(req.body.statement ?? "");
        expect(req.body.warehouse).toBe("ANALYTICS_WH");
        expect(req.body.database).toBe("PROD");
        expect(req.body.schema).toBe("PUBLIC");
        expect(req.body.role).toBe("ANALYST");
        if (sql.endsWith("LIMIT 0")) {
          return {
            status: 200,
            json: {
              statementHandle: "handle-probe",
              resultSetMetaData: { rowType: ROW_TYPE, partitionInfo: [{ rowCount: 0 }] },
              data: [],
            },
          };
        }
        return {
          status: 202,
          json: {
            statementHandle: "handle-data",
            statementStatusUrl: "/api/v2/statements/handle-data",
            message: "Asynchronous execution in progress.",
          },
        };
      }
      if (req.method === "GET" && req.path === "/api/v2/statements/handle-data") {
        pollCount++;
        if (pollCount < 2) {
          return {
            status: 202,
            json: {
              statementHandle: "handle-data",
              statementStatusUrl: "/api/v2/statements/handle-data",
            },
          };
        }
        return {
          status: 200,
          json: {
            statementHandle: "handle-data",
            resultSetMetaData: {
              rowType: ROW_TYPE,
              partitionInfo: [{ rowCount: 1 }, { rowCount: 1 }, { rowCount: 1 }],
            },
            data: ALL_ROWS.slice(0, 1),
          },
        };
      }
      if (req.method === "GET" && req.path === "/api/v2/statements/handle-data?partition=1") {
        return { status: 200, json: { data: ALL_ROWS.slice(1, 2) } };
      }
      if (req.method === "GET" && req.path === "/api/v2/statements/handle-data?partition=2") {
        return { status: 200, gzip: true, json: { data: ALL_ROWS.slice(2, 3) } };
      }
      return { status: 404, json: { message: "unexpected path" } };
    });

    const root = await tempDir();
    const store = createDatabaseStore({ root, env: { SNOWFLAKE_KEY: RSA.privateKey } });
    try {
      const src: SnowflakeSource = {
        ...BASE_SOURCE,
        host: server.host,
        table: "orders",
        read: "copy",
      };
      const copy = await store.copy("orders", src);
      expect(pollCount).toBe(2);
      expect(copy.columns.map((c) => c.name)).toEqual([
        "ORDER_DATE",
        "REGION",
        "AMOUNT",
        "CREATED_AT",
        "NOTES",
      ]);

      const instance = await DuckDBInstance.create(":memory:");
      const conn = await instance.connect();
      try {
        const rows = (
          await conn.runAndReadAll(
            `SELECT ORDER_DATE::VARCHAR, REGION, AMOUNT::DOUBLE, NOTES FROM read_parquet('${path.join(root, copy.file)}') ORDER BY ORDER_DATE`,
          )
        ).getRows();
        expect(rows).toEqual([
          ["2024-01-01", "West", 100.5, "first wide note"],
          ["2024-01-02", "East", 200.25, "second wide note"],
          ["2024-01-03", "West", 50, null],
        ]);
      } finally {
        conn.closeSync();
        instance.closeSync();
      }
    } finally {
      await store.close();
    }
  });

  it("projects only needed columns on read: window so unused columns never leave Snowflake", async () => {
    const executedSql: string[] = [];
    const server = await mockSnowflake((req) => {
      const sql = String(req.body.statement ?? "");
      executedSql.push(sql);
      if (sql.endsWith("LIMIT 0")) {
        return {
          status: 200,
          json: {
            statementHandle: "probe",
            resultSetMetaData: { rowType: ROW_TYPE, partitionInfo: [{ rowCount: 0 }] },
            data: [],
          },
        };
      }
      const selectedCols = ROW_TYPE.filter((c) => sql.includes(`"${c.name}"`));
      const indices = selectedCols.map((c) => ROW_TYPE.indexOf(c));
      return {
        status: 200,
        json: {
          statementHandle: "data",
          resultSetMetaData: {
            rowType: selectedCols,
            partitionInfo: [{ rowCount: ALL_ROWS.length }],
          },
          data: ALL_ROWS.map((r) => indices.map((i) => r[i] ?? null)),
        },
      };
    });

    const root = await tempDir();
    const store = createDatabaseStore({ root, env: { SNOWFLAKE_KEY: RSA.privateKey } });
    try {
      store.project({ orders: ["order_date", "amount"] });
      const src: SnowflakeSource = {
        ...BASE_SOURCE,
        host: server.host,
        table: "orders",
        read: "window",
      };
      const copy = await store.copy("orders", src);
      expect(copy.copied).toEqual(["ORDER_DATE", "AMOUNT"]);
      expect(copy.columns.map((c) => c.name)).toEqual([
        "ORDER_DATE",
        "REGION",
        "AMOUNT",
        "CREATED_AT",
        "NOTES",
      ]);
      const dataQuery = executedSql[1] ?? "";
      expect(dataQuery).toContain('"ORDER_DATE"');
      expect(dataQuery).toContain('"AMOUNT"');
      expect(dataQuery).not.toContain('"NOTES"');
      expect(dataQuery).not.toContain('"REGION"');
    } finally {
      await store.close();
    }
  });

  it("maps HTTP 401, 429, 422 missing table, 422 no warehouse, and 422 bad query to HM2041/HM2059/HM2042/HM2051", async () => {
    const cases: {
      sourceExtra: Record<string, unknown>;
      reply: MockReply;
      expectedCode: string;
      expectedText: string;
    }[] = [
      {
        sourceExtra: { table: "orders" },
        reply: { status: 401, json: { code: "390144", message: "JWT token is invalid." } },
        expectedCode: "HM2041",
        expectedText: "JWT token is invalid",
      },
      {
        sourceExtra: { table: "orders" },
        reply: {
          status: 429,
          headers: { "retry-after": "45" },
          json: { message: "Too many requests" },
        },
        expectedCode: "HM2059",
        expectedText: "45 s",
      },
      {
        sourceExtra: { table: "missing_tbl" },
        reply: {
          status: 422,
          json: {
            code: "002003",
            message: "Object 'MISSING_TBL' does not exist or not authorized.",
          },
        },
        expectedCode: "HM2042",
        expectedText: "missing_tbl",
      },
      {
        sourceExtra: { table: "orders" },
        reply: {
          status: 422,
          json: { code: "000606", message: "No active warehouse selected in the current session." },
        },
        expectedCode: "HM2041",
        expectedText: "no active warehouse",
      },
      {
        sourceExtra: { query: "SELECT bad_col FROM orders" },
        reply: {
          status: 422,
          json: { code: "000904", message: "invalid identifier 'BAD_COL'" },
        },
        expectedCode: "HM2051",
        expectedText: "BAD_COL",
      },
    ];

    for (const c of cases) {
      const server = await mockSnowflake(() => c.reply);
      const root = await tempDir();
      const store = createDatabaseStore({ root, env: { SNOWFLAKE_KEY: RSA.privateKey } });
      try {
        await expect(
          store.describe("orders", {
            ...BASE_SOURCE,
            host: server.host,
            ...c.sourceExtra,
          } as SnowflakeSource),
        ).rejects.toMatchObject({
          code: c.expectedCode,
          message: expect.stringMatching(new RegExp(c.expectedText, "i")),
        });
      } finally {
        await store.close();
      }
    }
  });

  it("runs hatchmark check and build end-to-end against mock Snowflake and reuses max_age cache", async () => {
    const server = await mockSnowflake((req) => {
      const sql = String(req.body.statement ?? "");
      if (sql.endsWith("LIMIT 0")) {
        return {
          status: 200,
          json: {
            statementHandle: "probe",
            resultSetMetaData: { rowType: ROW_TYPE, partitionInfo: [{ rowCount: 0 }] },
            data: [],
          },
        };
      }
      const selectedCols = ROW_TYPE.filter((c) => sql.includes(`"${c.name}"`));
      const indices = selectedCols.map((c) => ROW_TYPE.indexOf(c));
      return {
        status: 200,
        json: {
          statementHandle: "data",
          resultSetMetaData: {
            rowType: selectedCols,
            partitionInfo: [{ rowCount: ALL_ROWS.length }],
          },
          data: ALL_ROWS.map((r) => indices.map((i) => r[i] ?? null)),
        },
      };
    });

    const root = await tempDir();
    await mkdir(path.join(root, "metrics"), { recursive: true });
    await mkdir(path.join(root, "dashboards"), { recursive: true });
    await writeFile(
      path.join(root, "hatchmark.yaml"),
      toYaml({
        ...PROJECT_DEFAULTS,
        name: "Snowflake Shop",
        timezone: "UTC",
        sources: {
          orders: {
            ...BASE_SOURCE,
            host: server.host,
            table: "PUBLIC.ORDERS",
            max_age: { hours: 1 },
          },
        },
      }),
    );
    await writeFile(
      path.join(root, "metrics", "revenue.yaml"),
      toYaml({
        label: "Revenue",
        table: "orders",
        time: "ORDER_DATE",
        type: "aggregate",
        aggregate: "sum",
        column: "AMOUNT",
        format: { type: "currency", currency: "USD" },
        better: "up",
      }),
    );
    await writeFile(
      path.join(root, "dashboards", "overview.yaml"),
      toYaml({
        title: "Overview",
        period: { range: "all_time", asOf: "latest_data", compare: "none" },
        blocks: [
          { type: "kpi", metric: "revenue" },
          { type: "bar", metrics: ["revenue"], by: "REGION" },
        ],
      }),
    );

    const env = { ...process.env, SNOWFLAKE_KEY: RSA.privateKey };
    const runCli = async (args: string[]) => {
      let out = "";
      let err = "";
      const exitCode = await cli(args, {
        cwd: root,
        env,
        stdout: (s) => {
          out += s;
        },
        stderr: (s) => {
          err += s;
        },
        stdoutIsTTY: false,
        isAgent: async () => false,
      });
      return { exitCode, out, err };
    };
    const check = await runCli(["check", "--json"]);
    expect(check.exitCode, check.err || check.out).toBe(0);
    expect(server.requests).toHaveLength(1);
    expect(String(server.requests[0]?.body.statement)).toContain("LIMIT 0");

    const build1 = await runCli(["build", "--json"]);
    expect(build1.exitCode, build1.err || build1.out).toBe(0);
    const dataReqs = server.requests.filter(
      (r) => !String(r.body.statement ?? "").endsWith("LIMIT 0"),
    );
    expect(dataReqs).toHaveLength(1);
    const dataSql = String(dataReqs[0]?.body.statement ?? "");
    expect(dataSql).toContain('"ORDER_DATE"');
    expect(dataSql).toContain('"REGION"');
    expect(dataSql).toContain('"AMOUNT"');
    expect(dataSql).not.toContain('"NOTES"');

    const html = await readFile(path.join(root, "dist", "overview", "index.html"), "utf8");
    expect(html).toContain("350.75");

    const reqCountBeforeSecondBuild = server.requests.length;
    const build2 = await runCli(["build", "--json"]);
    expect(build2.exitCode, build2.err || build2.out).toBe(0);
    expect(server.requests.length).toBe(reqCountBeforeSecondBuild);
  });

  it("rejects truncated code 391908, short gzip partitions, and probe-to-data schema drift, and polls through 429 QueryStatus", async () => {
    const numCol: SnowflakeRowType = { name: "AMOUNT", type: "fixed", precision: 9, scale: 2 };
    const resultBody = (
      rowType: SnowflakeRowType[],
      data: (string | null)[][],
      opts: { code?: string; counts?: number[] } = {},
    ) => {
      const counts = opts.counts ?? [data.length];
      return {
        code: opts.code ?? "090001",
        statementHandle: "data",
        statementStatusUrl: "/api/v2/statements/data",
        resultSetMetaData: {
          numRows: counts.reduce((a, b) => a + b, 0),
          rowType,
          partitionInfo: counts.map((rowCount) => ({ rowCount })),
        },
        data,
      };
    };

    let mode: "partial" | "partition" | "drift" | "poll" = "partial";
    let pollGets = 0;
    const server = await mockSnowflake((req) => {
      const sql = String(req.body.statement ?? "");
      if (sql.endsWith("LIMIT 0")) return { status: 200, json: resultBody([numCol], []) };
      if (mode === "partial") {
        return {
          status: 200,
          json: resultBody([numCol], [["10.00"]], { code: "391908", counts: [1] }),
        };
      }
      if (mode === "partition") {
        if (req.method === "GET") return { status: 200, gzip: true, json: { data: [["20.00"]] } };
        return { status: 200, json: resultBody([numCol], [["10.00"]], { counts: [1, 2] }) };
      }
      if (mode === "drift") {
        return { status: 200, json: resultBody([{ ...numCol, scale: 3 }], [["10.125"]]) };
      }
      const progress = {
        code: "333334",
        statementHandle: "data",
        statementStatusUrl: "/api/v2/statements/data",
      };
      if (req.method === "POST") return { status: 202, json: progress };
      if (++pollGets === 1) return { status: 429, json: progress };
      return { status: 200, json: resultBody([numCol], [["10.00"]]) };
    });

    const runCopy = async (m: typeof mode) => {
      mode = m;
      const root = await tempDir();
      const store = createDatabaseStore({ root, env: { SNOWFLAKE_KEY: RSA.privateKey } });
      store.project({ orders: ["AMOUNT"] });
      try {
        return await store.copy("orders", {
          ...BASE_SOURCE,
          host: server.host,
          table: "ORDERS",
          read: "window",
        });
      } finally {
        await store.close();
      }
    };

    await expect(runCopy("partial")).rejects.toMatchObject({ code: "HM2041" });
    await expect(runCopy("partition")).rejects.toMatchObject({ code: "HM2041" });
    await expect(runCopy("drift")).rejects.toMatchObject({ code: "HM2015" });
    const okCopy = await runCopy("poll");
    expect(pollGets).toBe(2);
    expect(okCopy.columns).toEqual([{ name: "AMOUNT", type: "DECIMAL(9,2)" }]);
  });

  it("preserves ?partition=1 across 202 and 429 QueryStatus retries and honours Retry-After minimum", async () => {
    const numCol: SnowflakeRowType = { name: "AMOUNT", type: "fixed", precision: 18, scale: 0 };
    for (const progressStatus of [202, 429] as const) {
      let part1Calls = 0;
      let retryAt = 0;
      let retriedAfterMs = 0;
      const server = await mockSnowflake((req) => {
        const sql = String(req.body.statement ?? "");
        if (req.method === "POST" && sql.endsWith("LIMIT 0")) {
          return {
            status: 200,
            json: {
              statementHandle: "p",
              resultSetMetaData: {
                numRows: 0,
                rowType: [numCol],
                partitionInfo: [{ rowCount: 0 }],
              },
              data: [],
            },
          };
        }
        if (req.method === "POST") {
          return {
            status: 200,
            json: {
              statementHandle: "h",
              resultSetMetaData: {
                numRows: 4,
                rowType: [numCol],
                partitionInfo: [{ rowCount: 2 }, { rowCount: 2 }],
              },
              data: [["1"], ["2"]],
            },
          };
        }
        if (req.path === "/api/v2/statements/h?partition=1") {
          part1Calls++;
          if (part1Calls === 1) {
            retryAt = Date.now();
            return {
              status: progressStatus,
              ...(progressStatus === 429 ? { headers: { "retry-after": "1" } } : {}),
              json: {
                code: "333334",
                statementHandle: "h",
                statementStatusUrl: "/api/v2/statements/h",
              },
            };
          }
          retriedAfterMs = Date.now() - retryAt;
          return { status: 200, gzip: true, json: { data: [["3"], ["4"]] } };
        }
        return {
          status: 200,
          json: {
            statementHandle: "h",
            resultSetMetaData: {
              numRows: 4,
              rowType: [numCol],
              partitionInfo: [{ rowCount: 2 }, { rowCount: 2 }],
            },
            data: [["1"], ["2"]],
          },
        };
      });

      const root = await tempDir();
      const store = createDatabaseStore({ root, env: { SNOWFLAKE_KEY: RSA.privateKey } });
      try {
        const copy = await store.copy("orders", {
          ...BASE_SOURCE,
          host: server.host,
          table: "ORDERS",
          read: "copy",
        });
        const inst = await DuckDBInstance.create(":memory:");
        const conn = await inst.connect();
        try {
          const vals = (
            await conn.runAndReadAll(
              `SELECT AMOUNT::VARCHAR FROM read_parquet('${path.join(root, copy.file)}') ORDER BY AMOUNT`,
            )
          )
            .getRows()
            .map((r) => r[0]);
          expect(vals).toEqual(["1", "2", "3", "4"]);
        } finally {
          conn.closeSync();
          inst.closeSync();
        }
        expect(part1Calls).toBe(2);
        if (progressStatus === 429) expect(retriedAfterMs).toBeGreaterThanOrEqual(900);
      } finally {
        await store.close();
      }
    }
  });

  it("caps decompressed gzip bytes in sendThrough without throwing unhandled errors", async () => {
    const bomb = gzipSync(Buffer.alloc(32 * 1024, 120));
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
      res.end(bomb);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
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
});
