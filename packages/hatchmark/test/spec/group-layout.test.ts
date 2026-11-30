import { describe, expect, it } from "vitest";
import { DEFAULT_THEME } from "../../src/render/theme.js";
import { type Block, checkReferences, groupLayouts, parseSpecFile } from "../../src/spec/index.js";
import {
  columnsWidth,
  LAYOUTS,
  type LayoutBlock,
  type LayoutItem,
  layoutItems,
  layoutLeaves,
  minWidth,
  nestBlocks,
  rowWidths,
  stripFits,
} from "../../src/spec/layout.js";
import { toYaml } from "../yaml.js";
import { CONFIG, DASHBOARD, projectFrom } from "./helpers.js";

const kpi = (metric: string, extra: Record<string, unknown> = {}) => ({
  type: "kpi",
  metric,
  ...extra,
});
const line = (extra: Record<string, unknown> = {}) => ({
  type: "line",
  metrics: ["revenue"],
  grain: "month",
  ...extra,
});
const table = { type: "table", by: ["region"], metrics: ["revenue"] };
const rail = (extra: Record<string, unknown> = {}) => ({
  type: "group",
  span: 3,
  direction: "column",
  blocks: [kpi("revenue", { sparkline: true }), kpi("orders"), kpi("avg_order_value")],
  ...extra,
});

const GRID = LAYOUTS.filter((l) => l.grid);

function drawnAt(blocks: readonly LayoutBlock[], layout: (typeof LAYOUTS)[number]) {
  const m = { ...DEFAULT_THEME.density, content: layout.content };
  const leaves: { kind: string; width: number; min: number }[] = [];
  const rows: boolean[] = [];
  const visit = (item: LayoutItem, width: number, inCard: boolean) => {
    if (item.kind === "strip") {
      const spans = item.spans ?? [];
      const total = spans.reduce((sum, s) => sum + s, 0);
      const tile =
        item.direction === "row" && stripFits(item, width, m)
          ? Math.floor(((width - 2) * Math.min(...spans)) / total)
          : width - 2;
      leaves.push({ kind: item.kind, width: tile, min: minWidth(item, m) - 2 });
      return;
    }
    if (item.kind !== "group") {
      leaves.push({ kind: item.kind, width, min: minWidth(item, m) });
      return;
    }
    const fitted = rowWidths(item, width, m, inCard);
    if (item.direction === "row") rows.push(fitted !== undefined);
    for (const [j, child] of (item.children ?? []).entries()) {
      visit(
        child,
        fitted?.[j] ?? width - (item.card === true ? 2 : 0),
        inCard || item.card === true,
      );
    }
  };
  for (const item of layoutItems(blocks)) visit(item, columnsWidth(m, item.span), false);
  return { leaves, rows };
}

function parse(blocks: unknown[]) {
  return parseSpecFile("dashboard", "dashboards/x.yaml", toYaml({ ...DASHBOARD, blocks }))
    .diagnostics;
}

function check(blocks: unknown[], theme = "west-coast") {
  return checkReferences(
    projectFrom({
      config: { ...CONFIG, theme },
      dashboards: { sales: { ...DASHBOARD, blocks } },
    }),
  );
}

describe("group block schema", () => {
  it("accepts a rail beside a chart and a headline card with a nested row", () => {
    expect(
      parse([
        line({ span: 9 }),
        rail(),
        {
          type: "group",
          span: 7,
          direction: "column",
          blocks: [
            kpi("revenue", { height: "tall" }),
            { type: "group", blocks: [kpi("orders"), kpi("avg_order_value")] },
          ],
        },
        { type: "group", span: 5, card: false, blocks: [line(), table] },
      ]),
    ).toEqual([]);
  });

  it("needs at least 2 blocks in a group", () => {
    expect(parse([{ type: "group", blocks: [kpi("revenue")] }])).toMatchObject([
      {
        code: "HM3005",
        pointer: "/blocks/0/blocks",
        message: "a group holds at least 2 blocks",
      },
    ]);
  });

  it("nests groups one level deep", () => {
    const inner = { type: "group", blocks: [kpi("revenue"), kpi("orders")] };
    expect(
      parse([
        { type: "group", blocks: [{ type: "group", blocks: [inner, kpi("orders")] }, line()] },
      ]),
    ).toMatchObject([
      {
        code: "HM3007",
        pointer: "/blocks/0/blocks/0/blocks/0",
        message: "a group inside a group cannot hold another group: groups nest one level deep",
      },
    ]);
  });

  it("keeps tables out of column groups, in a nested group too", () => {
    expect(parse([rail({ blocks: [kpi("revenue"), table] })])).toMatchObject([
      { code: "HM3007", pointer: "/blocks/0/blocks/1" },
    ]);
    expect(
      parse([
        {
          type: "group",
          blocks: [line(), { type: "group", direction: "column", blocks: [kpi("revenue"), table] }],
        },
      ]),
    ).toMatchObject([{ code: "HM3007", pointer: "/blocks/0/blocks/1/blocks/1" }]);
    expect(parse([{ type: "group", blocks: [line(), table] }])).toEqual([]);
  });

  it("takes a title only when it draws a card", () => {
    expect(parse([rail({ card: false, title: "Key metrics" })])).toMatchObject([
      { code: "HM3007", pointer: "/blocks/0/title" },
    ]);
  });

  it("gives a nested group no card or title", () => {
    expect(
      parse([
        {
          type: "group",
          blocks: [line(), { type: "group", card: false, blocks: [kpi("revenue"), kpi("orders")] }],
        },
      ]),
    ).toMatchObject([{ code: "HM3002", pointer: "/blocks/0/blocks/1/card" }]);
  });
});

describe("blocks inside groups in check", () => {
  it("points into the group", () => {
    const found = check([line({ span: 9 }), rail({ blocks: [kpi("revenue"), kpi("nope")] })]);
    expect(found.filter((d) => d.code === "HM2003").map((d) => d.pointer)).toEqual([
      "/blocks/1/blocks/1/metric",
    ]);
  });

  it("counts blocks inside groups for default ids", () => {
    const found = check([
      kpi("revenue"),
      { type: "group", blocks: [kpi("orders", { id: "kpi_3" }), line()] },
      kpi("avg_order_value"),
    ]);
    expect(found.filter((d) => d.code === "HM2008")).toMatchObject([
      { pointer: "/blocks/2", message: 'duplicate block id "kpi_3"' },
    ]);
  });

  it("warns when a row group is drawn as a column at 1440 px (HM2035)", () => {
    const quiet = check([{ type: "group", blocks: [line({ span: 3 }), line({ span: 9 })] }]);
    expect(quiet.filter((d) => d.code === "HM2035" || d.code === "HM2024")).toEqual([]);
    const found = check([
      line({ span: 12 }),
      { type: "group", span: 6, blocks: [line({ span: 2 }), line({ span: 10 })] },
      {
        type: "group",
        span: 3,
        blocks: [
          { type: "group", span: 1, direction: "column", blocks: [line(), kpi("revenue")] },
          kpi("orders", { span: 12 }),
        ],
      },
      {
        type: "group",
        blocks: [
          { type: "group", span: 4, blocks: [line({ span: 1 }), line()] },
          line({ span: 8 }),
        ],
      },
    ]);
    expect(found.filter((d) => d.code === "HM2024")).toEqual([]);
    expect(found.filter((d) => d.code === "HM2035")).toMatchObject([
      {
        pointer: "/blocks/1",
        severity: "warning",
        message:
          "at 1440 px this row group is too narrow to give each of its blocks its minimum width, so they are drawn one above the other",
      },
      { pointer: "/blocks/2" },
      { pointer: "/blocks/3/blocks/0" },
    ]);
  });

  it("levels a row group's charts with the charts beside it (HM2028)", () => {
    const found = check([
      line({ span: 6, height: "tall" }),
      { type: "group", span: 6, card: false, blocks: [line(), kpi("revenue")] },
    ]);
    expect(found.filter((d) => d.code === "HM2028").map((d) => d.pointer)).toEqual([
      "/blocks/1/blocks/0",
    ]);
  });
});

describe("layoutItems with groups", () => {
  const spec = [
    { type: "map", span: 9 },
    {
      type: "group",
      span: 3,
      direction: "column" as const,
      blocks: [{ type: "kpi" }, { type: "kpi" }, { type: "kpi" }, { type: "kpi" }],
    },
    { type: "line", span: 6, height: "tall" as const },
    {
      type: "group",
      span: 6,
      blocks: [
        { type: "bar", span: 4 },
        {
          type: "group",
          direction: "column" as const,
          span: 2,
          blocks: [{ type: "kpi" }, { type: "line", height: "compact" as const }],
        },
      ],
    },
  ];

  it("places a rail beside a map in one row, its KPIs one vertical strip", () => {
    const [map, group] = layoutItems(spec);
    expect(map).toMatchObject({ kind: "chart", blocks: [0], span: 9, row: 0, alone: false });
    expect(group).toMatchObject({
      kind: "group",
      blocks: [1, 2, 3, 4],
      span: 3,
      row: 0,
      card: true,
    });
    expect(group?.children).toMatchObject([
      { kind: "strip", blocks: [1, 2, 3, 4], direction: "column", span: 12 },
    ]);
  });

  it("levels a row group's charts with its row, and keeps a column's own presets", () => {
    const leaves = layoutLeaves(layoutItems(spec));
    const height = (block: number) => leaves.find((l) => l.blocks.includes(block))?.height;
    expect(height(5)).toBe("tall");
    expect(height(6)).toBe("tall");
    expect(height(8)).toBe("compact");
    expect(layoutItems(spec).map((i) => i.row)).toEqual([0, 0, 1, 1]);
  });

  it("stacks the span-3 row of a one-column line and a KPI at every grid width", () => {
    const blocks = [
      { type: "group", span: 3, blocks: [{ type: "line", span: 1 }, { type: "kpi" }] },
    ];
    for (const layout of GRID) {
      const { rows, leaves } = drawnAt(blocks, layout);
      expect(rows).toEqual([false]);
      expect(leaves.map((l) => l.kind)).toEqual(["chart", "strip"]);
      for (const leaf of leaves) expect(leaf.width).toBeGreaterThanOrEqual(Math.max(1, leaf.min));
    }
  });

  it("stacks a row beside a one-column nested column at every grid width", () => {
    const blocks: LayoutBlock[] = [
      {
        type: "group",
        span: 3,
        blocks: [
          {
            type: "group",
            span: 1,
            direction: "column",
            blocks: [{ type: "line" }, { type: "kpi" }],
          },
          { type: "kpi", span: 12 },
        ],
      },
    ];
    for (const layout of GRID) {
      const { rows, leaves } = drawnAt(blocks, layout);
      expect(rows).toEqual([false]);
      expect(leaves.map((l) => l.kind)).toEqual(["chart", "strip", "strip"]);
      for (const leaf of leaves) expect(leaf.width).toBeGreaterThanOrEqual(Math.max(1, leaf.min));
    }
  });

  it("stacks a strip at every grid width where a span-weighted KPI would fall below its tile", () => {
    const blocks: LayoutBlock[] = [
      {
        type: "group",
        blocks: [
          { type: "kpi", span: 1 },
          { type: "kpi", span: 12 },
        ],
      },
    ];
    expect(layoutItems(blocks)[0]?.children?.[0]?.spans).toEqual([1, 12]);
    for (const layout of GRID) {
      const { leaves } = drawnAt(blocks, layout);
      expect(leaves).toHaveLength(1);
      for (const leaf of leaves) expect(leaf.width).toBeGreaterThanOrEqual(leaf.min);
    }
    const found = check([
      {
        type: "group",
        blocks: [
          kpi("revenue", { span: 1, title: "Narrow KPI" }),
          kpi("orders", { span: 12, title: "Wide KPI" }),
        ],
      },
    ]);
    expect(found.filter((d) => d.code === "HM2035").map((d) => d.pointer)).toEqual(["/blocks/0"]);
  });

  it("measures an East Coast nested row without the card's side borders (HM2035)", () => {
    const blocks = [
      {
        type: "group",
        span: 11,
        direction: "column",
        blocks: [
          line({ span: 12 }),
          {
            type: "group",
            span: 12,
            blocks: [{ type: "text", markdown: "Revenue rose.", span: 5 }, line({ span: 9 })],
          },
        ],
      },
    ];
    expect(check(blocks, "east-coast").filter((d) => d.code === "HM2035")).toEqual([]);
  });

  it("places a text block in a group and measures it at its share, not the page's text minimum", () => {
    const found = check([
      {
        type: "group",
        blocks: [{ type: "text", markdown: "Revenue rose.", span: 2 }, line({ span: 10 })],
      },
    ]);
    expect(found.filter((d) => d.code === "HM5052" || d.code === "HM5051")).toEqual([]);
    expect(found.filter((d) => d.code === "HM2035").map((d) => d.pointer)).toEqual(["/blocks/0"]);
    const [group] = layoutItems([
      {
        type: "group",
        blocks: [
          { type: "text", span: 4 },
          { type: "line", span: 8 },
        ],
      },
    ]);
    expect(group?.children?.map((c) => [c.kind, c.share])).toEqual([
      ["text", 4],
      ["chart", 8],
    ]);
    for (const layout of GRID)
      expect(
        drawnAt(
          [
            group
              ? {
                  type: "group",
                  blocks: [
                    { type: "text", span: 4 },
                    { type: "line", span: 8 },
                  ],
                }
              : { type: "x" },
          ],
          layout,
        ).rows,
      ).toEqual([true]);
  });

  it("keeps a row where its KPIs keep their tile and stacks it where they would not", () => {
    const blocks: LayoutBlock[] = [
      {
        type: "group",
        span: 8,
        blocks: [{ type: "kpi" }, { type: "kpi" }, { type: "kpi" }, { type: "line", span: 9 }],
      },
    ];
    expect(GRID.map((layout) => drawnAt(blocks, layout).rows)).toEqual([[true], [false], [false]]);
  });

  it("gives every block at least its minimum width in random groups at every grid width", () => {
    let seed = 42;
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const leaf = (): LayoutBlock =>
      next() < 0.5
        ? { type: "kpi", span: 1 + Math.floor(next() * 12) }
        : { type: "line", span: 1 + Math.floor(next() * 12) };
    const children = (n: number, nested: boolean): LayoutBlock[] =>
      Array.from({ length: n }, () =>
        nested && next() < 0.3
          ? {
              type: "group",
              span: 1 + Math.floor(next() * 12),
              direction: next() < 0.5 ? "row" : "column",
              blocks: children(2 + Math.floor(next() * 3), false),
            }
          : leaf(),
      );
    for (let i = 0; i < 400; i++) {
      const blocks: LayoutBlock[] = [
        {
          type: "group",
          span: 1 + Math.floor(next() * 12),
          direction: next() < 0.6 ? "row" : "column",
          blocks: children(2 + Math.floor(next() * 4), true),
        },
      ];
      for (const layout of GRID) {
        for (const leaf of drawnAt(blocks, layout).leaves) {
          expect(leaf.width).toBeGreaterThanOrEqual(Math.max(1, leaf.min));
        }
      }
    }
  });

  it("keeps every KPI of a strip in a group on one row", () => {
    const [group] = layoutItems([
      { type: "group", blocks: Array.from({ length: 5 }, () => ({ type: "kpi" })) },
    ]);
    expect(group?.children).toMatchObject([{ kind: "strip", span: 15, share: 12 }]);
  });

  it("draws a nested group without a card unless asked", () => {
    const nested = layoutItems(spec)[3]?.children?.[1];
    expect(nested).toMatchObject({ kind: "group", card: false, direction: "column", span: 2 });
  });

  it("round-trips the groups through the page's block ids, dropping blocks the page lacks", () => {
    const groups = groupLayouts([{ type: "kpi" }, ...spec] as Block[]);
    expect(groups).toEqual([
      {
        span: 3,
        direction: "column",
        card: true,
        blocks: ["kpi_2", "kpi_3", "kpi_4", "kpi_5"],
      },
      {
        span: 6,
        direction: "row",
        card: true,
        blocks: [
          "bar_7",
          { span: 2, direction: "column", card: false, blocks: ["kpi_8", "line_9"] },
        ],
      },
    ]);
    const ids = [
      "kpi_0",
      "map_1",
      "kpi_2",
      "kpi_3",
      "kpi_4",
      "kpi_5",
      "line_6",
      "bar_7",
      "kpi_8",
      "line_9",
    ];
    const types = ids.map((id) => id.replace(/_\d+$/, ""));
    const page = ids
      .filter((id) => id !== "kpi_8")
      .map((id, i) => ({ id, type: types[ids.indexOf(id)] ?? "", i }));
    const nested = nestBlocks(page, groups);
    expect(nested.map((b) => b.type)).toEqual(["kpi", "map", "group", "line", "group"]);
    expect(nested[4]?.blocks?.[1]).toMatchObject({ type: "group", blocks: [{ id: "line_9" }] });
  });
});
