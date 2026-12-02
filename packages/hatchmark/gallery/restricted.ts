import type { BlockData } from "@hatchmark/render/compiler/dashboard-data.js";
import type { RestrictedBlock } from "@hatchmark/render/restricted.js";
import type { HeightPreset } from "@hatchmark/render/spec/layout.js";
import { BAR_LISTS } from "./bar-lists.js";
import { COUNTRY_TABLE, dashboard, kpi, REVENUE_LINE } from "./fixtures.js";
import type { GalleryVariant } from "./variants.js";

const restricted = (
  id: string,
  type: BlockData["type"],
  span: number,
  metrics: string[],
  title?: string,
  height?: HeightPreset,
): BlockData =>
  ({
    id,
    type,
    restricted: true,
    span,
    metrics,
    ...(title === undefined ? {} : { title }),
    ...(height === undefined ? {} : { height }),
  }) satisfies RestrictedBlock as unknown as BlockData;

const variant = (variant: string, title: string, blocks: BlockData[]): GalleryVariant => ({
  component: "restricted",
  variant,
  title,
  data: dashboard(variant, title, blocks),
});

const barList = BAR_LISTS[0]?.data.blocks[0] as BlockData;

export const RESTRICTED: GalleryVariant[] = [
  variant("restricted-kpi", "A KPI in a strip", [
    kpi("revenue", "revenue", 1_843_210, 1_679_402),
    restricted("gross_margin", "kpi", 3, ["Gross margin"], "Gross margin"),
    kpi("orders", "orders", 21_874, 21_102),
    kpi("aov", "avg_order_value", 84.12, 86.37),
  ]),
  variant("restricted-chart", "A chart next to one the reader can open", [
    { ...REVENUE_LINE, span: 6 },
    restricted("margin_by_month", "line", 6, ["Gross margin"], "Gross margin by month"),
  ]),
  variant("restricted-ratio", "A chart built from several metrics, with no title of its own", [
    restricted("margin_share", "bar", 12, ["Gross margin", "Cost of goods", "Revenue"]),
  ]),
  variant("restricted-table", "A table", [
    restricted("cost_by_country", "table", 12, ["Cost of goods"], "Cost by country"),
    { ...COUNTRY_TABLE, span: 12 },
  ]),
  variant("restricted-list-map", "A bar list and a map", [
    { ...barList, span: 4 },
    restricted("margin_list", "bar_list", 4, ["Gross margin"], "Gross margin by channel"),
    restricted("margin_map", "map", 4, ["Gross margin"], "Gross margin by country"),
  ]),
  variant("restricted-text", "A text block that names a metric", [
    restricted("summary", "text", 12, ["Gross margin"]),
  ]),
  variant("restricted-tall", "A tall chart", [
    restricted("cost_trend", "area", 12, ["Cost of goods"], "Cost of goods by week", "tall"),
  ]),
];
