import { describe, expect, it } from "vitest";
import { themeFor } from "../../src/render/theme.js";
import { checkReferences } from "../../src/spec/index.js";
import { kpiShapeHeight } from "../../src/spec/kpi-fit.js";
import { CONFIG, projectFrom } from "./helpers.js";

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

function fills(blocks: unknown[], theme?: string) {
  const project = projectFrom({
    ...(theme === undefined ? {} : { config: { ...CONFIG, theme } }),
    dashboards: { sales: { title: "Sales", period: PERIOD, blocks } },
  });
  return checkReferences(project).filter((d) => d.code === "HM5080");
}

describe("KPIs that leave most of their row empty (HM5080)", () => {
  it("warns for a KPI group beside a tall line chart, with each option's spec change", () => {
    const found = fills([{ type: "group", span: 4, blocks: pair() }, line({ height: "tall" })]);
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
    const found = fills([{ type: "group", span: 4, blocks: pair() }, line()]);
    expect(found[0]?.help?.split("\n")).toEqual([
      "stack them: set direction: column on the group",
      "turn on their sparklines: set sparkline: true on each KPI",
      "give them a row of their own: set span: 12 on the group",
    ]);
  });

  it("names the spec change for KPIs outside a group", () => {
    const found = fills([...pair({ span: 2 }), line({ height: "tall" })]);
    expect(found).toMatchObject([{ pointer: "/blocks/0" }]);
    expect(found[0]?.help?.split("\n")).toEqual([
      "stack them: put them in a group with direction: column and span: 4",
      "give them a row of their own: set span: 6 on each KPI",
    ]);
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
      expect(
        fills([{ type: "group", span: 4, direction: "column", blocks: pair() }, line({ height })]),
      ).toEqual([]);
    }
  });

  it("does not warn for KPIs with sparklines beside a default chart", () => {
    expect(fills([{ type: "group", span: 4, blocks: pair({ sparkline: true }) }, line()])).toEqual(
      [],
    );
    expect(fills([...pair({ span: 2, sparkline: true }), line()])).toEqual([]);
  });

  it("follows each option: the stacked, sparkline and own-row versions are quiet", () => {
    expect(
      fills([
        { type: "group", span: 4, direction: "column", blocks: pair() },
        line({ height: "tall" }),
      ]),
    ).toEqual([]);
    expect(fills([{ type: "group", span: 4, blocks: pair({ sparkline: true }) }, line()])).toEqual(
      [],
    );
    expect(fills([{ type: "group", span: 12, blocks: pair() }, line({ height: "tall" })])).toEqual(
      [],
    );
  });

  it("does not count cards whose height depends on the data", () => {
    expect(
      fills([
        { type: "group", span: 4, blocks: pair() },
        { type: "bar", metrics: ["revenue"], by: "region", orientation: "horizontal", span: 8 },
      ]),
    ).toEqual([]);
    expect(
      fills([
        { type: "group", span: 4, blocks: pair() },
        line({ split: "region", height: "tall" }),
      ]),
    ).toEqual([]);
  });

  it("measures the narrower east-coast cells", () => {
    expect(fills([...pair({ span: 2 }), line({ height: "compact" })], "east-coast")).toHaveLength(
      1,
    );
    expect(fills([...pair({ span: 2 }), line({ height: "compact" })])).toEqual([]);
  });
});

describe("KPI height estimate", () => {
  const tile = { sparkline: false, target: false };
  const spark = { sparkline: true, target: false };
  it("matches strips measured in Chromium at 1440 px", () => {
    const west = themeFor("west-coast");
    const east = themeFor("east-coast");
    expect(kpiShapeHeight({ tiles: [tile], stacked: false }, "default", false, west)).toBe(106);
    expect(kpiShapeHeight({ tiles: [spark], stacked: false }, "default", false, west)).toBe(142);
    expect(kpiShapeHeight({ tiles: [tile, tile], stacked: true }, "default", false, west)).toBe(
      210,
    );
    expect(kpiShapeHeight({ tiles: [tile], stacked: false }, "default", false, east)).toBe(85);
    expect(kpiShapeHeight({ tiles: [spark], stacked: false }, "default", false, east)).toBe(121);
  });
});
