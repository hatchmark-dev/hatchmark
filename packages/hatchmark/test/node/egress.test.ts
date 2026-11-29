import { createServer, request } from "node:http";
import { connect, createServer as createNet } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import { type EgressGuard, startEgressGuard } from "../../src/node/egress.js";

const closers: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const close of closers.splice(0)) await close();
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
