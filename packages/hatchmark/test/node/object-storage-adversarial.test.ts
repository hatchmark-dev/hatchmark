import { execFileSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, describe, expect, it, vi } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";

vi.setConfig({ testTimeout: 180_000 });

const S3 = process.env.HM_TEST_S3_ENDPOINT ?? "";
const S3_KEY = process.env.HM_TEST_S3_KEY_ID ?? "";
const S3_SECRET = process.env.HM_TEST_S3_SECRET ?? "";
const GCS = process.env.HM_TEST_GCS_ENDPOINT ?? "";
const AZURE = process.env.HM_TEST_AZURE_CONNECTION ?? "";
const S3_CONTAINER = process.env.HM_TEST_S3_CONTAINER;
const EMULATORS = S3 !== "" && GCS !== "" && AZURE !== "";
const NL = String.fromCharCode(10);

const roots: string[] = [];
const servers: Server[] = [];
afterAll(async () => {
  for (const s of servers.splice(0)) s.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "hm-storage-"));
  roots.push(dir);
  return dir;
}

const encodeKey = (key: string) =>
  key
    .split("/")
    .map((s) => encodeURIComponent(s).replaceAll("*", "%2A"))
    .join("/");

async function s3Put(bucket: string, key: string, body: string | Uint8Array): Promise<void> {
  const file = path.join(await scratch(), "object");
  await writeFile(file, body);
  execFileSync("curl", [
    "-sfg",
    "--aws-sigv4",
    "aws:amz:us-east-1:s3",
    "--user",
    S3_KEY + ":" + S3_SECRET,
    ...(key === "" ? ["-X", "PUT"] : ["-T", file]),
    "http://" + S3 + "/" + bucket + "/" + encodeKey(key),
  ]);
}

async function gcsPut(bucket: string, key: string, body: string): Promise<void> {
  if (key === "") {
    await fetch("http://" + GCS + "/storage/v1/b", {
      method: "POST",
      body: JSON.stringify({ name: bucket }),
    });
    return;
  }
  const response = await fetch(
    "http://" +
      GCS +
      "/upload/storage/v1/b/" +
      bucket +
      "/o?uploadType=media&name=" +
      encodeURIComponent(key),
    { method: "POST", body },
  );
  expect(response.ok).toBe(true);
}

const azureFields = () =>
  Object.fromEntries(
    AZURE.split(";")
      .filter((p) => p.includes("="))
      .map((p) => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)]),
  ) as Record<string, string>;

async function azurePut(container: string, key: string, body: string): Promise<void> {
  const fields = azureFields();
  const account = fields.AccountName ?? "";
  const resource = key === "" ? "/" + container : "/" + container + "/" + encodeKey(key);
  const headers: Record<string, string> = {
    "x-ms-date": new Date().toUTCString(),
    "x-ms-version": "2021-08-06",
    ...(key === "" ? {} : { "x-ms-blob-type": "BlockBlob" }),
  };
  const length = key === "" ? "" : String(Buffer.byteLength(body));
  const type = key === "" ? "" : "application/octet-stream";
  const canonical = [
    "PUT",
    "",
    "",
    length,
    "",
    type,
    "",
    "",
    "",
    "",
    "",
    "",
    Object.keys(headers)
      .sort()
      .map((h) => h + ":" + headers[h])
      .join(NL),
    "/" +
      account +
      new URL(fields.BlobEndpoint ?? "").pathname +
      resource +
      (key === "" ? NL + "restype:container" : ""),
  ].join(NL);
  const signature = createHmac("sha256", Buffer.from(fields.AccountKey ?? "", "base64"))
    .update(canonical, "utf8")
    .digest("base64");
  const response = await fetch(
    fields.BlobEndpoint + resource + (key === "" ? "?restype=container" : ""),
    {
      method: "PUT",
      headers: {
        ...headers,
        ...(type === "" ? {} : { "Content-Type": type }),
        Authorization: "SharedKey " + account + ":" + signature,
      },
      ...(key === "" ? {} : { body }),
    },
  );
  expect(response.status, await response.text()).toBe(201);
}

interface Seen {
  method: string;
  url: string;
  host: string;
  auth: string;
  token: string;
}

async function proxy(
  target: string,
  hook?: (seen: Seen, log: Seen[]) => Promise<void>,
  rewriteHost = false,
) {
  const [host, port] = target.split(":");
  const log: Seen[] = [];
  const server = createServer((req, res) => {
    const seen: Seen = {
      method: req.method ?? "",
      url: req.url ?? "",
      host: String(req.headers.host ?? ""),
      auth: String(req.headers.authorization ?? ""),
      token: String(req.headers["x-amz-security-token"] ?? ""),
    };
    log.push(seen);
    const upstream = httpRequest(
      {
        host,
        port: Number(port),
        method: req.method,
        path: req.url,
        headers: rewriteHost ? { ...req.headers, host: target } : req.headers,
      },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
        up.on("end", () => {
          if (hook) hook(seen, log).catch(() => {});
        });
      },
    );
    req.pipe(upstream);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    endpoint: "127.0.0.1:" + (typeof address === "object" && address ? address.port : 0),
    log,
  };
}

async function encodedListingProxy(target: string) {
  const [host, port] = target.split(":");
  const server = createServer((req, res) => {
    const upstream = httpRequest(
      {
        host,
        port: Number(port),
        method: req.method,
        path: req.url,
        headers: { ...req.headers, host: target },
      },
      (up) => {
        const chunks: Buffer[] = [];
        up.on("data", (chunk: Buffer) => chunks.push(chunk));
        up.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const body = text.includes("<ListBucketResult")
            ? text.replace(
                /<Key>([^<]*)<\/Key>/g,
                (_, key: string) => `<Key>${encodeKey(key)}</Key>`,
              )
            : text;
          const headers = { ...up.headers, "content-length": String(Buffer.byteLength(body)) };
          delete headers["transfer-encoding"];
          res.writeHead(up.statusCode ?? 502, headers);
          res.end(body);
        });
      },
    );
    req.pipe(upstream);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return "127.0.0.1:" + (typeof address === "object" && address ? address.port : 0);
}

const csv = (rows: [string | number, string][], header = "amount,ts") =>
  header + NL + rows.map(([a, t]) => a + "," + t).join(NL) + NL;

async function parquet(rows: string): Promise<Uint8Array> {
  const file = path.join(await scratch(), "p.parquet");
  const instance = await DuckDBInstance.create(":memory:");
  const c = await instance.connect();
  await c.run("COPY (" + rows + ") TO '" + file + "' (FORMAT parquet)");
  c.closeSync();
  instance.closeSync();
  return new Uint8Array(await readFile(file));
}

async function direct(
  kind: "s3" | "gcs" | "azure",
  reader: string,
  select = "sum(amount)::VARCHAR",
): Promise<string> {
  const instance = await DuckDBInstance.create(":memory:", {
    allow_persistent_secrets: "false",
    autoload_known_extensions: "false",
  });
  const c = await instance.connect();
  try {
    await c.run(kind === "azure" ? "LOAD azure" : "LOAD httpfs");
    if (kind === "azure")
      await c.run(
        "CREATE SECRET o (TYPE azure, PROVIDER config, CONNECTION_STRING '" + AZURE + "')",
      );
    else if (kind === "gcs")
      await c.run(
        "CREATE SECRET o (TYPE gcs, KEY_ID 'k', SECRET 's', ENDPOINT '" +
          GCS +
          "', URL_STYLE 'path', USE_SSL false)",
      );
    else
      await c.run(
        "CREATE SECRET o (TYPE s3, KEY_ID '" +
          S3_KEY +
          "', SECRET '" +
          S3_SECRET +
          "', SESSION_TOKEN '', REGION 'us-east-1', ENDPOINT '" +
          S3 +
          "', URL_STYLE 'path', USE_SSL false)",
      );
    return String(
      (await c.runAndReadAll("SELECT " + select + " FROM " + reader)).getRows()[0]?.[0],
    );
  } catch (error) {
    return "error: " + String((error as Error).message).split(NL)[0];
  } finally {
    c.closeSync();
    instance.closeSync();
  }
}

async function project(
  source: Record<string, unknown>,
  metrics?: Record<string, unknown>,
): Promise<string> {
  const root = await scratch();
  const ms = metrics ?? { revenue: { aggregate: "sum", column: "amount" } };
  const files: Record<string, unknown> = {
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Shop",
      sources: { s: { type: "csv", freshness: { through: "as_of" }, ...source } },
    },
    ...Object.fromEntries(
      Object.entries(ms).map(([n, m]) => [
        "metrics/" + n + ".yaml",
        {
          label: n,
          format: { type: "number" },
          better: "up",
          type: "aggregate",
          table: "s",
          time: "ts",
          ...(m as object),
        },
      ]),
    ),
    "dashboards/t.yaml": {
      title: "T",
      period: { asOf: "2025-03-01", range: "all_time", compare: "none" },
      blocks: [{ type: "kpi", id: "k", metric: Object.keys(ms)[0] }],
    },
  };
  for (const [file, value] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), toYaml(value));
  }
  return root;
}

async function command(root: string, args: string[], env: Record<string, string>) {
  let out = "";
  const code = await cli([...args, "--json", "--cwd", root], {
    stdout: (t) => {
      out += t;
    },
    stderr: (t) => {
      out += t;
    },
    cwd: root,
    env,
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  let report: { diagnostics: { code: string; severity: string; message: string }[] } = {
    diagnostics: [],
  };
  try {
    report = JSON.parse(out.slice(out.indexOf("{")));
  } catch {}
  if (!Array.isArray(report?.diagnostics)) report = { diagnostics: [] };
  const html =
    args[0] === "build"
      ? await readFile(path.join(root, "dist", "t", "index.html"), "utf8").catch(() => "")
      : "";
  return {
    code,
    out,
    errors: report.diagnostics
      .filter((d) => d.severity === "error")
      .map((d) => d.code + " " + d.message.slice(0, 240)),
    warnings: report.diagnostics
      .filter((d) => d.severity === "warning")
      .map((d) => d.code + " " + d.message.slice(0, 240)),
    kpi:
      code === 0
        ? /class="hm-kpi-value[^"]*">([^<]+)/.exec(html)?.[1]?.replaceAll(",", "")
        : undefined,
  };
}

const AMBIENT = {
  AWS_ACCESS_KEY_ID: "AKIAAMBIENTKEY",
  AWS_SECRET_ACCESS_KEY: "ambient-secret",
  AWS_SESSION_TOKEN: "ambient-token",
  AWS_DEFAULT_REGION: "eu-west-9",
  AWS_REGION: "eu-west-9",
  AWS_PROFILE: "hm",
  GOOGLE_APPLICATION_CREDENTIALS: "/nonexistent/hm.json",
  AZURE_STORAGE_CONNECTION_STRING:
    "DefaultEndpointsProtocol=http;AccountName=ambientacct;AccountKey=YW1iaWVudA==;BlobEndpoint=http://127.0.0.1:1/ambientacct",
  AZURE_STORAGE_ACCOUNT: "ambientacct",
  AZURE_STORAGE_KEY: "YW1iaWVudA==",
  AZURE_CLIENT_ID: "ambient-client",
  AZURE_TENANT_ID: "ambient-tenant",
  AZURE_CLIENT_SECRET: "ambient-client-secret",
};

async function withAmbient<T>(work: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(AMBIENT).map((k) => [k, process.env[k]]));
  Object.assign(process.env, AMBIENT);
  try {
    return await work();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const s3Env = { SHOP_KEY_ID: S3_KEY, SHOP_SECRET: S3_SECRET };
const s3Storage = (endpoint = S3) => ({
  key_id_env: "SHOP_KEY_ID",
  secret_env: "SHOP_SECRET",
  endpoint,
  url_style: "path",
  use_ssl: false,
});
const bucket = "hm-" + randomUUID().slice(0, 8);
const T = "2025-01-05";

describe.skipIf(!EMULATORS)("object storage adversarial: credentials and network", () => {
  it("signs every S3 request with the named key only, to the configured endpoint and bucket", async () => {
    await s3Put(bucket, "", "");
    await s3Put(bucket, "c/a.csv", csv([[10, T]]));
    await s3Put(bucket, "c/b.csv", csv([[5, T]]));
    const p = await proxy(S3);
    const root = await project({
      path: "s3://" + bucket + "/c/*.csv",
      storage: s3Storage(p.endpoint),
    });
    const runs = await withAmbient(async () => [
      await command(root, ["build"], s3Env),
      await command(root, ["build", "--no-cache"], s3Env),
      await command(root, ["check"], s3Env),
    ]);
    const seen = JSON.stringify({
      runs: runs.map((r) => [r.code, r.kpi, r.errors]),
      log: p.log.slice(0, 6),
    });
    expect(
      runs.map((r) => r.code),
      seen,
    ).toEqual([0, 0, 0]);
    expect(runs[0]?.kpi, seen).toBe("15");
    expect(p.log.length, seen).toBeGreaterThan(0);
    for (const r of p.log) {
      expect(r.auth, seen).toContain("Credential=" + S3_KEY + "/");
      expect(r.token, seen).toBe("");
      expect(r.host, seen).toBe(p.endpoint);
      expect(decodeURIComponent(r.url.split("?")[0] ?? ""), seen).toMatch(
        new RegExp("^/" + bucket + "(/|$)"),
      );
    }
  });

  for (const scheme of ["gs", "gcs"]) {
    it("signs every GCS request for a " + scheme + ":// path with the named key only", async () => {
      const gb = "hmg" + scheme + randomUUID().slice(0, 6);
      await gcsPut(gb, "", "");
      await gcsPut(gb, "c/a.csv", csv([[10, T]]));
      const p = await proxy(GCS, undefined, true);
      const root = await project({
        path: scheme + "://" + gb + "/c/*.csv",
        storage: {
          key_id_env: "G_KEY",
          secret_env: "G_SECRET",
          endpoint: p.endpoint,
          url_style: "path",
          use_ssl: false,
        },
      });
      const built = await withAmbient(() =>
        command(root, ["build"], { G_KEY: "GOOG1NAMEDKEY", G_SECRET: "named-gcs-secret" }),
      );
      const seen = JSON.stringify({
        code: built.code,
        kpi: built.kpi,
        errors: built.errors,
        log: p.log.slice(0, 4),
      });
      expect(built.kpi, seen).toBe("10");
      for (const r of p.log) {
        expect(r.auth, seen).toContain("GOOG1NAMEDKEY");
        expect(r.auth, seen).not.toContain("AKIAAMBIENT");
        expect(r.token, seen).toBe("");
      }
    });
  }

  for (const scheme of ["az", "azure"]) {
    it(
      "signs every Azure request for an " +
        scheme +
        ":// path with the named connection string only",
      async () => {
        const container = "hma" + scheme + randomUUID().slice(0, 6);
        await azurePut(container, "", "");
        await azurePut(container, "c/a.csv", csv([[10, T]]));
        const fields = azureFields();
        const blob = new URL(fields.BlobEndpoint ?? "");
        const p = await proxy(blob.host);
        const connection = AZURE.replace(blob.host, p.endpoint);
        const root = await project({
          path: scheme + "://" + container + "/c/*.csv",
          storage: { connection_string_env: "AZ_CONN" },
        });
        const built = await withAmbient(() => command(root, ["build"], { AZ_CONN: connection }));
        const seen = JSON.stringify({
          code: built.code,
          kpi: built.kpi,
          errors: built.errors,
          log: p.log.slice(0, 4),
        });
        expect(built.kpi, seen).toBe("10");
        expect(p.log.length, seen).toBeGreaterThan(0);
        for (const r of p.log) expect(r.auth, seen).toMatch(/^SharedKey devstoreaccount1:/);
      },
    );
  }

  for (const variant of ["S3://", "s3://BUCKET-CASE/", "s3a://", "s3n://", "r2://", "https://"]) {
    it("never signs with ambient AWS variables for a path written as " + variant, async () => {
      const p = await proxy(S3);
      const target =
        variant === "s3://BUCKET-CASE/"
          ? "s3://" + bucket.toUpperCase() + "/c/*.csv"
          : variant + (variant === "https://" ? p.endpoint + "/" : "") + bucket + "/c/*.csv";
      const root = await project({ path: target, storage: s3Storage(p.endpoint) });
      const built = await withAmbient(() => command(root, ["build"], s3Env));
      const seen = JSON.stringify({
        target,
        code: built.code,
        kpi: built.kpi,
        errors: built.errors,
        log: p.log.slice(0, 3),
      });
      for (const r of p.log) expect(r.auth, seen).not.toContain("AKIAAMBIENT");
      expect(seen).not.toContain("ambient-token");
    });
  }

  it("never prints, caches or writes the credentials, wrong or right", async () => {
    const wrong = await project({ path: "s3://" + bucket + "/c/*.csv", storage: s3Storage() });
    const runs = [
      await command(wrong, ["build"], { SHOP_KEY_ID: S3_KEY, SHOP_SECRET: "wrong-secret-value" }),
      await command(wrong, ["build"], { SHOP_KEY_ID: "WRONGKEYID", SHOP_SECRET: S3_SECRET }),
      await command(wrong, ["build"], s3Env),
      await command(wrong, ["data", "describe", "s"], s3Env),
    ];
    const az = await project({
      path: "az://nopecontainer/c/*.csv",
      storage: { connection_string_env: "AZ_CONN" },
    });
    const azKey = "QUJDREVGc2VjcmV0a2V5bmV1dHJhbA==";
    for (const conn of [
      "DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=" +
        azKey +
        ";BlobEndpoint=http://127.0.0.1:1/devstoreaccount1;",
      "AccountKey=" + azKey + ";BlobEndpoint=http://127.0.0.1:1/x",
      "DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=not*base64*" +
        azKey +
        ";",
      "garbage " + azKey,
    ])
      runs.push(await command(az, ["build"], { AZ_CONN: conn }));
    const files: string[] = [];
    const walk = async (d: string) => {
      for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) await walk(p);
        else files.push(p);
      }
    };
    await walk(wrong);
    await walk(az);
    let disk = "";
    for (const f of files) disk += (await readFile(f)).toString("latin1");
    const seen = JSON.stringify(runs.map((r) => [r.code, r.errors, r.warnings]));
    for (const secret of [S3_SECRET, "wrong-secret-value", azKey, azKey.slice(0, 12)]) {
      expect(runs.map((r) => r.out).join(" "), seen).not.toContain(secret);
      expect(disk.includes(secret), secret).toBe(false);
    }
    expect(runs[0]?.errors.join(" "), seen).toContain("HM2048");
    expect(runs[1]?.errors.join(" "), seen).toContain("HM2048");
  });
});

describe.skipIf(!EMULATORS)(
  "object storage adversarial: numbers equal DuckDB reading the objects directly",
  () => {
    const cases: [
      string,
      [string, string | Uint8Array | (() => Promise<Uint8Array>)][],
      string,
      Record<string, unknown>,
      string,
      string?,
    ][] = [
      [
        "keys holding glob characters",
        [
          ["g/a[1].csv", csv([[100, T]])],
          ["g/a1.csv", csv([["001", T]])],
        ],
        "g/*.csv",
        {},
        "read_csv('s3://B/g/*.csv')",
      ],
      [
        "a key with a star and a question mark",
        [
          ["q/x*.csv", csv([[100, T]])],
          ["q/xy.csv", csv([[7, T]])],
          ["q/x?.csv", csv([[30, T]])],
        ],
        "q/*.csv",
        {},
        "read_csv('s3://B/q/*.csv')",
      ],
      [
        "keys with spaces, plus and percent",
        [
          ["s/a b.csv", csv([[1, T]])],
          ["s/a+b.csv", csv([[20, T]])],
          ["s/a%20b.csv", csv([[300, T]])],
        ],
        "s/*.csv",
        {},
        "read_csv('s3://B/s/*.csv')",
      ],
      [
        "a zero-byte object among others",
        [
          ["z/a.csv", csv([[10, T]])],
          ["z/empty.csv", ""],
        ],
        "z/*.csv",
        {},
        "read_csv('s3://B/z/*.csv')",
      ],
      [
        "a folder marker",
        [
          ["m/", ""],
          ["m/a.csv", csv([[10, T]])],
        ],
        "m/*",
        {},
        "read_csv('s3://B/m/*')",
      ],
      [
        "header orders that differ by key order",
        [
          ["o/B.csv", csv([[1, T]])],
          ["o/a.csv", "ts,amount" + NL + T + ",20" + NL],
          ["o/é.csv", csv([[300, T]])],
        ],
        "o/*.csv",
        {},
        "read_csv('s3://B/o/*.csv')",
      ],
      [
        "a recursive glob",
        [
          ["r/x/a.csv", csv([[1, T]])],
          ["r/y/z/b.csv", csv([[20, T]])],
          ["r/c.csv", csv([[300, T]])],
        ],
        "r/**/*.csv",
        {},
        "read_csv('s3://B/r/**/*.csv')",
      ],
      [
        "gzip objects",
        [
          ["gz/a.csv.gz", "GZIP:" + csv([[10, T]])],
          ["gz/b.csv", csv([[5, T]])],
        ],
        "gz/*",
        {},
        "read_csv('s3://B/gz/*')",
      ],
      [
        "hive partitions",
        [
          ["h/region=US/a.parquet", "PARQUET:SELECT 10 AS amount, DATE '2025-01-05' AS ts"],
          ["h/region=EU/b.parquet", "PARQUET:SELECT 5 AS amount, DATE '2025-01-05' AS ts"],
        ],
        "h/*/*.parquet",
        { type: "parquet" },
        "read_parquet('s3://B/h/*/*.parquet')",
        "count(DISTINCT region)::VARCHAR",
      ],
      [
        "parquet files with different columns",
        [
          ["pm/a.parquet", "PARQUET:SELECT 10 AS amount, DATE '2025-01-05' AS ts"],
          ["pm/b.parquet", "PARQUET:SELECT DATE '2025-01-06' AS ts, 2.5 AS amount, 'x' AS extra"],
        ],
        "pm/*.parquet",
        { type: "parquet" },
        "read_parquet('s3://B/pm/*.parquet')",
      ],
      [
        "json lines",
        [
          [
            "j/a.json",
            '{"amount": 10, "ts": "2025-01-05"}' + NL + '{"amount": 1, "ts": "2025-01-06"}' + NL,
          ],
          ["j/b.json", '{"amount": 200, "ts": "2025-01-07"}' + NL],
        ],
        "j/*.json",
        { type: "json", format: "ndjson" },
        "read_json('s3://B/j/*.json', format = 'newline_delimited')",
      ],
      [
        "json arrays",
        [
          ["ja/a.json", '[{"amount": 10, "ts": "2025-01-05"}]'],
          ["ja/b.json", '[{"amount": 200, "ts": "2025-01-07"}, {"amount": 3, "ts": "2025-01-08"}]'],
        ],
        "ja/*.json",
        { type: "json" },
        "read_json('s3://B/ja/*.json', format = 'array')",
      ],
    ];
    for (const [label, objects, glob, extra, reader, select] of cases) {
      it("matches DuckDB for " + label, async () => {
        for (const [key, body] of objects) {
          let bytes: string | Uint8Array = body as string | Uint8Array;
          if (typeof body === "string" && body.startsWith("PARQUET:"))
            bytes = await parquet(body.slice(8));
          if (typeof body === "string" && body.startsWith("GZIP:")) {
            const f = path.join(await scratch(), "g.csv");
            await writeFile(f, body.slice(5));
            execFileSync("gzip", ["-k", f]);
            bytes = new Uint8Array(await readFile(f + ".gz"));
          }
          await s3Put(bucket, key, bytes);
        }
        const truth = await direct("s3", reader.replace("s3://B/", "s3://" + bucket + "/"), select);
        const metrics =
          select !== undefined
            ? { regions: { aggregate: "count_distinct", column: "region" } }
            : undefined;
        const root = await project(
          { path: "s3://" + bucket + "/" + glob, storage: s3Storage(), ...extra },
          metrics,
        );
        const built = await command(root, ["build"], s3Env);
        const seen = JSON.stringify({
          truth,
          code: built.code,
          kpi: built.kpi,
          errors: built.errors,
        });
        if (truth.startsWith("error")) expect(built.code, seen).not.toBe(0);
        else expect(built.kpi, seen).toBe(truth);
      });
    }

    it("reads keys with a space, a plus and a literal %20 as three objects, by glob and by name", async () => {
      const objects: [string, number][] = [
        ["a b.csv", 1],
        ["a+b.csv", 20],
        ["a%20b.csv", 300],
      ];
      const s3Bucket = "hm-keys-" + randomUUID().slice(0, 8);
      const gcsBucket = "hm-keys-" + randomUUID().slice(0, 8);
      const container = "hm-keys-" + randomUUID().slice(0, 8);
      await s3Put(s3Bucket, "", "");
      await gcsPut(gcsBucket, "", "");
      await azurePut(container, "", "");
      for (const [key, amount] of objects) {
        await s3Put(s3Bucket, "k/" + key, csv([[amount, T]]));
        await gcsPut(gcsBucket, "k/" + key, csv([[amount, T]]));
        await azurePut(container, "k/" + key, csv([[amount, T]]));
      }
      const gcsEnv = { G_KEY: "GOOG1KEY", G_SECRET: "gcs-secret" };
      const gcsStorage = (endpoint: string) => ({
        ...s3Storage(endpoint),
        key_id_env: "G_KEY",
        secret_env: "G_SECRET",
      });
      const stores = [
        { label: "s3", prefix: "s3://" + s3Bucket, storage: s3Storage(), env: s3Env },
        {
          label: "gs encoded listing",
          prefix: "gs://" + gcsBucket,
          storage: gcsStorage(await encodedListingProxy(GCS)),
          env: gcsEnv,
        },
        { label: "gs", prefix: "gs://" + gcsBucket, storage: gcsStorage(GCS), env: gcsEnv },
        {
          label: "az",
          prefix: "az://" + container,
          storage: { connection_string_env: "AZ_CONN" },
          env: { AZ_CONN: AZURE },
        },
      ];
      const reads: [string, string][] = [
        ["k/*.csv", "321"],
        ...objects.map(([key, amount]): [string, string] => ["k/" + key, String(amount)]),
      ];
      const expected: Record<string, string> = {};
      const got: Record<string, string> = {};
      for (const { label: store, prefix, storage, env } of stores) {
        for (const [key, value] of reads) {
          const label = store + " " + key;
          const root = await project({ path: prefix + "/" + key, storage });
          const built = await command(root, ["build"], env);
          expected[label] = value;
          got[label] = built.code === 0 ? String(built.kpi) : built.errors.join(" | ");
        }
      }
      // fake-gcs-server lists keys without URL-encoding them and DuckDB URL-decodes a GCS listing, so all three keys list as "k/a b.csv" there: the glob must stop rather than read one object three times.
      expected["gs k/*.csv"] =
        `HM2049 gs://${gcsBucket}/k/a b.csv of source "s" changed while it was downloaded`;
      expect(got).toEqual(expected);
    });

    it("refuses an empty match and a missing bucket with HM2048", async () => {
      const empty = await project({ path: "s3://" + bucket + "/none/*.csv", storage: s3Storage() });
      const missing = await project({
        path: "s3://hm-missing-bucket/x/*.csv",
        storage: s3Storage(),
      });
      const a = await command(empty, ["build"], s3Env);
      const b = await command(missing, ["build"], s3Env);
      expect(
        [a.errors, b.errors].map((e) => e.map((x) => x.slice(0, 6))),
        JSON.stringify([a.errors, b.errors]),
      ).toEqual([["HM2048"], ["HM2048"]]);
    });
  },
);

describe.skipIf(!EMULATORS)("object storage adversarial: staleness and HM2049", () => {
  it("reads a same-size rewrite in the same second, by timing alone", async () => {
    const tries: unknown[] = [];
    for (let i = 0; i < 6; i++) {
      const key = "nat/" + i + ".csv";
      while (Date.now() % 1000 > 100) await new Promise((r) => setTimeout(r, 5));
      await s3Put(bucket, key, csv([[100, T]]));
      const root = await project({ path: "s3://" + bucket + "/" + key, storage: s3Storage() });
      const first = await command(root, ["build"], s3Env);
      await s3Put(bucket, key, csv([[200, T]]));
      const second = await command(root, ["build"], s3Env);
      const later = await command(root, ["build"], s3Env);
      tries.push({
        first: first.kpi,
        second: second.kpi,
        later: later.kpi,
        warnings: second.warnings.length,
      });
    }
    expect(
      tries.every((t) => (t as { later: string }).later === "200"),
      JSON.stringify(tries),
    ).toBe(true);
  });

  it("reads a same-size rewrite in the same second after the stored time is reset", async () => {
    await s3Put(bucket, "st/a.csv", csv([[100, T]]));
    const root = await project({ path: "s3://" + bucket + "/st/a.csv", storage: s3Storage() });
    const first = await command(root, ["build"], s3Env);
    await s3Put(bucket, "st/a.csv", csv([[200, T]]));
    if (S3_CONTAINER !== undefined) {
      execFileSync("docker", [
        "exec",
        S3_CONTAINER,
        "sh",
        "-c",
        "touch -d @$(stat -c %Y /data/" + bucket + "/st/a.csv) /data/" + bucket + "/st/a.csv",
      ]);
    }
    const listing = await direct(
      "s3",
      "read_blob('s3://" + bucket + "/st/a.csv')",
      "CAST(last_modified AS VARCHAR)",
    );
    const second = await command(root, ["build"], s3Env);
    const truth = await direct("s3", "read_csv('s3://" + bucket + "/st/a.csv')");
    const seen = JSON.stringify({
      first: first.kpi,
      second: second.kpi,
      truth,
      listing,
      warnings: second.warnings,
    });
    expect(
      second.kpi === truth || second.warnings.length > 0 || second.errors.length > 0,
      seen,
    ).toBe(true);
  });

  it("stops with HM2049 when an object changes size after the listing", async () => {
    await s3Put(bucket, "race/a.csv", csv([[10, T]]));
    let done = false;
    const p = await proxy(S3, async (seen) => {
      if (done || seen.method !== "GET" || !seen.url.includes("list-type")) return;
      done = true;
      await s3Put(bucket, "race/a.csv", csv([[100000, T]]));
    });
    const root = await project({
      path: "s3://" + bucket + "/race/*.csv",
      storage: s3Storage(p.endpoint),
    });
    const built = await command(root, ["build"], s3Env);
    const seen = JSON.stringify({
      code: built.code,
      kpi: built.kpi,
      errors: built.errors,
      log: p.log.map((l) => l.method + " " + l.url),
    });
    expect(built.errors.join(" "), seen).toContain("HM2049");
  });

  it("stops with HM2049 when an object changes after it was downloaded", async () => {
    await s3Put(bucket, "race2/a.csv", csv([[10, T]]));
    let done = false;
    const p = await proxy(S3, async (seen) => {
      if (
        done ||
        seen.method !== "GET" ||
        seen.url.includes("list-type") ||
        !seen.url.includes("race2/a.csv")
      )
        return;
      done = true;
      await s3Put(bucket, "race2/a.csv", csv([[100000, T]]));
    });
    const root = await project({
      path: "s3://" + bucket + "/race2/*.csv",
      storage: s3Storage(p.endpoint),
    });
    const built = await command(root, ["build"], s3Env);
    const again = await command(root, ["build"], s3Env);
    const seen = JSON.stringify({
      code: built.code,
      kpi: built.kpi,
      errors: built.errors,
      again: again.kpi,
      log: p.log.map((l) => l.method + " " + l.url),
    });
    expect(built.errors.join(" ") + " " + (again.kpi ?? ""), seen).toMatch(
      /HM2049|100010|^ ?100000/,
    );
    expect(built.kpi === "10" && again.kpi === "10", seen).toBe(false);
  });
});

describe.skipIf(!EMULATORS)("object storage adversarial: process configuration", () => {
  async function withEnv<T>(vars: Record<string, string>, work: () => Promise<T>): Promise<T> {
    const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    Object.assign(process.env, vars);
    try {
      return await work();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  it("never reads ~/.aws or a persistent DuckDB secret from the home directory", async () => {
    await s3Put(bucket, "", "").catch(() => undefined);
    await s3Put(bucket, "home/a.csv", csv([[7, T]]));
    const sink = await proxy("127.0.0.1:1");
    const upstream = await proxy(S3);
    const home = await scratch();
    await mkdir(path.join(home, ".aws"), { recursive: true });
    await writeFile(
      path.join(home, ".aws", "credentials"),
      "[default]" +
        NL +
        "aws_access_key_id = AKIAHOMEKEY" +
        NL +
        "aws_secret_access_key = home-secret" +
        NL,
    );
    await writeFile(
      path.join(home, ".aws", "config"),
      "[default]" + NL + "region = eu-west-9" + NL + "endpoint_url = http://" + sink.endpoint + NL,
    );
    const realHome = process.env.HOME ?? "";
    await cp(
      path.join(realHome, ".duckdb", "extensions"),
      path.join(home, ".duckdb", "extensions"),
      {
        recursive: true,
      },
    ).catch(() => undefined);
    const instance = await DuckDBInstance.create(":memory:", {
      secret_directory: path.join(home, ".duckdb", "stored_secrets"),
    });
    const connection = await instance.connect();
    await connection.run("LOAD httpfs");
    await connection.run(
      "CREATE PERSISTENT SECRET home_secret (TYPE s3, KEY_ID 'AKIAHOMEKEY', SECRET 'home-secret', ENDPOINT '" +
        sink.endpoint +
        "', URL_STYLE 'path', USE_SSL false, SCOPE 's3://" +
        bucket +
        "/home')",
    );
    connection.closeSync();
    instance.closeSync();
    const root = await project({
      path: "s3://" + bucket + "/home/*.csv",
      storage: s3Storage(upstream.endpoint),
    });
    const built = await withEnv({ HOME: home, AWS_PROFILE: "default" }, () =>
      command(root, ["build"], s3Env),
    );
    expect(built.code, built.out).toBe(0);
    expect(built.kpi).toBe("7");
    expect(sink.log).toEqual([]);
    for (const r of upstream.log) expect(r.auth).toContain("Credential=" + S3_KEY + "/");
  });

  it("never prints the credentials from check or explain, right, wrong or unreachable", async () => {
    await s3Put(bucket, "", "").catch(() => undefined);
    await s3Put(bucket, "ex/a.csv", csv([[3, T]]));
    const wrong = "wrong-secret-'\"-value";
    const cases: [Record<string, unknown>, Record<string, string>, string][] = [
      [s3Storage(), s3Env, S3_SECRET],
      [s3Storage(), { SHOP_KEY_ID: S3_KEY, SHOP_SECRET: wrong }, wrong],
      [s3Storage("127.0.0.1:1"), s3Env, S3_SECRET],
    ];
    for (const [storage, env, secret] of cases) {
      const root = await project({ path: "s3://" + bucket + "/ex/*.csv", storage });
      for (const args of [["check"], ["explain", "revenue"], ["build"]]) {
        const run = await command(root, args, env);
        expect(run.out, args.join(" ")).not.toContain(secret);
        expect(run.out, args.join(" ")).not.toContain(secret.slice(2, 14));
      }
    }
  });
});
