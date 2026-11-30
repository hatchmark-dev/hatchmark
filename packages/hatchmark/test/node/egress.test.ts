import { createServer, request } from "node:http";
import { connect, createServer as createNet } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import { type EgressGuard, startEgressGuard } from "../../src/node/egress.js";
import { networkSettings } from "../../src/node/network.js";
import { closeFakes, testProxy } from "./ambient.fakes.js";

const closers: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const close of closers.splice(0)) await close();
  await closeFakes();
});

async function upstream(): Promise<string> {
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok " + req.url);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise((resolve) => server.close(() => resolve())));
  const address = server.address();
  return "127.0.0.1:" + (typeof address === "object" && address ? address.port : 0);
}

async function echo(): Promise<string> {
  const server = createNet((socket) => socket.pipe(socket));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise((resolve) => server.close(() => resolve())));
  const address = server.address();
  return "127.0.0.1:" + (typeof address === "object" && address ? address.port : 0);
}

async function guarded(allowed: string[]): Promise<EgressGuard> {
  const guard = await startEgressGuard(allowed);
  closers.push(() => guard.close());
  return guard;
}

function viaProxy(guard: EgressGuard, url: string): Promise<{ status: number; body: string }> {
  const [host, port] = guard.proxy.split(":");
  return new Promise((resolve, reject) => {
    const req = request(
      { host, port: Number(port), path: url, headers: { host: new URL(url).host } },
      (res) => {
        let body = "";
        res.on("data", (c) => {
          body += c;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function tunnel(guard: EgressGuard, authority: string): Promise<string> {
  const [host, port] = guard.proxy.split(":");
  return new Promise((resolve, reject) => {
    const socket = connect(Number(port), host, () => {
      socket.write("CONNECT " + authority + " HTTP/1.1\r\nHost: " + authority + "\r\n\r\n");
    });
    let seen = "";
    socket.on("data", (chunk) => {
      seen += chunk.toString();
      if (seen.includes("\r\n\r\n") && !seen.includes("ping")) {
        if (seen.startsWith("HTTP/1.1 200")) socket.write("ping");
        else {
          socket.end();
          resolve(seen.split("\r\n")[0] ?? "");
        }
      }
      if (seen.endsWith("ping")) {
        socket.end();
        resolve(seen.split("\r\n")[0] + " ping");
      }
    });
    socket.on("error", reject);
  });
}

describe("egress guard", () => {
  it("forwards plain HTTP to an allowed authority and refuses any other", async () => {
    const allowed = await upstream();
    const other = await upstream();
    const guard = await guarded([allowed]);
    expect(await viaProxy(guard, "http://" + allowed + "/a?b=1")).toEqual({
      status: 200,
      body: "ok /a?b=1",
    });
    expect((await viaProxy(guard, "http://" + other + "/a")).status).toBe(403);
    expect(guard.refused).toEqual([other]);
  });

  it("forwards plain HTTP under an allowed path prefix only, and tunnels to its host and port", async () => {
    const allowed = await upstream();
    const guard = await guarded([allowed + "/shop"]);
    expect(await viaProxy(guard, "http://" + allowed + "/shop/a.csv")).toEqual({
      status: 200,
      body: "ok /shop/a.csv",
    });
    expect((await viaProxy(guard, "http://" + allowed + "/shop?list-type=2")).status).toBe(200);
    expect((await viaProxy(guard, "http://" + allowed + "/shopping/a.csv")).status).toBe(403);
    expect((await viaProxy(guard, "http://" + allowed + "/other/a.csv")).status).toBe(403);
    expect((await viaProxy(guard, "http://" + allowed + "/shop/..%2Fother%2Fa.csv")).status).toBe(
      403,
    );
    expect((await viaProxy(guard, "http://" + allowed + "/shop/..%5cother/a.csv")).status).toBe(
      403,
    );
    expect(guard.refused).toEqual([
      allowed + "/shopping/a.csv",
      allowed + "/other/a.csv",
      allowed + "/shop/..%2Fother%2Fa.csv",
      allowed + "/shop/..%5cother/a.csv",
    ]);
    const tunnelled = await echo();
    expect(await tunnel(await guarded([tunnelled + "/shop"]), tunnelled)).toBe(
      "HTTP/1.1 200 Connection Established ping",
    );
  });

  it("tunnels CONNECT only to an allowed host and port", async () => {
    const allowed = await echo();
    const guard = await guarded([allowed]);
    expect(await tunnel(guard, allowed)).toBe("HTTP/1.1 200 Connection Established ping");
    const [host, port] = allowed.split(":");
    expect(await tunnel(guard, host + ":" + (Number(port) + 1))).toBe("HTTP/1.1 403 Forbidden");
    expect(await tunnel(guard, "example.com:443")).toBe("HTTP/1.1 403 Forbidden");
    expect(guard.refused).toEqual([host + ":" + (Number(port) + 1), "example.com:443"]);
  });

  it("matches host names without regard to case", async () => {
    const allowed = await upstream();
    const guard = await guarded([allowed.replace("127.0.0.1", "LOCALHOST")]);
    const local = allowed.replace("127.0.0.1", "localhost");
    expect((await viaProxy(guard, "http://" + local + "/x")).status).toBe(200);
  });
});

describe("egress guard for a store", () => {
  it("never connects to a link-local address, even one it was told to allow", async () => {
    const guard = await startEgressGuard(["169.254.169.254:80", "169.254.169.254:443"], undefined, {
      blockLinkLocal: true,
    });
    closers.push(() => guard.close());
    expect((await viaProxy(guard, "http://169.254.169.254/latest/meta-data/")).status).toBe(403);
    expect(await tunnel(guard, "169.254.169.254:443")).toBe("HTTP/1.1 403 Forbidden");
    expect(guard.refused).toEqual([
      "169.254.169.254:80 (a link-local address)",
      "169.254.169.254:443 (a link-local address)",
    ]);
  });
});

describe("egress guard with an upstream proxy", () => {
  const upstreamOf = (proxyUrl: string, noProxy = "", user = "") =>
    networkSettings({
      HTTPS_PROXY: proxyUrl.replace("http://", `http://${user}`),
      http_proxy: proxyUrl.replace("http://", `http://${user}`),
      NO_PROXY: noProxy,
    }).proxies;

  it("sends allowed plain HTTP to the upstream proxy as an absolute URL with its authorization", async () => {
    const allowed = await upstream();
    const corporate = await testProxy();
    const guard = await startEgressGuard([allowed], upstreamOf(corporate.url, "", "u:p@"));
    closers.push(() => guard.close());
    expect(await viaProxy(guard, `http://${allowed}/a?b=1`)).toEqual({
      status: 200,
      body: "ok /a?b=1",
    });
    expect(corporate.log).toEqual([
      {
        line: `GET http://${allowed}/a?b=1`,
        authorization: `Basic ${Buffer.from("u:p").toString("base64")}`,
      },
    ]);
  });

  it("tunnels an allowed CONNECT through the upstream proxy and never forwards a refused one", async () => {
    const allowed = await echo();
    const corporate = await testProxy();
    const guard = await startEgressGuard([allowed], upstreamOf(corporate.url));
    closers.push(() => guard.close());
    expect(await tunnel(guard, allowed)).toBe("HTTP/1.1 200 Connection Established ping");
    expect(await tunnel(guard, "example.com:443")).toBe("HTTP/1.1 403 Forbidden");
    expect(corporate.log.map((l) => l.line)).toEqual([`CONNECT ${allowed}`]);
  });

  it("sends plain HTTP through http_proxy and tunnels through HTTPS_PROXY, each only when set", async () => {
    const plain = await upstream();
    const tls = await echo();
    const forHttp = await testProxy();
    const forHttps = await testProxy();
    const both = await startEgressGuard(
      [plain, tls],
      networkSettings({ http_proxy: forHttp.url, HTTPS_PROXY: forHttps.url }).proxies,
    );
    closers.push(() => both.close());
    expect((await viaProxy(both, `http://${plain}/x`)).status).toBe(200);
    expect(await tunnel(both, tls)).toBe("HTTP/1.1 200 Connection Established ping");
    expect(forHttp.log.map((l) => l.line)).toEqual([`GET http://${plain}/x`]);
    expect(forHttps.log.map((l) => l.line)).toEqual([`CONNECT ${tls}`]);
    const httpOnly = await startEgressGuard(
      [plain, tls],
      networkSettings({ http_proxy: forHttp.url }).proxies,
    );
    closers.push(() => httpOnly.close());
    expect(await tunnel(httpOnly, tls)).toBe("HTTP/1.1 200 Connection Established ping");
    expect(forHttp.log).toHaveLength(1);
  });

  it("goes direct for a NO_PROXY destination", async () => {
    const allowed = await upstream();
    const corporate = await testProxy();
    const guard = await startEgressGuard([allowed], upstreamOf(corporate.url, "127.0.0.1"));
    closers.push(() => guard.close());
    expect((await viaProxy(guard, `http://${allowed}/x`)).status).toBe(200);
    expect(corporate.log).toEqual([]);
  });

  it("records why the upstream proxy refused a tunnel", async () => {
    const allowed = await echo();
    const corporate = await testProxy(() => 407);
    const guard = await startEgressGuard([allowed], upstreamOf(corporate.url));
    closers.push(() => guard.close());
    expect(await tunnel(guard, allowed)).toBe("HTTP/1.1 502 Bad Gateway");
    expect(guard.upstreamFailures).toEqual([
      `${corporate.url} answered CONNECT ${allowed} with 407`,
    ]);
  });
});
