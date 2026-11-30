import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import type { McpHost } from "../../src/mcp/index.js";
import { nodeMcpHost } from "../../src/node/index.js";
import { createMcpHttp, parseMcpTokens } from "../../src/node/mcp-http.js";
import { copyProject, EXAMPLE, removeProjects } from "./fixture.js";

const requests: Request[] = [];

vi.mock("@modelcontextprotocol/server", async (load) => {
  const sdk = await load<typeof import("@modelcontextprotocol/server")>();
  return {
    ...sdk,
    createMcpHandler: (...args: Parameters<typeof sdk.createMcpHandler>) => {
      const handler = sdk.createMcpHandler(...args);
      return {
        ...handler,
        fetch: (request: Request) => {
          requests.push(request);
          return handler.fetch(request);
        },
      };
    },
  };
});

afterAll(removeProjects);

afterEach(() => {
  requests.length = 0;
});

const TOKEN = "t".repeat(32);

it("aborts the request and tool signals when the client disconnects mid-call", async () => {
  let started = () => {};
  const entered = new Promise<void>((r) => {
    started = r;
  });
  let seen: AbortSignal | undefined;
  const host: McpHost = {
    session: (_use, signal) => {
      seen = signal;
      started();
      return new Promise(() => {});
    },
  };
  const tokens = parseMcpTokens(`alice=${TOKEN}`);
  if (typeof tokens === "string") throw new Error(tokens);
  const mcp = createMcpHttp(host, tokens, () => {});
  const server = createServer((req, res) => void mcp.handle(req, res));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  try {
    const client = new Client(
      { name: "test", version: "1" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(base), {
        requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
      }),
    );
    const call = client.callTool({ name: "list_metrics", arguments: {} });
    await entered;
    const request = requests.at(-1) as Request;
    expect(request.signal.aborted).toBe(false);
    await client.close();
    await call.catch(() => undefined);
    await vi.waitFor(() => expect(request.signal.aborted).toBe(true));
    await vi.waitFor(() => expect(seen?.aborted).toBe(true));
  } finally {
    server.closeAllConnections();
    server.close();
    await mcp.close();
  }
});

it("drops a queued call whose client has gone before its turn", async () => {
  const host = nodeMcpHost(await copyProject(EXAMPLE, "hatchmark-mcp-queue-"), {});
  let release = () => {};
  let entered = () => {};
  const inside = new Promise<void>((r) => {
    entered = r;
  });
  const first = host.session(
    () =>
      new Promise<string>((r) => {
        release = () => r("first");
        entered();
      }),
  );
  const gone = new AbortController();
  let ran = false;
  const second = host.session(async () => {
    ran = true;
    return "second";
  }, gone.signal);
  const third = host.session(async () => "third");
  await inside;
  gone.abort();
  release();
  expect(await first).toBe("first");
  await expect(second).rejects.toThrow();
  expect(await third).toBe("third");
  expect(ran).toBe(false);
});
