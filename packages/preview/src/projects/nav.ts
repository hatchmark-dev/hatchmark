import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";

const period = { asOf: "latest_data", range: "last_12_months", compare: "previous_period" };
const kpi = (metric: string) => ({ type: "kpi", metric });
const bars = (title: string, metrics: string[], by: string) => ({
  type: "bar",
  title,
  metrics,
  by,
  orientation: "horizontal",
  span: 6,
});
const line = (title: string, metrics: string[], split?: string) => ({
  type: "line",
  title,
  metrics,
  grain: "month",
  ...(split === undefined ? {} : { split }),
  span: 6,
});

const DASHBOARDS: Record<string, unknown> = {
  regions: {
    title: "Revenue by region",
    blocks: [
      kpi("revenue"),
      kpi("orders"),
      line("Revenue by month", ["revenue"], "region"),
      bars("Revenue by region", ["revenue"], "region"),
    ],
  },
  channels: {
    title: "Channel mix",
    blocks: [
      kpi("revenue"),
      kpi("orders"),
      bars("Revenue by channel", ["revenue"], "channel"),
      bars("Orders by channel", ["orders"], "channel"),
    ],
  },
  countries: {
    title: "Countries",
    blocks: [
      kpi("revenue"),
      kpi("customers"),
      {
        type: "table",
        title: "Countries",
        by: ["country"],
        metrics: ["revenue", "orders", "customers"],
        limit: 12,
      },
    ],
  },
  refunds: {
    title: "Refunds",
    blocks: [
      kpi("refund_rate"),
      kpi("refunded_orders"),
      line("Refund rate by month", ["refund_rate"]),
      bars("Refund rate by channel", ["refund_rate"], "channel"),
    ],
  },
  "order-value": {
    title: "Order value",
    blocks: [
      kpi("avg_order_value"),
      kpi("revenue"),
      line("Average order value by month", ["avg_order_value"], "region"),
      bars("Average order value by channel", ["avg_order_value"], "channel"),
    ],
  },
  customers: {
    title: "Customers",
    blocks: [
      kpi("customers"),
      kpi("avg_order_value"),
      line("Customers by month", ["customers"], "region"),
      bars("Customers by region", ["customers"], "region"),
    ],
  },
  retention: {
    title: "Repeat buyers",
    blocks: [
      kpi("customers"),
      kpi("orders"),
      bars("Customers by channel", ["customers"], "channel"),
      line("Orders by month", ["orders"]),
    ],
  },
};

const REPORTS: Record<string, string> = {
  "2026-10": "October 2026 business review",
  "2026-09": "September 2026 business review",
};

const NAV = [
  { page: "sales", label: "Overview" },
  {
    group: "Sales",
    pages: [
      "regions",
      "channels",
      "countries",
      { page: "trends", label: "Quarterly trends" },
      "explorer",
    ],
  },
  { group: "Finance", pages: ["refunds", "order-value"] },
  { group: "Customers", pages: ["customers", "retention"] },
  { group: "Monthly reviews", pages: ["2026-10", "2026-09"] },
];

/**
 * A copy of the global-sales example with a dozen dashboards, two reports and nav groups, for the
 * navigation preview; remove it when done.
 */
export default function project(example: string): string {
  const root = mkdtempSync(join(tmpdir(), "hatchmark-preview-nav-"));
  cpSync(example, root, { recursive: true });
  rmSync(join(root, "dist"), { recursive: true, force: true });
  for (const [name, spec] of Object.entries(DASHBOARDS)) {
    writeFileSync(
      join(root, "dashboards", `${name}.yaml`),
      stringify({ period, ...(spec as object) }),
    );
  }
  mkdirSync(join(root, "reports"));
  for (const [name, title] of Object.entries(REPORTS)) {
    const asOf = `${name}-${name.endsWith("09") ? "30" : "31"}`;
    writeFileSync(
      join(root, "reports", `${name}.md`),
      [
        "---",
        stringify({
          title,
          period: { asOf, range: "last_complete_month", compare: "previous_year" },
        }).trimEnd(),
        "---",
        "",
        "Revenue was **{{revenue}}**, {{revenue.change_pct}} against the same month a year earlier.",
        "",
        "```hatchmark",
        "type: kpi",
        "metric: revenue",
        "```",
        "",
        "```hatchmark",
        "type: table",
        "by: [region]",
        "metrics: [revenue, orders]",
        "```",
        "",
      ].join("\n"),
    );
  }
  const config = join(root, "hatchmark.yaml");
  writeFileSync(config, `${readFileSync(config, "utf8").trimEnd()}\n${stringify({ nav: NAV })}`);
  return root;
}
