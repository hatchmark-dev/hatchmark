import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApi } from "../../hatchmark/src/serve/api.js";
import { serveBuild } from "../../hatchmark/test/serve/built.js";
import {
  paymentsProject,
  removePaymentsProjects,
} from "../../hatchmark/test/serve/payments-fixture.js";
import { blockUrl } from "../src/url.js";

let server: Server;
let endpoint = "";

beforeAll(async () => {
  const out = await serveBuild(await paymentsProject());
  const api = createApi(
    { current: () => out, build: () => "b", freshness: () => undefined },
    { tokens: [], allowedOrigins: [] },
  );
  server = createServer((req, res) => {
    void api(req, res, new URL(req.url ?? "/", "http://localhost"));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1/`;
}, 180_000);

afterAll(async () => {
  if (server) await new Promise((r) => server.close(r));
  await removePaymentsProjects();
});

it.each([
  ["a preset period", "picks.volume", { period: "last_7_days" }, "period=last_7_days"],
  [
    "a custom range",
    "ranges.volume",
    { period: { start: "2026-11-01", end: "2026-11-20" } },
    "period=2026-11-01..2026-11-20",
  ],
  [
    "a period, filters and a pick",
    "picks.volume",
    { period: "last_7_days", filters: { network: "Visa" }, picks: { country: "Germany" } },
    "period=last_7_days&network=Visa&country=Germany",
  ],
] as const)(
  "blockUrl with %s reaches serve's API and gets the state written by hand",
  async (_, block, query, search) => {
    const url = blockUrl(endpoint, block, query) as string;
    const [dashboard, id] = block.split(".");
    const byHand = `${endpoint}dashboards/${dashboard}/blocks/${id}?${search}`;
    const [built, written] = await Promise.all(
      [url, byHand].map(async (u) => {
        const res = await fetch(u);
        return { status: res.status, body: await res.json() };
      }),
    );
    expect(built.status, url).toBe(200);
    expect(written.status, byHand).toBe(200);
    expect(built.body.state).toEqual(written.body.state);
    expect(built.body.block).toEqual(written.body.block);
  },
);

it("blockUrl leaves out filters whose value is undefined", () => {
  expect(
    blockUrl("/api/v1", "sales.revenue", {
      filters: { grain: undefined, channel: ["Web", "Retail"], region: "West" },
    }),
  ).toBe("/api/v1/dashboards/sales/blocks/revenue?channel=Web&channel=Retail&region=West");
  expect(blockUrl("/api/v1", "sales.revenue", { filters: { grain: undefined } })).toBe(
    "/api/v1/dashboards/sales/blocks/revenue",
  );
});
