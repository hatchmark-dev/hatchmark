import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Runner } from "../src/agent-setup.ts";

const count = (label: string, status?: string) => `label: ${label}
type: aggregate
table: orders
aggregate: count
${status === undefined ? "" : `filters:\n  - column: status\n    op: eq\n    value: ${status}\n`}time: ordered_at
format:
  type: number
better: up
`;

const CUSTOMERS = `label: Paying customers
type: aggregate
table: orders
aggregate: count_distinct
column: customer_id
filters:
  - column: status
    op: eq
    value: paid
time: ordered_at
format:
  type: number
better: up
`;

function write(dir: string, files: Record<string, string>) {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
}

function edit(file: string, from: string, to: string) {
  const text = readFileSync(file, "utf8");
  if (!text.includes(from)) throw new Error(`${file} has no "${from}"`);
  writeFileSync(file, text.replace(from, to));
}

const addBlock = (dir: string, block: string) =>
  appendFileSync(join(dir, "dashboards/overview.yaml"), block);

export const SOLUTIONS: Record<string, (dir: string, runner: Runner) => Promise<void>> = {
  async setup(dir, runner) {
    const project = join(dir, "shop");
    await runner(["init", project, "--template", "minimal"], dir);
    copyFileSync(join(dir, "orders.csv"), join(project, "data/orders.csv"));
    edit(
      join(project, "hatchmark.yaml"),
      "sources: {}\n",
      "sources:\n  orders:\n    type: csv\n    path: data/orders.csv\n",
    );
    write(project, {
      "metrics/revenue.yaml":
        "label: Revenue\ntype: aggregate\ntable: orders\naggregate: sum\ncolumn: amount\nfilters:\n  - column: status\n    op: eq\n    value: paid\ntime: ordered_at\nformat:\n  type: currency\nbetter: up\n",
      "dashboards/weekly.yaml":
        "title: Weekly revenue\nblocks:\n  - type: line\n    id: revenue\n    metrics: [revenue]\n    grain: week\n",
    });
  },
  async "refund-kpi"(dir) {
    write(dir, {
      "metrics/refunded_orders.yaml": count("Refunded orders", "refunded"),
      "metrics/all_orders.yaml": count("All orders"),
      "metrics/refund_rate.yaml":
        "label: Refund rate\ntype: ratio\nnumerator: refunded_orders\ndenominator: all_orders\nformat:\n  type: percent\nbetter: down\n",
    });
    addBlock(
      dir,
      "  - type: kpi\n    id: refund_rate\n    metric: refund_rate\n    compare: none\n    span: 6\n",
    );
  },
  async "channel-bars"(dir) {
    addBlock(
      dir,
      "  - type: bar\n    id: by_channel\n    metrics: [revenue]\n    by: channel\n    span: 12\n",
    );
  },
  async "country-table"(dir) {
    write(dir, { "metrics/customers.yaml": CUSTOMERS });
    addBlock(
      dir,
      "  - type: table\n    id: countries\n    by: [country]\n    metrics: [revenue, orders, customers]\n    sort:\n      by: revenue\n      order: desc\n    limit: 10\n    span: 12\n",
    );
  },
  async "region-filter"(dir) {
    edit(
      join(dir, "dashboards/overview.yaml"),
      "blocks:\n",
      "filters:\n  - type: select\n    id: region\n    column: region\nblocks:\n",
    );
  },
  async "fix-check"(dir) {
    edit(join(dir, "hatchmark.yaml"), "path: data/order.csv", "path: data/orders.csv");
    edit(join(dir, "metrics/revenue.yaml"), "column: amout", "column: amount");
    edit(join(dir, "dashboards/overview.yaml"), "metric: order\n", "metric: orders\n");
  },
};
