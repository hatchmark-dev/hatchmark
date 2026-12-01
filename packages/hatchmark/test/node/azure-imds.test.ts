import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { run } from "../../src/cli/main.js";
import { ambientCredentials } from "../../src/node/credentials.js";
import { networkSettings } from "../../src/node/network.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";
import { closeFakes, fake } from "./ambient.fakes.js";

const SWEEP = process.env.HM_SWEEP === "full";

afterEach(async () => {
  vi.restoreAllMocks();
  await closeFakes();
});

const answer = (token: string, expiry: object = { expires_in: 3600 }) => ({
  body: JSON.stringify({ access_token: token, ...expiry }),
});
const envFor = (url: string): Record<string, string> => ({
  AZURE_POD_IDENTITY_AUTHORITY_HOST: url,
});
const resolve = (env: Record<string, string>, name = "orders") =>
  ambientCredentials({
    name,
    env,
    network: networkSettings(env),
    cloud: "azure",
    region: "us-east-1",
    chain: ["managed_identity"],
  });

async function rawService(handle: (req: IncomingMessage, res: ServerResponse) => void) {
  const seen: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers.metadata as string | undefined);
    handle(req, res);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((done) => server.close(() => done()));
    },
  };
}

describe("Azure managed identity through the instance metadata service", () => {
  it.each([400, 500, 200])("keeps no answer that carries no token (HTTP %s)", async (status) => {
    let recovered = false;
    const service = await fake((req) => {
      if (req.headers.metadata !== "true") return { status: 400 };
      if (recovered) return answer("fresh-token");
      return {
        status,
        body: JSON.stringify({
          error: "invalid_request",
          error_description: status === 400 ? "Identity not found" : "service unavailable",
        }),
      };
    });
    const env = envFor(service.url);
    await expect(resolve(env)).rejects.toMatchObject({
      code: "HM2053",
      message: expect.stringMatching(
        status === 400 ? /has no managed identity/ : /token request failed with/,
      ),
    });
    expect(service.log).toHaveLength(status === 500 ? 3 : 2);
    recovered = true;
    await expect(resolve(env, "refunds")).resolves.toMatchObject({ token: "fresh-token" });
  });

  it("keeps no unanswered probe, and gives the probe one second", async () => {
    let recovered = false;
    const service = await rawService((req, res) => {
      if (!recovered) return;
      if (req.headers.metadata !== "true") res.writeHead(400).end();
      else res.end(answer("fresh-token").body);
    });
    try {
      const env = envFor(service.url);
      const start = performance.now();
      await expect(resolve(env)).rejects.toMatchObject({
        code: "HM2053",
        message: expect.stringContaining("no answer"),
      });
      const elapsed = performance.now() - start;
      expect(elapsed).toBeGreaterThanOrEqual(900);
      expect(elapsed).toBeLessThan(2500);
      expect(service.seen).toEqual([undefined]);
      recovered = true;
      await expect(resolve(env, "refunds")).resolves.toMatchObject({ token: "fresh-token" });
    } finally {
      await service.close();
    }
  });

  it.each(["expires_in", "expires_on"])(
    "never hands a later source a token that %s says is about to expire",
    async (field) => {
      const epoch = 1_800_000_000_000;
      vi.spyOn(Date, "now").mockReturnValue(epoch);
      let tokens = 0;
      const service = await fake((req) => {
        if (req.headers.metadata !== "true") return { status: 400 };
        tokens += 1;
        if (tokens > 1) return answer("fresh-token");
        return answer("short-token", { [field]: field === "expires_in" ? 30 : epoch / 1000 + 30 });
      });
      const env = envFor(service.url);
      await expect(resolve(env)).resolves.toMatchObject({
        token: "short-token",
        expires: new Date(epoch + 30_000),
      });
      await expect(resolve(env, "refunds")).resolves.toMatchObject({ token: "fresh-token" });
    },
  );

  it.each([
    [3600, 60_000],
    [90, 30_000],
  ])(
    "refreshes a token that expires in %s s at its cache cutoff (%s ms)",
    async (seconds, cutoff) => {
      const receivedAt = 1_800_000_000_000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(receivedAt);
      let tokens = 0;
      const service = await fake((req) => {
        if (req.headers.metadata !== "true") return { status: 400 };
        tokens += 1;
        return tokens === 1
          ? answer("first-token", { expires_in: seconds })
          : answer("refreshed-token");
      });
      const env = envFor(service.url);
      await expect(resolve(env)).resolves.toMatchObject({
        token: "first-token",
        expires: new Date(receivedAt + seconds * 1000),
      });
      clock.mockReturnValue(receivedAt + cutoff - 1);
      await expect(resolve(env, "before-cutoff")).resolves.toMatchObject({ token: "first-token" });
      expect(tokens).toBe(1);
      clock.mockReturnValue(receivedAt + cutoff);
      await expect(resolve(env, "refunds")).resolves.toMatchObject({ token: "refreshed-token" });
      expect(tokens).toBe(2);
    },
  );

  it.each([{ expires_in: 0 }, { expires_on: 0 }, {}])(
    "keeps no token whose expiry is unknown (%o)",
    async (expiry) => {
      let tokens = 0;
      const service = await fake((req) => {
        if (req.headers.metadata !== "true") return { status: 400 };
        tokens += 1;
        return answer(`token-${tokens}`, expiry);
      });
      const env = envFor(service.url);
      await expect(resolve(env)).resolves.toMatchObject({ token: "token-1" });
      await expect(resolve(env, "refunds")).resolves.toMatchObject({ token: "token-2" });
    },
  );

  it("asks once per doctor run, even when the command's environment is reused", async () => {
    let tokens = 0;
    const validUntil = [4_070_908_800, 4_070_912_400];
    const service = await fake((req) =>
      req.headers.metadata === "true"
        ? answer("doctor-token", { expires_on: validUntil[tokens++] })
        : { status: 400 },
    );
    const root = await mkdtemp(path.join(tmpdir(), "hm-imds-"));
    try {
      const source = (container: string) => ({
        type: "csv",
        freshness: { through: "as_of" },
        path: `az://${container}/*.csv`,
        storage: { account: "shopdata", credentials: "ambient", chain: ["managed_identity"] },
      });
      await writeFile(
        path.join(root, "hatchmark.yaml"),
        toYaml({
          ...PROJECT_DEFAULTS,
          name: "Shop",
          sources: { orders: source("orders"), refunds: source("refunds") },
        }),
      );
      let output = "";
      const io = {
        stdout: (text: string) => {
          output += text;
        },
        stderr: (text: string) => {
          output += text;
        },
        cwd: root,
        env: { ...envFor(service.url), HOME: root },
        stdoutIsTTY: false,
        isAgent: async () => false,
      };
      const doctor = async () => {
        output = "";
        await run(["doctor", "--json"], io);
        expect(output).not.toContain("doctor-token");
        const checks = JSON.parse(output).checks as {
          name: string;
          status: string;
          detail: string;
        }[];
        return checks.filter((check) => check.name === "credentials");
      };
      const first = await doctor();
      const second = await doctor();
      expect(first.map((check) => check.status)).toEqual(["ok", "ok"]);
      expect(second.map((check) => check.status)).toEqual(["ok", "ok"]);
      expect(service.log).toHaveLength(4);
      expect(first[1]?.detail).toContain(new Date((validUntil[0] ?? 0) * 1000).toISOString());
      expect(second[1]?.detail).toContain(new Date((validUntil[1] ?? 0) * 1000).toISOString());
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("shares one request in flight, keeps clients, endpoints and runs apart, and asks again after 60 s", async () => {
    const epoch = 1_800_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(epoch);
    let count = 0;
    const make = (prefix: string) =>
      fake((req) => {
        if (req.headers.metadata !== "true") return { status: 400 };
        const client = new URL(req.url, "http://127.0.0.1").searchParams.get("client_id");
        count += 1;
        return answer(`${prefix}-${client ?? "system"}-${count}`);
      });
    const first = await make("first");
    const second = await make("second");
    const env: Record<string, string> = { ...envFor(first.url), AZURE_CLIENT_ID: "alpha" };
    const pair = await Promise.all([resolve(env, "orders"), resolve(env, "refunds")]);
    expect(pair).toMatchObject([{ token: "first-alpha-1" }, { token: "first-alpha-1" }]);
    expect(first.log).toHaveLength(2);
    await expect(resolve({ ...env })).resolves.toMatchObject({ token: "first-alpha-2" });
    env.AZURE_CLIENT_ID = "beta";
    await expect(resolve(env)).resolves.toMatchObject({ token: "first-beta-3" });
    env.AZURE_POD_IDENTITY_AUTHORITY_HOST = second.url;
    await expect(resolve(env)).resolves.toMatchObject({ token: "second-beta-4" });
    env.AZURE_POD_IDENTITY_AUTHORITY_HOST = first.url;
    env.AZURE_CLIENT_ID = "alpha";
    clock.mockReturnValue(epoch + 59_999);
    await expect(resolve(env)).resolves.toMatchObject({ token: "first-alpha-1" });
    clock.mockReturnValue(epoch + 60_000);
    await expect(resolve(env)).resolves.toMatchObject({ token: "first-alpha-5" });
  });

  it("retries a 429 directly, and gives each waiting source its own HM2053", async () => {
    const proxy = await fake(() => ({ status: 500 }));
    const service = await fake((req) =>
      req.headers.metadata !== "true"
        ? { status: 400 }
        : {
            status: 429,
            body: JSON.stringify({
              error: "temporarily_unavailable",
              error_description: "private-service-text",
            }),
          },
    );
    const env = { ...envFor(service.url), HTTP_PROXY: proxy.url, http_proxy: proxy.url };
    const replies = await Promise.allSettled([resolve(env, "orders"), resolve(env, "refunds")]);
    for (const [i, reply] of replies.entries()) {
      expect(reply).toMatchObject({ status: "rejected", reason: { code: "HM2053" } });
      if (reply.status !== "rejected") continue;
      expect(reply.reason.message).toContain(i === 0 ? '"orders"' : '"refunds"');
      expect(reply.reason.message).toContain("429 (temporarily_unavailable)");
      expect(reply.reason.message).not.toContain("private-service-text");
    }
    expect(service.log.map((req) => req.headers.metadata)).toEqual([undefined, "true", "true"]);
    expect(proxy.log).toHaveLength(0);
  });

  it("follows no redirect from the metadata service", async () => {
    const decoy = await fake(() => answer("decoy-token"));
    const service = await fake(() => ({
      status: 302,
      headers: { location: `${decoy.url}/metadata/identity/oauth2/token` },
    }));
    await expect(resolve(envFor(service.url))).rejects.toMatchObject({ code: "HM2053" });
    expect(decoy.log).toHaveLength(0);
  });

  it.skipIf(!SWEEP)(
    "asks once more when the token request goes unanswered for 5 s",
    async () => {
      const service = await rawService((req, res) => {
        if (req.headers.metadata !== "true") res.writeHead(400).end();
        else if (service.seen.length === 3) res.end(answer("fresh-token").body);
      });
      try {
        const start = performance.now();
        await expect(resolve(envFor(service.url))).resolves.toMatchObject({ token: "fresh-token" });
        expect(performance.now() - start).toBeGreaterThanOrEqual(4900);
        expect(service.seen).toEqual([undefined, "true", "true"]);
      } finally {
        await service.close();
      }
    },
    15_000,
  );

  it.skipIf(!SWEEP)(
    "fails each waiting source by its own name when the token never comes",
    async () => {
      const service = await rawService((req, res) => {
        if (req.headers.metadata !== "true") res.writeHead(400).end();
      });
      try {
        const names = ["orders", "refunds", "customers"];
        const env = envFor(service.url);
        const replies = await Promise.allSettled(names.map((name) => resolve(env, name)));
        for (const [i, reply] of replies.entries()) {
          expect(reply).toMatchObject({ status: "rejected", reason: { code: "HM2053" } });
          if (reply.status === "rejected") expect(reply.reason.message).toContain(`"${names[i]}"`);
        }
      } finally {
        await service.close();
      }
    },
    30_000,
  );
});
