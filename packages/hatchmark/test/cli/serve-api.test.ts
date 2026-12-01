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
