import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";

const REFUNDS = { metric: "refunded_orders", span: 4 };

const DASHBOARDS: Record<string, unknown> = {
  filtered: {
    title: "Bar lists of a filtered metric",
    description:
      "Refunded orders count only the orders whose status is refunded, so a country or category without a refunded order in the window is left out of the list and out of its count.",
    period: { asOf: "latest_data", range: "last_30_days", compare: "none" },
    filters: [
      {
        type: "period",
        id: "period",
        options: [
          { last: 7, unit: "day" },
          { last: 30, unit: "day" },
          { last: 12, unit: "month" },
        ],
        default: { last: 30, unit: "day" },
      },
      { type: "select", id: "region", label: "Region", column: "region" },
    ],
    blocks: [
      {
        type: "bar_list",
        id: "refunds_by_country",
        title: "Refunded orders by country",
        by: "country",
        limit: 8,
        ...REFUNDS,
      },
      {
        type: "bar_list",
        id: "refunds_by_category",
        title: "Refunded orders by category",
        by: "category",
        ...REFUNDS,
      },
      {
        type: "bar_list",
        id: "fewest_refunds",
        title: "Fewest refunded orders",
        by: "country",
        order: "asc",
        limit: 5,
        ...REFUNDS,
      },
    ],
  },
};

/** A copy of the global-sales example with the bar list dashboards added; remove it when done. */
export default function project(example: string): string {
  const root = mkdtempSync(join(tmpdir(), "hatchmark-preview-bar-lists-"));
  cpSync(example, root, { recursive: true });
  rmSync(join(root, "dist"), { recursive: true, force: true });
  rmSync(join(root, "dashboards"), { recursive: true, force: true });
  mkdirSync(join(root, "dashboards"));
  for (const [name, spec] of Object.entries(DASHBOARDS)) {
    writeFileSync(join(root, "dashboards", `${name}.yaml`), stringify(spec));
  }
  return root;
}
