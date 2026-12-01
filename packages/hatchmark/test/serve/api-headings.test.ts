import { createServer } from "node:http";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createApi } from "../../src/serve/api.js";
import { EXAMPLES, serveBuild } from "./built.js";

const PROJECTS =
  process.env.HM_SWEEP === "full"
    ? ["meridian-pay", "grid-report", "juniper-co", "cedar-valley-health"]
    : ["meridian-pay"];

describe("the dashboard route", () => {
  it.each(PROJECTS)(
    "%s: names every block's heading as its payload does",
    async (name) => {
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
        const get = async (p: string) =>
          (await fetch(`http://127.0.0.1:${port}/api/v1${p}`)).json();
        let checked = 0;
        for (const d of (await get("/dashboards")).dashboards) {
          for (const block of (await get(`/dashboards/${d.name}`)).blocks) {
            const payload = await get(`/dashboards/${d.name}/blocks/${block.id}`);
            expect(block.heading, `${d.name}/${block.id}`).toEqual(payload.heading);
            checked++;
          }
        }
        expect(checked).toBeGreaterThan(0);
      } finally {
        await new Promise((r) => server.close(r));
      }
    },
    300_000,
  );
});
