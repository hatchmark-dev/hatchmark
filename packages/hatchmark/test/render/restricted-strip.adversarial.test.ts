import type {
  BlockData,
  DashboardData,
  KpiData,
} from "@hatchmark/render/compiler/dashboard-data.js";
import { cssPaint, DEFAULT_THEME, LAYOUTS, renderBlocks } from "@hatchmark/render/index.js";
import type { RestrictedBlock } from "@hatchmark/render/restricted.js";
import type { GroupLayout } from "@hatchmark/render/spec/layout.js";
import { describe, expect, it } from "vitest";
import { GALLERY } from "../../gallery/variants.js";

const found = GALLERY.find((v) => v.variant === "kpi-sparkline");
if (found === undefined) throw new Error("gallery variant kpi-sparkline missing");
const base: DashboardData = {
  ...found.data,
  metrics: {
    ...found.data.metrics,
    long: {
      name: "long",
      label: "Units shipped",
      format: { type: "number", compact: false },
      better: "up",
    },
  },
};
const sample = base.blocks.find((b): b is KpiData => b.type === "kpi" && b.changePct !== undefined);
if (sample === undefined) throw new Error("kpi sample with a change missing");

const kpi = (
  id: string,
  value: number,
  previousValue: number,
  metric = sample.metric,
  height?: KpiData["height"],
): KpiData => ({
  ...sample,
  id,
  metric,
  ...(height === undefined ? {} : { height }),
  span: 3,
  value,
  previousValue,
  change: value - previousValue,
  changePct: value / previousValue - 1,
});
const stub = (k: KpiData): BlockData =>
  ({
    id: k.id,
    type: "kpi",
    restricted: true,
    span: k.span,
    metrics: ["Gross margin"],
    title: "Gross margin",
  }) satisfies RestrictedBlock as unknown as BlockData;

const strip = (blocks: BlockData[], groups: GroupLayout[]) => {
  const data: DashboardData = { ...base, blocks, layoutGroups: groups };
  const html = renderBlocks(blocks, { data, theme: DEFAULT_THEME, paint: cssPaint });
  const m = /<section class="(hm-strip[^"]*)" style="([^"]*)"/.exec(html);
  return { classes: m?.[1] ?? "", style: m?.[2] ?? "" };
};
const tablet = LAYOUTS.flatMap((l, i) => (!l.grid && !l.mobile ? [i] : []));
const fit = (s: { classes: string; style: string }) => [
  ...s.classes
    .split(" ")
    .filter((c) => tablet.some((i) => [`hm-db${i}`, `hm-kz${i}`, `hm-kw${i}`].includes(c))),
  ...s.style.split(";").filter((v) => tablet.some((i) => v.startsWith(`--hm-kz${i}:`))),
];

describe("restricted KPI beside an open one in a grouped strip", () => {
  for (const span of [3, 4, 6]) {
    const group: GroupLayout = { span, direction: "row", card: true, blocks: ["open", "locked"] };
    for (const [metric, value, height] of [
      ["revenue", 1_843_210],
      ["avg_order_value", 1_234_567.89],
      ["avg_order_value", 123_456_789.12],
      ["orders", 123_456_789],
      ["orders", 1_234_567_891_234],
      ["avg_order_value", 9_876.54, "tall"],
      ["long", 1_234_567_891, undefined],
      ["long", 123_456_789_012, undefined],
      ["long", 12_345_678_901_234, undefined],
      ["long", 1_234_567_891, "tall"],
      ["long", 123_456_789_012, "tall"],
    ] as const) {
      it(`fits the open KPI's change on tablet tiers as in the whole build (span ${span}, ${metric} ${value} ${height ?? ""})`, () => {
        const open = kpi(
          "open",
          value,
          metric === "long" ? value * 0.83 : height ? 1_234.56 : value * 0.83,
          metric,
          height,
        );
        const locked = kpi("locked", 1_000, 900);
        const whole = strip([open, locked], [group]);
        const split = strip([open, stub(locked)], [group]);
        expect(fit(split)).toEqual(fit(whole));
      });
    }
  }
});

describe("restricted blocks inside layout groups", () => {
  const line = GALLERY.find((v) => v.variant === "line-split")?.data.blocks[0] as BlockData;
  const card = (id: string, type: BlockData["type"], span: number) =>
    ({
      id,
      type,
      restricted: true,
      span,
      metrics: ["Gross margin"],
    }) satisfies RestrictedBlock as unknown as BlockData;
  for (const group of [
    { span: 3, direction: "column", card: true, blocks: ["a", "b", "c"] },
    { span: 12, direction: "row", card: false, blocks: ["chart", "a", "b"] },
    { span: 6, direction: "row", card: true, blocks: ["chart", "c"] },
  ] as GroupLayout[]) {
    it(`keeps every slot in a ${group.direction} group of span ${group.span}`, () => {
      const blocks = [
        { ...line, id: "chart", span: 9 },
        stub(kpi("a", 1_000, 900)),
        kpi("b", 2_000, 1_800),
        card("c", "line", 3),
      ];
      const data: DashboardData = { ...base, blocks, layoutGroups: [group] };
      const html = renderBlocks(blocks, { data, theme: DEFAULT_THEME, paint: cssPaint });
      for (const id of ["a", "c"].filter((id) => group.blocks.includes(id)))
        expect(html).toContain(`data-hm-restricted="${id}"`);
      expect(html).not.toMatch(/NaN|undefined|width="-/);
    });
  }
});
