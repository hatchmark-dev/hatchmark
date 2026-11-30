import { readFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createHatchmarkServer } from "../../src/mcp/index.js";
import { nodeMcpHost } from "../../src/node/index.js";
import { copyProject, EXAMPLE, removeProjects } from "../node/fixture.js";
import { ALICE, CI, client, served } from "./serve-mcp.fixture.js";

afterAll(removeProjects);

vi.setConfig({ testTimeout: 30_000 });

const INIT = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "probe", version: "1" },
  },
});

function raw(base: string, text: string, wait = 1500): Promise<{ status: number; data: string }> {
  const port = Number(new URL(base).port);
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    let data = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve({ data, status: Number(/^HTTP\/1\.1 (\d+)/.exec(data)?.[1] ?? 0) });
    };
    socket.on("data", (d) => {
      data += d;
      const status = /^HTTP\/1\.1 (\d+)/.exec(data)?.[1];
      if (status === undefined || !data.includes("\r\n\r\n")) return;
      if (status !== "200" || /serverInfo|structuredContent/.test(data)) finish();
    });
    socket.on("end", finish);
    socket.on("close", finish);
    socket.on("error", finish);
    socket.on("connect", () => socket.write(text));
    setTimeout(finish, wait);
  });
}

function post(target: string, headers: string[], body = INIT): string {
  return [
    `POST ${target} HTTP/1.1`,
    "Host: 127.0.0.1",
    "Content-Type: application/json",
    "Accept: application/json, text/event-stream",
    `Content-Length: ${Buffer.byteLength(body)}`,
    "Connection: close",
    ...headers,
    "",
    body,
  ].join("\r\n");
}

const get = (target: string) => `GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`;
const outcome = (r: { status: number; data: string }) =>
  r.status === 200 && r.data.includes("serverInfo") ? "pass" : r.status;
const AUTH = `Authorization: Bearer ${ALICE}`;
const TOKENS = { HATCHMARK_MCP_TOKENS: `alice=${ALICE},ci=${CI}` };

describe("attacks on MCP over HTTP", () => {
  it("accepts only an exact token under the Bearer scheme", async () => {
    const root = await copyProject(EXAMPLE, "hatchmark-serve-mcp-");
    const cases: [string, string[], "pass" | number][] = [
      ["no auth", [], 401],
      ["first token", [AUTH], "pass"],
      ["second token", [`Authorization: Bearer ${CI}`], "pass"],
      ["lowercase scheme", [`Authorization: bearer ${ALICE}`], "pass"],
      ["uppercase scheme", [`Authorization: BEARER ${ALICE}`], "pass"],
      ["tab and trailing space", [`Authorization: Bearer\t${ALICE}  `], "pass"],
      ["Basic scheme", [`Authorization: Basic ${ALICE}`], 401],
      ["no scheme", [`Authorization: ${ALICE}`], 401],
      ["scheme only", ["Authorization: Bearer"], 401],
      ["scheme and space", ["Authorization: Bearer "], 401],
      ["prefix", [`Authorization: Bearer ${ALICE.slice(0, -1)}`], 401],
      ["half", [`Authorization: Bearer ${ALICE.slice(0, 20)}`], 401],
      ["extension", [`Authorization: Bearer ${ALICE}x`], 401],
      ["case changed", [`Authorization: Bearer ${ALICE.toUpperCase()}`], 401],
      ["two tokens", [`Authorization: Bearer ${ALICE} ${CI}`], 401],
      ["comma joined", [`Authorization: Bearer ${ALICE},Bearer ${CI}`], 401],
      ["concatenated", [`Authorization: Bearer ${ALICE}${CI}`], 401],
      ["name as token", ["Authorization: Bearer alice"], 401],
      ["name=token as token", [`Authorization: Bearer alice=${ALICE}`], 401],
      ["proxy header", [`Proxy-Authorization: Bearer ${ALICE}`], 401],
    ];
    const { text } = await served(root, TOKENS, async (base) => {
      for (const [name, headers, expected] of cases)
        expect(outcome(await raw(base, post("/mcp", headers))), name).toBe(expected);
      expect(outcome(await raw(base, post(`/mcp?access_token=${ALICE}`, [])))).toBe(401);
    });
    expect(text).not.toContain(ALICE);
    expect(text).not.toContain(CI);
  });

  it("refuses every origin but localhost with 403, before auth", async () => {
    const root = await copyProject(EXAMPLE, "hatchmark-serve-mcp-");
    const cases: [string[], "pass" | number][] = [
      [["Origin: https://evil.example"], 403],
      [["Origin: http://localhost:5173"], "pass"],
      [["Origin: http://127.0.0.1:1"], "pass"],
      [["Origin: HTTP://LOCALHOST"], "pass"],
      [["Origin: http://localhost.evil.example"], 403],
      [["Origin: http://localhost@evil.example"], 403],
      [["Origin: null"], 403],
      [["Origin: "], 403],
      [["Origin: http://localhost:5173/"], 403],
      [["Origin: localhost"], 403],
      [["Origin: http://0.0.0.0"], 403],
      [["Origin: file://"], 403],
      [["Origin: http://localhost", "Origin: https://evil.example"], 403],
      [["Origin: https://evil.example", "Origin: http://localhost"], 403],
    ];
    await served(root, TOKENS, async (base) => {
      for (const [headers, expected] of cases) {
        expect(outcome(await raw(base, post("/mcp", [AUTH, ...headers]))), headers.join()).toBe(
          expected,
        );
        if (expected === 403)
          expect((await raw(base, post("/mcp", headers))).status, headers.join()).toBe(403);
      }
    });
  });

  it("routes only the /mcp path and survives malformed request targets", async () => {
    const root = await copyProject(EXAMPLE, "hatchmark-serve-mcp-");
    const cases: [string, "pass" | number][] = [
      ["/mcp/", 405],
      ["/MCP", 405],
      ["/%6dcp", 405],
      ["/mcp%2f", 405],
      ["//mcp", 405],
      ["/mcp;x", 405],
      ["/x/../mcp", "pass"],
      ["/x/%2e%2e/mcp", "pass"],
      ["/mcp?x=1", "pass"],
      ["http://evil.example/mcp", "pass"],
    ];
    await served(root, TOKENS, async (base) => {
      for (const [target, expected] of cases)
        expect(outcome(await raw(base, post(target, [AUTH]))), target).toBe(expected);
      expect((await raw(base, get("/mcp"))).status).toBe(401);
      for (const target of [
        "http://[/mcp",
        "http://a:99999/mcp",
        "http://%zz/mcp",
        "http://a b/mcp",
        "http:///mcp",
        "http://[::1/x",
      ]) {
        await raw(base, get(target));
        expect((await raw(base, get("/healthz"))).status, target).toBe(200);
      }
    });
  });

  it("serves the same static bytes with MCP on and off", async () => {
    const root = await copyProject(EXAMPLE, "hatchmark-serve-mcp-");
    const pages = ["/sales/", "/healthz"];
    const bodies = async (base: string) =>
      Promise.all(pages.map(async (p) => (await raw(base, get(p))).data.split("\r\n\r\n")[1]));
    let off: (string | undefined)[] = [];
    await served(root, {}, async (base) => {
      off = await bodies(base);
    });
    await served(root, TOKENS, async (base) => {
      expect(await bodies(base)).toEqual(off);
    });
  });

  it("refuses large bodies and answers a tokenless slow body at once", async () => {
    const root = await copyProject(EXAMPLE, "hatchmark-serve-mcp-");
    await served(root, TOKENS, async (base) => {
      const big = `POST /mcp HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: 6000000\r\n${AUTH}\r\n\r\n`;
      expect((await raw(base, big, 3000)).status).toBe(413);
      const started = performance.now();
      const slow =
        "POST /mcp HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 50000000\r\n\r\n{";
      expect((await raw(base, slow, 3000)).status).toBe(401);
      expect(performance.now() - started).toBeLessThan(1500);
    });
  });

  it("stays healthy after clients drop tool calls mid-answer", async () => {
    const root = await copyProject(EXAMPLE, "hatchmark-serve-mcp-");
    const call = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "query_metric",
        arguments: { metrics: ["revenue", "orders", "refund_rate"], by: ["country", "channel"] },
      },
    });
    const request = post("/mcp", [AUTH, "Mcp-Protocol-Version: 2025-06-18"], call);
    await served(root, TOKENS, async (base) => {
      await Promise.all(Array.from({ length: 20 }, (_, i) => raw(base, request, 5 + i * 3)));
      const answer = await raw(base, request, 10_000);
      expect(answer.status).toBe(200);
      expect(answer.data).toContain("structuredContent");
    });
  });

  it.skipIf(process.env.HM_SWEEP !== "full")(
    "takes as long to refuse a near-miss token as a short one",
    async () => {
      const root = await copyProject(EXAMPLE, "hatchmark-serve-mcp-");
      await served(root, TOKENS, async (base) => {
        const time = async (token: string) => {
          const started = performance.now();
          await raw(base, post("/mcp", [`Authorization: Bearer ${token}`], "{}"));
          return performance.now() - started;
        };
        const short: number[] = [];
        const near: number[] = [];
        for (let i = 0; i < 300; i++) {
          short.push(await time("x"));
          near.push(await time(`${ALICE.slice(0, -1)}0`));
        }
        const median = (v: number[]) => v.sort((a, b) => a - b)[v.length >> 1] as number;
        expect(Math.abs(median(short) - median(near))).toBeLessThan(0.3);
      });
    },
    120_000,
  );

  it("accepts a base64 token with padding", async () => {
    const root = await copyProject(EXAMPLE, "hatchmark-serve-mcp-");
    const padded = Buffer.from(ALICE).toString("base64");
    expect(padded).toMatch(/=$/);
    const { code } = await served(
      root,
      { HATCHMARK_MCP_TOKENS: `alice=${padded}` },
      async (base) => {
        expect(outcome(await raw(base, post("/mcp", [`Authorization: Bearer ${padded}`])))).toBe(
          "pass",
        );
      },
    );
    expect(code).toBe(0);
  });
});

describe("MCP over HTTP against stdio and the data", () => {
  it("answers exactly as stdio does, and revenue by country matches the CSV", async () => {
    const root = await copyProject(EXAMPLE, "hatchmark-serve-mcp-");
    const [inner, outer] = InMemoryTransport.createLinkedPair();
    const handle = serveStdio(() => createHatchmarkServer(nodeMcpHost(root, {})), {
      transport: outer,
    });
    const stdio = new Client(
      { name: "test", version: "1" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    await stdio.connect(inner);
    const calls: [string, Record<string, unknown>][] = [
      ["list_metrics", {}],
      ["describe_metric", { metric: "refund_rate" }],
      ["list_dashboards", {}],
      ["query_metric", { metrics: ["revenue", "orders", "refund_rate", "avg_order_value"] }],
      ["query_metric", { metrics: ["revenue", "refund_rate"], by: ["country"] }],
      ["query_metric", { metrics: ["revenue", "customers"], grain: "month" }],
      [
        "query_metric",
        { metrics: ["revenue", "refund_rate"], by: ["region", "channel"], limit: 3 },
      ],
      [
        "query_metric",
        {
          metrics: ["revenue"],
          filters: [{ column: "country", op: "eq", value: "United States" }],
          by: ["category"],
        },
      ],
      ["query_metric", { metrics: ["revenue"], by: ["nonexistent"] }],
    ];
    let byCountry: unknown;
    try {
      await served(root, TOKENS, async (base) => {
        const http = await client(base, ALICE);
        for (const [name, args] of calls) {
          const [a, b] = await Promise.all([
            http.callTool({ name, arguments: args }),
            stdio.callTool({ name, arguments: args }),
          ]);
          expect(a, `${name} ${JSON.stringify(args)}`).toEqual(b);
          if (JSON.stringify(args.by) === '["country"]') byCountry = a.structuredContent;
        }
        await http.close();
      });
    } finally {
      await stdio.close();
      await handle.close();
    }
    const csv = (await readFile(path.join(root, "data/orders.csv"), "utf8")).trim().split("\n");
    const columns = (csv[0] as string).split(",");
    const day = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    const orders = csv
      .slice(1)
      .map((line) => Object.fromEntries(line.split(",").map((v, i) => [columns[i], v])))
      .filter((o) => {
        const d = day.format(new Date(o.ordered_at as string));
        return d >= "2025-10-31" && d < "2026-10-31";
      });
    const answer = byCountry as {
      window: { range: string };
      provenance: { as_of: string };
      rows: {
        items: {
          key: { country: string };
          values: { revenue: { value: number }; refund_rate: { value: number } };
        }[];
      };
    };
    expect([answer.window.range, answer.provenance.as_of]).toEqual([
      "last_12_months",
      "2026-10-31",
    ]);
    expect(answer.rows.items.length).toBeGreaterThan(3);
    for (const item of answer.rows.items) {
      const group = orders.filter((o) => o.country === item.key.country);
      const paid = group.filter((o) => o.status === "paid");
      const revenue = paid.reduce((sum, o) => sum + Number(o.amount), 0);
      const refunded = group.filter((o) => o.status === "refunded").length;
      expect(item.values.revenue.value, item.key.country).toBeCloseTo(revenue, 2);
      expect(item.values.refund_rate.value, item.key.country).toBeCloseTo(
        refunded / group.length,
        12,
      );
    }
  });
});
