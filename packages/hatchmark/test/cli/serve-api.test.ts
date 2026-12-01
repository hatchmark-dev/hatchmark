import { request } from "node:http";
import { afterAll, describe, expect, it } from "vitest";
import { copyProject, EXAMPLE, removeProjects } from "../node/fixture.js";
import { ALICE, CI, initialize, served } from "./serve-mcp.fixture.js";

afterAll(removeProjects);

describe("hatchmark serve and its API", () => {
  it("answers /api/v1 without a token and /embed/v1 only with one from HATCHMARK_TOKENS", async () => {
    const root = await copyProject(EXAMPLE, "hatchmark-serve-api-");
    await served(
      root,
      { HATCHMARK_TOKENS: `app=${ALICE}`, HATCHMARK_MCP_TOKENS: `ci=${CI}` },
      async (base) => {
        const api = await fetch(`${base}/api/v1/dashboards`);
        expect(api.status).toBe(503);
        expect((await api.json()).diagnostics[0].code).toBe("HM6004");
        expect((await fetch(`${base}/embed/v1/dashboards`)).status).toBe(401);
        const embed = await fetch(`${base}/embed/v1/dashboards`, {
          headers: { authorization: `Bearer ${ALICE}` },
        });
        expect(embed.status).toBe(503);
        const mcp = async (token: string) =>
          (await fetch(`${base}/mcp`, initialize({ authorization: `Bearer ${token}` }))).status;
        expect([await mcp(ALICE), await mcp(CI)]).toEqual([200, 401]);
      },
    );
  });

  it("reads an empty HATCHMARK_TOKENS as unset, and refuses dot segments in paths", async () => {
    const root = await copyProject(EXAMPLE, "hatchmark-serve-api-");
    await served(
      root,
      { HATCHMARK_TOKENS: " ", HATCHMARK_MCP_TOKENS: `ci=${CI}` },
      async (base) => {
        const embed = await fetch(`${base}/embed/v1/dashboards`, {
          headers: { authorization: `Bearer ${CI}` },
        });
        expect(embed.status).toBe(503);
        const raw = (path: string) =>
          new Promise<number>((resolve, reject) => {
            const { hostname, port } = new URL(base);
            const req = request({ hostname, port, path }, (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            });
            req.on("error", reject);
            req.end();
          });
        expect(await raw("/embed/v1/../index.html")).toBe(400);
        expect(await raw("/embed/v1/%2E%2e/index.html")).toBe(400);
        expect(await raw("/embed/v1/./dashboards")).toBe(400);
        expect(await raw("/api/v1/dashboards/%E0")).toBe(400);
      },
    );
  });

  it("refuses to start with an allowed origin that isn't an origin", async () => {
    const root = await copyProject(EXAMPLE, "hatchmark-serve-api-");
    const { code, text } = await served(
      root,
      { HATCHMARK_ALLOWED_ORIGINS: "https://app.example.com/dashboards" },
      async () => {
        throw new Error("serve started");
      },
    );
    expect(code).toBe(2);
    expect(JSON.parse(text).diagnostics[0].message).toContain("HATCHMARK_ALLOWED_ORIGINS:");
  });
});
