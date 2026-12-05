import { readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  type BarData,
  type BlockData,
  crossKey,
  type FunnelData,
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

const csv = (rows: string[]) => `${rows.join("\n")}\n`;

const ORDERS_CSV = csv([
  "ordered_at,channel",
  "2026-05-10T10:00:00Z,Direct",
  "2026-05-14T10:00:00Z,Direct",
  "2026-05-18T10:00:00Z,Search",
]);

const CLICKS_CSV = csv([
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
]);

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
      name: "adv-crossfilter",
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

const PLAN_CSV = "month,v\n2026-05-01,10\n2026-06-01,10\n";
const PLAN_TIER_CSV = "month,tier,v\n2026-05-01,gold,4\n2026-05-01,silver,3\n2026-05-01,bronze,3\n";
const extraSources = {
  plan: { type: "csv" as const, path: "data/plan.csv" },
  plan_tier: { type: "csv" as const, path: "data/plan_tier.csv" },
};
const extraMetrics = {
  "metrics/placed_t.yaml": metric({
    type: "aggregate",
    table: "orders",
    time: "ordered_at",
    aggregate: "count",
    targets: [{ id: "t", grain: "month", table: "plan", date: "month", value: "v" }],
  }),
  "metrics/clicks_t.yaml": metric({
    type: "aggregate",
    table: "clicks",
    time: "clicked_at",
    aggregate: "count",
    targets: [{ id: "tt", grain: "month", table: "plan_tier", date: "month", value: "v" }],
  }),
};

const inPick = (data: SegmentData, column: string, key: string) =>
  (data.picks?.[crossKey("", column, key)]?.blocks[""] ?? []).map((b) => b.id).sort();

describe("crossfilter multi-source adversarial", () => {
  it("keeps multi-source table, funnel, scatter, and compared KPI whole under a one-sided pick", async () => {
    const { code, data } = await build(
      { "data/plan.csv": PLAN_CSV, "data/plan_tier.csv": PLAN_TIER_CSV },
      [
        { type: "table", id: "tbl", by: ["Channel"], metrics: ["placed", "clicks"] },
        { type: "funnel", id: "fun", steps: ["clicks", "placed"] },
        { type: "scatter", id: "sc", by: "Channel", x: "placed", y: "clicks" },
        {
          type: "kpi",
          id: "conv_cmp",
          metric: "conversion",
          compare: "previous_period",
          sparkline: true,
        },
        { type: "kpi", id: "clicks_titled", title: "Clicks {{clicks}}", metric: "clicks" },
        { type: "text", id: "txt_clicks", markdown: "{{clicks}} clicks" },
        { type: "kpi", id: "clicks_tgt", metric: "clicks_t", target: "tt" },
        { type: "bar_list", id: "by_tier", metric: "clicks", by: "tier" },
      ],
      { extraSources, extraMetrics },
    );
    expect(code).toBe(0);
    const ids = inPick(data, "tier", "gold");
    expect(ids).not.toContain("tbl");
    expect(ids).not.toContain("fun");
    expect(ids).not.toContain("sc");
    expect(ids).not.toContain("conv_cmp");
    expect(ids).toContain("clicks_titled");
    expect(ids).toContain("txt_clicks");
    expect(ids).toContain("clicks_tgt");
  });

  it("hides a table target lacking the picked column while filtering the single-source block", async () => {
    const { code, blockAt } = await build(
      { "data/plan.csv": PLAN_CSV, "data/plan_tier.csv": PLAN_TIER_CSV },
      [
        { type: "kpi", id: "placed_tgt", metric: "placed_t", target: "t" },
        { type: "bar", id: "placed_bar_tgt", metrics: ["placed_t"], grain: "month", target: "t" },
        { type: "bar_list", id: "by_channel", metric: "placed", by: "channel" },
      ],
      { extraSources, extraMetrics },
    );
    expect(code).toBe(0);
    const kpi = blockAt<KpiData>("placed_tgt", "channel", "Direct");
    const bar = blockAt<BarData>("placed_bar_tgt", "channel", "Direct");
    expect(kpi?.value).toBe(2);
    expect(kpi?.target?.hidden).toBe("filter");
    expect(bar?.target?.hidden).toBe("filter");
  });

  it("filters every multi-source block on both sides when both sources have the picked column", async () => {
    const { root, code, blockAt } = await build({}, [
      { type: "bar_list", id: "by_channel", metric: "clicks", by: "Channel" },
      { type: "funnel", id: "fun", steps: ["clicks", "placed"] },
      { type: "scatter", id: "sc", by: "tier", x: "clicks", y: "clicks" },
      {
        type: "kpi",
        id: "conv_cmp",
        metric: "conversion",
        compare: "previous_period",
        sparkline: true,
      },
      { type: "line", id: "ln", metrics: ["placed", "clicks"], grain: "month" },
      { type: "text", id: "tx", markdown: "{{conversion}} conv, {{placed}} orders" },
    ]);
    expect(code).toBe(0);
    const oracle = await Oracle.open();
    try {
      const o = path.join(root, "data/orders.csv").replaceAll("'", "''");
      const c = path.join(root, "data/clicks.csv").replaceAll("'", "''");
      for (const ch of ["Direct", "Search"]) {
        const [row] = await oracle.rows(
          `SELECT (SELECT COUNT(*) FROM read_csv('${o}', header=true) WHERE channel='${ch}') AS placed, (SELECT COUNT(*) FROM read_csv('${c}', header=true) WHERE "Channel"='${ch}') AS clicks`,
        );
        const fun = blockAt<FunnelData>("fun", "Channel", ch);
        expect(fun?.steps.map((s) => s.value)).toEqual([Number(row?.clicks), Number(row?.placed)]);
        expect(blockAt<KpiData>("conv_cmp", "Channel", ch)?.value).toBeCloseTo(
          Number(row?.placed) / Number(row?.clicks),
          10,
        );
        const tx = blockAt<TextData>("tx", "Channel", ch);
        expect(tx?.values.conversion?.value).toBeCloseTo(
          Number(row?.placed) / Number(row?.clicks),
          10,
        );
        expect(tx?.values.placed?.value).toBe(Number(row?.placed));
        const ln = blockAt<LineData>("ln", "Channel", ch);
        const sums = ln?.series.map((s) =>
          s.values.reduce<number>((a, v) => a + (typeof v === "number" ? v : 0), 0),
        );
        expect(sums).toEqual([Number(row?.placed), Number(row?.clicks)]);
      }
    } finally {
      oracle.close();
    }
  });

  it("refuses a dashboard select filter on a one-sided column with HM2013", async () => {
    const { code } = await build(
      {
        "data/orders.csv": csv([
          "ordered_at,channel,segment",
          "2026-05-10T10:00:00Z,Direct,vip",
          "2026-05-14T10:00:00Z,Direct,vip",
          "2026-05-18T10:00:00Z,Search,std",
        ]),
      },
      [{ type: "kpi", id: "conv", metric: "conversion" }],
      { filters: [{ type: "select", id: "segment", column: "segment" }] },
    ).catch(() => ({ code: 1 }));
    expect(code).not.toBe(0);
  });

  it("keeps a multi-source map unchanged under a one-sided pick and filters on a both-sided map pick", async () => {
    const { code, data } = await build(
      {
        "data/orders.csv": csv([
          "ordered_at,channel,country",
          "2026-05-10T10:00:00Z,Direct,US",
          "2026-05-14T10:00:00Z,Direct,US",
          "2026-05-18T10:00:00Z,Search,CA",
        ]),
        "data/clicks.csv": csv([
          "clicked_at,Channel,tier,country",
          "2026-05-10T10:00:00Z,Direct,gold,US",
          "2026-05-11T10:00:00Z,Direct,gold,US",
          "2026-05-12T10:00:00Z,Direct,silver,CA",
          "2026-05-13T10:00:00Z,Search,bronze,CA",
          "2026-05-14T10:00:00Z,Search,gold,US",
        ]),
      },
      [
        { type: "map", id: "m", geo: "world-countries", region: "country", value: "conversion" },
        { type: "kpi", id: "conv", metric: "conversion" },
        { type: "bar_list", id: "by_tier", metric: "clicks", by: "tier" },
      ],
    );
    expect(code).toBe(0);
    expect(
      (
        data.picks?.[crossKey("", "country", "United States")]?.blocks[""]?.find(
          (b) => b.id === "conv",
        ) as KpiData | undefined
      )?.value,
    ).toBeCloseTo(2 / 3, 10);
    expect(inPick(data, "tier", "gold")).not.toContain("m");
  });
});
