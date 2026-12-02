import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { build } from "../../src/cli/commands/build.js";
import type { CommandContext } from "../../src/cli/io.js";
import { removeProjects, writeProject } from "../node/fixture.js";

afterAll(async () => {
  await removeProjects();
});

const io = {
  stdout: () => {},
  stderr: () => {},
  cwd: "/",
  env: {},
  stdoutIsTTY: false,
  isAgent: async () => false,
};

function orders(seed: number): string {
  const lines = ["ordered_at,region,channel,amount,cost,big"];
  const regions = ["US", "Europe", "Asia Pacific", "Latin America"];
  const channels = ["Direct", "Partner", "Online"];
  for (let day = 0; day < 300; day++) {
    const date = new Date(Date.UTC(2026, 0, 1 + day)).toISOString().slice(0, 10);
    for (const [r, region] of regions.entries())
      for (const [c, channel] of channels.entries()) {
        const amount = 100 + ((day * 7 + r * 13 + c * 5) % 50);
        const cost =
          ((day * 31 + r * 17 * seed + c * 11 * seed * seed) % 97) * seed +
          r * 40 * (seed === 1 ? 1 : -1) +
          200;
        lines.push(`${date},${region},${channel},${amount},${cost},${amount > 130}`);
      }
  }
  return `${lines.join("\n")}\n`;
}

async function attackProject(
  seed: number,
  blocks: unknown[],
  extra: Record<string, unknown> = {},
  filters?: unknown[],
) {
  const metric = (body: Record<string, unknown>) => ({
    format: { type: "currency" },
    better: "up",
    ...body,
  });
  const sum = (label: string, column: string) =>
    metric({
      label,
      type: "aggregate",
      table: "orders",
      aggregate: "sum",
      column,
      time: "ordered_at",
    });
  const { root } = await writeProject({
    "hatchmark.yaml": {
      version: 1,
      name: "Northwind Outfitters",
      dataDir: "data",
      metricsDir: "metrics",
      dashboardsDir: "dashboards",
      outDir: "dist",
      anchors: { week: "monday" },
      locale: "en-US",
      currency: "USD",
      timezone: "America/New_York",
      telemetry: false,
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "data/orders.csv": orders(seed),
    "metrics/revenue.yaml": sum("Revenue", "amount"),
    "metrics/cost.yaml": sum("Cost", "cost"),
    "metrics/orders_count.yaml": metric({
      label: "Orders",
      type: "aggregate",
      table: "orders",
      aggregate: "count",
      time: "ordered_at",
      format: { type: "number" },
    }),
    "metrics/profit.yaml": metric({ label: "Profit", type: "formula", expr: "revenue - cost" }),
    ...extra,
    "dashboards/attack.yaml": {
      title: "Attack",
      period: { asOf: "latest_data", range: "last_90_days", compare: "previous_period" },
      filters: filters ?? [
        {
          type: "period",
          id: "period",
          options: ["last_30_days", "last_90_days"],
          default: "last_90_days",
        },
        { type: "select", id: "region", label: "Region", column: "region", multiple: true },
      ],
      blocks,
    },
  });
  return root;
}

async function splitBuild(root: string) {
  const ctx: CommandContext = { io, root, mode: "json", color: false, quiet: false };
  const splitManifest = path.join(root, "split.json");
  const result = await build(ctx, { split: true, splitManifest, cache: false });
  expect(result.json, JSON.stringify(result.json).slice(0, 2000)).toMatchObject({ ok: true });
  const dist = path.join(root, "dist");
  const read = (file: string) => readFile(path.join(dist, file), "utf8");
  const manifest = JSON.parse(await readFile(splitManifest, "utf8"));
  return { read, manifest, files: (await readdir(dist, { recursive: true })).sort() };
}

async function leaks(blocks: unknown[], extra: Record<string, unknown> = {}, filters?: unknown[]) {
  const a = await splitBuild(await attackProject(1, blocks, extra, filters));
  const b = await splitBuild(await attackProject(3, blocks, extra, filters));
  const out: string[] = [];
  const page = a.manifest.pages[0];
  if ((await a.read(page.file)) !== (await b.read(page.file))) out.push("shell");
  for (const { file, metrics } of page.parts) {
    if (metrics.includes("cost")) continue;
    if ((await a.read(file)) !== (await b.read(file))) out.push(file);
  }
  return { out, a, b };
}

describe("split leak attacks", { timeout: 300_000 }, () => {
  it("control: a KPI outside cost", async () => {
    const { out } = await leaks([
      { type: "kpi", id: "rev", metric: "revenue", sparkline: true },
      { type: "kpi", id: "cost_kpi", metric: "cost", sparkline: true },
    ]);
    expect(out).toEqual([]);
  });
});

const SEGMENT = {
  "segments/big.yaml": { label: "Big orders", filters: [{ column: "big", op: "eq", value: true }] },
};
const ALL_FILTERS = [
  {
    type: "period",
    id: "period",
    options: ["last_30_days", "last_90_days"],
    default: "last_90_days",
  },
  { type: "select", id: "region", label: "Region", column: "region", multiple: true },
  { type: "select", id: "channel", label: "Channel", column: "channel" },
  { type: "grain", id: "grain", options: ["week", "month"], default: "week" },
  { type: "segment", id: "seg", segments: ["big"] },
];
const SINK = [
  { type: "kpi", id: "rev", metric: "revenue", sparkline: true },
  { type: "kpi", id: "cost_kpi", metric: "cost", sparkline: true },
  {
    type: "table",
    id: "t_cost",
    by: ["region", "channel"],
    metrics: ["revenue", "cost"],
    percentOfTotal: ["cost"],
    sort: { by: "cost", order: "desc" },
    limit: 2,
    other: true,
    subtotals: true,
  },
  {
    type: "table",
    id: "t_rev",
    by: ["region", "channel"],
    metrics: ["revenue"],
    percentOfTotal: ["revenue"],
    sort: { by: "revenue", order: "desc" },
    limit: 2,
    other: true,
    subtotals: true,
  },
  { type: "table", id: "t_rev_region", by: ["region"], metrics: ["revenue", "orders_count"] },
  {
    type: "table",
    id: "t_cost_region",
    by: ["region"],
    metrics: ["cost"],
    sort: { by: "cost", order: "asc" },
    limit: 2,
  },
  { type: "bar_list", id: "bl_rev", metric: "revenue", by: "region", limit: 2 },
  { type: "bar_list", id: "bl_cost", metric: "cost", by: "region", limit: 2 },
  {
    type: "bar",
    id: "bar_rev",
    metrics: ["revenue"],
    by: "region",
    sort: { by: "revenue", order: "desc" },
    limit: 2,
  },
  {
    type: "bar",
    id: "bar_cost",
    metrics: ["cost"],
    by: "region",
    sort: { by: "cost", order: "desc" },
    limit: 2,
  },
  { type: "bar", id: "bar_split_rev", metrics: ["revenue"], by: "region", split: "channel" },
  { type: "bar", id: "bar_split_cost", metrics: ["cost"], by: "region", split: "channel" },
  {
    type: "line",
    id: "line_rev",
    metrics: ["revenue"],
    grain: "week",
    grains: ["week", "month"],
    split: "channel",
  },
  {
    type: "line",
    id: "line_cost",
    metrics: ["cost"],
    grain: "week",
    grains: ["week", "month"],
    split: "channel",
  },
  { type: "pie", id: "pie_rev", metric: "revenue", by: "region" },
  { type: "donut", id: "donut_cost", metric: "cost", by: "region" },
  { type: "heatmap", id: "hm_rev", x: "region", y: "channel", value: "revenue" },
  { type: "heatmap", id: "hm_cost", x: "region", y: "channel", value: "cost" },
  { type: "text", id: "txt", markdown: "Revenue {{revenue}} {{revenue.change_pct}}" },
  { type: "kpi", id: "profit", metric: "profit" },
];

describe("kitchen sink", { timeout: 600_000 }, () => {
  it("leaks nothing outside cost", async () => {
    const { out } = await leaks(SINK, SEGMENT, ALL_FILTERS);
    expect(out).toEqual([]);
  });
});

const PERIOD_ONLY = [
  {
    type: "period",
    id: "period",
    options: ["last_30_days", "last_90_days"],
    default: "last_90_days",
  },
];
describe("crossfilter picks", { timeout: 600_000 }, () => {
  for (const [name, blocks] of Object.entries({
    bar_list: [{ type: "bar_list", id: "c", metric: "cost", by: "region", limit: 2 }],
    pie: [{ type: "pie", id: "c", metric: "cost", by: "region", limit: 2 }],
    bar: [
      {
        type: "bar",
        id: "c",
        metrics: ["cost"],
        by: "region",
        sort: { by: "cost", order: "desc" },
        limit: 2,
      },
    ],
    table: [
      {
        type: "table",
        id: "c",
        by: ["region"],
        metrics: ["cost"],
        sort: { by: "cost", order: "desc" },
        limit: 2,
      },
    ],
    heatmap: [{ type: "heatmap", id: "c", x: "channel", y: "region", value: "cost", limit: 2 }],
  })) {
    it(`${name} picking block ranked by cost`, async () => {
      const { out } = await leaks(
        [
          { type: "kpi", id: "rev", metric: "revenue" },
          { type: "bar_list", id: "rev_ch", metric: "revenue", by: "channel" },
          ...blocks,
        ],
        {},
        PERIOD_ONLY,
      );
      expect(out).toEqual([]);
    });
  }
  it("a column drawn by a revenue block and a cost block, both limited", async () => {
    const { out } = await leaks(
      [
        { type: "bar_list", id: "rev_region", metric: "revenue", by: "region", limit: 2 },
        { type: "bar_list", id: "cost_region", metric: "cost", by: "region", limit: 2 },
        { type: "kpi", id: "rev", metric: "revenue" },
      ],
      {},
      PERIOD_ONLY,
    );
    expect(out).toEqual([]);
  });
});

describe("more", { timeout: 600_000 }, () => {
  it("ratio chain and titles", async () => {
    const { out } = await leaks(
      [
        {
          type: "kpi",
          id: "rev",
          metric: "revenue",
          sparkline: true,
          title: "Revenue {{revenue.change}}",
        },
        { type: "kpi", id: "share", metric: "cost_share", sparkline: true },
        {
          type: "table",
          id: "t_share",
          by: ["region"],
          metrics: ["revenue", "cost_share"],
          sort: { by: "cost_share", order: "desc" },
          limit: 2,
        },
        {
          type: "table",
          id: "t_rev",
          by: ["region"],
          metrics: ["revenue"],
          sort: { by: "revenue", order: "desc" },
          limit: 2,
        },
        { type: "line", id: "l_share", metrics: ["cost_share"], grain: "week" },
        { type: "line", id: "l_rev", metrics: ["revenue"], grain: "week" },
      ],
      {
        "metrics/cost_share.yaml": {
          label: "Cost share",
          type: "ratio",
          numerator: "cost",
          denominator: "revenue",
          format: { type: "percent" },
          better: "down",
        },
      },
      [
        {
          type: "period",
          id: "period",
          options: ["last_30_days", "last_90_days"],
          default: "last_90_days",
        },
        { type: "select", id: "region", label: "Region", column: "region", multiple: true },
        { type: "select", id: "channel", label: "Channel", column: "channel" },
      ],
    );
    expect(out).toEqual([]);
  });
  it("crossfilter under a combined multiple select", async () => {
    const { out } = await leaks(
      [
        { type: "kpi", id: "rev", metric: "revenue" },
        { type: "bar_list", id: "c", metric: "cost", by: "channel", limit: 1 },
      ],
      {},
      [
        {
          type: "period",
          id: "period",
          options: ["last_30_days", "last_90_days"],
          default: "last_90_days",
        },
        { type: "select", id: "region", label: "Region", column: "region", multiple: true },
      ],
    );
    expect(out).toEqual([]);
  });
});
