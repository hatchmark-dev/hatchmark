import { execFileSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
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
  const resource = key === "" ? "/" + container : "/" + container + "/" + key;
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
  under?: string,
): Promise<string> {
  const root = under ?? (await scratch());
  await mkdir(root, { recursive: true });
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

const pq = (sql: string) => "PARQUET:" + sql;
async function putAll(objects: [string, string][]) {
  for (const [key, body] of objects)
    await s3Put(bucket, key, body.startsWith("PARQUET:") ? await parquet(body.slice(8)) : body);
}
const row = (amount: number) => pq("SELECT " + amount + " AS amount, DATE '2025-01-05' AS ts");

describe.skipIf(!EMULATORS)("object storage: more hive layouts equal a direct read", () => {
  it("creates the bucket", async () => {
    await s3Put(bucket, "", "");
  });
  const many: [string, string][] = Array.from({ length: 12 }, (_, i) => [
    "mn/p=" + (i + 1) + "/a.parquet",
    pq("SELECT " + (i + 1) + " AS amount, DATE '2025-01-05' AS ts FROM range(" + (i + 1) + ")"),
  ]);
  for (const [label, objects, glob, select, metric] of [
    [
      "header-only and zero-byte CSVs beside a full one",
      [
        [
          "hz/region=US/a.csv",
          csv([
            [10, T],
            [5, T],
          ]),
        ],
        ["hz/region=EU/head.csv", "amount,ts" + NL],
        ["hz/region=AP/zero.csv", ""],
      ],
      "hz/*/*.csv",
      "sum(amount)::VARCHAR",
      { aggregate: "sum", column: "amount" },
    ],
    [
      "twelve partitions with different row counts (positional join)",
      many,
      "mn/*/*.parquet",
      "sum(p)::VARCHAR",
      { aggregate: "sum", column: "p" },
    ],
    [
      "partitioned and unpartitioned objects in one glob",
      [
        ["mx/region=US/a.parquet", row(10)],
        ["mx/b.parquet", row(5)],
      ],
      "mx/**/*.parquet",
      "count(DISTINCT region)::VARCHAR",
      { aggregate: "count_distinct", column: "region" },
    ],
    [
      "a partition folder above the glob",
      [
        ["pre/env=prod/d/a.parquet", row(10)],
        ["pre/env=prod/d/b.parquet", row(5)],
      ],
      "pre/env=prod/d/*.parquet",
      "count(DISTINCT env)::VARCHAR",
      { aggregate: "count_distinct", column: "env" },
    ],
    [
      "one partition value that is not a number",
      [
        ["jt/m=1/a.parquet", row(1)],
        ["jt/m=2/b.parquet", row(2)],
        ["jt/m=x/c.parquet", row(3)],
      ],
      "jt/*/*.parquet",
      "count(DISTINCT m)::VARCHAR",
      { aggregate: "count_distinct", column: "m" },
    ],
    [
      "zero-padded months summed",
      [
        ["zp/month=01/a.parquet", row(1)],
        ["zp/month=02/b.parquet", row(2)],
      ],
      "zp/*/*.parquet",
      "sum(month)::VARCHAR",
      { aggregate: "sum", column: "month" },
    ],
    [
      "signed and exponent values summed",
      [
        ["se/v=+1/a.parquet", row(1)],
        ["se/v=1e3/b.parquet", row(2)],
      ],
      "se/*/*.parquet",
      "sum(v)::VARCHAR",
      { aggregate: "sum", column: "v" },
    ],
    [
      "partition keys differing only by case",
      [
        ["ck/Region=US/a.parquet", row(10)],
        ["ck/region=EU/b.parquet", row(5)],
      ],
      "ck/*/*.parquet",
      "count(DISTINCT region)::VARCHAR",
      { aggregate: "count_distinct", column: "region" },
    ],
    [
      "the default partition",
      [
        ["dp/region=__HIVE_DEFAULT_PARTITION__/a.parquet", row(10)],
        ["dp/region=US/b.parquet", row(5)],
      ],
      "dp/*/*.parquet",
      "count(DISTINCT region)::VARCHAR",
      { aggregate: "count_distinct", column: "region" },
    ],
    [
      "an equals sign inside a value",
      [
        ["eq/k=a=b/a.parquet", row(10)],
        ["eq/k=c/b.parquet", row(5)],
      ],
      "eq/*/*.parquet",
      "count(DISTINCT k)::VARCHAR",
      { aggregate: "count_distinct", column: "k" },
    ],
    [
      "a file column differing from the partition only by case",
      [
        [
          "oc/region=US/a.parquet",
          pq("SELECT 10 AS amount, DATE '2025-01-05' AS ts, 'zz' AS Region"),
        ],
        [
          "oc/region=EU/b.parquet",
          pq("SELECT 5 AS amount, DATE '2025-01-05' AS ts, 'zz' AS Region"),
        ],
      ],
      "oc/*/*.parquet",
      "count(DISTINCT region)::VARCHAR",
      { aggregate: "count_distinct", column: "region" },
    ],
    [
      "timestamps in partitions",
      [
        ["tp/at=2025-01-05 10:00:00/a.parquet", row(10)],
        ["tp/at=2025-01-06 11:30:00/b.parquet", row(5)],
      ],
      "tp/*/*.parquet",
      'count(DISTINCT "at")::VARCHAR',
      { aggregate: "count_distinct", column: "at" },
    ],
  ] as const) {
    it("matches DuckDB's direct read for " + label, async () => {
      await putAll(objects as unknown as [string, string][]);
      const csvType = glob.endsWith(".csv");
      const truth = await direct(
        "s3",
        (csvType ? "read_csv" : "read_parquet") + "('s3://" + bucket + "/" + glob + "')",
        select,
      );
      const root = await project(
        {
          path: "s3://" + bucket + "/" + glob,
          storage: s3Storage(),
          ...(csvType ? {} : { type: "parquet" }),
        },
        { m: metric },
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
});
