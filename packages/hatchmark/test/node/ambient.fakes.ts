import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, request, type Server } from "node:http";
import { createServer as createHttps } from "node:https";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

/** A request a fake server saw. */
export interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

type Handler = (req: Seen) => { status?: number; body?: string; headers?: Record<string, string> };

const servers: { close(): Promise<void> }[] = [];

export async function closeFakes(): Promise<void> {
  for (const server of servers.splice(0)) await server.close();
}

const portOf = (server: Server) => {
  const address = server.address();
  return typeof address === "object" && address !== null ? address.port : 0;
};

function track(server: Server) {
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  servers.push({
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  });
}

function serve(handler: Handler, log: Seen[]) {
  return (req: IncomingMessage, res: import("node:http").ServerResponse) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const seen = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body };
      log.push(seen);
      const answer = handler(seen);
      res.writeHead(answer.status ?? 200, answer.headers ?? {});
      res.end(answer.body ?? "");
    });
  };
}

/** An HTTP server on 127.0.0.1 that answers with handler and logs every request. */
export async function fake(handler: Handler): Promise<{ url: string; host: string; log: Seen[] }> {
  const log: Seen[] = [];
  const server = createServer(serve(handler, log));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  track(server);
  return { url: `http://127.0.0.1:${portOf(server)}`, host: `127.0.0.1:${portOf(server)}`, log };
}

/** A certificate authority and a server certificate for 127.0.0.1 and localhost it signed. */
export async function certificates(names: string[] = []): Promise<{
  dir: string;
  ca: string;
  key: string;
  cert: string;
}> {
  const dir = await mkdtemp(path.join(tmpdir(), "hm-tls-"));
  servers.push({ close: () => rm(dir, { recursive: true, force: true }) });
  const at = (file: string) => path.join(dir, file);
  const openssl = (...args: string[]) => execFileSync("openssl", args, { stdio: "pipe" });
  openssl(
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    at("ca.key"),
    "-out",
    at("ca.pem"),
    "-days",
    "2",
    "-subj",
    "/CN=Hatchmark Test CA",
  );
  openssl(
    "req",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    at("server.key"),
    "-out",
    at("server.csr"),
    "-subj",
    "/CN=localhost",
  );
  await writeFile(
    at("ext.cnf"),
    `subjectAltName=${["IP:127.0.0.1", "DNS:localhost", ...names.map((n) => `DNS:${n}`)].join(",")}\n`,
  );
  openssl(
    "x509",
    "-req",
    "-in",
    at("server.csr"),
    "-CA",
    at("ca.pem"),
    "-CAkey",
    at("ca.key"),
    "-CAcreateserial",
    "-out",
    at("server.pem"),
    "-days",
    "2",
    "-extfile",
    at("ext.cnf"),
  );
  return {
    dir,
    ca: at("ca.pem"),
    key: await readFile(at("server.key"), "utf8"),
    cert: await readFile(at("server.pem"), "utf8"),
  };
}

/** An HTTPS server on 127.0.0.1 with a certificate the authority of tls signed. */
export async function fakeTls(
  tls: { key: string; cert: string },
  handler: Handler,
): Promise<{ url: string; host: string; log: Seen[] }> {
  const log: Seen[] = [];
  const server = createHttps({ key: tls.key, cert: tls.cert }, serve(handler, log));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  track(server);
  return { url: `https://127.0.0.1:${portOf(server)}`, host: `127.0.0.1:${portOf(server)}`, log };
}

/**
 * An HTTP forward proxy standing in for a corporate one: it forwards absolute-URI requests and
 * CONNECT tunnels, logs each as "GET http://..." or "CONNECT host:port" with the
 * Proxy-Authorization it got, and refuses every request with refuse's status when it returns one.
 */
export async function testProxy(refuse?: (target: string) => number | undefined) {
  const log: { line: string; authorization: string | undefined }[] = [];
  const server = createServer((req, res) => {
    const line = `${req.method} ${req.url}`;
    log.push({ line, authorization: req.headers["proxy-authorization"] });
    const status = refuse?.(String(req.url));
    if (status !== undefined) {
      res.writeHead(status, status === 407 ? { "proxy-authenticate": "Basic" } : {});
      res.end();
      return;
    }
    const target = new URL(String(req.url));
    const headers = { ...req.headers };
    delete headers["proxy-authorization"];
    const upstream = request(
      {
        host: target.hostname,
        port: Number(target.port || 80),
        method: req.method,
        path: target.pathname + target.search,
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
  server.on("connect", (req, client: Socket, head: Buffer) => {
    log.push({ line: `CONNECT ${req.url}`, authorization: req.headers["proxy-authorization"] });
    const status = refuse?.(String(req.url));
    if (status !== undefined) {
      client.end(`HTTP/1.1 ${status} Refused\r\n\r\n`);
      return;
    }
    const authority = String(req.url);
    const colon = authority.lastIndexOf(":");
    const upstream = connect(Number(authority.slice(colon + 1)), authority.slice(0, colon), () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  track(server);
  return { url: `http://127.0.0.1:${portOf(server)}`, log };
}

/** An EC2 instance metadata service that hands out keys for role over IMDSv2 only. */
export function imds(
  role: string,
  keys: { AccessKeyId: string; SecretAccessKey: string; Token: string; Expiration?: string },
) {
  return fake((req) => {
    if (req.method === "PUT" && req.url === "/latest/api/token") return { body: "imds-session" };
    if (req.headers["x-aws-ec2-metadata-token"] !== "imds-session") return { status: 401 };
    if (req.url === "/latest/meta-data/iam/security-credentials/") return { body: role };
    if (req.url === `/latest/meta-data/iam/security-credentials/${role}`) {
      return {
        body: JSON.stringify({
          Code: "Success",
          Type: "AWS-HMAC",
          Expiration: "2099-01-01T00:00:00Z",
          ...keys,
        }),
      };
    }
    return { status: 404 };
  });
}
