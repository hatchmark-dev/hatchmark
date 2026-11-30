import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, describe, expect, it } from "vitest";
import { defaultServeDeps, type ServeDeps, serve } from "../../src/cli/commands/serve.js";
import type { CommandContext } from "../../src/cli/io.js";
import { copyProject, EXAMPLE, removeProjects } from "../node/fixture.js";

afterAll(removeProjects);

const KIM = "k".repeat(24) + "0123456789abcdef";
const LEE = "l".repeat(24) + "fedcba9876543210";

type Line = Record<string, unknown>;

async function served(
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

async function client(base: string, token: string): Promise<Client> {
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

const initialize = (headers: Record<string, string> = {}) => ({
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

describe("hatchmark serve and MCP over HTTP", () => {
  it("keeps /mcp off without tokens", async () => {
    const root = await copyProject(EXAMPLE, "hatchmark-serve-mcp-");
    const { lines } = await served(root, {}, async (base) => {
      expect((await fetch(`${base}/mcp`, initialize())).status).toBe(405);
      expect((await fetch(`${base}/mcp`)).status).toBe(404);
    });
    expect(lines.find((l) => l.event === "listening")?.mcp).toBeNull();
    expect(lines.some((l) => l.event === "mcp")).toBe(false);
  });

  it("answers the four tools for a named token and logs the name, never a token", async () => {
    const root = await copyProject(EXAMPLE, "hatchmark-serve-mcp-");
    const { lines, text } = await served(
      root,
      { HATCHMARK_MCP_TOKENS: `kim=${KIM}, lee=${LEE}` },
      async (base) => {
        const c = await client(base, KIM);
        const tools = await c.listTools();
        expect(tools.tools.map((t) => t.name)).toEqual([
          "list_metrics",
          "describe_metric",
          "query_metric",
          "list_dashboards",
        ]);
        const answer = (await c.callTool({
          name: "query_metric",
          arguments: { metrics: ["revenue"] },
        })) as { isError?: boolean; structuredContent?: { values?: unknown[] } };
        expect(answer.isError).toBeFalsy();
        expect(answer.structuredContent?.values).toHaveLength(1);
        await c.close();
        const legacy = await fetch(`${base}/mcp`, initialize({ authorization: `Bearer ${LEE}` }));
        expect(legacy.status).toBe(200);
        expect(await legacy.text()).toContain('"protocolVersion"');
      },
    );
    expect(lines.find((l) => l.event === "listening")?.mcp).toEqual({
      path: "/mcp",
      tokens: ["kim", "lee"],
    });
    const named = lines.filter((l) => l.event === "mcp").map((l) => l.token);
    expect(named).toContain("kim");
    expect(named).toContain("lee");
    expect(text).not.toContain(KIM);
    expect(text).not.toContain(LEE);
  });

  it("refuses a missing or wrong token with 401 and a foreign browser origin with 403", async () => {
    const root = await copyProject(EXAMPLE, "hatchmark-serve-mcp-");
    const { lines, text } = await served(
      root,
      { HATCHMARK_MCP_TOKENS: `kim=${KIM}` },
      async (base) => {
        for (const authorization of [
          undefined,
          `Bearer ${LEE}`,
          `Bearer ${KIM}x`,
          KIM,
          `Basic ${KIM}`,
        ]) {
          const response = await fetch(
            `${base}/mcp`,
            initialize(authorization === undefined ? {} : { authorization }),
          );
          expect(response.status, String(authorization)).toBe(401);
          expect(response.headers.get("www-authenticate")).toContain("Bearer");
        }
        const evil = await fetch(
          `${base}/mcp`,
          initialize({ authorization: `Bearer ${KIM}`, origin: "https://evil.example" }),
        );
        expect(evil.status).toBe(403);
        const local = await fetch(
          `${base}/mcp`,
          initialize({ authorization: `Bearer ${KIM}`, origin: "http://localhost:3000" }),
        );
        expect(local.status).toBe(200);
      },
    );
    const statuses = lines.filter((l) => l.event === "mcp").map((l) => [l.token, l.status]);
    expect(statuses).toEqual([
      ...Array.from({ length: 5 }, () => [null, 401]),
      [null, 403],
      ["kim", 200],
    ]);
    expect(text).not.toContain(LEE);
  });

  it("drops a token removed on restart and keeps the others", async () => {
    const root = await copyProject(EXAMPLE, "hatchmark-serve-mcp-");
    const status = async (base: string, token: string) =>
      (await fetch(`${base}/mcp`, initialize({ authorization: `Bearer ${token}` }))).status;
    await served(root, { HATCHMARK_MCP_TOKENS: `kim=${KIM},lee=${LEE}` }, async (base) => {
      expect([await status(base, KIM), await status(base, LEE)]).toEqual([200, 200]);
    });
    await served(root, { HATCHMARK_MCP_TOKENS: `lee=${LEE}` }, async (base) => {
      expect([await status(base, KIM), await status(base, LEE)]).toEqual([401, 200]);
    });
  });

  it("refuses to start with a malformed token list and never echoes a token", async () => {
    const root = await copyProject(EXAMPLE, "hatchmark-serve-mcp-");
    for (const [value, message] of [
      [`${KIM}`, "entry 1 must be name=token"],
      ["kim=short-token", 'the token named "kim" is shorter than 32 characters'],
      [`kim=${KIM},kim=${LEE}`, 'the name "kim" is used twice'],
      [`kim=${KIM},lee=${KIM}`, 'the token named "lee" is the same as another'],
      [`k m=${KIM}`, "entry 1 must be name=token"],
    ] as const) {
      const { code, text } = await served(root, { HATCHMARK_MCP_TOKENS: value }, async () => {
        throw new Error("serve started");
      });
      expect(code, value).toBe(2);
      expect(JSON.parse(text).diagnostics[0].message).toContain(`HATCHMARK_MCP_TOKENS: ${message}`);
      expect(text).not.toContain(KIM);
      expect(text).not.toContain(LEE);
    }
  });
});
