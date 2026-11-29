import { createServer, request } from "node:http";
import { connect, type Socket } from "node:net";

/** A local HTTP proxy that forwards only to the given host:port authorities and refuses the rest. */
export interface EgressGuard {
  /** host:port to set as the proxy. */
  proxy: string;
  /** The authorities it refused, in order. */
  refused: string[];
  close(): Promise<void>;
}

const HOP = new Set(["proxy-connection", "proxy-authorization", "connection", "keep-alive"]);

const authorityOf = (host: string, port: string | number) => `${host}:${port}`.toLowerCase();

export async function startEgressGuard(allowed: readonly string[]): Promise<EgressGuard> {
  const allow = new Set(allowed.map((a) => a.toLowerCase()));
  const refused: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    let target: URL | undefined;
    try {
      target = new URL(req.url ?? "");
    } catch {}
    const authority =
      target?.protocol === "http:" ? authorityOf(target.hostname, target.port || 80) : undefined;
    if (target === undefined || authority === undefined || !allow.has(authority)) {
      refused.push(authority ?? String(req.url));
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
    if (colon < 0 || !Number.isInteger(port) || !allow.has(authority)) {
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
