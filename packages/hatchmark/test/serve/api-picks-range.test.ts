import { afterAll, expect, it } from "vitest";
import { createApi } from "../../src/serve/api.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, removeProjects, writeProject } from "../node/fixture.js";
import { serveBuild } from "./built.js";

afterAll(removeProjects);

async function serve(out: string) {
  const { createServer } = await import("node:http");
  const api = createApi(
    { current: () => out, build: () => "b", freshness: () => undefined },
    { tokens: [], allowedOrigins: [] },
  );
  const server = createServer((req, res) => {
    void api(req, res, new URL(req.url ?? "/", "http://localhost"));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return {
    get: async (p: string) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/v1${p}`);
      return { status: res.status, body: await res.json() };
    },
    close: () => new Promise((r) => server.close(r)),
  };
}

it("offers a pick exactly when a request for it applies, in presets and custom ranges", async () => {
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "picks-range",
      timezone: "UTC",
      sources: { sales: { type: "csv", path: "data/sales.csv" } },
    },
    "data/sales.csv":
      "date,channel,amount\n2026-01-10,Online,20\n2026-01-10,Store,70\n2026-01-31,Online,11\n",
    "metrics/amount.yaml": metric({
      type: "aggregate",
      table: "sales",
      time: "date",
      aggregate: "sum",
      column: "amount",
    }),
    "dashboards/sales.yaml": {
      title: "Sales",
      period: { asOf: "2026-01-31", range: "last_7_days", compare: "none" },
      filters: [
        {
          type: "period",
          id: "period",
          options: ["last_7_days", "last_30_days"],
          default: "last_7_days",
        },
      ],
      blocks: [
        { type: "bar_list", id: "channels", metric: "amount", by: "channel" },
        { type: "kpi", id: "total", metric: "amount" },
      ],
    },
  });
  const api = await serve(await serveBuild(root));
  try {
    const info = (await api.get("/dashboards/sales")).body;
    const column = info.filters.picks.find((p: { id: string }) => p.id === "channel");
    expect(column.options).toEqual(expect.arrayContaining(["Online", "Store"]));
    const offeredAt = async (state: string) => {
      const answer = await api.get(`/dashboards/sales/blocks/channels?${state}`);
      expect(answer.status, `${state} ${JSON.stringify(answer.body)}`).toBe(200);
      const pick = answer.body.block.pick;
      return new Set<string>((pick?.keys ?? []).filter((k: string | null) => k !== null));
    };
    const applies = async (state: string, key: string) => {
      const query = new URLSearchParams(state);
      query.set("channel", key);
      const answer = await api.get(`/dashboards/sales/blocks/total?${query}`);
      expect(answer.status).toBe(200);
      return answer.body.state.picks?.channel === key;
    };
    const states = [
      "",
      "period=last_30_days",
      "period=2026-01-10..2026-01-10",
      "period=2026-01-10..2026-01-31",
      "period=2026-01-20..2026-01-31",
      "period=2026-01-11..2026-01-20",
    ];
    const seen: Record<string, string[]> = {};
    for (const state of states) {
      const offered = await offeredAt(state);
      seen[state] = [...offered].sort();
      for (const key of column.options as string[])
        expect(await applies(state, key), `${state} ${key}`).toBe(offered.has(key));
    }
    expect(seen).toEqual({
      "": ["Online"],
      "period=last_30_days": ["Online", "Store"],
      "period=2026-01-10..2026-01-10": ["Online", "Store"],
      "period=2026-01-10..2026-01-31": ["Online", "Store"],
      "period=2026-01-20..2026-01-31": ["Online"],
      "period=2026-01-11..2026-01-20": [],
    });
    const store = await api.get(
      "/dashboards/sales/blocks/total?period=2026-01-10..2026-01-10&channel=Store",
    );
    expect(store.body.state.picks).toEqual({ channel: "Store" });
  } finally {
    await api.close();
  }
}, 120_000);
