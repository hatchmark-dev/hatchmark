import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { gradeSetup, type Runner, SETUP_ANSWER, SETUP_PROMPT } from "../agent-setup.ts";
import {
  byColumn,
  type Measure,
  type Order,
  paidOrders,
  parseOrders,
  payingCustomers,
  refundRate,
  revenue,
  within,
} from "./orders.ts";

export interface TaskGrade {
  passed: boolean;
  failures: string[];
}

export interface AgentTask {
  id: string;
  prompt: string;
  answer?: string;
  prepare(dir: string, runner: Runner, csv: string): Promise<void>;
  grade(dir: string, runner: Runner, csv: string): Promise<TaskGrade>;
}

type Spec = Record<string, unknown>;

const WHOLE_DATASET = "2024-10-01..2026-12-31";

const SOURCE = `sources:
  orders:
    type: csv
    path: data/orders.csv
`;

const METRICS: Record<string, string> = {
  revenue: `label: Revenue
description: Sum of paid order amounts.
type: aggregate
table: orders
aggregate: sum
column: amount
filters:
  - column: status
    op: eq
    value: paid
time: ordered_at
format:
  type: currency
  compact: true
better: up
`,
  orders: `label: Orders
description: Number of paid orders.
type: aggregate
table: orders
aggregate: count
filters:
  - column: status
    op: eq
    value: paid
time: ordered_at
format:
  type: number
better: up
`,
};

const OVERVIEW = `title: Store overview
period:
  asOf: latest_data
  range: last_12_months
  compare: previous_period
blocks:
  - type: kpi
    id: revenue
    metric: revenue
    span: 6
  - type: kpi
    id: orders
    metric: orders
    span: 6
  - type: line
    id: revenue_trend
    title: Revenue by month
    metrics: [revenue]
    grain: month
    span: 12
`;

function writeFiles(dir: string, files: Record<string, string>) {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
}

async function prepareStore(
  dir: string,
  runner: Runner,
  csv: string,
  edits: Record<string, string> = {},
) {
  const init = await runner(["init", dir, "--template", "minimal"], join(dir, ".."));
  if (init.exitCode !== 0) throw new Error(`hatchmark init failed in ${dir}`);
  const config = readFileSync(join(dir, "hatchmark.yaml"), "utf8");
  if (!config.includes("sources: {}\n")) throw new Error("hatchmark.yaml has no empty sources");
  writeFiles(dir, {
    "hatchmark.yaml": config.replace("sources: {}\n", SOURCE),
    "data/orders.csv": csv,
    "metrics/revenue.yaml": METRICS.revenue ?? "",
    "metrics/orders.yaml": METRICS.orders ?? "",
    "dashboards/overview.yaml": OVERVIEW,
    ...edits,
  });
}

function readYaml(file: string): Spec {
  if (!existsSync(file)) return {};
  try {
    const value = parse(readFileSync(file, "utf8"));
    return value !== null && typeof value === "object" ? (value as Spec) : {};
  } catch {
    return {};
  }
}

function blocksOf(spec: Spec): Spec[] {
  const out: Spec[] = [];
  const visit = (block: unknown) => {
    if (block === null || typeof block !== "object") return;
    const b = block as Spec;
    out.push(b);
    if (Array.isArray(b.blocks)) for (const child of b.blocks) visit(child);
  };
  if (Array.isArray(spec.blocks)) for (const block of spec.blocks) visit(block);
  return out;
}

function metricsOf(block: Spec): string[] {
  const names = [block.metric, ...(Array.isArray(block.metrics) ? block.metrics : [block.metrics])];
  return names.filter((m): m is string => typeof m === "string");
}

const byList = (block: Spec): unknown[] => (Array.isArray(block.by) ? block.by : [block.by]);

function showsPlainTotals(block: Spec): boolean {
  return (
    byList(block).length === 1 &&
    ["grain", "grains", "split", "facet", "groups"].every((key) => block[key] === undefined) &&
    block.stack !== "percent"
  );
}

function shownRows(block: Spec): { sortBy: string | null; order: unknown; limit: number } {
  const first = metricsOf(block)[0] ?? null;
  const limit = typeof block.limit === "number" ? block.limit : Number.POSITIVE_INFINITY;
  if (block.type === "bar_list") {
    return {
      sortBy: first,
      order: block.order ?? "desc",
      limit: typeof block.limit === "number" ? block.limit : 10,
    };
  }
  const sort = block.sort as { by?: unknown; order?: unknown } | undefined;
  const sortBy = sort === undefined ? first : typeof sort.by === "string" ? sort.by : null;
  return { sortBy, order: sort?.order ?? "desc", limit };
}

function close(actual: number | null, expected: number, tolerance: number): boolean {
  return actual !== null && Math.abs(actual - expected) <= tolerance;
}

async function queryValue(
  runner: Runner,
  project: string,
  metric: string,
  orders: readonly Order[],
) {
  const answer = await runner(
    ["query", metric, "--range", WHOLE_DATASET, "--compare", "none"],
    project,
  );
  const values = Array.isArray(answer.json.values) ? answer.json.values : [];
  const hit: { value?: unknown; current?: { start?: unknown; end?: unknown } } | undefined =
    values.find((v: { metric?: unknown }) => v.metric === metric);
  const { start, end } = hit?.current ?? {};
  if (typeof hit?.value !== "number" || typeof start !== "string" || typeof end !== "string") {
    return null;
  }
  return { value: hit.value, orders: within(orders, start, end) };
}

async function queryBy(
  runner: Runner,
  project: string,
  metric: string,
  column: string,
  orders: readonly Order[],
) {
  const answer = (
    await runner(
      ["query", metric, "--by", column, "--limit", "500", "--range", WHOLE_DATASET],
      project,
    )
  ).json;
  const rows = answer.rows as
    | {
        items?: { key?: Spec; values?: Record<string, { value?: unknown }> }[];
        window?: { start?: unknown; end?: unknown };
      }
    | undefined;
  const { start, end } = rows?.window ?? {};
  if (!Array.isArray(rows?.items) || typeof start !== "string" || typeof end !== "string") {
    return null;
  }
  const values = new Map<string, number | null>();
  for (const item of rows.items) {
    const value = item.values?.[metric]?.value;
    values.set(String(item.key?.[column]), typeof value === "number" ? value : null);
  }
  return { values, orders: within(orders, start, end) };
}

function sameGroups(
  actual: Map<string, number | null>,
  expected: Map<string, number>,
  tolerance: number,
): boolean {
  if (actual.size !== expected.size) return false;
  for (const [key, value] of expected) {
    if (!close(actual.get(key) ?? null, value, tolerance)) return false;
  }
  return true;
}

async function baseGrade(dir: string, runner: Runner, dashboard: string): Promise<TaskGrade> {
  const failures: string[] = [];
  const check = await runner(["check"], dir);
  if (check.exitCode !== 0 || check.json.error_count !== 0) {
    failures.push(`check exits ${check.exitCode} with ${String(check.json.error_count)} errors`);
  }
  const build = await runner(["build"], dir);
  const pages: { dashboard?: unknown }[] = Array.isArray(build.json.pages) ? build.json.pages : [];
  if (build.exitCode !== 0) failures.push(`build exits ${build.exitCode}`);
  if (!pages.some((p) => p.dashboard === dashboard)) failures.push(`${dashboard} is not built`);
  return { passed: failures.length === 0, failures };
}

async function gradeStore(
  dir: string,
  runner: Runner,
  requirement: (blocks: Spec[], dashboard: Spec) => Promise<string | null>,
): Promise<TaskGrade> {
  const base = await baseGrade(dir, runner, "overview");
  const dashboard = readYaml(join(dir, "dashboards/overview.yaml"));
  const failure = await requirement(blocksOf(dashboard), dashboard);
  const failures = failure === null ? base.failures : [...base.failures, failure];
  return { passed: failures.length === 0, failures };
}

async function anyMetricMatches(
  dir: string,
  runner: Runner,
  orders: readonly Order[],
  metrics: string[],
  measure: Measure,
  tolerance: number,
): Promise<boolean> {
  for (const metric of metrics) {
    const answer = await queryValue(runner, dir, metric, orders);
    if (answer !== null && close(answer.value, measure(answer.orders), tolerance)) return true;
  }
  return false;
}

async function groupedMetricMatches(
  dir: string,
  runner: Runner,
  orders: readonly Order[],
  metrics: string[],
  column: "country" | "channel",
  measure: Measure,
  tolerance: number,
): Promise<boolean> {
  for (const metric of metrics) {
    const answer = await queryBy(runner, dir, metric, column, orders);
    if (
      answer !== null &&
      sameGroups(answer.values, byColumn(answer.orders, column, measure), tolerance)
    ) {
      return true;
    }
  }
  return false;
}

export const TASKS: AgentTask[] = [
  {
    id: "setup",
    prompt: SETUP_PROMPT,
    answer: SETUP_ANSWER,
    async prepare(dir, _runner, csv) {
      writeFiles(dir, { "orders.csv": csv });
    },
    async grade(dir, runner, csv) {
      const grade = await gradeSetup(dir, runner, csv);
      const failures: string[] = [];
      if (grade.project === null) failures.push("no hatchmark.yaml within two levels");
      if (grade.check !== null && (grade.check.exitCode !== 0 || grade.check.errorCount !== 0)) {
        failures.push(`check exits ${grade.check.exitCode} with ${grade.check.errorCount} errors`);
      }
      if (grade.build !== null && (grade.build.exitCode !== 0 || grade.build.pages.length === 0)) {
        failures.push(`build exits ${grade.build.exitCode} with ${grade.build.pages.length} pages`);
      }
      if (grade.project !== null && !grade.passed && failures.length === 0) {
        failures.push("no built weekly block whose metric equals paid revenue");
      }
      return { passed: grade.passed, failures };
    },
  },
  {
    id: "refund-kpi",
    prompt:
      "Add a KPI for the refund rate, refunded orders as a share of all orders, to the overview dashboard.",
    prepare: prepareStore,
    async grade(dir, runner, csv) {
      const orders = parseOrders(csv);
      return gradeStore(dir, runner, async (blocks) => {
        const metrics = blocks.filter((b) => b.type === "kpi").flatMap(metricsOf);
        return (await anyMetricMatches(dir, runner, orders, metrics, refundRate, 1e-9))
          ? null
          : "no KPI whose metric equals refunded orders / all orders";
      });
    },
  },
  {
    id: "channel-bars",
    prompt:
      "Add a bar chart of revenue by channel to the overview dashboard, largest channel first.",
    prepare: prepareStore,
    async grade(dir, runner, csv) {
      const orders = parseOrders(csv);
      return gradeStore(dir, runner, async (blocks) => {
        const channels = new Set(orders.map((o) => o.channel)).size;
        for (const block of blocks) {
          if (block.type !== "bar" && block.type !== "bar_list") continue;
          if (byList(block)[0] !== "channel" || !showsPlainTotals(block)) continue;
          const shown = shownRows(block);
          if (shown.order !== "desc" || shown.limit < channels || shown.sortBy === null) continue;
          const sortBy = [shown.sortBy];
          if (await groupedMetricMatches(dir, runner, orders, sortBy, "channel", revenue, 0.005)) {
            return null;
          }
        }
        return "no bar chart showing every channel, largest paid revenue first";
      });
    },
  },
  {
    id: "country-table",
    prompt:
      "Add a table of the 10 countries with the most revenue to the overview dashboard, with their revenue, paid orders and paying customers.",
    prepare: prepareStore,
    async grade(dir, runner, csv) {
      const orders = parseOrders(csv);
      return gradeStore(dir, runner, async (blocks) => {
        const tables = blocks.filter(
          (b) => b.type === "table" && byList(b).length === 1 && byList(b)[0] === "country",
        );
        let ok = false;
        for (const table of tables) {
          const metrics = metricsOf(table);
          const shown = shownRows(table);
          ok ||=
            shown.limit === 10 &&
            shown.order === "desc" &&
            shown.sortBy !== null &&
            (await groupedMetricMatches(
              dir,
              runner,
              orders,
              [shown.sortBy],
              "country",
              revenue,
              0.005,
            )) &&
            (await groupedMetricMatches(dir, runner, orders, metrics, "country", paidOrders, 0)) &&
            (await groupedMetricMatches(
              dir,
              runner,
              orders,
              metrics,
              "country",
              payingCustomers,
              0,
            ));
        }
        return ok
          ? null
          : "no table of the 10 countries with the most paid revenue, with revenue, paid orders and paying customers";
      });
    },
  },
  {
    id: "region-filter",
    prompt: "Let readers of the overview dashboard filter it by region.",
    prepare: prepareStore,
    async grade(dir, runner) {
      return gradeStore(dir, runner, async (_blocks, dashboard) => {
        const filters: Spec[] = Array.isArray(dashboard.filters) ? dashboard.filters : [];
        return filters.some((f) => f.type === "select" && f.column === "region")
          ? null
          : "no select filter on region";
      });
    },
  },
  {
    id: "fix-check",
    prompt:
      "hatchmark check reports errors in this project. Fix them so the overview dashboard builds, without changing what the metrics measure.",
    async prepare(dir, runner, csv) {
      await prepareStore(dir, runner, csv, {
        "metrics/revenue.yaml": (METRICS.revenue ?? "").replace("column: amount", "column: amout"),
        "dashboards/overview.yaml": OVERVIEW.replace("metric: orders", "metric: order"),
      });
      const config = readFileSync(join(dir, "hatchmark.yaml"), "utf8");
      writeFileSync(
        join(dir, "hatchmark.yaml"),
        config.replace("path: data/orders.csv", "path: data/order.csv"),
      );
    },
    async grade(dir, runner, csv) {
      const orders = parseOrders(csv);
      return gradeStore(dir, runner, async (blocks) => {
        const metrics = blocks.flatMap(metricsOf);
        const failures = [
          (await anyMetricMatches(dir, runner, orders, metrics, revenue, 0.005))
            ? null
            : "no block whose metric equals paid revenue",
          (await anyMetricMatches(dir, runner, orders, metrics, paidOrders, 0))
            ? null
            : "no block whose metric equals paid orders",
        ].filter((f): f is string => f !== null);
        return failures.length === 0 ? null : failures.join("; ");
      });
    },
  },
];

export function findTask(id: string): AgentTask {
  const task = TASKS.find((t) => t.id === id);
  if (task === undefined)
    throw new Error(`unknown task "${id}"; tasks: ${TASKS.map((t) => t.id).join(", ")}`);
  return task;
}
