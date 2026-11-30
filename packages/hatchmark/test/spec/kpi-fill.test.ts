import { describe, expect, it } from "vitest";
import { themeFor } from "../../src/render/theme.js";
import { checkReferences } from "../../src/spec/index.js";
import { kpiShapeHeight } from "../../src/spec/kpi-fit.js";
import { CONFIG, DASHBOARD, METRICS, projectFrom } from "./helpers.js";

const PERIOD = { asOf: "latest_data", range: "last_12_months", compare: "previous_period" };

const kpi = (metric: string, extra: Record<string, unknown> = {}) => ({
  type: "kpi",
  metric,
  ...extra,
});
const line = (extra: Record<string, unknown> = {}) => ({
  type: "line",
  title: "Revenue by month",
  metrics: ["revenue"],
  grain: "month",
  span: 8,
  ...extra,
});
const pair = (extra: Record<string, unknown> = {}) => [kpi("revenue", extra), kpi("orders", extra)];
const group = (blocks: unknown[], extra: Record<string, unknown> = {}) => ({
  type: "group",
  span: 4,
  blocks,
  ...extra,
});

const { time: _, ...UNTIMED } = METRICS.orders as Record<string, unknown>;

interface Options {
  theme?: string;
  nav?: boolean;
  period?: unknown;
}

function check(blocks: unknown[], { theme, nav = false, period = PERIOD }: Options = {}) {
  const project = projectFrom({
    ...(theme === undefined ? {} : { config: { ...CONFIG, theme } }),
    metrics: { ...METRICS, untimed: UNTIMED },
    dashboards: {
      sales: { title: "Sales", period, blocks },
      ...(nav ? { refunds: { ...DASHBOARD, title: "Refunds" } } : {}),
    },
  });
  return checkReferences(project).filter((d) => d.file === "dashboards/sales.yaml");
}

const fills = (blocks: unknown[], options?: Options) =>
  check(blocks, options).filter((d) => d.code === "HM5080");

function expectClean(blocks: unknown[], options?: Options) {
  expect(
    check(blocks, options).filter((d) => d.code === "HM5080" || d.severity === "error"),
  ).toEqual([]);
}

describe("KPIs that leave most of their row empty (HM5080)", () => {
  it("warns for a KPI group beside a tall line chart, with each option's spec change", () => {
    const found = fills([group(pair()), line({ height: "tall" })]);
    expect(found).toMatchObject([
      {
        severity: "warning",
        pointer: "/blocks/0",
        message:
          "at 1440 px these 2 KPIs fill about 106 px of the 486 px row the chart beside them sets, so about 380 px under them stays empty",
        label: "about 380 px empty",
        help: [
          "stack them: set direction: column on the group",
          "give them a row of their own: set span: 12 on the group",
        ].join("\n"),
      },
    ]);
  });

  it("offers sparklines only when they would fill the row", () => {
    const found = fills([group(pair()), line()]);
    expect(found[0]?.help?.split("\n")).toEqual([
      "stack them: set direction: column on the group",
      "turn on their sparklines: set sparkline: true on each KPI",
      "give them a row of their own: set span: 12 on the group",
    ]);
  });

  it("offers sparklines only when every KPI without one has a time column", () => {
    const period = { ...PERIOD, compare: "none" };
    const blocks = [group([kpi("untimed"), kpi("untimed", { id: "again" })]), line()];
    const found = fills(blocks, { period });
    expect(found).toHaveLength(1);
    expect(found[0]?.help).not.toMatch(/sparkline/);
  });

  it("names the spec change for KPIs outside a group", () => {
    const found = fills([...pair({ span: 2 }), line({ height: "tall" })]);
    expect(found).toMatchObject([{ pointer: "/blocks/0" }]);
    expect(found[0]?.help?.split("\n")).toEqual([
      "stack them: put them in a group with direction: column and span: 4",
      "give them a row of their own: put them in a group with span: 12",
    ]);
  });

  it("keeps KPIs outside a group side by side however narrow, as the page draws them", () => {
    const found = fills([
      kpi("revenue", { span: 1 }),
      kpi("orders", { span: 3 }),
      line({ height: "tall" }),
    ]);
    expect(found).toMatchObject([{ pointer: "/blocks/0", message: /about 106 px of the 486 px/ }]);
  });

  it("stacks a grouped strip that does not fit, at the width beside the navigation", () => {
    const blocks = [
      group([kpi("revenue", { span: 1 }), kpi("orders", { span: 2 })]),
      line({ height: "tall" }),
    ];
    expect(fills(blocks)).toHaveLength(1);
    expect(fills(blocks, { nav: true })).toEqual([]);
  });

  it("does not warn for a strip of KPIs across the top", () => {
    expect(
      fills([
        kpi("revenue"),
        kpi("orders"),
        kpi("avg_order_value"),
        kpi("revenue", { id: "again" }),
        line({ span: 12, height: "tall" }),
      ]),
    ).toEqual([]);
  });

  it("does not warn for a rail of stacked KPIs", () => {
    for (const height of ["compact", "default", "tall"]) {
      expect(fills([group(pair(), { direction: "column" }), line({ height })])).toEqual([]);
    }
  });

  it("does not warn for KPIs with sparklines beside a default chart", () => {
    expect(fills([group(pair({ sparkline: true })), line()])).toEqual([]);
    expect(fills([...pair({ span: 2, sparkline: true }), line()])).toEqual([]);
  });

  it("leaves no warning and no error once an offered change is applied", () => {
    expectClean([group(pair(), { direction: "column" }), line({ height: "tall" })]);
    expectClean([group(pair({ sparkline: true })), line()]);
    expectClean([group(pair(), { span: 12 }), line({ height: "tall" })]);
    expectClean([
      { type: "group", span: 4, direction: "column", blocks: pair() },
      line({ height: "tall" }),
    ]);
    expectClean([group(pair({ span: 2 }), { span: 12 }), line({ height: "tall" })]);
    expectClean([kpi("revenue", { span: 12 }), line({ height: "tall" })]);
  });

  it("does not count cards whose height depends on the data", () => {
    expect(
      fills([
        group(pair()),
        { type: "bar", metrics: ["revenue"], by: "region", orientation: "horizontal", span: 8 },
      ]),
    ).toEqual([]);
    expect(fills([group(pair()), line({ split: "region", height: "tall" })])).toEqual([]);
  });

  it("measures the narrower east-coast cells", () => {
    const blocks = [...pair({ span: 2 }), line({ height: "compact" })];
    expect(fills(blocks, { theme: "east-coast" })).toHaveLength(1);
    expect(fills(blocks)).toEqual([]);
  });
});

describe("KPI height estimate", () => {
  const tile = { sparkline: false, target: false };
  const spark = { sparkline: true, target: false };
  it("equals the single-line cell heights the browser draws at 1440 px", () => {
    const west = themeFor("west-coast");
    const east = themeFor("east-coast");
    const height = (tiles: (typeof tile)[], stacked: boolean, theme: typeof west) =>
      kpiShapeHeight({ tiles, stacked }, "default", false, theme);
    expect(height([tile], false, west)).toBe(106);
    expect(height([spark], false, west)).toBe(142);
    expect(height([tile, tile], true, west)).toBe(210);
    expect(height([tile], false, east)).toBe(85);
    expect(height([spark], false, east)).toBe(121);
  });
});
