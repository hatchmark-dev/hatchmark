import type { BarListData, BarListRow } from "@hatchmark/render/compiler/dashboard-data.js";
import { COUNTRIES, dashboard, OCT, round } from "./fixtures.js";
import type { GalleryVariant } from "./variants.js";

function rows(values: [string | null, number | null][], order: "asc" | "desc"): BarListRow[] {
  const sign = order === "desc" ? -1 : 1;
  const sorted = [...values].sort(
    ([ka, a], [kb, b]) =>
      (a === null ? 1 : 0) - (b === null ? 1 : 0) ||
      sign * ((a ?? 0) - (b ?? 0)) ||
      String(ka).localeCompare(String(kb)),
  );
  let rank = 0;
  return sorted.map(([key, value], i) => {
    const label = key === null ? "(empty)" : key;
    if (value === null) return { key, label, value };
    if (i === 0 || sorted[i - 1]?.[1] !== value) rank = i + 1;
    return { key, label, value, rank };
  });
}

function list(
  id: string,
  title: string | undefined,
  metric: string,
  column: string,
  values: [string | null, number | null][],
  options: { order?: "asc" | "desc"; limit?: number; span?: number } = {},
): BarListData {
  const order = options.order ?? "desc";
  const all = rows(values, order);
  const shown = all.slice(0, options.limit ?? 10);
  return {
    type: "bar_list",
    id,
    ...(title === undefined ? {} : { title }),
    span: options.span ?? 6,
    metric,
    column,
    order,
    rows: shown,
    more: all.length - shown.length,
    window: OCT,
  };
}

const INDUSTRIES: [string, number][] = [
  ["Software", 412_380],
  ["Retail", 318_904],
  ["Healthcare", 254_117],
  ["Financial services", 231_562],
  ["Manufacturing", 187_240],
  ["Education", 121_905],
  ["Media and entertainment", 98_311],
  ["Hospitality", 74_620],
  ["Logistics", 61_288],
  ["Nonprofit", 38_774],
  ["Energy", 27_403],
  ["Government", 19_812],
  ["Agriculture", 11_096],
  ["Construction", 8_220],
];

const variant = (name: string, title: string, ...blocks: BarListData[]): GalleryVariant => ({
  component: "bar-list",
  variant: name,
  title,
  data: dashboard(name, title, blocks),
});

export const BAR_LISTS: GalleryVariant[] = [
  variant(
    "bar-list-top",
    "Bar list: top 10 of 14 industries",
    list("industries", "Software leads revenue again", "revenue", "industry", INDUSTRIES),
  ),
  variant(
    "bar-list-countries",
    "Bar list: every country fits, default title",
    list(
      "countries",
      undefined,
      "orders",
      "country",
      COUNTRIES.map((c) => [c.name, round((1_843_210 * c.share) / c.aov)]),
      { limit: 30 },
    ),
  ),
  variant(
    "bar-list-lowest",
    "Bar list: lowest refund rate first",
    list(
      "refunds",
      "The United States refunds the fewest orders",
      "refund_rate",
      "country",
      COUNTRIES.slice(0, 8).map((c, i) => [c.name, 0.012 + ((i * 7) % 9) * 0.0041]),
      { order: "asc", limit: 5 },
    ),
  ),
  variant(
    "bar-list-ties-empty",
    "Bar list: ties share a rank, an empty key and a missing value",
    list("ties", "Orders by sales rep", "orders", "sales_rep", [
      ["Ava Thompson", 312],
      ["Liam Patel", 287],
      ["Noah Garcia", 287],
      ["Mia Chen", 240],
      [null, 96],
      ["Ethan Brooks", null],
    ]),
  ),
  variant(
    "bar-list-negative",
    "Bar list: a negative value draws a lighter bar",
    list("cash", "Wholesale burned cash in October", "net_cash_flow", "channel", [
      ["Online store", 182_400],
      ["Marketplace", 64_210],
      ["Retail stores", 12_905],
      ["Wholesale", -41_380],
    ]),
  ),
  variant(
    "bar-list-long-names",
    "Bar list: long names wrap onto more lines",
    list(
      "campaigns",
      "Campaigns by revenue",
      "revenue",
      "campaign",
      [
        ["Back to school: backpacks, lunch boxes and stationery bundle", 84_120],
        ["Fall outerwear launch with free returns for loyalty members", 71_605],
        ["Holiday preview", 38_211],
        ["Referral credit", 12_480],
      ],
      { span: 4 },
    ),
  ),
  variant("bar-list-empty", "Bar list: no data in the period", {
    ...list("nothing", "Revenue by industry", "revenue", "industry", []),
    empty: "no_data",
  }),
  variant(
    "bar-list-pair",
    "Bar list: two side by side",
    list("top_industries", "Top industries", "revenue", "industry", INDUSTRIES, { limit: 5 }),
    list("smallest", "Smallest industries", "revenue", "industry", INDUSTRIES, {
      limit: 5,
      order: "asc",
    }),
  ),
];
