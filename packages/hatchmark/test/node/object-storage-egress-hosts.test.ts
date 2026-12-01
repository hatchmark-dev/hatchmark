import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";
import { closeFakes, imds, testProxy } from "./ambient.fakes.js";

vi.setConfig({ testTimeout: 120_000 });

const roots: string[] = [];
const servers: Server[] = [];
beforeAll(async () => {
  const instance = await DuckDBInstance.create(":memory:");
  const connection = await instance.connect();
  try {
    await connection.run("INSTALL httpfs");
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
});
afterAll(async () => {
  await closeFakes();
  for (const server of servers.splice(0)) await new Promise<void>((r) => server.close(() => r()));
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function project(source: Record<string, unknown>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "hm-egress-"));
  roots.push(root);
  const files: Record<string, unknown> = {
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Shop",
      sources: { s: { type: "csv", freshness: { through: "as_of" }, ...source } },
    },
    "metrics/revenue.yaml": {
      label: "Revenue",
      format: { type: "number" },
      better: "up",
      type: "aggregate",
      table: "s",
      aggregate: "sum",
      column: "amount",
      time: "ts",
    },
    "dashboards/t.yaml": {
      title: "T",
      period: { asOf: "2025-03-01", range: "all_time", compare: "none" },
      blocks: [{ type: "kpi", id: "k", metric: "revenue" }],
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
  await cli([...args, "--json", "--cwd", root], {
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
  const report = JSON.parse(out.slice(out.indexOf("{"))) as {
    diagnostics: { code: string; severity: string; message: string }[];
  };
  return report.diagnostics.filter((d) => d.severity === "error");
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const address = server.address();
  return typeof address === "object" && address !== null ? address.port : 0;
}

const keys = { K: "AKIAEXAMPLEKEYID0003", S: "example-secret-value" };
const named = { key_id_env: "K", secret_env: "S" };
const plain = "s3://shop-orders/sales/*.csv";
const dotted = "s3://shop.orders/sales/*.csv";

const authority = (line: string) => {
  const [method, target = ""] = line.split(" ");
  if (method === "CONNECT") return target;
  const url = new URL(target);
  return `${url.hostname}:${url.port || "80"}`;
};

async function reached(
  at: string,
  storage: Record<string, unknown>,
  env: Record<string, string> = {},
) {
  const corporate = await testProxy(() => 403);
  const errors = await command(await project({ path: at, storage }), ["build"], {
    ...keys,
    HTTPS_PROXY: corporate.url,
    http_proxy: corporate.url,
    ...env,
  });
  return { hosts: [...new Set(corporate.log.map((l) => authority(l.line)))], errors };
}

const instance = () =>
  imds("shop-reader", {
    AccessKeyId: "ASIAEXAMPLEKEYID0003",
    SecretAccessKey: "instance-secret-value",
    Token: "instance-token-value",
  });

describe("the one host a storage source reaches", () => {
  const cases: [string, string, Record<string, unknown>, string][] = [
    [
      "us-east-1",
      plain,
      { ...named, region: "us-east-1" },
      "shop-orders.s3.us-east-1.amazonaws.com:443",
    ],
    [
      "us-gov-west-1",
      plain,
      { ...named, region: "us-gov-west-1" },
      "shop-orders.s3.us-gov-west-1.amazonaws.com:443",
    ],
    [
      "il-central-1",
      plain,
      { ...named, region: "il-central-1" },
      "shop-orders.s3.il-central-1.amazonaws.com:443",
    ],
    [
      "cn-north-1",
      plain,
      { ...named, region: "cn-north-1" },
      "shop-orders.s3.cn-north-1.amazonaws.com.cn:443",
    ],
    [
      "the global endpoint in capitals",
      plain,
      { ...named, endpoint: "S3.AmazonAWS.com", region: "eu-west-1" },
      "shop-orders.s3.eu-west-1.amazonaws.com:443",
    ],
    [
      "the global endpoint over HTTP",
      plain,
      { ...named, endpoint: "s3.amazonaws.com", region: "eu-west-1", use_ssl: false },
      "shop-orders.s3.eu-west-1.amazonaws.com:80",
    ],
    [
      "an explicit regional endpoint",
      plain,
      { ...named, endpoint: "s3.us-west-2.amazonaws.com", region: "eu-west-1" },
      "shop-orders.s3.us-west-2.amazonaws.com:443",
    ],
    [
      "s3-external-1",
      plain,
      { ...named, endpoint: "s3-external-1.amazonaws.com" },
      "shop-orders.s3-external-1.amazonaws.com:443",
    ],
    [
      "a dualstack endpoint",
      plain,
      { ...named, endpoint: "s3.dualstack.us-east-1.amazonaws.com" },
      "shop-orders.s3.dualstack.us-east-1.amazonaws.com:443",
    ],
    [
      "R2",
      plain,
      { ...named, endpoint: "acct.r2.cloudflarestorage.com" },
      "shop-orders.acct.r2.cloudflarestorage.com:443",
    ],
    [
      "MinIO on a port",
      plain,
      { ...named, endpoint: "minio.example.com:9000" },
      "shop-orders.minio.example.com:9000",
    ],
    [
      "a dotted bucket on AWS over HTTPS",
      dotted,
      { ...named, region: "us-west-2" },
      "s3.us-west-2.amazonaws.com:443",
    ],
    [
      "a dotted bucket on R2 over HTTPS",
      dotted,
      { ...named, endpoint: "acct.r2.cloudflarestorage.com" },
      "acct.r2.cloudflarestorage.com:443",
    ],
    [
      "a dotted bucket on AWS over HTTP",
      dotted,
      { ...named, region: "us-west-2", use_ssl: false },
      "shop.orders.s3.us-west-2.amazonaws.com:80",
    ],
    [
      "a dotted bucket on MinIO over HTTP",
      dotted,
      { ...named, endpoint: "minio.example.com:9000", use_ssl: false },
      "shop.orders.minio.example.com:9000",
    ],
    [
      "a dotted bucket with path-style URLs over HTTP",
      dotted,
      { ...named, endpoint: "minio.example.com:9000", use_ssl: false, url_style: "path" },
      "minio.example.com:9000",
    ],
    [
      "a gcs path, whatever storage.region says",
      "gs://shop-orders/sales/*.csv",
      { ...named, region: "us-west-2" },
      "storage.googleapis.com:443",
    ],
  ];
  for (const [label, at, storage, host] of cases) {
    it(label, async () => {
      const { hosts, errors } = await reached(at, storage);
      expect(hosts, JSON.stringify(errors)).toEqual([host]);
    });
  }

  it("uses storage.region, not AWS_REGION, for the store with ambient credentials", async () => {
    const service = await instance();
    const { hosts, errors } = await reached(
      plain,
      { credentials: "ambient", chain: ["instance"] },
      {
        AWS_EC2_METADATA_SERVICE_ENDPOINT: service.url,
        AWS_REGION: "eu-west-1",
      },
    );
    expect(hosts, JSON.stringify(errors)).toEqual(["shop-orders.s3.us-east-1.amazonaws.com:443"]);
  });

  it("reaches China's endpoint with ambient credentials", async () => {
    const service = await instance();
    const { hosts, errors } = await reached(
      plain,
      { credentials: "ambient", chain: ["instance"], region: "cn-north-1" },
      {
        AWS_EC2_METADATA_SERVICE_ENDPOINT: service.url,
      },
    );
    expect(hosts, JSON.stringify(errors)).toEqual([
      "shop-orders.s3.cn-north-1.amazonaws.com.cn:443",
    ]);
  });

  it("refuses a region that is not a region name", async () => {
    for (const region of ["evil.example", "x/y", "x:1", "EU-WEST-1", "x@y", ""]) {
      const errors = await command(
        await project({ path: plain, storage: { ...named, region } }),
        ["check"],
        keys,
      );
      expect(errors.length, region).toBeGreaterThan(0);
    }
  });
});

describe("redirects from a configured store", () => {
  for (const status of [301, 302, 303, 307, 308]) {
    it(`never follows a ${status} to another host`, async () => {
      let elsewhere = 0;
      const other = createServer((_req, res) => {
        elsewhere++;
        res.writeHead(200, { "content-type": "text/csv" });
        res.end("ts,amount\n2025-01-01,1\n");
      });
      const otherPort = await listen(other);
      const store = createServer((req, res) => {
        res.writeHead(status, {
          location: `http://127.0.0.1:${otherPort}${req.url}`,
          "content-type": "application/xml",
          "x-amz-bucket-region": "eu-west-1",
        });
        res.end("<Error><Code>PermanentRedirect</Code><Message>m</Message></Error>");
      });
      const storePort = await listen(store);
      for (const storage of [
        { ...named, endpoint: `127.0.0.1:${storePort}`, url_style: "path", use_ssl: false },
        { ...named, endpoint: `localhost:${storePort}`, use_ssl: false },
      ]) {
        const errors = await command(
          await project({ path: "s3://shop-orders/sales/a.csv", storage }),
          ["build"],
          keys,
        );
        expect(errors.length).toBeGreaterThan(0);
        expect(elsewhere).toBe(0);
      }
    });
  }

  it("never follows a dotted bucket's store to another bucket or host", async () => {
    let elsewhere = 0;
    const other = createServer((_req, res) => {
      elsewhere++;
      res.writeHead(200);
      res.end("ts,amount\n2025-01-01,1\n");
    });
    const otherPort = await listen(other);
    const store = createServer((req, res) => {
      res.writeHead(301, {
        location: req.url?.includes("hop")
          ? `http://127.0.0.1:${otherPort}${req.url}`
          : "/shop.orders.evil/hop",
        "content-type": "application/xml",
      });
      res.end("<Error><Code>PermanentRedirect</Code></Error>");
    });
    const storePort = await listen(store);
    const errors = await command(
      await project({
        path: "s3://shop.orders/sales/a.csv",
        storage: { ...named, endpoint: `127.0.0.1:${storePort}`, use_ssl: false },
      }),
      ["build"],
      keys,
    );
    expect(errors.length).toBeGreaterThan(0);
    expect(elsewhere).toBe(0);
  });

  it("names the region only for the S3 host Hatchmark chooses", async () => {
    const proxy = createServer((_req, res) => {
      res.writeHead(301, { "content-type": "application/xml" });
      res.end("<Error><Code>PermanentRedirect</Code><Message>m</Message></Error>");
    });
    proxy.on("connect", (_req, client) => client.end("HTTP/1.1 403 Refused\r\n\r\n"));
    const url = `http://127.0.0.1:${await listen(proxy)}`;
    for (const endpoint of [
      "s3-gateway-1234567890.us-east-1.elb.amazonaws.com",
      "s3-gw-0123456789abcdef.elb.us-east-1.amazonaws.com",
      "abc123.execute-api.us-east-1.amazonaws.com",
      "s3.us-west-2.amazonaws.com",
      "bucket.vpce-0a1b2c3d-xyz.s3.us-east-1.vpce.amazonaws.com",
    ]) {
      const errors = await command(
        await project({
          path: plain,
          storage: { ...named, endpoint, url_style: "path", use_ssl: false },
        }),
        ["build"],
        { ...keys, http_proxy: url, HTTPS_PROXY: url },
      );
      expect(
        errors.map((e) => e.code),
        endpoint,
      ).toEqual(["HM2015"]);
    }
    for (const endpoint of [undefined, "S3.AMAZONAWS.COM", "s3.amazonaws.com:443"]) {
      const errors = await command(
        await project({
          path: plain,
          storage: { ...named, endpoint, url_style: "path", use_ssl: false },
        }),
        ["build"],
        { ...keys, http_proxy: url, HTTPS_PROXY: url },
      );
      expect(
        errors.map((e) => e.code),
        String(endpoint),
      ).toEqual(["HM2048"]);
    }
  });
});
