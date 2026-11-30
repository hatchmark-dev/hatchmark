import { lookup as dnsLookup } from "node:dns";
import { Agent, createServer, request } from "node:http";
import { connect, type LookupFunction, type Socket } from "node:net";
import { isLinkLocal, type Proxies } from "./network.js";

/**
 * A local HTTP proxy that forwards only to the allowed destinations and refuses the rest. A
 * destination is host:port, or host:port/prefix to allow only paths at or below /prefix in plain
 * HTTP requests; a CONNECT tunnel to host:port is allowed by either, since its paths are encrypted.
 * Allowed plain HTTP requests go through the upstream http proxy and CONNECT tunnels through the
 * https one, unless the destination bypasses it.
 */
export interface EgressGuard {
  /** host:port to set as the proxy. */
  proxy: string;
  /** The authorities it refused, in order. */
  refused: string[];
  /** Why the upstream proxy did not carry an allowed request, in order. */
  upstreamFailures: string[];
  close(): Promise<void>;
}

/**
 * An HTTP agent that never takes a proxy from the environment. Node's global agent does under
 * --use-env-proxy or NODE_USE_ENV_PROXY, which would send Hatchmark's direct routes to that proxy.
 */
export const directAgent = new Agent();

const HOP = new Set(["proxy-connection", "proxy-authorization", "connection", "keep-alive"]);

const authorityOf = (host: string, port: string | number) => `${host}:${port}`.toLowerCase();

const underPrefix = (path: string, prefix: string) =>
  !/%2f|%5c/i.test(path) &&
  (path === prefix || path.startsWith(prefix + "/") || path.startsWith(prefix + "?"));

const HEAD_LIMIT = 64 * 1024;

export async function startEgressGuard(
  allowed: readonly string[],
  upstream: Proxies = {},
  options: { blockLinkLocal?: boolean } = {},
): Promise<EgressGuard> {
  const lookupOutside: LookupFunction = (hostname, lookupOptions, callback) =>
    dnsLookup(hostname, { ...lookupOptions, all: true }, (error, addresses) => {
      if (error !== null) return callback(error, "", 0);
      if (addresses.some((a) => isLinkLocal(a.address))) {
        refused.push(`${hostname} (a link-local address)`);
        return callback(
          Object.assign(new Error(`${hostname} is a link-local address`), { code: "EACCES" }),
          "",
          0,
        );
      }
      if (lookupOptions.all === true) return callback(null, addresses);
      const first = addresses[0];
      return callback(null, first?.address ?? "", first?.family ?? 4);
    });
  const direct = (host: string) =>
    options.blockLinkLocal === true ? (isLinkLocal(host) ? "refuse" : "guarded") : "plain";
  const rules = allowed.map((destination) => {
    const slash = destination.indexOf("/");
    return slash < 0
      ? { authority: destination.toLowerCase() }
      : { authority: destination.slice(0, slash).toLowerCase(), prefix: destination.slice(slash) };
  });
  const tunnels = new Set(rules.map((r) => r.authority));
  const refused: string[] = [];
  const upstreamFailures: string[] = [];
  const sockets = new Set<Socket>();
  const via = (scheme: keyof Proxies, host: string, port: number) => {
    const proxy = upstream[scheme];
    return proxy !== undefined && !proxy.bypass(host, port) ? proxy : undefined;
  };
  const server = createServer((req, res) => {
    let target: URL | undefined;
    try {
      target = new URL(req.url ?? "");
    } catch {}
    const authority =
      target?.protocol === "http:" ? authorityOf(target.hostname, target.port || 80) : undefined;
    const allowed =
      target !== undefined &&
      rules.some(
        (r) =>
          r.authority === authority &&
          (r.prefix === undefined || underPrefix(target.pathname, r.prefix)),
      );
    if (target === undefined || authority === undefined || !allowed) {
      refused.push(
        target !== undefined && authority !== undefined && tunnels.has(authority)
          ? authority + target.pathname
          : (authority ?? String(req.url)),
      );
      res.writeHead(403, { connection: "close" });
      res.end();
      return;
    }
    const headers = Object.fromEntries(
      Object.entries(req.headers).filter(([name]) => !HOP.has(name.toLowerCase())),
    );
    const host = target.hostname.replace(/^\[|\]$/g, "");
    const port = Number(target.port || 80);
    const proxy = via("http", host, port);
    if (proxy !== undefined && "problem" in proxy) {
      upstreamFailures.push(proxy.problem);
      res.writeHead(502, { connection: "close" });
      res.end();
      return;
    }
    const mode = direct(host);
    if (proxy === undefined && mode === "refuse") {
      refused.push(`${authority} (a link-local address)`);
      res.writeHead(403, { connection: "close" });
      res.end();
      return;
    }
    const upstreamRequest = request(
      proxy === undefined
        ? {
            agent: directAgent,
            host,
            port,
            method: req.method,
            path: `${target.pathname}${target.search}`,
            headers,
            ...(mode === "guarded" ? { lookup: lookupOutside } : {}),
          }
        : {
            agent: directAgent,
            host: proxy.host,
            port: proxy.port,
            method: req.method,
            path: target.href,
            headers: {
              ...headers,
              ...(proxy.authorization !== undefined
                ? { "proxy-authorization": proxy.authorization }
                : {}),
            },
          },
      (reply) => {
        if (proxy !== undefined && reply.statusCode === 407) {
          upstreamFailures.push(
            `${proxy.label} asked for proxy authentication (407) for ${authority}`,
          );
        }
        res.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(res);
      },
    );
    upstreamRequest.on("socket", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    upstreamRequest.on("error", (error) => {
      if (proxy !== undefined)
        upstreamFailures.push(`cannot reach ${proxy.label}: ${error.message}`);
      res.destroy();
    });
    req.pipe(upstreamRequest);
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("connect", (req, client: Socket, head: Buffer) => {
    const authority = (req.url ?? "").toLowerCase();
    const colon = authority.lastIndexOf(":");
    const host = authority.slice(0, colon).replace(/^\[|\]$/g, "");
    const port = Number(authority.slice(colon + 1));
    if (colon < 0 || !Number.isInteger(port) || !tunnels.has(authority)) {
      refused.push(authority);
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const proxy = via("https", host, port);
    if (proxy !== undefined && "problem" in proxy) {
      upstreamFailures.push(proxy.problem);
      client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      return;
    }
    const splice = (upstreamSocket: Socket, rest: Buffer) => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (rest.length > 0) client.write(rest);
      if (head.length > 0) upstreamSocket.write(head);
      upstreamSocket.pipe(client);
      client.pipe(upstreamSocket);
    };
    const fail = (reason: string) => {
      upstreamFailures.push(reason);
      client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      upstreamSocket.destroy();
    };
    if (proxy === undefined && direct(host) === "refuse") {
      refused.push(`${authority} (a link-local address)`);
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const upstreamSocket = connect(
      {
        port: proxy?.port ?? port,
        host: proxy?.host ?? host,
        ...(proxy === undefined && direct(host) === "guarded" ? { lookup: lookupOutside } : {}),
      },
      () => {
        if (proxy === undefined) {
          splice(upstreamSocket, Buffer.alloc(0));
          return;
        }
        upstreamSocket.write(
          `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${
            proxy.authorization !== undefined
              ? `Proxy-Authorization: ${proxy.authorization}\r\n`
              : ""
          }\r\n`,
        );
        let answer = Buffer.alloc(0);
        const onData = (chunk: Buffer) => {
          answer = Buffer.concat([answer, chunk]);
          const end = answer.indexOf("\r\n\r\n");
          if (end < 0) {
            if (answer.length > HEAD_LIMIT) {
              upstreamSocket.off("data", onData);
              fail(`${proxy.label} sent an answer to CONNECT ${authority} that is not HTTP`);
            }
            return;
          }
          upstreamSocket.off("data", onData);
          const status = /^HTTP\/1\.[01] (\d{3})[^\r]*/.exec(answer.toString("latin1"));
          if (status?.[1] !== "200") {
            fail(
              `${proxy.label} answered CONNECT ${authority} with ${status?.[1] ?? "something that is not HTTP"}`,
            );
            return;
          }
          splice(upstreamSocket, answer.subarray(end + 4));
        };
        upstreamSocket.on("data", onData);
      },
    );
    sockets.add(upstreamSocket);
    upstreamSocket.on("close", () => sockets.delete(upstreamSocket));
    upstreamSocket.on("error", (error) => {
      if (proxy !== undefined)
        upstreamFailures.push(`cannot reach ${proxy.label}: ${error.message}`);
      client.destroy();
    });
    client.on("error", () => upstreamSocket.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    proxy: `127.0.0.1:${port}`,
    refused,
    upstreamFailures,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
