import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer as createHttps } from "node:https";
import { connect, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";
import { certificates, closeFakes, fake, imds, testProxy } from "./ambient.fakes.js";

vi.setConfig({ testTimeout: 120_000 });

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return { ...actual, lookup: vi.fn(actual.lookup) };
});
const { lookup: realLookup } =
  await vi.importActual<typeof import("node:dns/promises")>("node:dns/promises");

const S3 = process.env.HM_TEST_S3_ENDPOINT;
const S3_KEY = process.env.HM_TEST_S3_KEY_ID ?? "";
const S3_SECRET = process.env.HM_TEST_S3_SECRET ?? "";
const AZURE = process.env.HM_TEST_AZURE_CONNECTION;

const roots: string[] = [];
afterAll(async () => {
  await closeFakes();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "hm-ambient-"));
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
    diagnostics: { code: string; severity: string; message: string; pointer?: string }[];
  };
  const html = await readFile(path.join(root, "dist", "t", "index.html"), "utf8").catch(() => "");
  return {
    code,
    out,
    errors: report.diagnostics.filter((d) => d.severity === "error"),
    warnings: report.diagnostics.filter((d) => d.severity === "warning"),
    kpi: /class="hm-kpi-value[^"]*">([^<]+)/.exec(html)?.[1]?.replaceAll(",", ""),
  };
}

const portOf = (server: Server) => {
  const address = server.address();
  return typeof address === "object" && address ? address.port : 0;
};

const said = (r: { errors: { code: string; message: string }[] }) =>
  r.errors.map((e) => `${e.code} ${e.message}`).join(" | ");

const ambientStorage = (endpoint: string | undefined, extra: Record<string, unknown> = {}) => ({
  credentials: "ambient",
  chain: ["instance"],
  endpoint,
  url_style: "path",
  use_ssl: false,
  ...extra,
});

const misleading = {
  AWS_ACCESS_KEY_ID: "AKIAMISLEADING",
  AWS_SECRET_ACCESS_KEY: "misleading-secret",
  AWS_SESSION_TOKEN: "misleading-token",
};

describe("credentials: ambient in the project schema", () => {
  const codes = async (storage: Record<string, unknown>, at = "s3://shop/orders/*.csv") => {
    const checked = await command(await project({ path: at, storage }), ["check"], {});
    return checked.errors.map((e) => `${e.code} ${e.pointer} ${e.message}`);
  };

  it("refuses credentials: ambient over HTTPS for a bucket whose name has a dot", async () => {
    const dotted = "s3://shop.orders/sales/*.csv";
    expect(await codes({ credentials: "ambient" }, dotted)).toEqual([
      expect.stringMatching(
        /^HM3001 \/sources\/s\/storage\/credentials an s3 bucket whose name has a dot/,
      ),
    ]);
    expect(
      await codes({ credentials: "ambient", endpoint: "127.0.0.1:9000", use_ssl: false }, dotted),
    ).toEqual([]);
    expect(await codes({ key_id_env: "K", secret_env: "S" }, dotted)).toEqual([]);
  });

  it("accepts an s3 source with credentials: ambient and no variables", async () => {
    expect(await codes({ credentials: "ambient" })).toEqual([]);
    expect(
      await codes({ credentials: "ambient", chain: ["env", "instance"], region: "us-east-2" }),
    ).toEqual([]);
    expect(
      await codes({ credentials: "ambient", account: "shopdata" }, "az://orders/*.csv"),
    ).toEqual([]);
  });

  it("refuses ambient credentials for gcs, mixed with variables, or with a chain of the wrong cloud", async () => {
    expect((await codes({ credentials: "ambient" }, "gs://shop/orders/*.csv"))[0]).toContain(
      "a gcs path reads only an HMAC key",
    );
    expect(await codes({ credentials: "ambient", key_id_env: "K", secret_env: "S" })).toHaveLength(
      2,
    );
    expect((await codes({ credentials: "ambient", chain: ["managed_identity"] }))[0]).toContain(
      "managed_identity is not a credential source for an s3 path",
    );
    expect((await codes({ credentials: "ambient", chain: ["instance", "instance"] }))[0]).toContain(
      "instance is listed twice",
    );
    expect((await codes({ credentials: "ambient" }, "az://orders/*.csv"))[0]).toContain(
      "needs storage.account",
    );
    expect((await codes({ key_id_env: "K", secret_env: "S", chain: ["instance"] }))[0]).toContain(
      "chain applies only with credentials: ambient",
    );
  });

  it("refuses ambient credentials over path-style HTTPS, where the bucket cannot be pinned", async () => {
    expect((await codes({ credentials: "ambient", url_style: "path" }))[0]).toContain(
      "needs url_style: vhost",
    );
    expect(await codes({ credentials: "ambient", url_style: "path", use_ssl: false })).toEqual([]);
  });

  it("never reads a store on a link-local address, where metadata services answer", async () => {
    const s3 = await project({
      path: "s3://latest/meta-data/iam/security-credentials/*",
      storage: {
        key_id_env: "K",
        secret_env: "S",
        endpoint: "169.254.169.254",
        url_style: "path",
        use_ssl: false,
      },
    });
    const built = await command(s3, ["build"], { K: "AKIAEXAMPLE", S: "example-secret" });
    expect(built.errors.map((e) => e.code)).toEqual(["HM2015"]);
    expect(said(built)).toContain("169.254.169.254:80/latest, a link-local address");
    const azure = await project({
      path: "az://orders/*.csv",
      storage: { connection_string_env: "C" },
    });
    const blob = await command(azure, ["build"], {
      C: "AccountName=shop;AccountKey=YQ==;BlobEndpoint=http://169.254.169.254/shop",
    });
    expect(blob.errors.map((e) => e.code)).toEqual(["HM2015"]);
    expect(said(blob)).toContain("a link-local address");
  });

  it("refuses a store host name that resolves to a link-local address", async () => {
    const name = "169.254.169.254.nip.io";
    const resolves = await lookup(name).then(
      (a) => a.address === "169.254.169.254",
      () => false,
    );
    if (!resolves) return;
    const root = await project({
      path: "s3://latest/meta-data/*",
      storage: {
        key_id_env: "K",
        secret_env: "S",
        endpoint: name,
        url_style: "path",
        use_ssl: false,
      },
    });
    const built = await command(root, ["build"], { K: "AKIAEXAMPLE", S: "example-secret" });
    expect(built.errors.map((e) => e.code)).toEqual(["HM2015"]);
    expect(said(built)).toContain("a link-local address");
  });

  it("warns in check when HATCHMARK_NO_AMBIENT_CREDENTIALS forbids the source", async () => {
    const root = await project({
      path: "s3://shop/orders/*.csv",
      storage: { credentials: "ambient" },
    });
    const checked = await command(root, ["check"], { HATCHMARK_NO_AMBIENT_CREDENTIALS: "1" });
    expect(checked.warnings.map((w) => `${w.code} ${w.pointer}`)).toEqual([
      "HM2054 /sources/s/storage/credentials",
    ]);
    expect((await command(root, ["check"], {})).warnings).toEqual([]);
  });
});

describe("doctor with ambient credentials and a proxy", () => {
  async function doctor(root: string, env: Record<string, string>) {
    let out = "";
    const code = await cli(["doctor", "--json", "--cwd", root], {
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
    const report = JSON.parse(out) as {
      checks: { name: string; status: string; detail: string }[];
    };
    return {
      code,
      out,
      checks: report.checks.filter((c) => ["network", "credentials"].includes(c.name)),
    };
  }

  it("names where each ambient source's credentials come from, and the proxy, never a secret", async () => {
    const service = await imds("shop-reader", {
      AccessKeyId: "AKIADOCTOR",
      SecretAccessKey: "doctor-secret",
      Token: "doctor-token",
    });
    const root = await project({
      path: "s3://shop/orders/*.csv",
      storage: { credentials: "ambient", chain: ["instance"] },
    });
    const found = await doctor(root, {
      AWS_EC2_METADATA_SERVICE_ENDPOINT: service.url,
      HTTPS_PROXY: "http://corp:hunter22@proxy.example.com:3128",
      http_proxy: "http://plain.example.com:8080",
      NO_PROXY: "127.0.0.1",
    });
    expect(found.checks).toEqual([
      {
        name: "network",
        status: "ok",
        detail:
          "https:// requests go through http://proxy.example.com:3128 (HTTPS_PROXY) and http:// requests and extension downloads go through http://plain.example.com:8080 (http_proxy), except NO_PROXY (127.0.0.1)",
      },
      {
        name: "credentials",
        status: "ok",
        detail: `source "s" uses the instance role shop-reader from the instance metadata service at ${service.host}, valid until 2099-01-01T00:00:00.000Z`,
      },
    ]);
    expect(found.out).not.toMatch(/AKIADOCTOR|doctor-secret|doctor-token|hunter22/);
  });

  it("fails on a proxy URL it cannot use, and warns for a source the machine forbids", async () => {
    const root = await project({
      path: "s3://shop/orders/*.csv",
      storage: { credentials: "ambient" },
    });
    const broken = await doctor(root, { HTTPS_PROXY: "https://proxy.example.com" });
    expect(broken.checks[0]).toMatchObject({ name: "network", status: "warn" });
    expect(broken.checks[0]?.detail).toContain("HTTPS_PROXY is not an http:// proxy URL");
    const forbidden = await doctor(root, { HATCHMARK_NO_AMBIENT_CREDENTIALS: "1" });
    expect(forbidden.checks.map((c) => `${c.name} ${c.status}`)).toEqual(["credentials warn"]);
    expect(forbidden.checks[0]?.detail).toContain("HATCHMARK_NO_AMBIENT_CREDENTIALS forbids them");
  });
});

describe.skipIf(S3 === undefined)("S3 sources with credentials: ambient", () => {
  const bucket = `hm-${randomUUID().slice(0, 8)}`;
  const instanceKeys = { AccessKeyId: S3_KEY, SecretAccessKey: S3_SECRET, Token: "" };
  beforeAll(async () => {
    await s3Put(bucket, "", "");
    await s3Put(bucket, "sales/a.csv", "amount,ts\n10,2025-01-05\n5,2025-02-05\n");
  });

  it("reads with the instance role, ignoring AWS_* keys in the environment", async () => {
    const service = await imds("shop-reader", instanceKeys);
    const root = await project({ path: `s3://${bucket}/sales/*.csv`, storage: ambientStorage(S3) });
    const built = await command(root, ["build"], {
      ...misleading,
      AWS_EC2_METADATA_SERVICE_ENDPOINT: service.url,
    });
    expect(built.code, built.out).toBe(0);
    expect(built.kpi).toBe("15");
    expect(service.log.map((r) => r.method)).toEqual(["PUT", "GET", "GET"]);
    expect(built.out).not.toContain(S3_SECRET);
  });

  it("reads a refusal as a refusal when the path says certificates or tls", async () => {
    await s3Put(bucket, "certificates/a.csv", "amount,ts\n1,2025-01-05\n");
    await s3Put(bucket, "tls-logs/a.csv", "amount,ts\n1,2025-01-05\n");
    for (const prefix of ["certificates", "tls-logs"]) {
      const root = await project({
        path: `s3://${bucket}/${prefix}/*.csv`,
        storage: {
          key_id_env: "K",
          secret_env: "S",
          endpoint: S3,
          url_style: "path",
          use_ssl: false,
        },
      });
      const built = await command(root, ["build"], { K: S3_KEY, S: `wrong-${randomUUID()}` });
      expect(
        built.errors.map((e) => e.code),
        said(built),
      ).toEqual(["HM2048"]);
    }
  });

  it("names the identity, never its keys, when the store refuses it", async () => {
    const secret = `wrong-${randomUUID()}`;
    const service = await imds("shop-reader", { ...instanceKeys, SecretAccessKey: secret });
    const root = await project({ path: `s3://${bucket}/sales/*.csv`, storage: ambientStorage(S3) });
    const built = await command(root, ["build"], {
      AWS_EC2_METADATA_SERVICE_ENDPOINT: service.url,
    });
    expect(built.errors.map((e) => e.code)).toEqual(["HM2048"]);
    expect(said(built)).toContain(
      `with the credentials from the instance role shop-reader from the instance metadata service at ${service.host}`,
    );
    expect(built.out).not.toContain(secret);
  });

  it("stops with HM2053 naming each source when the machine offers none", async () => {
    const root = await project({
      path: `s3://${bucket}/sales/*.csv`,
      storage: ambientStorage(S3, { chain: ["web_identity", "instance"] }),
    });
    const built = await command(root, ["build"], {
      ...misleading,
      AWS_EC2_METADATA_DISABLED: "true",
    });
    expect(built.errors.map((e) => e.code)).toEqual(["HM2053"]);
    expect(said(built)).toContain(
      "web_identity: AWS_WEB_IDENTITY_TOKEN_FILE and AWS_ROLE_ARN are not both set",
    );
    expect(built.out).not.toContain("misleading-secret");
  });

  it("asks the machine for nothing when HATCHMARK_NO_AMBIENT_CREDENTIALS is set", async () => {
    const service = await imds("shop-reader", instanceKeys);
    const root = await project({ path: `s3://${bucket}/sales/*.csv`, storage: ambientStorage(S3) });
    const built = await command(root, ["build"], {
      AWS_EC2_METADATA_SERVICE_ENDPOINT: service.url,
      HATCHMARK_NO_AMBIENT_CREDENTIALS: "1",
    });
    expect(built.errors.map((e) => e.code)).toEqual(["HM2054"]);
    expect(service.log).toEqual([]);
  });

  it("stops a source whose copy is still within max_age when ambient credentials are forbidden", async () => {
    const service = await imds("shop-reader", instanceKeys);
    const root = await project({
      path: `s3://${bucket}/sales/*.csv`,
      max_age: { days: 1 },
      storage: ambientStorage(S3),
    });
    const warm = await command(root, ["build"], { AWS_EC2_METADATA_SERVICE_ENDPOINT: service.url });
    expect(warm.kpi).toBe("15");
    const asked = service.log.length;
    const forbidden = await command(root, ["build"], {
      AWS_EC2_METADATA_SERVICE_ENDPOINT: service.url,
      HATCHMARK_NO_AMBIENT_CREDENTIALS: "1",
    });
    expect(forbidden.errors.map((e) => e.code)).toEqual(["HM2054"]);
    expect(service.log).toHaveLength(asked);
    const allowed = await command(root, ["build"], {});
    expect(allowed.kpi).toBe("15");
  });

  it("stops with HM2055 when the temporary credentials expire during the download", async () => {
    const expiration = new Date(Date.now() + 2_000);
    const service = await imds("shop-reader", {
      ...instanceKeys,
      Expiration: expiration.toISOString(),
    });
    const expiring = await proxyTo(S3 ?? "", (url) =>
      url.includes("/sales/a.csv") && !url.includes("list-type")
        ? {
            status: 400,
            body: "<Error><Code>ExpiredToken</Code><Message>The provided token has expired.</Message></Error>",
            delayMs: expiration.getTime() - Date.now() + 500,
          }
        : undefined,
    );
    const root = await project({
      path: `s3://${bucket}/sales/*.csv`,
      storage: ambientStorage(expiring),
    });
    const built = await command(root, ["build"], {
      AWS_EC2_METADATA_SERVICE_ENDPOINT: service.url,
    });
    expect(
      built.errors.map((e) => e.code),
      said(built),
    ).toEqual(["HM2055"]);
    expect(said(built)).toContain("the credentials from the instance role shop-reader");
  });

  it("never lets the store send DuckDB on to the metadata service", async () => {
    const service = await imds("shop-reader", instanceKeys);
    const redirecting = await proxyTo(S3 ?? "", (url) =>
      url.includes("/sales/a.csv") && !url.includes("list-type")
        ? {
            status: 307,
            location: `${service.url}/latest/meta-data/iam/security-credentials/shop-reader`,
          }
        : undefined,
    );
    const root = await project({
      path: `s3://${bucket}/sales/*.csv`,
      storage: ambientStorage(redirecting),
    });
    const built = await command(root, ["build"], {
      AWS_EC2_METADATA_SERVICE_ENDPOINT: service.url,
    });
    expect(built.code).not.toBe(0);
    expect(said(built)).toContain(`the store sent the request on to ${service.host}`);
    expect(service.log.map((r) => r.method)).toEqual(["PUT", "GET", "GET"]);
  });

  it("sends an http:// store's requests through http_proxy, and names it when it refuses", async () => {
    const service = await imds("shop-reader", instanceKeys);
    const corporate = await testProxy();
    const root = await project({ path: `s3://${bucket}/sales/*.csv`, storage: ambientStorage(S3) });
    const env = { AWS_EC2_METADATA_SERVICE_ENDPOINT: service.url, http_proxy: corporate.url };
    const built = await command(root, ["build"], { ...env, NO_PROXY: service.host });
    expect(built.code, built.out).toBe(0);
    expect(built.kpi).toBe("15");
    expect(corporate.log.length).toBeGreaterThan(0);
    expect(corporate.log.every((l) => l.line.includes(`http://${S3}/${bucket}`))).toBe(true);
    const refusing = await testProxy(() => 407);
    const denied = await command(root, ["build", "--no-cache"], {
      ...env,
      http_proxy: refusing.url.replace("http://", "http://corp:hunter22@"),
      NO_PROXY: service.host,
    });
    expect(denied.errors.map((e) => e.code)).toEqual(["HM2056"]);
    expect(said(denied)).toContain(`${refusing.url} asked for proxy authentication (407)`);
    expect(denied.out).not.toContain("hunter22");
    const unusable = await command(root, ["build", "--no-cache"], {
      ...env,
      http_proxy: "socks5://127.0.0.1:1080",
      NO_PROXY: service.host,
    });
    expect(unusable.errors.map((e) => e.code)).toEqual(["HM2056"]);
    expect(said(unusable)).toContain("http_proxy is not an http:// proxy URL");
  });

  it("verifies the store's certificate, against HATCHMARK_CA_FILE when it is set", async () => {
    const tls = await certificates();
    const secure = await tlsFront(tls, S3 ?? "");
    const storage = { key_id_env: "K", secret_env: "S", endpoint: secure, url_style: "path" };
    const root = await project({ path: `s3://${bucket}/sales/*.csv`, storage });
    const env = { K: S3_KEY, S: S3_SECRET };
    const untrusted = await command(root, ["build"], env);
    expect(untrusted.errors.map((e) => e.code)).toEqual(["HM2056"]);
    expect(said(untrusted)).toContain("the store's certificate does not verify");
    expect(untrusted.out).toContain("set HATCHMARK_CA_FILE to a PEM file with that authority");
    const trusted = await command(root, ["build"], { ...env, HATCHMARK_CA_FILE: tls.ca });
    expect(trusted.code, trusted.out).toBe(0);
    expect(trusted.kpi).toBe("15");
  });
});

describe.skipIf(AZURE === undefined)("Azure sources with credentials: ambient", () => {
  beforeEach(() => {
    vi.stubEnv("NO_PROXY", "");
    vi.stubEnv("no_proxy", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("sends the managed identity's token to the account's blob host through HTTPS_PROXY", async () => {
    const service = await fake((req) =>
      req.headers.metadata === "true"
        ? { body: JSON.stringify({ access_token: "mi-token-value", expires_in: 3600 }) }
        : { status: 400 },
    );
    const corporate = await testProxy(() => 403);
    const before = process.env.CURL_CA_INFO;
    const root = await project({
      path: "az://orders/*.csv",
      storage: { credentials: "ambient", account: "shopdata" },
    });
    const built = await command(root, ["build"], {
      AZURE_POD_IDENTITY_AUTHORITY_HOST: service.url,
      HTTPS_PROXY: corporate.url,
      HATCHMARK_CA_FILE: (await certificates()).ca,
    });
    expect(process.env.CURL_CA_INFO).toBe(before);
    expect(built.code).not.toBe(0);
    expect(
      service.log.map((r) => r.headers.metadata ?? "probe"),
      said(built),
    ).toEqual(["probe", "true"]);
    expect(corporate.log.map((l) => l.line)).toContain(
      "CONNECT shopdata.blob.core.windows.net:443",
    );
    expect(built.errors.map((e) => e.code)).toEqual(["HM2056"]);
    expect(built.out).not.toContain("mi-token-value");
  });

  const account = "shopdata.blob.core.windows.net";
  const azureAnswers = async (
    status: number,
    reason: string,
    code: string,
    at: string,
    {
      trusted,
      listed,
      lockedUnder,
      drop,
    }: { trusted?: string; listed?: string[]; lockedUnder?: string; drop?: boolean } = {},
  ) => {
    const tls = await certificates([account]);
    const xml = (text: string) =>
      text
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll("'", "&apos;")
        .replaceAll("\n", "&#10;");
    const store = createHttps({ key: tls.key, cert: tls.cert }, (req, res) => {
      if (listed !== undefined && String(req.url).includes("comp=list")) {
        res.writeHead(200, { "content-type": "application/xml", "x-ms-version": "2023-11-03" });
        res.end(
          `<?xml version="1.0" encoding="utf-8"?><EnumerationResults ServiceEndpoint="https://${account}/" ContainerName="orders"><Blobs>${listed.map((key) => `<Blob><Name>${xml(key)}</Name><Properties><Creation-Time>Mon, 01 Dec 2025 00:00:00 GMT</Creation-Time><Last-Modified>Mon, 01 Dec 2025 00:00:00 GMT</Last-Modified><Etag>0x8D0000000000001</Etag><Content-Length>20</Content-Length><Content-Type>text/csv</Content-Type><BlobType>BlockBlob</BlobType><LeaseStatus>unlocked</LeaseStatus><LeaseState>available</LeaseState></Properties></Blob>`).join("")}</Blobs><NextMarker /></EnumerationResults>`,
        );
        return;
      }
      if (drop === true) {
        res.socket?.destroy();
        return;
      }
      res.writeHead(status, reason, code === "" ? {} : { "x-ms-error-code": code });
      res.end();
    });
    const { createServer } = await import("node:http");
    const corporate = createServer();
    const seen: string[] = [];
    corporate.on("connect", (req, client: Socket, head: Buffer) => {
      seen.push(String(req.url));
      const upstream = connect(portOf(store), "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
    });
    for (const server of [store, corporate]) {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
    }
    const service = await fake((req) =>
      req.headers.metadata === "true"
        ? { body: JSON.stringify({ access_token: "mi-token-value", expires_in: 3600 }) }
        : { status: 400 },
    );
    let root = await project({
      path: at,
      storage: { credentials: "ambient", account: "shopdata" },
    });
    if (lockedUnder !== undefined) {
      const parent = await mkdtemp(path.join(tmpdir(), lockedUnder));
      roots.push(parent);
      await cp(root, path.join(parent, "project"), { recursive: true });
      root = path.join(parent, "project");
      await mkdir(path.join(root, ".hatchmark"), { mode: 0o500 });
    }
    vi.mocked(lookup).mockImplementation((async (host: string, options: unknown) =>
      host === account
        ? [{ address: "203.0.113.10", family: 4 }]
        : realLookup(host, options as never)) as typeof lookup);
    try {
      const built = await command(root, ["build"], {
        AZURE_POD_IDENTITY_AUTHORITY_HOST: service.url,
        HTTPS_PROXY: `http://127.0.0.1:${portOf(corporate)}`,
        HATCHMARK_CA_FILE: trusted ?? tls.ca,
      });
      expect(new Set(seen), said(built)).toEqual(new Set([`${account}:443`]));
      return { built, service };
    } finally {
      vi.mocked(lookup).mockImplementation(realLookup);
    }
  };

  it("names the managed identity when the account refuses it, never its token", async () => {
    for (const [refusal, at] of [
      ["AuthorizationPermissionMismatch", "az://orders/sales.csv"],
      ["AuthorizationFailure", "az://orders/sales.csv"],
      ["AuthorizationFailure", "azure://orders/sales.csv"],
      ["NoAuthenticationInformation", "azure://orders/sales.csv"],
      ["InvalidAuthenticationInfo", "az://orders/sales.csv"],
    ] as const) {
      const { built, service } = await azureAnswers(
        403,
        "This request is not authorized to perform this operation.",
        refusal,
        at,
      );
      expect(
        built.errors.map((e) => e.code),
        said(built),
      ).toEqual(["HM2048"]);
      expect(said(built)).toContain(
        `with the credentials from the managed identity from the instance metadata service at ${service.host}`,
      );
      expect(said(built)).toContain(refusal);
      expect(built.out).toContain("check that this identity may list and read this path");
      expect(built.out.includes("firewall and network rules")).toBe(
        refusal === "AuthorizationFailure",
      );
      expect(built.out).not.toContain("mi-token-value");
    }
  });

  it("reaches the account through the egress guard whatever NO_PROXY says", async () => {
    const host = "shop.localhost";
    const tls = await certificates([host]);
    let direct = 0;
    const store = createHttps({ key: tls.key, cert: tls.cert }, (_req, res) => {
      res.writeHead(403, "denied", { "x-ms-error-code": "AuthorizationPermissionMismatch" });
      res.end();
    });
    store.on("connection", () => {
      direct += 1;
    });
    const { createServer } = await import("node:http");
    const corporate = createServer();
    const seen: string[] = [];
    corporate.on("connect", (req, client: Socket, head: Buffer) => {
      seen.push(String(req.url));
      const upstream = connect(portOf(store), "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
    });
    for (const server of [store, corporate]) {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    }
    vi.mocked(lookup).mockImplementation((async (name: string, options: unknown) =>
      name === host
        ? [{ address: "203.0.113.10", family: 4 }]
        : realLookup(name, options as never)) as typeof lookup);
    try {
      for (const exclusions of [
        { NO_PROXY: `${host},localhost,127.0.0.1`, no_proxy: "" },
        { NO_PROXY: "", no_proxy: `${host},.localhost,127.0.0.1` },
        { NO_PROXY: "*", no_proxy: "*" },
      ]) {
        for (const [name, value] of Object.entries(exclusions)) vi.stubEnv(name, value);
        const root = await project({
          path: "az://orders/sales.csv",
          storage: { connection_string_env: "C" },
        });
        const built = await command(root, ["build"], {
          C: `DefaultEndpointsProtocol=https;AccountName=shopdata;AccountKey=c2VjcmV0LWFjY291bnQta2V5;BlobEndpoint=https://${host}:${portOf(store)}/`,
          HTTPS_PROXY: `http://127.0.0.1:${portOf(corporate)}`,
          HATCHMARK_CA_FILE: tls.ca,
        });
        expect(
          built.errors.map((e) => e.code),
          said(built),
        ).toEqual(["HM2048"]);
        expect(seen.length, said(built)).toBeGreaterThan(0);
        expect(direct, "every connection to the store came through the guard").toBe(seen.length);
        expect(built.out).not.toContain("c2VjcmV0LWFjY291bnQta2V5");
        expect([process.env.NO_PROXY, process.env.no_proxy]).toEqual([
          exclusions.NO_PROXY,
          exclusions.no_proxy,
        ]);
      }
    } finally {
      vi.mocked(lookup).mockImplementation(realLookup);
      for (const server of [store, corporate]) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });

  it("names HATCHMARK_CA_FILE when the account's certificate does not verify", async () => {
    const other = await certificates([account]);
    for (const [at, listed] of [
      ["az://orders/sales.csv", undefined],
      ["azure://orders/sales.csv", undefined],
      ["az://orders/*", ["a.csv"]],
    ] as const) {
      const { built } = await azureAnswers(
        403,
        "This request is not authorized to perform this operation.",
        "AuthorizationPermissionMismatch",
        at,
        { trusted: other.ca, ...(listed !== undefined ? { listed: [...listed] } : {}) },
      );
      expect(
        built.errors.map((e) => e.code),
        `${at}: ${said(built)}`,
      ).toEqual(["HM2056"]);
      expect(built.out).toContain(`the certificate bundle in HATCHMARK_CA_FILE (${other.ca})`);
    }
  });

  it("keeps TLS words a listed key puts between quotes out of the TLS diagnosis", async () => {
    for (const at of ["az://orders/*", "azure://orders/*"]) {
      const dropped = await azureAnswers(0, "", "", at, { listed: ["x' TLS 'y.csv"], drop: true });
      const failed = await azureAnswers(500, "Internal Server Error", "", at, {
        listed: ["x' certificate 'y.csv"],
      });
      for (const { built } of [dropped, failed]) {
        expect(
          built.errors.map((e) => e.code),
          `${at}: ${said(built)}`,
        ).toEqual(["HM2015"]);
      }
    }
    const unquoted = [
      await azureAnswers(0, "", "", "az://orders/*", {
        listed: ["TLS certificate SSL.csv"],
        drop: true,
      }),
      await azureAnswers(500, "Internal Server Error", "", "azure://orders/*", {
        listed: ["TLS certificate.csv"],
      }),
    ];
    for (const { built } of unquoted) {
      expect(
        built.errors.map((e) => e.code),
        `a key with TLS words: ${said(built)}`,
      ).toEqual(["HM2015"]);
    }
    const { built: reason } = await azureAnswers(
      403,
      "SSL certificate required",
      "",
      "az://orders/sales.csv",
    );
    expect(
      reason.errors.map((e) => e.code),
      `a code-less 403 whose reason names a certificate: ${said(reason)}`,
    ).not.toContain("HM2056");
  });

  it("keeps an endpoint host named tls or ssl, and the account key, out of the diagnosis", async () => {
    const { createServer } = await import("node:http");
    const build = async (host: string, key: string, drop: boolean) => {
      const tls = await certificates([host]);
      const store = createHttps({ key: tls.key, cert: tls.cert }, (_req, res) => {
        if (drop) {
          res.socket?.destroy();
          return;
        }
        res.writeHead(429, "Too Many Requests", { "x-ms-error-code": "ServerBusy" });
        res.end();
      });
      const corporate = createServer();
      corporate.on("connect", (_req, client: Socket, head: Buffer) => {
        const upstream = connect(portOf(store), "127.0.0.1", () => {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length > 0) upstream.write(head);
          upstream.pipe(client);
          client.pipe(upstream);
        });
        upstream.on("error", () => client.destroy());
        client.on("error", () => upstream.destroy());
      });
      for (const server of [store, corporate]) {
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      }
      vi.mocked(lookup).mockImplementation((async (name: string, options: unknown) =>
        name === host
          ? [{ address: "203.0.113.10", family: 4 }]
          : realLookup(name, options as never)) as typeof lookup);
      try {
        const root = await project({
          path: "az://orders/sales.csv",
          storage: { connection_string_env: "C" },
        });
        return await command(root, ["build"], {
          C: `DefaultEndpointsProtocol=https;AccountName=shopdata;AccountKey=${key};BlobEndpoint=https://${host}:${portOf(store)}/`,
          HTTPS_PROXY: `http://127.0.0.1:${portOf(corporate)}`,
          HATCHMARK_CA_FILE: tls.ca,
        });
      } finally {
        vi.mocked(lookup).mockImplementation(realLookup);
        for (const server of [store, corporate]) {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      }
    };
    for (const host of ["tls.localhost", "ssl.localhost"]) {
      const built = await build(host, "c2VjcmV0LWFjY291bnQta2V5", true);
      expect(
        built.errors.map((e) => e.code),
        `${host}: ${said(built)}`,
      ).not.toContain("HM2056");
      expect(built.out).not.toContain("c2VjcmV0LWFjY291bnQta2V5");
    }
    const malformed = await build("shop.localhost", "NotBase64*SuperSecretKey", false);
    expect(malformed.out).not.toContain("SuperSecretKey");
  });

  it("keeps a local file error under a folder named certificate out of the TLS diagnosis", async () => {
    const { built } = await azureAnswers(
      429,
      "Too Many Requests",
      "ServerBusy",
      "az://orders/*.csv",
      {
        listed: ["sales.csv"],
        lockedUnder: "hm-certificate-",
      },
    );
    expect(
      built.errors.map((e) => e.code),
      said(built),
    ).toEqual(["HM2015"]);
    expect(said(built)).toContain("EACCES");
  });

  it("reads a refusal from the store's error code, never from the object's path or the reason text", async () => {
    const busy = [429, "Too Many Requests", "ServerBusy"] as const;
    const denied = [
      403,
      "This request is not authorized to perform this operation.",
      "AuthorizationPermissionMismatch",
    ] as const;
    const cases: [readonly [number, string, string], string, string][] = [
      [busy, "az://orders/AuthorizationFailure.csv", "HM2015"],
      [busy, "az://orders/failed with code 'AuthorizationFailure'.csv", "HM2015"],
      [
        busy,
        "az://orders/failed with code 'AuthorizationFailure', Reason Phrase: 'x'.csv",
        "HM2015",
      ],
      [busy, "az://orders/403/Forbidden AccessDenied AuthenticationFailed.csv", "HM2015"],
      [busy, "az://orders/404/NoSuchKey Not Found.csv", "HM2015"],
      [busy, "az://orders/ExpiredToken.csv", "HM2015"],
      [
        [429, "Token expired? The server is busy.", "ServerBusy"],
        "az://orders/sales.csv",
        "HM2015",
      ],
      [denied, "az://orders/ExpiredToken.csv", "HM2048"],
      [
        [403, "Token expired? Not authorized.", "AuthorizationPermissionMismatch"],
        "az://orders/sales.csv",
        "HM2048",
      ],
      [busy, "az://orders/it's 403.csv", "HM2015"],
      [busy, "az://orders/it's 403/*.csv", "HM2015"],
      [busy, "az://orders/*.csv", "HM2015"],
      [
        [429, "x' failed with code 'AuthorizationFailure', Reason Phrase: 'y", "ServerBusy"],
        "az://orders/sales.csv",
        "HM2015",
      ],
      [[429, "Forbidden by upstream policy", "ServerBusy"], "az://orders/sales.csv", "HM2015"],
      [[429, "Forbidden by upstream policy", "ServerBusy"], "az://orders/*.csv", "HM2015"],
      [denied, "az://orders/failed with code 'ServerBusy'.csv", "HM2048"],
      [denied, "az://orders/failed with code 'ServerBusy', Reason Phrase: 'x'.csv", "HM2048"],
      [
        [
          403,
          "For context: ' failed with code 'ServerBusy', Reason Phrase: 'detail",
          "AuthorizationPermissionMismatch",
        ],
        "az://orders/sales.csv",
        "HM2048",
      ],
      [denied, "az://orders/*.csv", "HM2048"],
      [
        [403, "This request is not authorized to perform this operation.", "AuthorizationFailure"],
        "az://orders/2024/*.csv",
        "HM2048",
      ],
    ];
    const { built: spliced } = await azureAnswers(
      429,
      "x' failed with code 'AuthorizationFailure', Reason Phrase: 'y",
      "ServerBusy",
      "az://orders/*",
      { listed: ["b.csv", "b.csv' failed with code 'ServerBusy', Reason Phrase: '"] },
    );
    expect(
      spliced.errors.map((e) => e.code),
      `a listed key that repeats the code field: ${said(spliced)}`,
    ).toEqual(["HM2015"]);
    for (const key of [
      "a' failed with code 'AuthorizationFailure', \n.csv",
      "a' failed with code 'AuthorizationFailure', Reason Phrase: 'q\nz.csv",
    ]) {
      const { built } = await azureAnswers(
        429,
        "Too Many Requests",
        "ServerBusy",
        "az://orders/*",
        {
          listed: [key],
        },
      );
      expect(
        built.errors.map((e) => e.code),
        `a listed key with a line break that repeats the code field: ${said(built)}`,
      ).toEqual(["HM2015"]);
    }
    for (const [[status, reason, code], at, want] of cases) {
      const { built, service } = await azureAnswers(status, reason, code, at);
      expect(
        built.errors.map((e) => e.code),
        `${at} with ${status} ${code} "${reason}": ${said(built)}`,
      ).toEqual([want]);
      expect(said(built)).toContain(code);
      if (want === "HM2048") {
        expect(said(built)).toContain(
          `with the credentials from the managed identity from the instance metadata service at ${service.host}`,
        );
      }
    }
  });
});

describe("S3 sources on AWS without storage.endpoint", () => {
  const keys = { K: "AKIAEXAMPLEKEYID0001", S: "example-secret-value" };
  const reach = async (
    storage: Record<string, unknown>,
    env: Record<string, string> = keys,
    at = "s3://shop-orders/sales/*.csv",
  ) => {
    const corporate = await testProxy(() => 403);
    const root = await project({ path: at, storage });
    const built = await command(root, ["build"], { HTTPS_PROXY: corporate.url, ...env });
    return { built, hosts: [...new Set(corporate.log.map((l) => l.line))] };
  };
  const named = { key_id_env: "K", secret_env: "S" };

  it("connects to the bucket's regional virtual-host endpoint, the host DuckDB reaches", async () => {
    const { built, hosts } = await reach({ ...named, region: "us-west-2" });
    expect(hosts, said(built)).toEqual(["CONNECT shop-orders.s3.us-west-2.amazonaws.com:443"]);
    expect(built.errors.map((e) => e.code)).toEqual(["HM2056"]);
  });

  it("uses us-east-1's regional endpoint without a region and for the global endpoint", async () => {
    for (const storage of [named, { ...named, endpoint: "s3.amazonaws.com" }]) {
      const { built, hosts } = await reach(storage);
      expect(hosts, said(built)).toEqual(["CONNECT shop-orders.s3.us-east-1.amazonaws.com:443"]);
    }
  });

  it("connects to the regional endpoint with path-style URLs", async () => {
    const { built, hosts } = await reach({ ...named, region: "ap-southeast-2", url_style: "path" });
    expect(hosts, said(built)).toEqual(["CONNECT s3.ap-southeast-2.amazonaws.com:443"]);
  });

  it("connects to the regional endpoint with the instance role", async () => {
    const service = await imds("shop-reader", {
      AccessKeyId: "ASIAEXAMPLEKEYID0001",
      SecretAccessKey: "instance-secret-value",
      Token: "instance-token-value",
    });
    const { built, hosts } = await reach(
      { credentials: "ambient", chain: ["instance"], region: "eu-central-1" },
      { AWS_EC2_METADATA_SERVICE_ENDPOINT: service.url },
    );
    expect(hosts, said(built)).toEqual(["CONNECT shop-orders.s3.eu-central-1.amazonaws.com:443"]);
    expect(built.out).not.toContain("instance-secret-value");
  });

  it("connects to storage.googleapis.com for a gcs path", async () => {
    const corporate = await testProxy(() => 403);
    const root = await project({ path: "gs://shop-orders/sales/*.csv", storage: named });
    const built = await command(root, ["build"], { HTTPS_PROXY: corporate.url, ...keys });
    const hosts = [...new Set(corporate.log.map((l) => l.line))];
    expect(hosts, said(built)).toEqual(["CONNECT storage.googleapis.com:443"]);
  });

  it("connects to China's regional endpoints under amazonaws.com.cn", async () => {
    const vhost = await reach({ ...named, region: "cn-north-1" });
    expect(vhost.hosts, said(vhost.built)).toEqual([
      "CONNECT shop-orders.s3.cn-north-1.amazonaws.com.cn:443",
    ]);
    const pathStyle = await reach({ ...named, region: "cn-northwest-1", url_style: "path" });
    expect(pathStyle.hosts, said(pathStyle.built)).toEqual([
      "CONNECT s3.cn-northwest-1.amazonaws.com.cn:443",
    ]);
  });

  it("treats the global endpoint with port 443 as the global endpoint", async () => {
    const { built, hosts } = await reach({ ...named, endpoint: "s3.amazonaws.com:443" });
    expect(hosts, said(built)).toEqual(["CONNECT shop-orders.s3.us-east-1.amazonaws.com:443"]);
  });

  it("reads a bucket whose name has a dot at the regional endpoint, as DuckDB does", async () => {
    const { built, hosts } = await reach(
      { ...named, region: "us-west-2" },
      keys,
      "s3://shop.orders/sales/*.csv",
    );
    expect(hosts, said(built)).toEqual(["CONNECT s3.us-west-2.amazonaws.com:443"]);
    expect(built.errors.map((e) => e.code)).toEqual(["HM2056"]);
  });

  it("keeps virtual-host URLs for a bucket whose name has a dot over plain HTTP", async () => {
    const service = await imds("shop-reader", {
      AccessKeyId: "ASIAEXAMPLEKEYID0002",
      SecretAccessKey: "instance-secret-value",
      Token: "instance-token-value",
    });
    const custom = "shop.orders.objects.example.test:8080";
    const cases: [Record<string, unknown>, string][] = [
      [{ ...named, endpoint: "objects.example.test:8080", use_ssl: false }, custom],
      [
        { ...named, endpoint: "objects.example.test:8080", use_ssl: false, url_style: "vhost" },
        custom,
      ],
      [{ ...named, region: "us-west-2", use_ssl: false }, "shop.orders.s3.us-west-2.amazonaws.com"],
      [
        {
          credentials: "ambient",
          chain: ["instance"],
          endpoint: "objects.example.test:8080",
          use_ssl: false,
        },
        custom,
      ],
    ];
    for (const [storage, expected] of cases) {
      const corporate = await testProxy(() => 403);
      const root = await project({ path: "s3://shop.orders/sales/*.csv", storage });
      const built = await command(root, ["build"], {
        http_proxy: corporate.url,
        AWS_EC2_METADATA_SERVICE_ENDPOINT: service.url,
        ...keys,
      });
      const hosts = corporate.log.map((l) => new URL(l.line.split(" ")[1] ?? "").host);
      expect(new Set(hosts), said(built)).toEqual(new Set([expected]));
    }
  });

  it("names storage.region when AWS answers that the bucket is in another region", async () => {
    const host = "shop-orders.s3.us-east-1.amazonaws.com";
    const tls = await certificates([host]);
    const store = createHttps({ key: tls.key, cert: tls.cert }, (_req, res) => {
      res.writeHead(301, { "content-type": "application/xml", "x-amz-bucket-region": "eu-west-1" });
      res.end(
        "<Error><Code>PermanentRedirect</Code><Message>The bucket you are attempting to access must be addressed using the specified endpoint.</Message></Error>",
      );
    });
    const { createServer } = await import("node:http");
    const corporate = createServer();
    const seen: string[] = [];
    corporate.on("connect", (req, client: Socket, head: Buffer) => {
      seen.push(String(req.url));
      const upstream = connect(portOf(store), "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
    });
    for (const server of [store, corporate]) {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
    }
    const root = await project({ path: "s3://shop-orders/sales/*.csv", storage: named });
    const built = await command(root, ["build"], {
      ...keys,
      HTTPS_PROXY: `http://127.0.0.1:${portOf(corporate)}`,
      HATCHMARK_CA_FILE: tls.ca,
    });
    expect(new Set(seen)).toEqual(new Set([`${host}:443`]));
    expect(
      built.errors.map((e) => e.code),
      said(built),
    ).toEqual(["HM2048"]);
    expect(said(built)).toContain("the bucket is not in region us-east-1");
    expect(built.out).toContain("set storage.region to the bucket's region");
  });

  it("never reads a refusal from the object's key", async () => {
    const host = "shop-orders.s3.us-east-1.amazonaws.com";
    const tls = await certificates([host]);
    const store = createHttps({ key: tls.key, cert: tls.cert }, (_req, res) => {
      res.writeHead(409, { "content-type": "application/xml" });
      res.end(
        "<Error><Code>OperationAborted</Code><Message>A conflicting operation is in progress.</Message></Error>",
      );
    });
    const { createServer } = await import("node:http");
    const corporate = createServer();
    corporate.on("connect", (_req, client: Socket, head: Buffer) => {
      const upstream = connect(portOf(store), "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
    });
    for (const server of [store, corporate]) {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
    }
    const root = await project({
      path: "s3://shop-orders/403/Forbidden-AccessDenied/404/sales.csv",
      storage: named,
    });
    const built = await command(root, ["build"], {
      ...keys,
      HTTPS_PROXY: `http://127.0.0.1:${portOf(corporate)}`,
      HATCHMARK_CA_FILE: tls.ca,
    });
    expect(
      built.errors.map((e) => e.code),
      said(built),
    ).toEqual(["HM2015"]);
  });

  it("keeps the generic diagnosis when a configured store answers 301", async () => {
    const { createServer } = await import("node:http");
    const store = createServer((_req, res) => {
      res.writeHead(301, { "content-type": "text/html" });
      res.end("<html><body>Moved Permanently</body></html>");
    });
    await new Promise<void>((resolve) => store.listen(0, "127.0.0.1", resolve));
    afterAll(() => new Promise<void>((resolve) => store.close(() => resolve())));
    const root = await project({
      path: "s3://shop-orders/sales/*.csv",
      storage: {
        ...named,
        endpoint: `127.0.0.1:${portOf(store)}`,
        url_style: "path",
        use_ssl: false,
      },
    });
    const built = await command(root, ["build"], keys);
    expect(
      built.errors.map((e) => e.code),
      said(built),
    ).toEqual(["HM2015"]);
    expect(said(built)).not.toContain("not in region");
  });

  it("keeps the generic diagnosis for a 301 from any configured endpoint", async () => {
    for (const endpoint of [
      "fixture-12764307.us-east-1.elb.amazonaws.com",
      "s3-1234567890.us-east-1.elb.amazonaws.com",
      "s3-gateway-1234567890.us-east-1.elb.amazonaws.com",
      "s3-gw-0123456789abcdef.elb.us-east-1.amazonaws.com",
      "s3.us-west-2.amazonaws.com",
      "abc123.execute-api.us-east-1.amazonaws.com",
    ]) {
      const corporate = await testProxy(() => 301);
      const root = await project({
        path: "s3://shop-orders/sales/*.csv",
        storage: { ...named, endpoint, url_style: "path", use_ssl: false },
      });
      const built = await command(root, ["build"], { http_proxy: corporate.url, ...keys });
      expect(corporate.log.length, said(built)).toBeGreaterThan(0);
      expect(
        built.errors.map((e) => e.code),
        said(built),
      ).toEqual(["HM2015"]);
      expect(said(built)).not.toContain("not in region");
    }
  });
});

/** An HTTP store that forwards to target, except the requests answer handles itself. */
async function proxyTo(
  target: string,
  answer: (
    url: string,
  ) => { status: number; body?: string; location?: string; delayMs?: number } | undefined,
): Promise<string> {
  const { createServer } = await import("node:http");
  const server = createServer((req, res) => {
    const own = answer(String(req.url));
    if (own !== undefined) {
      setTimeout(
        () => {
          res.writeHead(own.status, own.location !== undefined ? { location: own.location } : {});
          res.end(own.body ?? "");
        },
        Math.max(0, own.delayMs ?? 0),
      );
      return;
    }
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

/** An HTTPS front for an HTTP store, with a certificate the test authority signed. */
async function tlsFront(tls: { key: string; cert: string }, target: string): Promise<string> {
  const server = createHttps({ key: tls.key, cert: tls.cert }, (req, res) => {
    const [host, port] = target.split(":");
    const upstream = request(
      {
        host,
        port: Number(port),
        method: req.method,
        path: req.url,
        headers: req.headers,
      },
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
