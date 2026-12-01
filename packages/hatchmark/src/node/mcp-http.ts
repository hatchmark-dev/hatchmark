import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  createMcpHandler,
  localhostAllowedOrigins,
  originValidationResponse,
} from "@modelcontextprotocol/server";
import { createHatchmarkServer, type McpHost } from "../mcp/index.js";

export const MCP_PATH = "/mcp";
export const TOKENS_ENV = "HATCHMARK_TOKENS";
export const MCP_TOKENS_ENV = "HATCHMARK_MCP_TOKENS";
const MIN_TOKEN_LENGTH = 32;
const TOKEN_NAME = /^[A-Za-z0-9_.-]{1,31}$/;
const B64TOKEN = /^[A-Za-z0-9\-._~+/]+=*$/;

export interface McpToken {
  name: string;
  digest: Buffer;
}

const digest = (text: string) => createHash("sha256").update(text).digest();

/** Parses name=token pairs, comma separated. Problems name the entry, never its token. */
export function parseMcpTokens(text: string | undefined): McpToken[] | string {
  const tokens: McpToken[] = [];
  for (const [index, raw] of (text ?? "").split(",").entries()) {
    const item = raw.trim();
    if (item === "") continue;
    const eq = item.indexOf("=");
    const name = eq === -1 ? "" : item.slice(0, eq).trim();
    const token = eq === -1 ? "" : item.slice(eq + 1).trim();
    if (!TOKEN_NAME.test(name))
      return `entry ${index + 1} must be name=token, with a name of up to 31 letters, digits, dots, dashes or underscores, such as alice=<token>`;
    if (!B64TOKEN.test(token))
      return `entry ${index + 1}'s token may use only letters, digits and - . _ ~ + / (with = only at the end), as a bearer token must; separate entries with commas`;
    if (token.length < MIN_TOKEN_LENGTH)
      return `entry ${index + 1}'s token is shorter than ${MIN_TOKEN_LENGTH} characters; generate one with openssl rand -hex 32`;
    if (tokens.some((t) => t.name === name))
      return `entry ${index + 1} reuses the name of an earlier entry`;
    const hashed = digest(token);
    if (tokens.some((t) => timingSafeEqual(t.digest, hashed)))
      return `entry ${index + 1}'s token is the same as an earlier entry's`;
    tokens.push({ name, digest: hashed });
  }
  return tokens;
}

function bearerName(header: string | undefined, tokens: readonly McpToken[]): string | undefined {
  const match = /^Bearer[ \t]+([A-Za-z0-9\-._~+/]+=*)[ \t]*$/i.exec(header ?? "");
  if (match === null) return undefined;
  const hashed = digest(match[1] as string);
  let found: string | undefined;
  for (const token of tokens) if (timingSafeEqual(token.digest, hashed)) found = token.name;
  return found;
}

function webRequest(req: IncomingMessage, signal: AbortSignal): Request {
  const headers = new Headers();
  for (let i = 0; i + 1 < req.rawHeaders.length; i += 2)
    headers.append(req.rawHeaders[i] as string, req.rawHeaders[i + 1] as string);
  const method = req.method ?? "GET";
  const body = method === "GET" || method === "HEAD" ? undefined : Readable.toWeb(req);
  return new Request(new URL(req.url ?? MCP_PATH, "http://localhost"), {
    method,
    headers,
    signal,
    ...(body === undefined ? {} : { body: body as ReadableStream, duplex: "half" }),
  } as RequestInit);
}

function isSerializedOrigin(origin: string): boolean {
  if (!URL.canParse(origin)) return false;
  return new URL(origin).origin === origin.toLowerCase();
}

async function sendResponse(response: Response, res: ServerResponse): Promise<void> {
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body === null) {
    res.end();
    return;
  }
  await pipeline(Readable.fromWeb(response.body as never), res).catch(() => undefined);
}

export interface McpRequestLog {
  token: string | null;
  method: string;
  status: number;
}

/**
 * Serves MCP Streamable HTTP at /mcp for clients that present one of the named bearer tokens.
 * Browser requests from any origin but localhost are refused, as the MCP transport spec requires
 * against DNS rebinding.
 */
export function createMcpHttp(
  host: McpHost,
  tokens: readonly McpToken[],
  log: (entry: McpRequestLog) => void,
) {
  const handler = createMcpHandler(() => createHatchmarkServer(host));
  const origins = localhostAllowedOrigins();
  return {
    async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
      const method = req.method ?? "GET";
      const closed = new AbortController();
      res.once("close", () => {
        if (!res.writableFinished) closed.abort();
      });
      const request = webRequest(req, closed.signal);
      const origin = request.headers.get("origin");
      const rejected =
        origin === null || isSerializedOrigin(origin)
          ? originValidationResponse(request, origins)
          : Response.json(
              {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32000, message: "Forbidden: malformed Origin header" },
              },
              { status: 403 },
            );
      if (rejected !== undefined) {
        log({ token: null, method, status: rejected.status });
        return sendResponse(rejected, res);
      }
      const name = bearerName(req.headers.authorization, tokens);
      if (name === undefined) {
        log({ token: null, method, status: 401 });
        res.writeHead(401, {
          "content-type": "application/json",
          "www-authenticate": 'Bearer realm="hatchmark"',
          "cache-control": "no-store",
        });
        res.end(
          `${JSON.stringify({ error: "a bearer token from HATCHMARK_MCP_TOKENS is required" })}\n`,
        );
        return;
      }
      const response = await handler.fetch(request);
      log({ token: name, method, status: response.status });
      return sendResponse(response, res);
    },
    close: () => handler.close(),
  };
}
