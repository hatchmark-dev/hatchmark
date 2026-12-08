import { execFile, execFileSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it, vi } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { createDatabaseStore } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";

vi.setConfig({ testTimeout: 120_000 });

const S3 = process.env.HM_TEST_S3_ENDPOINT;
const S3_KEY = process.env.HM_TEST_S3_KEY_ID ?? "";
const S3_SECRET = process.env.HM_TEST_S3_SECRET ?? "";
const GCS = process.env.HM_TEST_GCS_ENDPOINT;
const AZURE = process.env.HM_TEST_AZURE_CONNECTION;

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const csv = (rows: [number, string][]) =>
  `amount,ts\n${rows.map(([amount, ts]) => `${amount},${ts}`).join("\n")}\n`;

const total = (...files: [number, string][][]) =>
  String(files.flat().reduce((sum, [amount]) => sum + amount, 0));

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
    `http://${S3}/${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`,
  ]);
}

async function s3SettledOnStoreClock(bucket: string, key: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (Date.now() > deadline)
      throw new Error(`${key} did not settle on the store's clock in 30 s`);
    const { stdout: headers } = await promisify(execFile)("curl", [
      "-sfI",
      "--max-time",
      "5",
      "--aws-sigv4",
      "aws:amz:us-east-1:s3",
      "--user",
      `${S3_KEY}:${S3_SECRET}`,
      `http://${S3}/${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`,
    ]);
    const header = (name: string) =>
      Date.parse(new RegExp(`^${name}: (.*)$`, "im").exec(headers)?.[1]?.trim() ?? "");
    const modified = header("last-modified");
    const now = header("date");
    if (Number.isNaN(modified) || Number.isNaN(now)) {
      throw new Error(`${key} has no Last-Modified or Date header:\n${headers}`);
    }
    if (modified < now - 5000) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function gcsPut(bucket: string, key: string, body: string): Promise<void> {
  if (key === "") {
    await fetch(`http://${GCS}/storage/v1/b`, {
      method: "POST",
      body: JSON.stringify({ name: bucket }),
    });
    return;
  }
  const url = `http://${GCS}/upload/storage/v1/b/${bucket}/o?uploadType=media&name=${encodeURIComponent(key)}`;
  const response = await fetch(url, { method: "POST", body });
  expect(response.ok).toBe(true);
}

async function azurePut(container: string, key: string, body: string): Promise<void> {
  const fields = Object.fromEntries(
    (AZURE ?? "")
      .split(";")
      .filter((p) => p.includes("="))
      .map((p) => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)]),
  );
  const account = fields.AccountName ?? "";
  const resource = key === "" ? `/${container}` : `/${container}/${key}`;
  const query = key === "" ? "restype=container" : "";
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
      .map((h) => `${h}:${headers[h]}`)
      .join("\n"),
    `/${account}${new URL(fields.BlobEndpoint ?? "").pathname}${resource}${key === "" ? "\nrestype:container" : ""}`,
  ].join("\n");
  const signature = createHmac("sha256", Buffer.from(fields.AccountKey ?? "", "base64"))
    .update(canonical, "utf8")
    .digest("base64");
  const response = await fetch(
    `${fields.BlobEndpoint}${resource}${query === "" ? "" : `?${query}`}`,
    {
      method: "PUT",
      headers: {
        ...headers,
        ...(type === "" ? {} : { "Content-Type": type }),
        Authorization: `SharedKey ${account}:${signature}`,
      },
      ...(key === "" ? {} : { body }),
    },
  );
  expect(response.status, await response.text()).toBe(201);
}

async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "hm-storage-"));
  roots.push(dir);
  return dir;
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
    diagnostics: { code: string; severity: string; message: string }[];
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

const ambient = {
  AWS_ACCESS_KEY_ID: "AKIAAMBIENTAMBIENT00",
  AWS_SECRET_ACCESS_KEY: "ambient-secret",
  AWS_SESSION_TOKEN: "ambient-token",
  AWS_REGION: "eu-west-9",
  AWS_ENDPOINT_URL: "http://127.0.0.1:1",
  AZURE_STORAGE_CONNECTION_STRING:
    "DefaultEndpointsProtocol=http;AccountName=ambient;AccountKey=YQ==",
};

async function withAmbient<T>(work: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(ambient).map((k) => [k, process.env[k]]));
  Object.assign(process.env, ambient);
  try {
    return await work();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function spy(target: string | undefined, redirect?: (url: string) => string | undefined) {
  const log: string[] = [];
  const server = createServer((req, res) => {
    log.push(String(req.method) + " " + String(req.url));
    const location = redirect?.(String(req.url));
    if (location !== undefined || target === undefined) {
      res.writeHead(location === undefined ? 502 : 307, location === undefined ? {} : { location });
      res.end();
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
  servers.push(server);
  const address = server.address();
  return {
    endpoint: "127.0.0.1:" + (typeof address === "object" && address ? address.port : 0),
    log,
  };
}

const servers: Server[] = [];
afterAll(async () => {
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
});

async function withVariables<T>(vars: Record<string, string>, work: () => Promise<T>): Promise<T> {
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

const s3Storage = {
  key_id_env: "SHOP_KEY_ID",
  secret_env: "SHOP_SECRET",
  endpoint: S3,
  url_style: "path",
  use_ssl: false,
};
const s3Env = { SHOP_KEY_ID: S3_KEY, SHOP_SECRET: S3_SECRET };

describe.skipIf(S3 === undefined)("S3 sources", () => {
  const bucket = `hm-${randomUUID().slice(0, 8)}`;
  const january: [number, string][] = [
    [10, "2025-01-05"],
    [5, "2025-02-05"],
  ];
  const february: [number, string][] = [[7, "2025-02-09"]];

  it("sums every object a glob matches, cold, warm and --no-cache, ignoring ambient AWS and Azure variables", async () => {
    await s3Put(bucket, "", "");
    await s3Put(bucket, "sales/2025-01.csv", csv(january));
    await s3Put(bucket, "sales/2025-02.csv", csv(february));
    const root = await project({ path: `s3://${bucket}/sales/*.csv`, storage: s3Storage });
    await withAmbient(async () => {
      const cold = await command(root, ["build"], s3Env);
      const warm = await command(root, ["build"], s3Env);
      const fresh = await command(root, ["build", "--no-cache"], s3Env);
      expect([cold.code, warm.code, fresh.code], cold.out).toEqual([0, 0, 0]);
      expect([cold.kpi, warm.kpi, fresh.kpi]).toEqual(Array(3).fill(total(january, february)));
    });
  });

  it("keeps a read-only copy in a heartbeat folder, removes its downloads, and sweeps a killed command's", async () => {
    await s3Put(bucket, "kept/a.csv", csv(january));
    const root = await project({ path: `s3://${bucket}/kept/*.csv`, storage: s3Storage });
    const stateTmp = path.join(root, ".hatchmark", "tmp");
    const killed = path.join(stateTmp, "hatchmark-remote-killed");
    await mkdir(path.join(killed, "files"), { recursive: true });
    await writeFile(path.join(killed, "files", "0.csv"), "x");
    await writeFile(path.join(killed, "heartbeat"), "");
    const old = new Date(Date.now() - 11 * 60_000);
    await utimes(path.join(killed, "heartbeat"), old, old);
    const store = createDatabaseStore({ root, env: s3Env, readOnly: true });
    try {
      await store.copy("s", {
        type: "csv",
        path: `s3://${bucket}/kept/*.csv`,
        storage: s3Storage,
      } as never);
      const own = (await readdir(stateTmp)).filter((n) => n !== "hatchmark-remote-killed");
      expect(own).toHaveLength(1);
      const folder = path.join(stateTmp, own[0] as string);
      expect((await readdir(folder)).sort()).toEqual(["copies", "heartbeat"]);
      expect((await readdir(path.join(folder, "copies"))).sort()).toEqual([
        "s.parquet",
        "s.parquet.json",
      ]);
    } finally {
      await store.close();
    }
    expect(await readdir(stateTmp)).toEqual(["hatchmark-remote-killed"]);
    let out = "";
    const code = await cli(["data", "query", "SELECT sum(amount) AS total FROM s", "--cwd", root], {
      stdout: (t) => {
        out += t;
      },
      stderr: () => {},
      cwd: root,
      env: s3Env,
      stdoutIsTTY: false,
      isAgent: async () => false,
    });
    expect(code, out).toBe(0);
    expect(JSON.parse(out).rows).toEqual([[Number(total(january))]]);
    expect(await readdir(stateTmp)).toEqual([]);
  });

  it("reads an object again when it changes, even at the same size, and reuses the copy within max_age", async () => {
    await s3Put(bucket, "one/a.csv", csv([[10, "2025-01-05"]]));
    await s3SettledOnStoreClock(bucket, "one/a.csv");
    const root = await project({ path: `s3://${bucket}/one/a.csv`, storage: s3Storage });
    const aged = await project({
      path: `s3://${bucket}/one/a.csv`,
      storage: s3Storage,
      max_age: { hours: 1 },
    });
    expect((await command(root, ["build"], s3Env)).kpi).toBe("10");
    expect((await command(aged, ["build"], s3Env)).kpi).toBe("10");
    await s3Put(bucket, "one/a.csv", csv([[20, "2025-01-05"]]));
    expect((await command(root, ["build"], s3Env)).kpi).toBe("20");
    expect((await command(aged, ["build"], s3Env)).kpi).toBe("10");
    await s3Put(bucket, "one/a.csv", csv([[300, "2025-01-05"]]));
    expect((await command(root, ["build"], s3Env)).kpi).toBe("300");
    expect((await command(root, ["build", "--no-cache"], s3Env)).kpi).toBe("300");
  });

  it("reads a same-size rewrite in the same second as the listing, even with max_age", async () => {
    const aged = await project({
      path: `s3://${bucket}/racy/a.csv`,
      storage: s3Storage,
      max_age: { hours: 1 },
    });
    await s3Put(bucket, "racy/a.csv", csv([[100, "2025-01-05"]]));
    expect((await command(aged, ["build"], s3Env)).kpi).toBe("100");
    await s3Put(bucket, "racy/a.csv", csv([[200, "2025-01-05"]]));
    expect((await command(aged, ["build"], s3Env)).kpi).toBe("200");
  });

  it("reads hive partition folders as columns, as DuckDB reads the objects directly", async () => {
    await s3Put(bucket, "hive/region=US/a.csv", csv([[10, "2025-01-05"]]));
    await s3Put(
      bucket,
      "hive/region=EU/a.csv",
      csv([
        [5, "2025-01-06"],
        [7, "2025-02-06"],
      ]),
    );
    const root = await project({ path: `s3://${bucket}/hive/*/*.csv`, storage: s3Storage });
    await writeFile(
      path.join(root, "metrics", "regions.yaml"),
      toYaml({
        label: "Regions",
        format: { type: "number" },
        better: "up",
        type: "aggregate",
        table: "s",
        aggregate: "count_distinct",
        column: "region",
        time: "ts",
      }),
    );
    await writeFile(
      path.join(root, "dashboards", "t.yaml"),
      toYaml({
        title: "T",
        period: { asOf: "2025-03-01", range: "all_time", compare: "none" },
        blocks: [{ type: "kpi", id: "k", metric: "regions" }],
      }),
    );
    const built = await command(root, ["build"], s3Env);
    expect(built.code, built.out).toBe(0);
    expect(built.kpi).toBe("2");
  });

  it("never follows a redirect off the configured endpoint", async () => {
    await s3Put(bucket, "", "").catch(() => undefined);
    await s3Put(bucket, "redirect/a.csv", csv([[10, "2025-01-05"]]));
    const other = await spy(S3);
    const front = await spy(S3, (url) =>
      url.includes("/redirect/a.csv") && !url.includes("list-type")
        ? "http://" + other.endpoint + url
        : undefined,
    );
    const root = await project({
      path: `s3://${bucket}/redirect/*.csv`,
      storage: { ...s3Storage, endpoint: front.endpoint },
    });
    const built = await command(root, ["build"], s3Env);
    expect(built.code).not.toBe(0);
    expect(built.errors.map((e) => e.code + " " + e.message).join(" ")).toContain(
      "the store sent the request on to " +
        other.endpoint +
        ", and Hatchmark reaches only the configured endpoint",
    );
    expect(front.log.some((l) => l.includes("/redirect/a.csv"))).toBe(true);
    expect(other.log).toEqual([]);
  });

  it("never follows a redirect to another bucket on the same endpoint", async () => {
    const elsewhere = `hm-${randomUUID().slice(0, 8)}`;
    await s3Put(bucket, "", "").catch(() => undefined);
    await s3Put(elsewhere, "", "");
    await s3Put(bucket, "moved/a.csv", csv([[10, "2025-01-05"]]));
    await s3Put(elsewhere, "moved/a.csv", csv([[999, "2025-01-05"]]));
    const front: { endpoint: string; log: string[] } = await spy(S3, (url) =>
      url.startsWith(`/${bucket}/moved/a.csv`)
        ? "http://" + front.endpoint + url.replace(`/${bucket}/`, `/${elsewhere}/`)
        : undefined,
    );
    const root = await project({
      path: `s3://${bucket}/moved/*.csv`,
      storage: { ...s3Storage, endpoint: front.endpoint },
    });
    const built = await command(root, ["build"], s3Env);
    expect(built.code).not.toBe(0);
    expect(built.errors.map((e) => e.code + " " + e.message).join(" ")).toContain(
      "the store sent the request on to " +
        front.endpoint +
        `/${elsewhere}/moved/a.csv, outside the source's bucket, and Hatchmark reads only that bucket`,
    );
    expect(front.log.some((l) => l.includes(`/${elsewhere}/`))).toBe(false);
  });

  it("keeps DuckDB from reading the process's proxy variables itself, NO_PROXY included", async () => {
    await s3Put(bucket, "", "").catch(() => undefined);
    await s3Put(bucket, "proxied/a.csv", csv([[10, "2025-01-05"]]));
    const sink = await spy(undefined);
    const other = await spy(S3);
    const front = await spy(S3, (url) =>
      url.includes("/proxied/a.csv") && !url.includes("list-type")
        ? "http://" + other.endpoint + url
        : undefined,
    );
    const proxy = "http://" + sink.endpoint;
    const variables = {
      HTTP_PROXY: proxy,
      http_proxy: proxy,
      HTTPS_PROXY: proxy,
      https_proxy: proxy,
      ALL_PROXY: proxy,
      all_proxy: proxy,
    };
    const root = await project({ path: `s3://${bucket}/proxied/*.csv`, storage: s3Storage });
    const built = await withVariables(variables, () => command(root, ["build"], s3Env));
    expect(built.code, built.out).toBe(0);
    expect(built.kpi).toBe("10");
    const bypass = await project({
      path: `s3://${bucket}/proxied/*.csv`,
      storage: { ...s3Storage, endpoint: front.endpoint },
    });
    const redirected = await withVariables({ ...variables, NO_PROXY: "*", no_proxy: "*" }, () =>
      command(bypass, ["build"], s3Env),
    );
    expect(redirected.code).not.toBe(0);
    expect(other.log).toEqual([]);
    expect(sink.log).toEqual([]);
  });

  it("warns in check and stops the build with HM2047 when a named variable is unset or empty", async () => {
    const root = await project({ path: `s3://${bucket}/sales/*.csv`, storage: s3Storage });
    const checked = await command(root, ["check"], { SHOP_KEY_ID: S3_KEY });
    expect(checked.warnings.map((d) => d.code)).toEqual(["HM2047"]);
    expect(checked.warnings[0]?.message).toContain("SHOP_SECRET");
    const built = await withAmbient(() =>
      command(root, ["build"], { SHOP_KEY_ID: S3_KEY, SHOP_SECRET: "" }),
    );
    expect(built.errors.map((d) => d.code)).toEqual(["HM2047"]);
  });

  it("stops with HM2048 for a wrong secret and for a path nothing matches, never printing the secret", async () => {
    const root = await project({ path: `s3://${bucket}/sales/*.csv`, storage: s3Storage });
    const secret = `wrong-${randomUUID()}`;
    const denied = await command(root, ["build"], { SHOP_KEY_ID: S3_KEY, SHOP_SECRET: secret });
    expect(denied.errors.map((d) => d.code)).toEqual(["HM2048"]);
    expect(denied.out).not.toContain(secret);
    expect(denied.out).not.toContain(S3_SECRET);
    const none = await project({ path: `s3://${bucket}/nothing/*.csv`, storage: s3Storage });
    const missing = await command(none, ["build"], s3Env);
    expect(missing.errors.map((d) => d.code)).toEqual(["HM2048"]);
    expect(missing.out).not.toContain(S3_SECRET);
  });

  it("leaves no download behind outside the cache, and one copy per source", async () => {
    const root = await project({ path: `s3://${bucket}/sales/*.csv`, storage: s3Storage });
    expect((await command(root, ["build"], s3Env)).code).toBe(0);
    const config = path.join(root, "hatchmark.yaml");
    await writeFile(
      config,
      (await readFile(config, "utf8")).replace("sales/*.csv", "sales/2025-0*.csv"),
    );
    expect((await command(root, ["build"], s3Env)).kpi).toBe("22");
    const copies = await readdirSafe(path.join(root, ".hatchmark", "cache", "v1", "s"));
    expect(copies.filter((f) => f.startsWith("s.r")).length).toBe(2);
    const tmp = await readdirSafe(path.join(root, ".hatchmark", "tmp"));
    expect(tmp.filter((f) => f.startsWith("hatchmark-remote-"))).toEqual([]);
  });
});

async function readdirSafe(dir: string): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  return readdir(dir).catch(() => []);
}

describe.skipIf(GCS === undefined)("GCS sources", () => {
  it("sums every object a glob matches", async () => {
    const bucket = `hm-${randomUUID().slice(0, 8)}`;
    const rows: [number, string][] = [
      [4, "2025-01-05"],
      [6, "2025-02-05"],
    ];
    await gcsPut(bucket, "", "");
    await gcsPut(bucket, "sales/a.csv", csv(rows));
    await gcsPut(bucket, "sales/b.csv", csv([[1, "2025-02-07"]]));
    const root = await project({
      path: `gs://${bucket}/sales/*.csv`,
      storage: { key_id_env: "GCS_KEY", secret_env: "GCS_SECRET", endpoint: GCS, use_ssl: false },
    });
    const built = await withAmbient(() =>
      command(root, ["build"], { GCS_KEY: "hmac-key", GCS_SECRET: "hmac-secret" }),
    );
    expect(built.code, built.out).toBe(0);
    expect(built.kpi).toBe(total(rows, [[1, ""]]));
  });
});

describe.skipIf(AZURE === undefined)("Azure sources", () => {
  it("sums every blob a glob matches", async () => {
    const container = `hm-${randomUUID().slice(0, 8)}`;
    const rows: [number, string][] = [
      [3, "2025-01-05"],
      [8, "2025-02-05"],
    ];
    await azurePut(container, "", "");
    await azurePut(container, "sales/a.csv", csv(rows));
    const root = await project({
      path: `az://${container}/sales/*.csv`,
      storage: { connection_string_env: "SHOP_AZURE" },
    });
    const built = await withAmbient(() => command(root, ["build"], { SHOP_AZURE: AZURE ?? "" }));
    expect(built.code, built.out).toBe(0);
    expect(built.kpi).toBe(total(rows));
  });

  it("names BlobEndpoint when the connection string does not write it as an http(s) URL", async () => {
    const root = await project({
      path: "az://shop/sales/*.csv",
      storage: { connection_string_env: "SHOP_AZURE" },
    });
    const host = /BlobEndpoint=https?:\/\/([^;]+)/.exec(AZURE ?? "")?.[1] ?? "";
    for (const blob of [host, "ftp://" + host, "//" + host, "https://"]) {
      const connection = (AZURE ?? "").replace(/BlobEndpoint=[^;]+/, "BlobEndpoint=" + blob);
      const built = await command(root, ["build"], { SHOP_AZURE: connection });
      expect(
        built.errors.map((e) => e.code + " " + e.message),
        blob,
      ).toEqual([
        'HM2015 the connection string in SHOP_AZURE for cloud storage source "s" sets BlobEndpoint to a value that is not an http:// or https:// URL',
      ]);
    }
  });

  it("never follows a redirect off the blob endpoint, whatever the proxy variables say", async () => {
    const container = `hm-${randomUUID().slice(0, 8)}`;
    await azurePut(container, "", "");
    await azurePut(container, "sales/a.csv", csv([[3, "2025-01-05"]]));
    const blob = /BlobEndpoint=http:\/\/([^/;]+)/.exec(AZURE ?? "")?.[1] ?? "";
    const other = await spy(blob);
    const front = await spy(blob, (url) =>
      url.includes("/sales/a.csv") && !url.includes("comp=list")
        ? "http://" + other.endpoint + url
        : undefined,
    );
    const sink = await spy(undefined);
    const root = await project({
      path: `az://${container}/sales/*.csv`,
      storage: { connection_string_env: "SHOP_AZURE" },
    });
    const connection = (AZURE ?? "").replace(blob, front.endpoint);
    const proxy = "http://" + sink.endpoint;
    const built = await withVariables(
      {
        HTTP_PROXY: proxy,
        http_proxy: proxy,
        HTTPS_PROXY: proxy,
        ALL_PROXY: proxy,
        NO_PROXY: "*",
        no_proxy: "*",
      },
      () => command(root, ["build"], { SHOP_AZURE: connection }),
    );
    expect(front.log.length).toBeGreaterThan(0);
    expect(other.log).toEqual([]);
    expect(sink.log).toEqual([]);
    expect(built.code).not.toBe(0);
  });
});
