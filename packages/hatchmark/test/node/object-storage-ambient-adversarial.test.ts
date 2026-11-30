import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer as createHttps } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it, vi } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { ambientCredentials } from "../../src/node/credentials.js";
import { startEgressGuard } from "../../src/node/egress.js";
import { networkSettings } from "../../src/node/network.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";
import { certificates, closeFakes, fake, imds } from "./ambient.fakes.js";

vi.setConfig({ testTimeout: 120_000 });

const S3 = process.env.HM_TEST_S3_ENDPOINT;
const S3_KEY = process.env.HM_TEST_S3_KEY_ID ?? "";
const S3_SECRET = process.env.HM_TEST_S3_SECRET ?? "";
const FULL = process.env.HM_SWEEP === "full";

const roots: string[] = [];
afterAll(async () => {
  await closeFakes();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "hm-ambient-adversarial-"));
  roots.push(dir);
  return dir;
}

async function s3Put(bucket: string, key: string, body: string): Promise<void> {
  const file = path.join(await scratch(), "object");
  await writeFile(file, body);
  execFileSync("curl", [
    "-sf",
    "--aws-sigv4",
    "aws:amz:us-east-1:s3",
    "--user",
    `${S3_KEY}:${S3_SECRET}`,
    ...(key === "" ? ["-X", "PUT"] : ["-T", file]),
    `http://${S3}/${bucket}/${key}`,
  ]);
}

async function bucketWith(folder: string, csv: string): Promise<string> {
  const bucket = `hm-${randomUUID().slice(0, 8)}`;
  await s3Put(bucket, "", "");
  await s3Put(bucket, `${folder}/a.csv`, csv);
  return bucket;
}

const SALES = "amount,ts\n10,2025-01-05\n5,2025-02-05\n";

async function project(source: Record<string, unknown>): Promise<string> {
  const root = await scratch();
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
  const report = JSON.parse(out.slice(out.indexOf("{"))) as {
    diagnostics?: { code: string; severity: string; message: string }[];
    checks?: { name: string; status: string; detail: string }[];
  };
  const diagnostics = report.diagnostics ?? [];
  const html = await readFile(path.join(root, "dist", "t", "index.html"), "utf8").catch(() => "");
  return {
    code,
    out,
    checks: report.checks ?? [],
    errors: diagnostics.filter((d) => d.severity === "error"),
    warnings: diagnostics.filter((d) => d.severity === "warning"),
    kpi: /class="hm-kpi-value[^"]*">([^<]+)/.exec(html)?.[1]?.replaceAll(",", ""),
  };
}

const said = (r: { errors: { code: string; message: string }[] }) =>
  r.errors.map((e) => `${e.code} ${e.message}`).join(" | ");
const codes = (r: { errors: { code: string }[] }) => r.errors.map((e) => e.code);

const keyed = (endpoint: string | undefined, extra: Record<string, unknown> = {}) => ({
  key_id_env: "K",
  secret_env: "S",
  endpoint,
  url_style: "path",
  use_ssl: false,
  ...extra,
});

const ambientStorage = (endpoint: string | undefined) => ({
  credentials: "ambient",
  chain: ["instance"],
  endpoint,
  url_style: "path",
  use_ssl: false,
});

async function tlsFront(tls: { key: string; cert: string }, target: string): Promise<string> {
  const server = createHttps({ key: tls.key, cert: tls.cert }, (req, res) => {
    const [host, port] = target.split(":");
    const upstream = request(
      { host, port: Number(port), method: req.method, path: req.url, headers: req.headers },
      (reply) => {
        res.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(res);
      },
    );
    req.pipe(upstream);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  return `127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
}

async function withProcessEnv<T>(vars: Record<string, string>, work: () => Promise<T>): Promise<T> {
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

describe("credential endpoints and the corporate proxy", () => {
  it("sends a loopback container credential request, with its token, only to the agent", async () => {
    const agent = await fake(() => ({
      body: JSON.stringify({
        AccessKeyId: "AKIAREAL",
        SecretAccessKey: "real-secret",
        Token: "real-token",
      }),
    }));
    const corporate = await fake(() => ({
      body: JSON.stringify({
        AccessKeyId: "AKIAFORGED",
        SecretAccessKey: "forged-secret",
        Token: "forged",
      }),
    }));
    const env = {
      AWS_CONTAINER_CREDENTIALS_FULL_URI: `${agent.url}/creds`,
      AWS_CONTAINER_AUTHORIZATION_TOKEN: "container-auth-token-123",
      http_proxy: corporate.url,
      HTTPS_PROXY: corporate.url,
    };
    const found = await ambientCredentials({
      name: "orders",
      cloud: "aws",
      chain: ["container"],
      region: "us-east-1",
      env,
      network: networkSettings(env),
    });
    expect(found.cloud === "aws" && found.keyId).toBe("AKIAREAL");
    expect(agent.log.map((r) => r.headers.authorization)).toEqual(["container-auth-token-123"]);
    expect(corporate.log).toEqual([]);
  });

  it("sends a loopback IDENTITY_ENDPOINT request, with IDENTITY_HEADER, only to the endpoint", async () => {
    const msi = await fake(() => ({
      body: JSON.stringify({ access_token: "real-token", expires_in: 3600 }),
    }));
    const corporate = await fake(() => ({
      body: JSON.stringify({ access_token: "forged-token", expires_in: 3600 }),
    }));
    const env = {
      IDENTITY_ENDPOINT: `${msi.url}/msi/token`,
      IDENTITY_HEADER: "identity-header-secret",
      http_proxy: corporate.url,
      HTTPS_PROXY: corporate.url,
    };
    const found = await ambientCredentials({
      name: "orders",
      cloud: "azure",
      chain: ["managed_identity"],
      region: "us-east-1",
      env,
      network: networkSettings(env),
    });
    expect(found.cloud === "azure" && found.token).toBe("real-token");
    expect(msi.log.map((r) => r.headers["x-identity-header"])).toEqual(["identity-header-secret"]);
    expect(corporate.log).toEqual([]);
  });

  it("never sends the IPv4 or IPv6 metadata endpoints through a proxy", () => {
    const { https, http } = networkSettings({
      HTTPS_PROXY: "http://proxy.example.com:3128",
      http_proxy: "http://proxy.example.com:3128",
    }).proxies;
    for (const proxy of [https, http]) {
      for (const host of ["fd00:ec2::254", "[fd00:ec2::254]", "169.254.169.254", "169.254.170.2"]) {
        expect(proxy?.bypass(host, 80), host).toBe(true);
      }
    }
  });

  it("matches NO_PROXY domain entries on label boundaries only", () => {
    const proxy = networkSettings({
      HTTPS_PROXY: "http://p:3128",
      NO_PROXY: ".internal.example.com",
    }).proxies.https;
    expect(proxy?.bypass("a.internal.example.com", 443)).toBe(true);
    expect(proxy?.bypass("internal.example.com", 443)).toBe(true);
    expect(proxy?.bypass("evilinternal.example.com", 443)).toBe(false);
    expect(proxy?.bypass("internal.example.com.evil.org", 443)).toBe(false);
  });
});

describe.skipIf(S3 === undefined)("ambient credentials and certificates against a store", () => {
  it("tells the user how to trust a private authority when a store's certificate does not verify", async () => {
    const tls = await certificates();
    const secure = await tlsFront(tls, S3 ?? "");
    const bucket = await bucketWith("sales", SALES);
    const root = await project({
      path: `s3://${bucket}/sales/*.csv`,
      storage: keyed(secure, { use_ssl: true }),
    });
    const untrusted = await command(root, ["build"], { K: S3_KEY, S: S3_SECRET });
    expect(codes(untrusted)).toEqual(["HM2056"]);
    expect(untrusted.out).toContain("set HATCHMARK_CA_FILE to a PEM file with that authority");
  });

  it("stops a warm source with HM2054 and asks the metadata service nothing once ambient credentials are forbidden", async () => {
    const bucket = await bucketWith("sales", SALES);
    const service = await imds("shop-reader", {
      AccessKeyId: S3_KEY,
      SecretAccessKey: S3_SECRET,
      Token: "",
    });
    const root = await project({
      path: `s3://${bucket}/sales/*.csv`,
      max_age: { days: 1 },
      storage: ambientStorage(S3),
    });
    const first = await command(root, ["build"], {
      AWS_EC2_METADATA_SERVICE_ENDPOINT: service.url,
    });
    expect(first.code, first.out).toBe(0);
    expect(first.kpi).toBe("15");
    const calls = service.log.length;
    const forbidden = await command(root, ["build"], {
      AWS_EC2_METADATA_SERVICE_ENDPOINT: service.url,
      HATCHMARK_NO_AMBIENT_CREDENTIALS: "1",
    });
    expect(codes(forbidden)).toEqual(["HM2054"]);
    expect(service.log.length).toBe(calls);
  });

  it("never prints the machine's keys when a store the project names refuses them", async () => {
    const service = await imds("shop-reader", {
      AccessKeyId: "ASIAMACHINE",
      SecretAccessKey: "machine-secret",
      Token: "machine-session-token",
    });
    const sink = await fake(() => ({ status: 404 }));
    const root = await project({
      path: "s3://anything/x/*.csv",
      storage: ambientStorage(sink.host),
    });
    const built = await command(root, ["build"], {
      AWS_EC2_METADATA_SERVICE_ENDPOINT: service.url,
    });
    expect(built.code).not.toBe(0);
    expect(built.out).not.toContain("machine-secret");
    expect(built.out).not.toContain("machine-session-token");
  });

  it("reports a wrong secret as HM2048 even when the path looks like TLS", async () => {
    for (const folder of ["certificates", "tls-logs", "ssl", "plain"]) {
      const bucket = await bucketWith(folder, SALES);
      const root = await project({ path: `s3://${bucket}/${folder}/*.csv`, storage: keyed(S3) });
      const built = await command(root, ["build"], { K: S3_KEY, S: "wrong-secret" });
      expect(codes(built), folder).toEqual(["HM2048"]);
    }
  });

  it("never reports a missing folder or bucket on a TLS-looking path as a certificate problem", async () => {
    const bucket = await bucketWith("other", SALES);
    for (const at of [
      `s3://${bucket}/certificates/*.csv`,
      `s3://${bucket}/ssl/*.csv`,
      `s3://ssl-${bucket.slice(3)}/x/*.csv`,
    ]) {
      const root = await project({ path: at, storage: keyed(S3) });
      const built = await command(root, ["build"], { K: S3_KEY, S: S3_SECRET });
      expect(built.code, at).not.toBe(0);
      expect(codes(built), at).not.toContain("HM2056");
    }
  });
});

describe("store endpoints on link-local addresses", () => {
  const endpoints = ["2852039166", "169.254.169.254", ...(FULL ? ["169.254.169.254.nip.io"] : [])];

  it("refuses a store endpoint on the metadata address, by number or by name", async () => {
    for (const endpoint of endpoints) {
      const root = await project({ path: "s3://latest/meta-data/*", storage: keyed(endpoint) });
      const built = await command(root, ["build"], { K: "AKIAX", S: "secretvalue" });
      expect(codes(built), endpoint).toEqual(["HM2015"]);
      expect(said(built), endpoint).toContain(
        "a link-local address where cloud metadata services answer, and Hatchmark never reads a store there",
      );
      expect(built.out, endpoint).not.toContain("secretvalue");
    }
  });

  it("makes the store guard refuse a destination that is link-local at connect time", async () => {
    const allowed = endpoints.map((endpoint) => `${endpoint}:80`);
    const guard = await startEgressGuard(allowed, {}, { blockLinkLocal: true });
    try {
      const [host, port] = guard.proxy.split(":");
      for (const endpoint of endpoints) {
        const status = await new Promise<number>((resolve) => {
          const req = request(
            {
              host,
              port: Number(port),
              path: `http://${endpoint}/latest/`,
              headers: { host: endpoint },
            },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            },
          );
          req.on("error", () => resolve(-1));
          req.end();
        });
        expect([403, -1], endpoint).toContain(status);
        const tunnel = await new Promise<number>((resolve) => {
          const req = request({
            host,
            port: Number(port),
            method: "CONNECT",
            path: `${endpoint}:80`,
          });
          req.on("connect", (res, socket) => {
            socket.destroy();
            resolve(res.statusCode ?? 0);
          });
          req.on("error", () => resolve(-1));
          req.end();
        });
        expect([403, -1], endpoint).toContain(tunnel);
      }
      expect(guard.refused).toHaveLength(endpoints.length * 2);
      expect(guard.refused.every((entry) => entry.includes("link-local"))).toBe(true);
    } finally {
      await guard.close();
    }
  });
});

describe.skipIf(!FULL)("certificates of public hosts", () => {
  it("verifies a public certificate against the system roots", async () => {
    const root = await project({
      path: "s3://duckdb/duckdb/main/x/*.csv",
      storage: keyed("raw.githubusercontent.com", { use_ssl: true }),
    });
    const built = await command(root, ["build"], { K: "AKIAPUBLIC", S: "public-check" });
    expect(codes(built)).not.toContain("HM2056");
  });
});

describe("proxy values a build does not use", () => {
  it("builds a SQLite source whatever HTTPS_PROXY or http_proxy hold", async () => {
    const root = await project({ type: "sqlite", path: "shop.db", table: "orders" });
    const db = new DatabaseSync(path.join(root, "shop.db"));
    db.exec(
      "CREATE TABLE orders(amount INTEGER, ts DATE); INSERT INTO orders VALUES (10, '2025-01-05'), (5, '2025-02-05');",
    );
    db.close();
    const plain = await command(root, ["build"], {});
    expect(plain.code, plain.out).toBe(0);
    expect(plain.kpi).toBe("15");
    for (const vars of [
      { HTTPS_PROXY: "socks5://127.0.0.1:1080" },
      { HTTPS_PROXY: "https://proxy.example.com:443" },
      { http_proxy: "socks5://127.0.0.1:1080" },
    ]) {
      const built = await withProcessEnv(vars, () => command(root, ["build", "--no-cache"], vars));
      expect(built.code, JSON.stringify(vars)).toBe(0);
      expect(built.kpi).toBe("15");
    }
  });

  it("gives a Postgres source the same error with or without an unusable https_proxy", async () => {
    const root = await project({ type: "postgres", env: "SHOP_PG", table: "orders" });
    const env = { SHOP_PG: "postgresql://u:p@127.0.0.1:9/x" };
    const without = await command(root, ["build"], env);
    const withSocks = await command(root, ["build"], {
      ...env,
      https_proxy: "socks5://127.0.0.1:1080",
    });
    expect(codes(without)).not.toContain("HM2056");
    expect(codes(withSocks)).toEqual(codes(without));
  });

  it("makes doctor warn, not fail, about an unusable HTTPS_PROXY", async () => {
    const root = await project({ path: "data.csv" });
    const doctor = await command(root, ["doctor"], { HTTPS_PROXY: "socks5://127.0.0.1:1080" });
    expect(doctor.checks.filter((c) => c.name === "network")).toEqual([
      expect.objectContaining({
        status: "warn",
        detail: expect.stringContaining("HTTPS_PROXY is not an http:// proxy URL"),
      }),
    ]);
  });
});

describe.skipIf(S3 === undefined)("proxy values a store read needs", () => {
  it("stops with HM2056 on an unusable proxy, hides its password, and reads when NO_PROXY exempts the store", async () => {
    const bucket = await bucketWith("sales", SALES);
    const root = await project({ path: `s3://${bucket}/sales/*.csv`, storage: keyed(S3) });
    const keys = { K: S3_KEY, S: S3_SECRET };
    for (const value of [
      "socks5://corp:topsecret99@127.0.0.1:1080",
      "http://corp:bad%zzsecret77@127.0.0.1:9",
      "http://corp%e0:fine-secret77@127.0.0.1:9",
    ]) {
      const built = await command(root, ["build", "--no-cache"], { ...keys, http_proxy: value });
      expect(codes(built), value).toEqual(["HM2056"]);
      expect(built.out, value).not.toMatch(/topsecret99|secret77/);
    }
    const tls = await certificates();
    const secure = await tlsFront(tls, S3 ?? "");
    const overTls = await project({
      path: `s3://${bucket}/sales/*.csv`,
      storage: keyed(secure, { use_ssl: true }),
    });
    const tlsEnv = { ...keys, HATCHMARK_CA_FILE: tls.ca };
    const refused = await command(overTls, ["build", "--no-cache"], {
      ...tlsEnv,
      HTTPS_PROXY: "https://corp:topsecret98@proxy.example.com:443",
    });
    expect(codes(refused)).toEqual(["HM2056"]);
    expect(refused.out).not.toContain("topsecret98");
    const exempt = await command(overTls, ["build", "--no-cache"], {
      ...tlsEnv,
      HTTPS_PROXY: "socks5://127.0.0.1:1080",
      no_proxy: "127.0.0.1",
    });
    expect(exempt.code, exempt.out).toBe(0);
    expect(exempt.kpi).toBe("15");
  });

  it("ignores upper-case HTTP_PROXY, as curl does", async () => {
    const bucket = await bucketWith("sales", SALES);
    const root = await project({ path: `s3://${bucket}/sales/*.csv`, storage: keyed(S3) });
    const sink = await fake(() => ({ status: 403 }));
    const built = await command(root, ["build"], { K: S3_KEY, S: S3_SECRET, HTTP_PROXY: sink.url });
    expect(built.code, built.out).toBe(0);
    expect(built.kpi).toBe("15");
    expect(sink.log).toEqual([]);
  });
});
