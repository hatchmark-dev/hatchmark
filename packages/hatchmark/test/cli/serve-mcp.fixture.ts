import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { defaultServeDeps, type ServeDeps, serve } from "../../src/cli/commands/serve.js";
import type { CommandContext } from "../../src/cli/io.js";

export const ALICE = `${"k".repeat(24)}0123456789abcdef`;
export const CI = `${"l".repeat(24)}fedcba9876543210`;

export type Line = Record<string, unknown>;

export let routed: Parameters<ServeDeps["listen"]>[0] = async () => {};

export async function served(
  root: string,
  env: Record<string, string>,
  check: (base: string) => Promise<void>,
): Promise<{ code: number; lines: Line[]; text: string }> {
  const lines: Line[] = [];
  let text = "";
  let built = () => {};
  const first = new Promise<void>((r) => {
    built = r;
  });
  const ctx: CommandContext = {
    io: {
      stdout: (t) => {
        text += t;
        for (const line of t.split("\n").filter(Boolean)) {
          const parsed = JSON.parse(line) as Line;
          lines.push(parsed);
          if (parsed.event === "build") built();
        }
      },
      stderr: () => {},
      cwd: root,
      env,
      stdoutIsTTY: false,
      isAgent: async () => false,
    },
    root,
    mode: "json",
    color: false,
    quiet: false,
  };
  let stop = () => {};
  let base = "";
  const deps: ServeDeps = {
    ...defaultServeDeps,
    build: async ({ out }) => {
      await mkdir(path.join(out, "sales"), { recursive: true });
      await mkdir(path.join(out, "_hatchmark"), { recursive: true });
      await writeFile(path.join(out, "sales/index.html"), "<h1>Sales</h1>");
      await writeFile(
        path.join(out, "_hatchmark/manifest.json"),
        JSON.stringify({ format_version: "1", files: ["sales/index.html"] }),
      );
      return { ok: true, dir: out, diagnostics: [] };
    },
    listen: async (handler, port, host) => {
      routed = handler;
      const server = await defaultServeDeps.listen(handler, port, host);
      base = server.url.replace(/\/$/, "");
      return server;
    },
    stopped: () =>
      new Promise((r) => {
        stop = r;
      }),
    notify: async () => undefined,
  };
  const result = serve(ctx, { port: "0", host: "127.0.0.1" }, deps);
  const early = await Promise.race([first.then(() => undefined), result]);
  if (early !== undefined)
    return { code: early.exitCode, lines, text: "json" in early ? JSON.stringify(early.json) : "" };
  await check(base);
  stop();
  return { code: (await result).exitCode, lines, text };
}

export async function client(base: string, token: string): Promise<Client> {
  const c = new Client(
    { name: "test", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await c.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return c;
}

export const initialize = (headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...headers,
  },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "curl", version: "1" },
    },
  }),
});
