import { createServer } from "node:http";
import path from "node:path";
import { expect, it } from "vitest";
import { createApi } from "../../src/serve/api.js";
import { EXAMPLES, serveBuild } from "./built.js";

it.each([
  ["juniper-co", 0],
  ["meridian-pay", 1],
])(
  "%s: offers in a block's payload only a pick its dashboard accepts",
  async (name, least) => {
    const out = await serveBuild(path.join(EXAMPLES, name));
    const api = createApi(
      { current: () => out, build: () => "b", freshness: () => undefined },
      { tokens: [], allowedOrigins: [] },
    );
    const server = createServer((req, res) => {
      void api(req, res, new URL(req.url ?? "/", "http://localhost"));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const { port } = server.address() as { port: number };
      const get = async (p: string) => {
        const res = await fetch(`http://127.0.0.1:${port}/api/v1${p}`);
        return { status: res.status, body: await res.json() };
      };
      const offered: string[] = [];
      for (const d of (await get("/dashboards")).body.dashboards) {
        const info = (await get(`/dashboards/${d.name}`)).body;
        const accepted = new Set((info.filters.picks ?? []).map((p: { id: string }) => p.id));
        for (const block of info.blocks) {
          const payload = (await get(`/dashboards/${d.name}/blocks/${block.id}`)).body;
          const pick = payload.block.pick as { id: string; keys: (string | null)[] } | undefined;
          if (pick === undefined) continue;
          expect(accepted.has(pick.id), `${d.name}/${block.id}`).toBe(true);
          const key = pick.keys.find((k) => k !== null) ?? "";
          const picked = await get(
            `/dashboards/${d.name}/blocks/${block.id}?${new URLSearchParams({ [pick.id]: key })}`,
          );
          expect(picked.status, `${d.name}/${block.id}`).toBe(200);
          offered.push(`${d.name}/${block.id}`);
        }
      }
      expect(offered.length).toBeGreaterThanOrEqual(least);
    } finally {
      await new Promise((r) => server.close(r));
    }
  },
  300_000,
);
