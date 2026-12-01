import { createHash } from "node:crypto";
import { readFile } from "node:fs";
import { readFile as readFileText } from "node:fs/promises";
import { createServer, request, type Server } from "node:http";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolvePageState } from "../../src/compiler/page-state.js";
import {
  type ApiView,
  computeGate,
  createApi,
  hasDotSegment,
  parseAllowedOrigins,
} from "../../src/serve/api.js";
import { blockValidator } from "../render/block-validator.js";
import { apiDashboards, serveBuild } from "./built.js";
import { filteredExample } from "./page-state-fixture.js";

const TOKEN = "t".repeat(40);
const servers: Server[] = [];
let out = "";
let current: string | undefined;
const logged: { path: string; status: number; token: string | null }[] = [];

const view: ApiView = {
  current: () => current,
  build: () => "abc123def456",
  freshness: () => ({ updatedAt: "2026-11-30T12:00:00.000Z", late: false }),
};

async function start(
  allowedOrigins: string[] = [],
  served: ApiView = view,
  gate?: ReturnType<typeof computeGate>,
): Promise<string> {
  const api = createApi(served, {
    tokens: [{ name: "app", digest: createHash("sha256").update(TOKEN).digest() }],
    allowedOrigins,
    log: (entry) => logged.push(entry),
    ...(gate ? { gate } : {}),
  });
  const server = createServer(async (req, res) => {
    if (!(await api(req, res, new URL(req.url ?? "/", "http://localhost")))) {
      res.writeHead(418);
      res.end();
    }
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  return `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
}

function get(
  base: string,
  pathname: string,
  options: { method?: string; headers?: Record<string, string> } = {},
) {
  return new Promise<{ status: number; headers: Record<string, unknown>; body: string }>(
    (resolve, reject) => {
      const req = request(
        `${base}${pathname}`,
        { method: options.method ?? "GET", headers: options.headers ?? {} },
        (res) => {
          let body = "";
          res.on("data", (c) => {
            body += c;
          });
          res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
        },
      );
      req.on("error", reject);
      req.end();
    },
  );
}

let base = "";

beforeAll(async () => {
  out = await serveBuild(await filteredExample());
  current = out;
  base = await start(["https://app.example.com"]);
}, 120_000);

afterAll(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
});

describe("the serve API", () => {
  it("lists the build's dashboards", async () => {
    const res = await get(base, "/api/v1/dashboards");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("private, no-cache");
    expect(JSON.parse(res.body)).toEqual({
      dashboards: [{ name: "api", title: "Filtered sales", blocks: 4 }],
    });
  });

  it("describes a dashboard's filters and blocks", async () => {
    const res = await get(base, "/api/v1/dashboards/api");
    const body = JSON.parse(res.body);
    expect(Object.keys(body.filters)).toEqual(["period", "grain", "segments", "selects"]);
    expect(body.filters.selects[0]).toMatchObject({ id: "channel", multiple: true });
    expect(body.filters.selects[0].options).toContain("Direct");
    expect(body.blocks.map((b: { id: string; kind: string }) => [b.id, b.kind])).toEqual([
      ["revenue", "kpi"],
      ["revenue_by_region", "line"],
      ["revenue_by_country", "bar"],
      ["by_category", "table"],
    ]);
    expect(body.blocks[0]).toMatchObject({
      heading: { title: "Revenue" },
      span: 3,
      idFromPosition: false,
    });
    for (const block of body.blocks) {
      const payload = await get(base, `/api/v1/dashboards/api/blocks/${block.id}`);
      expect(block.heading, block.id).toEqual(JSON.parse(payload.body).heading);
    }
  });

  it("answers a block's payload in the requested state, as the page computes it", async () => {
    const query = "channel=Direct&channel=Email&segments=big&period=last_30_days";
    const res = await get(base, `/api/v1/dashboards/api/blocks/by_category?${query}`);
    expect(res.status).toBe(200);
    const payload = JSON.parse(res.body);
    const validate = blockValidator();
    expect(validate(payload) ? [] : validate.errors).toEqual([]);
    const { pages } = await apiDashboards(out);
    const state = resolvePageState(pages[0] as never, new URLSearchParams(query));
    if ("problem" in state) throw new Error(state.problem.message);
    const shown = state.data.blocks.find((b) => b.id === "by_category");
    if (shown === undefined || !("pick" in shown)) throw new Error("by_category offers no pick");
    const { pick, ...unpicked } = shown;
    expect(pick?.id).toBe("category");
    expect(payload.block).toEqual(unpicked);
    expect(payload.state).toEqual({
      period: "last_30_days",
      grain: "month",
      segments: ["big"],
      selects: { channel: ["Direct", "Email"] },
    });
    expect(payload.build).toBe("abc123def456");
    expect(payload.freshness).toEqual({ updatedAt: "2026-11-30T12:00:00.000Z", late: false });
  });

  it("revalidates with a strong ETag of the body", async () => {
    const path = "/api/v1/dashboards/api/blocks/revenue?period=last_30_days";
    const first = await get(base, path);
    const again = await get(base, path);
    expect(first.headers.etag).toMatch(/^"[A-Za-z0-9_-]{27}"$/);
    expect(again.headers.etag).toBe(first.headers.etag);
    const other = await get(base, "/api/v1/dashboards/api/blocks/revenue");
    expect(other.headers.etag).not.toBe(first.headers.etag);
    const cached = await get(base, path, {
      headers: { "if-none-match": first.headers.etag as string },
    });
    expect(cached.status).toBe(304);
    expect(cached.body).toBe("");
  });

  it("serves the build's generated types, revalidated by ETag", async () => {
    const res = await get(base, "/api/v1/types.d.ts");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/plain; charset=utf-8");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    expect(res.body).toBe(
      await readFileText(path.join(out, "_hatchmark", "api", "types.d.ts"), "utf8"),
    );
    expect(res.body).toContain('"api.by_category": {');
    const again = await get(base, "/api/v1/types.d.ts", {
      headers: { "if-none-match": String(res.headers.etag) },
    });
    expect(again.status).toBe(304);
    expect((await get(base, "/api/v1/types.d.ts?x=1")).status).toBe(400);
  });

  it("serves draw lists of a block and of the dashboard", async () => {
    const block = await get(base, "/api/v1/dashboards/api/blocks/by_category/draw/phone/358");
    expect(block.status).toBe(200);
    expect(JSON.parse(block.body).type).toBe("table");
    const page = await get(base, "/api/v1/dashboards/api/draw/phone/390?grain=week:sunday");
    expect(page.status).toBe(200);
    expect(JSON.parse(page.body)).toMatchObject({ version: 1, name: "api" });
    for (const path of [
      "/api/v1/dashboards/api/draw/phone/wide",
      "/api/v1/dashboards/api/draw/tablet/390",
    ])
      expect((await get(base, path)).status, path).toBe(400);
    for (const path of ["/api/v1/dashboards/api/draw", "/api/v1/dashboards/api/draw/phone"])
      expect((await get(base, path)).status, path).toBe(404);
    for (const path of [
      "/api/v1/dashboards/api/blocks/by_category?format=draw",
      "/api/v1/dashboards/api/blocks/by_category?format=payload",
      "/api/v1/dashboards/api/blocks/by_category?width=358",
      "/api/v1/dashboards/api/draw/phone/390?_width=358",
    ]) {
      const res = await get(base, path);
      expect(res.status, path).toBe(400);
      expect(JSON.parse(res.body).diagnostics[0].message, path).toMatch(/has no filter/);
    }
  });

  it("names what exists when a dashboard, block, filter or value doesn't", async () => {
    const diagnostic = async (path: string) => {
      const res = await get(base, path);
      return { status: res.status, ...JSON.parse(res.body).diagnostics[0] };
    };
    expect(await diagnostic("/api/v1/dashboards/apl")).toMatchObject({
      status: 404,
      code: "HM0002",
      expected: ["api"],
      help: 'did you mean "api"?',
    });
    expect(await diagnostic("/api/v1/dashboards/api/blocks/nope")).toMatchObject({
      status: 404,
      expected: ["revenue", "revenue_by_region", "revenue_by_country", "by_category"],
    });
    expect(await diagnostic("/api/v1/dashboards/api/blocks/revenue?region=West")).toMatchObject({
      status: 400,
      code: "HM0002",
    });
    expect(await diagnostic("/api/v1/dashboards/api/blocks/revenue?grain=day")).toMatchObject({
      status: 400,
      expected: ["week:sunday", "month"],
    });
    expect(await diagnostic("/api/v1/nothing")).toMatchObject({ status: 404, code: "HM0002" });
    expect(await diagnostic("/api/v1/dashboards?x=1")).toMatchObject({ status: 400 });
  });

  it("is read-only and answers HEAD without a body", async () => {
    const post = await get(base, "/api/v1/dashboards", { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.allow).toBe("GET, HEAD");
    const head = await get(base, "/api/v1/dashboards", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.body).toBe("");
  });

  it("lets only the allowed origins read with the viewer's cookies", async () => {
    const allowed = await get(base, "/api/v1/dashboards", {
      headers: { origin: "https://app.example.com" },
    });
    expect(allowed.headers["access-control-allow-origin"]).toBe("https://app.example.com");
    expect(allowed.headers["access-control-allow-credentials"]).toBe("true");
    expect(allowed.headers.vary).toBe("Origin");
    const other = await get(base, "/api/v1/dashboards", {
      headers: { origin: "https://evil.example" },
    });
    expect(other.status).toBe(200);
    expect(other.headers["access-control-allow-origin"]).toBeUndefined();
    const plain = await start();
    const unset = await get(plain, "/api/v1/dashboards", {
      headers: { origin: "https://app.example.com" },
    });
    expect(unset.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("serves /embed/v1 only to holders of a server token", async () => {
    const none = await get(base, "/embed/v1/dashboards");
    expect(none.status).toBe(401);
    expect(none.headers["www-authenticate"]).toBe("Bearer");
    expect(JSON.parse(none.body).diagnostics[0].code).toBe("HM6001");
    const wrong = await get(base, "/embed/v1/dashboards", {
      headers: { authorization: `Bearer ${"u".repeat(40)}`, cookie: "session=1" },
    });
    expect(wrong.status).toBe(401);
    const ok = await get(base, "/embed/v1/dashboards/api/blocks/revenue", {
      headers: { authorization: `Bearer ${TOKEN}`, origin: "https://other.example" },
    });
    expect(ok.status).toBe(200);
    expect(ok.headers["access-control-allow-origin"]).toBe("*");
    expect(ok.headers["access-control-allow-credentials"]).toBeUndefined();
    const api = await get(base, "/api/v1/dashboards/api/blocks/revenue");
    expect(ok.body).toBe(api.body);
    const preflight = await get(base, "/embed/v1/dashboards", { method: "OPTIONS" });
    expect(preflight.status).toBe(204);
    expect(preflight.headers["access-control-allow-headers"]).toBe("authorization");
    expect(logged).toEqual(
      expect.arrayContaining([
        { path: "/embed/v1/dashboards", status: 401, token: null },
        { path: "/embed/v1/dashboards/api/blocks/revenue", status: 200, token: "app" },
      ]),
    );
    expect(logged.some((e) => e.path.startsWith("/api/"))).toBe(false);
  });

  it("answers from one snapshot of the build, even when a new one lands mid-request", async () => {
    let build = "old";
    const swapping: ApiView = {
      current: () => {
        queueMicrotask(() => {
          build = "new";
        });
        return current;
      },
      build: () => build,
      freshness: () => ({ updatedAt: build, late: false }),
    };
    const res = await get(await start([], swapping), "/api/v1/dashboards/api/blocks/revenue");
    expect(JSON.parse(res.body)).toMatchObject({ build: "old", freshness: { updatedAt: "old" } });
  });

  it("asks clients to retry before the first good build", async () => {
    current = undefined;
    try {
      const res = await get(base, "/api/v1/dashboards");
      expect(res.status).toBe(503);
      expect(res.headers["retry-after"]).toBe("30");
      expect(JSON.parse(res.body).diagnostics[0].code).toBe("HM6004");
    } finally {
      current = out;
    }
  });

  it("leaves every other path to the rest of serve", async () => {
    expect((await get(base, "/api/v10/dashboards")).status).toBe(418);
    expect((await get(base, "/api")).status).toBe(418);
  });
});

describe("computations on request", () => {
  it("answer HM6007 when the queue is full, and never queue presets", async () => {
    const full = await start([], view, async () => undefined);
    const preset = await get(full, "/api/v1/dashboards/api/blocks/revenue?period=year_to_date");
    expect(preset.status).toBe(200);
    for (const path of [
      "/api/v1/dashboards/api/blocks/revenue?period=2026-01-01..2026-01-31",
      "/api/v1/dashboards/api/blocks/revenue?channel=Direct&channel=Email",
    ]) {
      const busy = await get(full, path);
      expect(busy.status, path).toBe(503);
      expect(busy.headers["retry-after"]).toBe("5");
      expect(JSON.parse(busy.body).diagnostics[0].code).toBe("HM6007");
      expect((await get(base, path)).status, path).toBe(200);
    }
  });

  it("run one at a time in order, refusing past the queue", async () => {
    const gate = computeGate(1, 1000);
    const order: number[] = [];
    const runs = [1, 2, 3].map((n) => gate(() => order.push(n)));
    expect(await Promise.all(runs)).toEqual([{ value: 1 }, { value: 2 }, undefined]);
    expect(order).toEqual([1, 2]);
  });

  it("refuse a computation past its wait limit even when its turn comes before its timer", async () => {
    const results = await new Promise<unknown[]>((resolve, reject) =>
      readFile(new URL(import.meta.url), () => {
        const gate = computeGate(8, 2);
        const first = gate(() => 1);
        const second = gate(() => 2);
        const until = Date.now() + 20;
        while (Date.now() < until);
        Promise.all([first, second]).then(resolve, reject);
      }),
    );
    expect(results).toEqual([{ value: 1 }, undefined]);
  });

  it("refuse a computation that waited past the limit", async () => {
    const gate = computeGate(8, 1);
    const first = gate(() => 1);
    const second = gate(() => 2);
    const until = Date.now() + 5;
    while (Date.now() < until);
    expect(await Promise.all([first, second])).toEqual([{ value: 1 }, undefined]);
    await new Promise((idle) => setImmediate(idle));
    expect(await gate(() => 3)).toEqual({ value: 3 });
  });
});

describe("hasDotSegment", () => {
  it("finds . and .. segments, plain or escaped, and nothing else", () => {
    for (const target of [
      "/embed/v1/../x",
      "/a/./b",
      "/a/%2e%2E/b",
      "/a/%2e",
      "/..?x=1",
      "/embed/v1/x\\..\\..\\..\\sales/",
    ])
      expect(hasDotSegment(target), target).toBe(true);
    for (const target of ["/embed/v1/dashboards", "/a/.b/c", "/a/...", "/a/b?x=/../"])
      expect(hasDotSegment(target), target).toBe(false);
  });
});

describe("parseAllowedOrigins", () => {
  it("takes comma-separated origins and refuses anything else", () => {
    expect(parseAllowedOrigins(undefined)).toEqual([]);
    expect(parseAllowedOrigins(" https://a.example.com, http://localhost:3000 ")).toEqual([
      "https://a.example.com",
      "http://localhost:3000",
    ]);
    expect(typeof parseAllowedOrigins("https://a.example.com/")).toBe("string");
    expect(typeof parseAllowedOrigins("*")).toBe("string");
    expect(typeof parseAllowedOrigins("null")).toBe("string");
  });
});
