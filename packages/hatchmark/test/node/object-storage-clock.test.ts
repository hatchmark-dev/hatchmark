import { execFileSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createRemoteStore } from "../../src/node/remote.js";
import type { RemoteSource } from "../../src/spec/config.js";

vi.setConfig({ testTimeout: 120_000 });

const S3 = process.env.HM_TEST_S3_ENDPOINT ?? "";
const S3_KEY = process.env.HM_TEST_S3_KEY_ID ?? "";
const S3_SECRET = process.env.HM_TEST_S3_SECRET ?? "";
const AZURE = process.env.HM_TEST_AZURE_CONNECTION ?? "";
const AHEAD_MS = 3_600_000;

const roots: string[] = [];
const servers: Server[] = [];
afterAll(async () => {
  for (const server of servers.splice(0)) server.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "hm-clock-"));
  roots.push(dir);
  return dir;
}

async function s3Put(key: string, body: string): Promise<void> {
  const file = path.join(await scratch(), "object");
  await writeFile(file, body);
  execFileSync("curl", [
    "-sfg",
    "--aws-sigv4",
    "aws:amz:us-east-1:s3",
    "--user",
    S3_KEY + ":" + S3_SECRET,
    ...(body === "" ? ["-X", "PUT"] : ["-T", file]),
    "http://" + S3 + "/" + key,
  ]);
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
      .join("\n"),
    "/" +
      account +
      new URL(fields.BlobEndpoint ?? "").pathname +
      resource +
      (key === "" ? "\nrestype:container" : ""),
  ].join("\n");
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

/**
 * A proxy to a store that reports every object as last modified at `frozen`, as a store does for
 * two writes within one second of its timestamps.
 */
async function freezing(target: string, frozen: Date): Promise<string> {
  const [host, port] = target.split(":");
  const server = createServer((req, res) => {
    const upstream = httpRequest(
      { host, port: Number(port), method: req.method, path: req.url, headers: req.headers },
      (up) => {
        const chunks: Buffer[] = [];
        up.on("data", (chunk: Buffer) => chunks.push(chunk));
        up.on("end", () => {
          const original = Buffer.concat(chunks).toString("latin1");
          const body = original
            .replace(
              /<LastModified>[^<]*<\/LastModified>/g,
              `<LastModified>${frozen.toISOString()}</LastModified>`,
            )
            .replace(
              /<Last-Modified>[^<]*<\/Last-Modified>/g,
              `<Last-Modified>${frozen.toUTCString()}</Last-Modified>`,
            );
          const headers = { ...up.headers };
          if (headers["last-modified"] !== undefined)
            headers["last-modified"] = frozen.toUTCString();
          if (body !== original)
            headers["content-length"] = String(Buffer.byteLength(body, "latin1"));
          res.writeHead(up.statusCode ?? 502, headers);
          res.end(Buffer.from(body, "latin1"));
        });
      },
    );
    req.pipe(upstream);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return "127.0.0.1:" + String(typeof address === "object" && address ? address.port : 0);
}

async function sum(root: string, file: string): Promise<number> {
  const instance = await DuckDBInstance.create(":memory:");
  const connection = await instance.connect();
  try {
    const reader = await connection.runAndReadAll(
      "SELECT sum(amount)::INTEGER FROM read_parquet('" +
        path.join(root, file).replaceAll("'", "''") +
        "')",
    );
    return Number(reader.getRows()[0]?.[0]);
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

/** Copies the source through a new store on a machine whose clock runs an hour ahead of the store's. */
async function copy(root: string, env: Record<string, string>, source: RemoteSource) {
  const store = createRemoteStore({ root, env, now: () => new Date(Date.now() + AHEAD_MS) });
  try {
    const copied = await store.copy("s", source);
    return { origin: copied.origin, sum: await sum(root, copied.file) };
  } finally {
    await store.close();
  }
}

const csv = (amount: number) => "amount,ts\n" + String(amount) + ",2025-01-05\n";
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(S3 === "")("object storage: a clock ahead of the store's", () => {
  it("downloads a rewrite listed at the same time on S3, and settles on the store's clock", async () => {
    const bucket = "hm-clock-" + randomUUID().slice(0, 8);
    await s3Put(bucket, "");
    const frozen = new Date(Math.floor(Date.now() / 1000) * 1000);
    await s3Put(bucket + "/a.csv", csv(100));
    const endpoint = await freezing(S3, frozen);
    const root = await scratch();
    const env = { SHOP_KEY_ID: S3_KEY, SHOP_SECRET: S3_SECRET };
    const source = {
      type: "csv",
      path: "s3://" + bucket + "/a.csv",
      storage: {
        key_id_env: "SHOP_KEY_ID",
        secret_env: "SHOP_SECRET",
        endpoint,
        url_style: "path",
        use_ssl: false,
      },
      max_age: { hours: 1 },
    } as unknown as RemoteSource;
    expect(await copy(root, env, source)).toEqual({ origin: "database", sum: 100 });
    await s3Put(bucket + "/a.csv", csv(200));
    expect(await copy(root, env, source)).toEqual({ origin: "database", sum: 200 });
    await wait(6_500);
    expect(await copy(root, env, source)).toEqual({ origin: "database", sum: 200 });
    expect(await copy(root, env, source)).toEqual({ origin: "cached", sum: 200 });
  });
});

describe.skipIf(AZURE === "")("object storage: a clock ahead of the store's", () => {
  it("downloads a rewrite listed at the same time on Azure, and settles once this machine has seen the listing long enough", async () => {
    const container = "hm-clock-" + randomUUID().slice(0, 8);
    await azurePut(container, "", "");
    const frozen = new Date(Math.floor(Date.now() / 1000) * 1000);
    await azurePut(container, "a.csv", csv(100));
    const blob = new URL(azureFields().BlobEndpoint ?? "");
    const endpoint = await freezing(blob.host, frozen);
    const connection = AZURE.replace(
      /BlobEndpoint=[^;]+/,
      "BlobEndpoint=http://" + endpoint + blob.pathname,
    );
    const root = await scratch();
    const env = { SHOP_AZURE: connection };
    const source = {
      type: "csv",
      path: "az://" + container + "/a.csv",
      storage: { connection_string_env: "SHOP_AZURE" },
      max_age: { hours: 1 },
    } as unknown as RemoteSource;
    expect(await copy(root, env, source)).toEqual({ origin: "database", sum: 100 });
    await azurePut(container, "a.csv", csv(200));
    expect(await copy(root, env, source)).toEqual({ origin: "database", sum: 200 });
    await wait(6_500);
    expect(await copy(root, env, source)).toEqual({ origin: "database", sum: 200 });
    expect(await copy(root, env, source)).toEqual({ origin: "cached", sum: 200 });
  });
});
