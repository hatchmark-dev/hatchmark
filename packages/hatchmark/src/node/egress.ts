import { createServer, request } from "node:http";
import { connect, type Socket } from "node:net";

/**
 * A local HTTP proxy that forwards only to the allowed destinations and refuses the rest. A
 * destination is host:port, or host:port/prefix to allow only paths at or below /prefix in plain
 * HTTP requests; a CONNECT tunnel to host:port is allowed by either, since its paths are encrypted.
 */
export interface EgressGuard {
  /** host:port to set as the proxy. */
  proxy: string;
  /** The authorities it refused, in order. */
  refused: string[];
  close(): Promise<void>;
}

const HOP = new Set(["proxy-connection", "proxy-authorization", "connection", "keep-alive"]);

const authorityOf = (host: string, port: string | number) => `${host}:${port}`.toLowerCase();

const underPrefix = (path: string, prefix: string) =>
  !/%2f|%5c/i.test(path) &&
  (path === prefix || path.startsWith(prefix + "/") || path.startsWith(prefix + "?"));

export async function startEgressGuard(allowed: readonly string[]): Promise<EgressGuard> {
  const rules = allowed.map((destination) => {
    const slash = destination.indexOf("/");
    return slash < 0
      ? { authority: destination.toLowerCase() }
      : { authority: destination.slice(0, slash).toLowerCase(), prefix: destination.slice(slash) };
  });
  const tunnels = new Set(rules.map((r) => r.authority));
  const refused: string[] = [];
  const sockets = new Set<Socket>();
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
    const upstream = request(
      {
        host: target.hostname.replace(/^\[|\]$/g, ""),
        port: Number(target.port || 80),
        method: req.method,
        path: `${target.pathname}${target.search}`,
        headers,
      },
      (reply) => {
        res.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(res);
      },
    );
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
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
    const upstream = connect(port, host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    sockets.add(upstream);
    upstream.on("close", () => sockets.delete(upstream));
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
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
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
