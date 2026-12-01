import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolvePageState } from "../../src/compiler/page-state.js";
import { type ApiView, createApi } from "../../src/serve/api.js";
import type { ApiDashboard } from "../../src/serve/api-files.js";
import { serveBuild } from "./built.js";

const period = { asOf: "2026-01-06", range: { last: 7, unit: "day" }, compare: "none" };
const kpi = (metric: string) => ({ type: "kpi", id: "total", metric });
const select = (id: string) => ({ type: "select", id, column: "channel", multiple: true });

let root = "";
let out = "";
let server: Server | undefined;
let port = 0;
let dir = "";
let swapOnRead = false;
let swapped = false;

const view: ApiView = {
  current: () => {
    if (swapOnRead) queueMicrotask(() => (swapped = true));
    return swapped ? path.join(root, "next-build") : dir;
  },
  build: () => (swapped ? "new" : "old"),
  freshness: () => ({ updatedAt: swapped ? "new" : "old", late: false }),
};

const get = async (url: string) => {
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/dashboards/${url}`);
  return { status: res.status, body: await res.json() };
};
const dashboard = async (name: string): Promise<ApiDashboard> =>
  JSON.parse(
    await readFile(path.join(out, "_hatchmark", "api", "dashboards", `${name}.json`), "utf8"),
  );

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "hatchmark-api-parity-"));
  const put = (name: string, value: unknown) =>
    writeFile(path.join(root, name), typeof value === "string" ? value : JSON.stringify(value));
  for (const d of ["data", "metrics", "dashboards"]) await mkdir(path.join(root, d));
  await put("hatchmark.yaml", {
    version: 1,
    name: "API parity",
    locale: "en-US",
    timezone: "America/New_York",
    currency: "USD",
    theme: "west-coast",
    telemetry: false,
    dataDir: "data",
    metricsDir: "metrics",
    dashboardsDir: "dashboards",
    outDir: "dist",
    sources: {
      orders: { type: "csv", path: "data/orders.csv" },
      sizes: { type: "csv", path: "data/sizes.csv" },
    },
  });
  await put(
    "data/sizes.csv",
    "date,_width,amount\n2026-01-05,320,20\n2026-01-06,358,30\n2026-01-06,358,40\n",
  );
  await put("metrics/size_revenue.yaml", {
    label: "Size revenue",
    type: "aggregate",
    table: "sizes",
    aggregate: "sum",
    column: "amount",
    time: "date",
    format: { type: "number" },
    better: "up",
  });
  await put("dashboards/widths.yaml", {
    title: "Generated pick",
    period,
    blocks: [
      kpi("size_revenue"),
      { type: "bar_list", id: "widths", metric: "size_revenue", by: "_width" },
    ],
  });
  await put(
    "data/orders.csv",
    "date,channel,customer,amount\n2026-01-05,Online,x,20\n2026-01-06,Store,y,30\n2026-01-06,Store,x,40\n",
  );
  for (const [id, label, aggregate] of [
    ["median_order", "Median order", "median"],
    ["revenue", "Revenue", "sum"],
  ])
    await put(`metrics/${id}.yaml`, {
      label,
      type: "aggregate",
      table: "orders",
      aggregate,
      column: "amount",
      time: "date",
      format: { type: "number" },
      better: "up",
    });
  await put("dashboards/canonical.yaml", {
    title: "Complete select",
    period,
    filters: [select("channel")],
    blocks: [kpi("median_order")],
  });
  await put("dashboards/collision.yaml", {
    title: "Format select",
    period,
    filters: [select("format")],
    blocks: [kpi("revenue")],
  });
  await put("dashboards/picked.yaml", {
    title: "Pick and custom range",
    period,
    filters: [
      {
        type: "period",
        id: "period",
        options: [period.range, { last: 30, unit: "day" }],
        default: period.range,
      },
    ],
    blocks: [
      kpi("revenue"),
      { type: "bar_list", id: "channels", metric: "revenue", by: "channel" },
    ],
  });
  out = await serveBuild(root);
  dir = out;
  const api = createApi(view, { tokens: [], allowedOrigins: [] });
  server = createServer((req, res) => {
    void api(req, res, new URL(req.url ?? "/", "http://localhost"));
  });
  await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
  port = (server.address() as { port: number }).port;
}, 120_000);

afterAll(async () => {
  if (server) await new Promise((r) => server?.close(r));
  await rm(root, { recursive: true, force: true });
  await rm(out, { recursive: true, force: true });
});

describe("the serve API agrees with the page", () => {
  it("reads every value of a complete multiple select as All", async () => {
    const choices = (await dashboard("canonical")).segments?.selects?.[0];
    expect(choices?.options.map((o) => o.key)).toEqual(["Online", "Store"]);
    expect(choices?.blanks).toBeUndefined();
    const { status, body } = await get("canonical/blocks/total?channel=Online&channel=Store");
    expect(status).toBe(200);
    expect(body.block.value).toBe(30);
    expect(body.state.selects).toEqual({ channel: [] });
  });

  it("treats format as the page filter it is", async () => {
    const page = await dashboard("collision");
    const direct = resolvePageState(page, new URLSearchParams({ format: "Store" }));
    if ("problem" in direct) throw new Error(direct.problem.message);
    expect((direct.data.blocks[0] as { value: number }).value).toBe(70);
    const { status, body } = await get("collision/blocks/total?format=Store");
    expect(status).toBe(200);
    expect(body.block.value).toBe(70);
  });

  it("names the heading the card renders in the dashboard and the block payload", async () => {
    const html = await readFile(path.join(out, "picked", "index.html"), "utf8");
    const heading = html.match(/<h2 id="hm-channels-t">(.*?)<\/h2><p>(.*?)<\/p>/s);
    const expected = { title: heading?.[1], subtitle: heading?.[2] };
    const detail = await get("picked");
    const payload = await get("picked/blocks/channels");
    expect(payload.body.heading).toEqual(expected);
    expect(detail.body.blocks.find((b: { id: string }) => b.id === "channels").heading).toEqual(
      expected,
    );
  });

  it("keeps a pick on a custom day with its rows and clears it on a day without", async () => {
    const on = await get("picked/blocks/total?channel=Store&period=2026-01-06..2026-01-06");
    expect(on.status).toBe(200);
    expect(on.body.block.value).toBe(70);
    expect(on.body.state.picks).toEqual({ channel: "Store" });
    const off = await get("picked/blocks/total?channel=Store&period=2026-01-05..2026-01-05");
    expect(off.status).toBe(200);
    expect(off.body.block.value).toBe(20);
    expect(off.body.state.picks).toBeUndefined();
    expect(off.body.state.cleared).toBe("channel");
  });

  it("answers HM6008 for an advertised preset the build lacks, never unfiltered data", async () => {
    const gap = path.join(root, "gap-build");
    const missing = structuredClone(await dashboard("picked"));
    delete missing.segments?.states[""]?.periods?.presets.last_30_days;
    await mkdir(path.join(gap, "_hatchmark", "api", "dashboards"), { recursive: true });
    await writeFile(
      path.join(gap, "_hatchmark", "api", "dashboards.json"),
      await readFile(path.join(out, "_hatchmark", "api", "dashboards.json")),
    );
    await writeFile(
      path.join(gap, "_hatchmark", "api", "dashboards", "picked.json"),
      JSON.stringify(missing),
    );
    dir = gap;
    try {
      const { status, body } = await get("picked/blocks/total?period=last_30_days");
      expect(status).toBe(501);
      expect(body.diagnostics[0].code).toBe("HM6008");
    } finally {
      dir = out;
    }
  });

  it("applies a pick named like a draw option on the draw routes too", async () => {
    const picks = (await dashboard("widths")).segments?.crossfilter?.map((c) => c.id);
    expect(picks).toContain("_width");
    const payload = await get("widths/blocks/total?_width=358");
    expect(payload.body.block.value).toBe(70);
    expect(payload.body.state.picks).toEqual({ _width: "358" });
    const draw = await get("widths/blocks/total/draw/phone/390?_width=358");
    expect(draw.status).toBe(200);
    expect(draw.body.label).toMatch(/^Size revenue, 70,/);
  });

  it("answers HM6008 for a custom day the build can't compute, without waiting for a turn", async () => {
    const gap = path.join(root, "no-custom-build");
    const absent = structuredClone(await dashboard("picked"));
    const state = absent.segments?.states[""];
    if (state?.periods) delete state.periods.custom;
    await mkdir(path.join(gap, "_hatchmark", "api", "dashboards"), { recursive: true });
    await writeFile(
      path.join(gap, "_hatchmark", "api", "dashboards.json"),
      await readFile(path.join(out, "_hatchmark", "api", "dashboards.json")),
    );
    await writeFile(
      path.join(gap, "_hatchmark", "api", "dashboards", "picked.json"),
      JSON.stringify(absent),
    );
    let turns = 0;
    const busy = createApi(
      { current: () => gap, build: () => "b", freshness: () => undefined },
      {
        tokens: [],
        allowedOrigins: [],
        gate: async () => {
          turns++;
          return undefined;
        },
      },
    );
    const full = createServer((req, res) => {
      void busy(req, res, new URL(req.url ?? "/", "http://localhost"));
    });
    await new Promise<void>((r) => full.listen(0, "127.0.0.1", r));
    try {
      const { port: at } = full.address() as { port: number };
      const res = await fetch(
        `http://127.0.0.1:${at}/api/v1/dashboards/picked/blocks/total?period=2026-01-05..2026-01-05`,
      );
      expect(res.status).toBe(501);
      expect((await res.json()).diagnostics[0].code).toBe("HM6008");
      expect(turns).toBe(0);
    } finally {
      await new Promise((r) => full.close(r));
    }
  });

  it("keeps a request's build and freshness with the directory it read", async () => {
    swapOnRead = true;
    try {
      const { status, body } = await get("collision/blocks/total");
      expect(status).toBe(200);
      expect(body.block.value).toBe(90);
      expect([body.build, body.freshness.updatedAt]).toEqual(["old", "old"]);
    } finally {
      swapOnRead = false;
      swapped = false;
    }
  });
});
