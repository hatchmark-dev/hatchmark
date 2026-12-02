import type { KpiData, TextData, TextValue } from "@hatchmark/render/compiler/dashboard-data.js";
import { dashboard, kpi, REVENUE_LINE } from "./fixtures.js";
import type { GalleryVariant } from "./variants.js";

function textValue(k: KpiData): TextValue {
  return k.previousValue === undefined
    ? { value: k.value }
    : {
        value: k.value,
        previousValue: k.previousValue,
        change: k.change ?? null,
        changePct: k.changePct ?? null,
        changeKind: k.changeKind ?? "relative",
      };
}

const REVENUE = kpi("revenue", "revenue", 1_843_210, 1_679_402);
const ORDERS = kpi("orders", "orders", 21_874, 21_102);
const AOV = kpi("aov", "avg_order_value", 84.12, 86.37);
const REFUNDS = kpi("refund_rate", "refund_rate", 0.0412, 0.0386);
const CUSTOMERS = kpi("customers", "customers", 9_412, null);

const VALUES: Record<string, TextValue> = {
  revenue: textValue(REVENUE),
  orders: textValue(ORDERS),
  avg_order_value: textValue(AOV),
  refund_rate: textValue(REFUNDS),
  customers: textValue(CUSTOMERS),
};

function text(
  id: string,
  markdown: string,
  extra: Partial<Omit<TextData, "type" | "id" | "markdown">> = {},
): TextData {
  const names = [...markdown.matchAll(/\{\{\s*([a-z][a-z0-9_]*)/g)].map((m) => m[1] as string);
  return {
    type: "text",
    id,
    span: 12,
    markdown,
    style: "note",
    values: Object.fromEntries(names.flatMap((n) => (VALUES[n] ? [[n, VALUES[n]]] : []))),
    ...extra,
  };
}

const one = (variant: string, title: string, ...blocks: GalleryVariant["data"]["blocks"]) => ({
  component: "text" as const,
  variant,
  title,
  data: dashboard(variant, title, blocks),
});

export const TEXTS: GalleryVariant[] = [
  one(
    "text-lede",
    "Lede: one headline sentence",
    text(
      "headline",
      "Revenue reached **{{revenue}}** in October, {{revenue.change_pct}} on September, on {{orders}} orders.",
      { style: "lede" },
    ),
  ),
  one(
    "text-notes",
    "Notes beside a KPI strip: the same numbers",
    { ...REVENUE, span: 3 },
    { ...ORDERS, span: 3 },
    { ...AOV, span: 3 },
    { ...REFUNDS, span: 3 },
    text(
      "notes",
      [
        "- Revenue was **{{revenue}}**, {{revenue.change}} ({{revenue.change_pct}}) against {{revenue.previous}} in September.",
        "- Orders rose to **{{orders}}**, but the average order fell {{avg_order_value.change_pct}} to {{avg_order_value}}.",
        "- The refund rate moved {{refund_rate.change}} to **{{refund_rate}}**; lower is better.",
        "",
        "Definitions are in the [metrics guide](https://hatchmark.dev/docs/metrics).",
      ].join("\n"),
      { title: "What moved in October", span: 6 },
    ),
    text(
      "next",
      [
        "1. Check the refund spike in the West region.",
        "2. Compare average order value by channel.",
        "3. Share the October summary with the **sales** team.",
      ].join("\n"),
      { title: "Next steps", span: 6 },
    ),
  ),
  one(
    "text-no-comparison",
    "A metric with no previous-period data",
    text(
      "customers",
      "We served **{{customers}}** customers in October. There is no September figure to compare: {{customers.previous}}, {{customers.change_pct}}.",
      { title: "Customers", span: 6 },
    ),
  ),
  one(
    "text-preset-only",
    "Custom range: a value that needs a preset",
    text("unique", "{{customers}} distinct customers bought in this range.", {
      title: "Customers",
      span: 6,
      values: { customers: { value: null, presetOnly: true } },
    }),
  ),
  one(
    "text-escapes",
    "Long prose, escaped characters and a link that keeps only its text",
    text(
      "escapes",
      [
        "Northwind Outfitters closed October with **{{revenue}}** in revenue across the United States, Canada, the United Kingdom, Germany, Australia and Japan, the strongest month since the spring catalog launched.",
        "",
        "A backslash keeps a character literal: \\<b>, \\*sale\\* and \\{\\{revenue}}. A [javascript link](javascript:alert(1)) keeps only its text.",
        "",
        "3. Numbered lists keep their first number.",
        "4. A wrapped item",
        "   continues on the next line.",
      ].join("\n"),
      { title: "Notes", span: 6 },
    ),
  ),
  one(
    "text-warning-long-lede",
    "Warning HM5050: a lede that runs to three sentences",
    text(
      "long_lede",
      "Revenue reached **{{revenue}}** in October, {{revenue.change_pct}} on September. Orders rose to {{orders}}, the most this year. The average order fell to {{avg_order_value}} as discounts ran through the month.",
      { style: "lede" },
    ),
  ),
  one(
    "text-warning-tall",
    "Warnings HM5051 and HM5050: a long note taller than the chart beside it stretches the row",
    { ...REVENUE_LINE, span: 8 },
    text(
      "tall",
      [
        "- Revenue was **{{revenue}}**, {{revenue.change}} ({{revenue.change_pct}}) against {{revenue.previous}} in September, the strongest month since the spring catalog launched.",
        "- Orders rose to **{{orders}}**, with the online store and the marketplace both ahead of plan in every region but Europe.",
        "- The average order fell {{avg_order_value.change_pct}} to {{avg_order_value}} as the October promotion ran for three weeks instead of two.",
        "- The refund rate moved {{refund_rate.change}} to **{{refund_rate}}**, mostly from late deliveries in the West.",
        "- We will review the promotion calendar before the holiday season starts, and share a plan for the West region by the second week of November.",
        "- Marketing will test free returns in two states before deciding on a national policy.",
        "- Customer support hired twelve seasonal agents to keep first replies under two hours.",
      ].join("\n"),
      { title: "What moved in October", span: 4 },
    ),
  ),
  one(
    "text-warning-narrow",
    "Warning HM5052: span 3 is drawn 4 columns wide",
    text("narrow", "Revenue was **{{revenue}}**, {{revenue.change_pct}} on September.", {
      title: "Revenue",
      span: 3,
    }),
    { ...REVENUE_LINE, span: 9 },
  ),
  one(
    "text-warning-lede-late",
    "Warning HM5053: a lede below a chart",
    { ...REVENUE_LINE, span: 12 },
    text("late_lede", "Revenue reached **{{revenue}}** in October.", { style: "lede" }),
  ),
  one(
    "text-warning-typed",
    "Warning HM5054: numbers typed into the text go stale when a filter changes",
    text("typed", "Revenue was **$1.84M** in October, up 9.8% on September, on 21,874 orders.", {
      title: "October",
      span: 6,
    }),
  ),
];
