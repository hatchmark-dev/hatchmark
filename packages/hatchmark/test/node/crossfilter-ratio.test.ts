import { readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  type BarListData,
  type BlockData,
  crossKey,
  type KpiData,
  type LineData,
  type SegmentData,
  type TextData,
} from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 120_000 });

afterAll(removeProjects);

const PERIOD = { asOf: "2026-06-30", range: "last_12_months", compare: "none" };

const ORDERS_CSV = `${[
  "ordered_at,channel",
  "2026-05-10T10:00:00Z,Direct",
  "2026-05-14T10:00:00Z,Direct",
  "2026-05-18T10:00:00Z,Search",
].join("\n")}\n`;

const CLICKS_CSV = `${[
  "clicked_at,Channel,tier",
  "2026-05-10T10:00:00Z,Direct,gold",
  "2026-05-11T10:00:00Z,Direct,gold",
  "2026-05-12T10:00:00Z,Direct,silver",
  "2026-05-13T10:00:00Z,Direct,bronze",
  "2026-05-14T10:00:00Z,Search,gold",
  "2026-05-15T10:00:00Z,Search,silver",
  "2026-05-16T10:00:00Z,Search,silver",
  "2026-05-17T10:00:00Z,Search,bronze",
  "2026-05-18T10:00:00Z,Search,bronze",
].join("\n")}\n`;

async function build(
  files: Record<string, string>,
  blocks: unknown[],
  options: {
    extraSources?: Record<string, { type: "csv"; path: string }>;
    extraMetrics?: Record<string, unknown>;
    filters?: unknown[];
  } = {},
) {
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "ratio-crossfilter",
      timezone: "UTC",
      sources: {
        orders: { type: "csv", path: "data/orders.csv" },
        clicks: { type: "csv", path: "data/clicks.csv" },
        ...options.extraSources,
      },
    },
    "data/orders.csv": ORDERS_CSV,
    "data/clicks.csv": CLICKS_CSV,
    ...files,
    "metrics/placed.yaml": metric({
      type: "aggregate",
      table: "orders",
      time: "ordered_at",
      aggregate: "count",
    }),
    "metrics/clicks.yaml": metric({
      type: "aggregate",
      table: "clicks",
      time: "clicked_at",
      aggregate: "count",
    }),
    "metrics/conversion.yaml": metric({
      type: "ratio",
      numerator: "placed",
      denominator: "clicks",
      format: { type: "percent", decimals: 1 },
    }),
    ...options.extraMetrics,
    "dashboards/d.yaml": {
      title: "D",
      period: PERIOD,
      ...(options.filters ? { filters: options.filters } : {}),
      blocks,
    },
  });
  const built = await buildProject(root, ["--no-cache"]);
  const html = await readFile(path.join(root, "dist/d/index.html"), "utf8");
  const json = html.match(
    /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s,
  );
  const data: SegmentData = readSegments(JSON.parse(json?.[1] ?? "{}"));
  const blockAt = <T extends BlockData>(
    id: string,
    column?: string,
    key?: string,
    header = "",
  ): T | undefined => {
    const own =
      column === undefined || key === undefined
        ? undefined
        : data.picks?.[crossKey(header, column, key)]?.blocks[""];
    return (
      (own?.find((b) => b.id === id) as T | undefined) ??
      (data.states?.[header]?.data.blocks.find((b) => b.id === id) as T | undefined)
    );
  };
  return { root, code: built.code, data, blockAt };
}

describe("crossfilter scope on multi-source blocks", () => {
  it("leaves a cross-source ratio unfiltered when a pick column exists on only the denominator", async () => {
    const { root, code, data, blockAt } = await build({}, [
      { type: "kpi", id: "conv", metric: "conversion" },
      { type: "kpi", id: "total_clicks", metric: "clicks" },
      { type: "bar_list", id: "by_tier", metric: "clicks", by: "tier" },
    ]);
    expect(code).toBe(0);
    expect(data.crossfilter?.map((c) => c.id)).toEqual(["tier"]);

    const oracle = await Oracle.open();
    try {
      const ordersPath = path.join(root, "data/orders.csv").replaceAll("'", "''");
      const clicksPath = path.join(root, "data/clicks.csv").replaceAll("'", "''");
      const [base] = await oracle.rows(`
        SELECT
          (SELECT COUNT(*) FROM read_csv('${ordersPath}', header=true)) AS placed,
          (SELECT COUNT(*) FROM read_csv('${clicksPath}', header=true)) AS clicks,
          (SELECT COUNT(*) FROM read_csv('${clicksPath}', header=true) WHERE tier = 'gold') AS gold_clicks
      `);
      const expectedBase = Number(base?.placed) / Number(base?.clicks);
      expect(blockAt<KpiData>("total_clicks")?.value).toBe(Number(base?.clicks));
      expect(blockAt<KpiData>("total_clicks", "tier", "gold")?.value).toBe(
        Number(base?.gold_clicks),
      );
      expect(blockAt<KpiData>("conv")?.value).toBeCloseTo(expectedBase, 10);
      expect(blockAt<KpiData>("conv", "tier", "gold")?.value).toBeCloseTo(expectedBase, 10);
    } finally {
      oracle.close();
    }
  });

  it("leaves a cross-source ratio unfiltered when a pick column exists on only the numerator", async () => {
    const { code, data, blockAt } = await build(
      {
        "data/orders.csv": `${[
          "ordered_at,channel,segment",
          "2026-05-10T10:00:00Z,Direct,vip",
          "2026-05-14T10:00:00Z,Direct,vip",
          "2026-05-18T10:00:00Z,Search,std",
        ].join("\n")}\n`,
      },
      [
        { type: "kpi", id: "conv", metric: "conversion" },
        { type: "kpi", id: "total_orders", metric: "placed" },
        { type: "bar_list", id: "by_segment", metric: "placed", by: "segment" },
      ],
    );
    expect(code).toBe(0);
    expect(data.crossfilter?.map((c) => c.id)).toEqual(["segment"]);
    expect(blockAt<KpiData>("total_orders", "segment", "vip")?.value).toBe(2);
    expect(blockAt<KpiData>("conv")?.value).toBeCloseTo(3 / 9, 10);
    expect(blockAt<KpiData>("conv", "segment", "vip")?.value).toBeCloseTo(3 / 9, 10);
  });

  it("offers no pick when the only other block is a cross-source ratio lacking the column on one side", async () => {
    const { code, data } = await build({}, [
      { type: "kpi", id: "conv", metric: "conversion" },
      { type: "bar_list", id: "by_tier", metric: "clicks", by: "tier" },
    ]);
    expect(code).toBe(0);
    expect(data.crossfilter).toBeUndefined();
    expect(data.picks).toBeUndefined();
  });

  it("filters both sides of a cross-source ratio when both sources have the picked column", async () => {
    const { root, code, data, blockAt } = await build({}, [
      { type: "kpi", id: "conv", metric: "conversion" },
      { type: "bar_list", id: "by_channel", metric: "clicks", by: "Channel" },
    ]);
    expect(code).toBe(0);
    expect(data.crossfilter?.map((c) => c.id)).toEqual(["Channel"]);

    const oracle = await Oracle.open();
    try {
      const ordersPath = path.join(root, "data/orders.csv").replaceAll("'", "''");
      const clicksPath = path.join(root, "data/clicks.csv").replaceAll("'", "''");
      for (const ch of ["Direct", "Search"]) {
        const [row] = await oracle.rows(`
          SELECT
            (SELECT COUNT(*) FROM read_csv('${ordersPath}', header=true) WHERE channel = '${ch}') AS placed,
            (SELECT COUNT(*) FROM read_csv('${clicksPath}', header=true) WHERE "Channel" = '${ch}') AS clicks
        `);
        expect(blockAt<KpiData>("conv", "Channel", ch)?.value).toBeCloseTo(
          Number(row?.placed) / Number(row?.clicks),
          10,
        );
      }
    } finally {
      oracle.close();
    }
  });

  it("leaves a cross-source ratio unfiltered when its sources type the picked column differently", async () => {
    const { code, blockAt } = await build(
      {
        "data/orders.csv": `${[
          "ordered_at,code",
          "2026-05-10T10:00:00Z,1",
          "2026-05-13T10:00:00Z,x",
          "2026-05-15T10:00:00Z,2",
        ].join("\n")}\n`,
        "data/clicks.csv": `${[
          "clicked_at,code",
          "2026-05-10T10:00:00Z,1",
          "2026-05-11T10:00:00Z,1",
          "2026-05-12T10:00:00Z,2",
          "2026-05-13T10:00:00Z,2",
          "2026-05-14T10:00:00Z,2",
          "2026-05-15T10:00:00Z,2",
        ].join("\n")}\n`,
      },
      [
        { type: "kpi", id: "conv", metric: "conversion" },
        { type: "kpi", id: "total_clicks", metric: "clicks" },
        { type: "bar_list", id: "by_code", metric: "clicks", by: "code" },
      ],
    );
    expect(code).toBe(0);
    expect(blockAt<KpiData>("total_clicks", "code", "1")?.value).toBe(2);
    expect(blockAt<KpiData>("conv")?.value).toBeCloseTo(3 / 6, 10);
    expect(blockAt<KpiData>("conv", "code", "1")?.value).toBeCloseTo(3 / 6, 10);
  });

  it("leaves a nested 3-source ratio unfiltered when one transitive source lacks the column", async () => {
    const { code, blockAt } = await build(
      {
        "data/sessions.csv": `${[
          "started_at,channel,tier",
          "2026-05-10T10:00:00Z,Direct,gold",
          "2026-05-12T10:00:00Z,Direct,silver",
          "2026-05-14T10:00:00Z,Search,gold",
          "2026-05-16T10:00:00Z,Search,bronze",
          "2026-05-17T10:00:00Z,Search,bronze",
          "2026-05-18T10:00:00Z,Search,silver",
        ].join("\n")}\n`,
      },
      [
        { type: "kpi", id: "nested", metric: "sessions_per_conv" },
        { type: "kpi", id: "total_sessions", metric: "sessions" },
        { type: "bar_list", id: "by_tier", metric: "clicks", by: "tier" },
      ],
      {
        extraSources: { sessions: { type: "csv", path: "data/sessions.csv" } },
        extraMetrics: {
          "metrics/sessions.yaml": metric({
            type: "aggregate",
            table: "sessions",
            time: "started_at",
            aggregate: "count",
          }),
          "metrics/sessions_per_conv.yaml": metric({
            type: "ratio",
            numerator: "sessions",
            denominator: "conversion",
          }),
        },
      },
    );
    expect(code).toBe(0);
    expect(blockAt<KpiData>("total_sessions", "tier", "gold")?.value).toBe(2);
    expect(blockAt<KpiData>("nested")?.value).toBeCloseTo(6 / (3 / 9), 10);
    expect(blockAt<KpiData>("nested", "tier", "gold")?.value).toBeCloseTo(6 / (3 / 9), 10);
  });

  it("leaves multi-source line, text, bar_list, and title-referencing blocks unfiltered when one source lacks the column", async () => {
    const { code, blockAt } = await build({}, [
      { type: "line", id: "both", metrics: ["placed", "clicks"], grain: "month" },
      { type: "text", id: "summary", markdown: "{{placed}} of {{clicks}}" },
      { type: "bar_list", id: "conv_by_channel", metric: "conversion", by: "channel" },
      { type: "kpi", id: "with_title", title: "Clicks ({{placed}} orders)", metric: "clicks" },
      { type: "kpi", id: "only_clicks", metric: "clicks" },
      { type: "bar_list", id: "by_tier", metric: "clicks", by: "tier" },
    ]);
    expect(code).toBe(0);
    expect(blockAt<KpiData>("only_clicks", "tier", "gold")?.value).toBe(3);

    const baseLine = blockAt<LineData>("both");
    expect(blockAt<LineData>("both", "tier", "gold")?.series).toEqual(baseLine?.series);

    const baseText = blockAt<TextData>("summary");
    expect(blockAt<TextData>("summary", "tier", "gold")?.values).toEqual(baseText?.values);

    const baseList = blockAt<BarListData>("conv_by_channel");
    expect(blockAt<BarListData>("conv_by_channel", "tier", "gold")?.rows).toEqual(baseList?.rows);

    const baseTitleKpi = blockAt<KpiData>("with_title");
    const pickedTitleKpi = blockAt<KpiData>("with_title", "tier", "gold");
    expect(pickedTitleKpi?.value).toBe(baseTitleKpi?.value);
    expect(pickedTitleKpi?.title).toBe(baseTitleKpi?.title);
  });

  it("combines a shared dashboard select filter with a one-sided crossfilter pick without mismatching the ratio", async () => {
    const { code, data, blockAt } = await build(
      {},
      [
        { type: "kpi", id: "conv", metric: "conversion" },
        { type: "kpi", id: "total_clicks", metric: "clicks" },
        { type: "bar_list", id: "by_tier", metric: "clicks", by: "tier" },
      ],
      {
        filters: [{ type: "select", id: "channel", column: "channel" }],
      },
    );
    expect(code).toBe(0);
    expect(data.crossfilter?.map((c) => c.id)).toEqual(["tier"]);
    const directHeader = JSON.stringify([["Direct"], ""]);
    expect(blockAt<KpiData>("total_clicks", undefined, undefined, directHeader)?.value).toBe(4);
    expect(blockAt<KpiData>("total_clicks", "tier", "gold", directHeader)?.value).toBe(2);
    expect(blockAt<KpiData>("conv", undefined, undefined, directHeader)?.value).toBeCloseTo(
      2 / 4,
      10,
    );
    expect(blockAt<KpiData>("conv", "tier", "gold", directHeader)?.value).toBeCloseTo(2 / 4, 10);
  });
});
