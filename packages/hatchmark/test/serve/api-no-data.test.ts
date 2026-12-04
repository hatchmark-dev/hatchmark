import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApi } from "../../src/serve/api.js";
import { removeProjects, writeExample } from "../node/fixture.js";
import { serveBuild } from "./built.js";

const servers: Server[] = [];
let out = "";
let base = "";

beforeAll(async () => {
  const root = await writeExample(
    {},
    {
      sales: { title: "Sales", blocks: [{ type: "kpi", id: "revenue", metric: "revenue" }] },
      notes: {
        title: "Notes",
        blocks: [{ type: "text", id: "note", markdown: "Revenue counts paid orders." }],
      },
    },
  );
  out = await serveBuild(root);
  const api = createApi(
    {
      current: () => out,
      build: () => "abc123def456",
      freshness: () => ({ updatedAt: "2026-11-30T12:00:00.000Z", late: false }),
    },
    {
      tokens: [{ name: "app", digest: createHash("sha256").update("t".repeat(40)).digest() }],
      allowedOrigins: [],
      log: () => {},
    },
  );
  const server = createServer(async (req, res) => {
    if (!(await api(req, res, new URL(req.url ?? "/", "http://localhost")))) {
      res.writeHead(418);
      res.end();
    }
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
}, 120_000);

afterAll(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
  await removeProjects();
});

describe("the serve API for a page that reads no data", () => {
  it("leaves its blocks out of the embed types and answers 404 for their payload", async () => {
    const types = await (await fetch(`${base}/api/v1/types.d.ts`)).text();
    expect(types).toContain('"sales.revenue"');
    expect(types).not.toContain('"notes.note"');
    expect(await readFile(path.join(out, "_hatchmark", "api", "types.d.ts"), "utf8")).toBe(types);
    const payload = await fetch(`${base}/api/v1/dashboards/notes/blocks/note`);
    expect(payload.status).toBe(404);
    const body = await payload.json();
    expect(
      body.diagnostics.map((d: { code: string; message: string }) => [d.code, d.message]),
    ).toEqual([["HM0002", 'dashboard "notes" reads no data, so block "note" has no payload']]);
    expect((await fetch(`${base}/api/v1/dashboards/sales/blocks/revenue`)).status).toBe(200);
  });

  it("still answers the draw routes of its blocks and of the page", async () => {
    expect((await fetch(`${base}/api/v1/dashboards/notes/blocks/note/draw/phone/390`)).status).toBe(
      200,
    );
    expect((await fetch(`${base}/api/v1/dashboards/notes/draw/desktop/1280`)).status).toBe(200);
  });
});
