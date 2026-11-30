import type { IncomingMessage, ServerResponse } from "node:http";
import { afterAll, describe, expect, it } from "vitest";
import { copyProject, EXAMPLE, removeProjects } from "../node/fixture.js";
import { ALICE, CI, client, initialize, routed, served } from "./serve-mcp.fixture.js";

afterAll(removeProjects);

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
      { HATCHMARK_MCP_TOKENS: `alice=${ALICE}, ci=${CI}` },
      async (base) => {
        const c = await client(base, ALICE);
        const tools = await c.listTools();
        expect(tools.tools.map((t) => t.name)).toEqual([
          "list_metrics",
          "describe_metric",
          "query_metric",
          "list_dashboards",
        ]);
        for (const tool of tools.tools)
          expect(tool.annotations, tool.name).toEqual({
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          });
        const answer = (await c.callTool({
          name: "query_metric",
          arguments: { metrics: ["revenue"] },
        })) as { isError?: boolean; structuredContent?: { values?: unknown[] } };
        expect(answer.isError).toBeFalsy();
        expect(answer.structuredContent?.values).toHaveLength(1);
        await c.close();
        const legacy = await fetch(`${base}/mcp`, initialize({ authorization: `Bearer ${CI}` }));
        expect(legacy.status).toBe(200);
        expect(await legacy.text()).toContain('"protocolVersion"');
      },
    );
    expect(lines.find((l) => l.event === "listening")?.mcp).toEqual({
      path: "/mcp",
      tokens: ["alice", "ci"],
    });
    const named = lines.filter((l) => l.event === "mcp").map((l) => l.token);
    expect(named).toContain("alice");
    expect(named).toContain("ci");
    expect(text).not.toContain(ALICE);
    expect(text).not.toContain(CI);
  });

  it("refuses a missing or wrong token with 401 and a foreign browser origin with 403", async () => {
    const root = await copyProject(EXAMPLE, "hatchmark-serve-mcp-");
    const { lines, text } = await served(
      root,
      { HATCHMARK_MCP_TOKENS: `alice=${ALICE}` },
      async (base) => {
        for (const authorization of [
          undefined,
          `Bearer ${CI}`,
          `Bearer ${ALICE}x`,
          ALICE,
          `Basic ${ALICE}`,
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
          initialize({ authorization: `Bearer ${ALICE}`, origin: "https://evil.example" }),
        );
        expect(evil.status).toBe(403);
        const local = await fetch(
          `${base}/mcp`,
          initialize({ authorization: `Bearer ${ALICE}`, origin: "http://localhost:3000" }),
        );
        expect(local.status).toBe(200);
      },
    );
    const statuses = lines.filter((l) => l.event === "mcp").map((l) => [l.token, l.status]);
    expect(statuses).toEqual([
      ...Array.from({ length: 5 }, () => [null, 401]),
      [null, 403],
      ["alice", 200],
    ]);
    expect(text).not.toContain(CI);
  });

  it("refuses an empty or malformed Origin with 403 before asking for a token", async () => {
    const root = await copyProject(EXAMPLE, "hatchmark-serve-mcp-");
    await served(root, { HATCHMARK_MCP_TOKENS: `alice=${ALICE}` }, async (base) => {
      for (const origin of [
        "",
        "http://localhost:3000/",
        "http://localhost:3000/x",
        "localhost:3000",
      ]) {
        expect((await fetch(`${base}/mcp`, initialize({ origin }))).status, origin).toBe(403);
        const both = initialize({ origin, authorization: `Bearer ${ALICE}` });
        expect((await fetch(`${base}/mcp`, both)).status, origin).toBe(403);
      }
      expect(
        (await fetch(`${base}/mcp`, initialize({ origin: "http://localhost:3000" }))).status,
      ).toBe(401);
    });
  });

  it("hands a failure while routing to the listener as a rejected promise", async () => {
    const root = await copyProject(EXAMPLE, "hatchmark-serve-mcp-");
    await served(root, { HATCHMARK_MCP_TOKENS: `alice=${ALICE}` }, async () => {
      const req = {
        get url(): string {
          throw new TypeError("unparsable request target");
        },
      } as unknown as IncomingMessage;
      let result: Promise<void> | undefined;
      expect(() => {
        result = routed(req, {} as ServerResponse);
      }).not.toThrow();
      await expect(result).rejects.toThrow("unparsable request target");
    });
  });

  it("drops a token removed on restart and keeps the others", async () => {
    const root = await copyProject(EXAMPLE, "hatchmark-serve-mcp-");
    const status = async (base: string, token: string) =>
      (await fetch(`${base}/mcp`, initialize({ authorization: `Bearer ${token}` }))).status;
    await served(root, { HATCHMARK_MCP_TOKENS: `alice=${ALICE},ci=${CI}` }, async (base) => {
      expect([await status(base, ALICE), await status(base, CI)]).toEqual([200, 200]);
    });
    await served(root, { HATCHMARK_MCP_TOKENS: `ci=${CI}` }, async (base) => {
      expect([await status(base, ALICE), await status(base, CI)]).toEqual([401, 200]);
    });
  });

  it("refuses to start with a malformed token list and never echoes a token", async () => {
    const root = await copyProject(EXAMPLE, "hatchmark-serve-mcp-");
    for (const [value, message] of [
      [`${ALICE}`, "entry 1 must be name=token"],
      ["alice=short-token", "entry 1's token is shorter than 32 characters"],
      [`alice=${ALICE},alice=${CI}`, "entry 2 reuses the name of an earlier entry"],
      [`alice=${ALICE},ci=${ALICE}`, "entry 2's token is the same as an earlier entry's"],
      [`a b=${ALICE}`, "entry 1 must be name=token"],
      [`${ALICE}=alice`, "entry 1 must be name=token"],
      [`${ALICE}=${CI}`, "entry 1 must be name=token"],
      [`alice=${ALICE};ci=${CI}`, "entry 1's token may use only letters, digits"],
      [`alice=${ALICE} ci=${CI}`, "entry 1's token may use only letters, digits"],
      [
        `laptop=${"x".repeat(20)} ${"y".repeat(20)}`,
        "entry 1's token may use only letters, digits",
      ],
    ] as const) {
      const { code, text } = await served(root, { HATCHMARK_MCP_TOKENS: value }, async () => {
        throw new Error("serve started");
      });
      expect(code, value).toBe(2);
      expect(JSON.parse(text).diagnostics[0].message).toContain(`HATCHMARK_MCP_TOKENS: ${message}`);
      expect(text).not.toContain(ALICE);
      expect(text).not.toContain(CI);
    }
  });
});
