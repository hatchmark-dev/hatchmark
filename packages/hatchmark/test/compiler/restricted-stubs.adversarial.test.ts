import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { build } from "../../src/cli/commands/build.js";
import type { CommandContext } from "../../src/cli/io.js";
import { blockReach, splitPage } from "../../src/compiler/index.js";
import type { PageData } from "../../src/compiler/page-state.js";
import { loadAt, removeProjects, writeProject } from "../node/fixture.js";

afterAll(removeProjects);

const io = {
  stdout: () => {},
  stderr: () => {},
  cwd: "/",
  env: {},
  stdoutIsTTY: false,
  isAgent: async () => false,
};

function orders(variant: number, year = 2026): string {
  const lines = ["ordered_at,region,channel,tier,amount,cost"];
  const regions =
    variant === 1
      ? ["US", "Europe", "Asia Pacific"]
      : ["US", "Europe", "Asia Pacific", "Latin America", "Africa"];
  const channels = ["Direct", "Partner"];
  for (let day = 0; day < 300; day++) {
    const date = new Date(Date.UTC(year, 0, 1 + day)).toISOString().slice(0, 10);
    for (const [r, region] of regions.entries())
      for (const [c, channel] of channels.entries()) {
        const amount = 100 + ((day * 7 + r * 13 + c * 5) % 50);
        const weight = variant === 1 ? r + 2 : regions.length - r + 7;
        lines.push(
          `${date},${region},${channel},${r % 2 ? "enterprise" : "standard"},${amount},${(amount * weight) / 10}`,
        );
      }
  }
  return `${lines.join("\n")}\n`;
}

async function stubsOf(variant: number, year = 2026) {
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
    "data/orders.csv": orders(variant, year),
    "metrics/revenue.yaml": sum("Revenue", "amount"),
    "metrics/cost.yaml": sum("Cost", "cost"),
    "metrics/profit.yaml": metric({ label: "Profit", type: "formula", expr: "revenue - cost" }),
    "metrics/cost_share.yaml": metric({
      label: "Cost share",
      type: "ratio",
      numerator: "cost",
      denominator: "revenue",
    }),
    "dashboards/margins.yaml": {
      title: "Margins",
      period: { asOf: "2026-10-27", range: "last_90_days", compare: "previous_period" },
      filters: [
        {
          type: "period",
          id: "period",
          options: ["last_30_days", "last_90_days"],
          default: "last_90_days",
        },
        { type: "select", id: "region", label: "Region", column: "region", multiple: true },
      ],
      blocks: [
        { type: "kpi", id: "revenue", metric: "revenue" },
        { type: "kpi", id: "cost_share", metric: "cost_share" },
        { type: "kpi", id: "profit", metric: "profit", title: "Profit is {{profit}}" },
        {
          type: "kpi",
          id: "cost",
          metric: "cost",
          title: "Cost is {{cost}} ({{cost.change_pct}})",
        },
        {
          type: "bar",
          id: "cost_by_region",
          metrics: ["cost"],
          by: "region",
          title: "Cost by region",
        },
        { type: "table", id: "regions", by: ["region"], metrics: ["cost", "revenue"] },
        {
          type: "line",
          id: "trend",
          metrics: ["revenue"],
          grain: "week",
          title: "Revenue against {{cost}} of cost",
        },
        { type: "text", id: "cost_note", markdown: "Cost was {{cost}}." },
        { type: "bar", id: "both", metrics: ["cost", "revenue"], by: "region" },
        { type: "line", id: "split_cost", metrics: ["cost"], grain: "week", split: "region" },
        { type: "area", id: "split_rev", metrics: ["revenue"], grain: "week", split: "channel" },
        { type: "bar", id: "share", metrics: ["cost"], split: "region" },
        { type: "heatmap", id: "tiers", x: "region", y: "channel", value: "tier" },
      ],
    },
  });
  const ctx: CommandContext = { io, root, mode: "json", color: false, quiet: false };
  const result = await build(ctx, { freshness: true, cache: false });
  if ((result.json as { ok?: boolean }).ok !== true)
    expect(result.json).toMatchObject({ ok: true });
  const { project } = await loadAt(root);
  const { positional: _, ...page } = JSON.parse(
    await readFile(path.join(root, "dist/_hatchmark/api/dashboards/margins.json"), "utf8"),
  );
  return {
    stubs: splitPage(page as PageData, blockReach(project, "margins")).stubs,
    page: page as PageData,
  };
}

describe("restricted stubs", { timeout: 120_000 }, () => {
  it("are identical when the page's window holds no rows at all", async () => {
    const full = await stubsOf(1);
    const empty = await stubsOf(1, 2020);
    expect(empty.stubs).toEqual(full.stubs);
  });

  it("are identical when the numbers, the ranking and the row count of the data change", async () => {
    const a = await stubsOf(1);
    const b = await stubsOf(2);
    expect(b.stubs).toEqual(a.stubs);
    const json = JSON.stringify(a.stubs);
    expect(json).not.toContain("{{");
    for (const region of ["US", "Europe", "Asia Pacific"]) expect(json).not.toContain(region);
    expect(a.stubs.find((s) => s.id === "cost")?.title).toBe("Cost");
    expect(a.stubs.map((s) => s.id)).toEqual(a.page.data.blocks.map((b) => b.id));
  });

  it("name the metrics a block shows or names, not a formula's inputs", async () => {
    const { stubs } = await stubsOf(1);
    const metrics = Object.fromEntries(stubs.map((s) => [s.id, s.metrics]));
    expect(metrics.cost_share).toEqual(["Cost share"]);
    expect(metrics.trend).toEqual(["Revenue", "Cost"]);
    expect(metrics.split_cost).toEqual(["Cost"]);
    expect(metrics.split_rev).toEqual(["Revenue"]);
    expect(metrics.tiers).toEqual([]);
    expect(metrics.regions).toEqual(["Cost", "Revenue"]);
  });
});
