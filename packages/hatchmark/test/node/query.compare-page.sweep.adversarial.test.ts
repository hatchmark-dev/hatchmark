import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DashboardData, LineData, TableData } from "../../src/compiler/index.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { answerQuery, parseMetricQuery, type QueryAnswer } from "../../src/query/index.js";
import type { Project } from "../../src/spec/index.js";
import { Oracle, removeProjects, run, writeProject } from "./fixture.js";

const FULL = process.env.HM_SWEEP === "full";

const metric = (table: string, body: Record<string, unknown>) => ({
  type: "aggregate",
  table,
  time: "d",
  label: "Metric",
  better: "up",
  format: { type: "number" },
  ...body,
});

let seed = 7;
const random = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
const REGIONS = ["East", "West", "North", ""];
const CHANNELS = ["Direct", "Partner", "Retail", ""];
const ORDERS = ["d,region,channel,customer,amount"];
for (let t = Date.UTC(2024, 0, 1); t <= Date.UTC(2026, 2, 20); t += 2 * 86_400_000) {
  const day = new Date(t).toISOString().slice(0, 10);
  for (let k = 1 + Math.floor(random() * 3); k > 0; k--) {
    const region = REGIONS[Math.floor(random() * 4)];
    const channel = CHANNELS[Math.floor(random() * 4)];
    const customer = Math.floor(random() * 40);
    ORDERS.push(
      `${day},${region},${channel},c${customer},${Math.floor(random() * 20000) / 100 - 5}`,
    );
  }
}
const VISITS = ["d,region,amount"];
for (let t = Date.UTC(2024, 0, 1); t <= Date.UTC(2026, 2, 9); t += 86_400_000) {
  const day = new Date(t).toISOString().slice(0, 10);
  VISITS.push(`${day},${REGIONS[Math.floor(random() * 3)]},${Math.floor(random() * 60)}`);
}

const COMPARES = { py: "previous_year", pp: "previous_period" };
const AS_OF = { lcd: "latest_common_data", ld: "latest_data", fix: "2026-02-14" };
const RANGES: Record<string, unknown> = {
  l12m: "last_12_months",
  ytd: "year_to_date",
  lcq: "last_complete_quarter",
  l90: { last: 90, unit: "day" },
  all: "all_time",
};
const FILTERS: Record<string, unknown[]> = {
  none: [],
  sel: [{ type: "select", id: "region", column: "region", default: "East" }],
  seg: [{ type: "segment", id: "segs", segments: ["big"], default: ["big"] }],
  per: [
    {
      type: "period",
      id: "period",
      options: [{ last: 6, unit: "month" }, "last_12_months", { to_date: "quarter" }],
      default: { last: 6, unit: "month" },
    },
  ],
};

const dashboards: Record<string, unknown> = {};
for (const [ck, compare] of Object.entries(COMPARES)) {
  for (const [ak, asOf] of Object.entries(AS_OF)) {
    for (const [rk, range] of Object.entries(RANGES)) {
      for (const [fk, filters] of Object.entries(FILTERS)) {
        for (const text of [false, true]) {
          const name = ["d", ck, ak, rk, fk, text ? "t" : "n"].join("-");
          dashboards[name] = {
            title: name,
            period: { asOf, range, compare },
            ...(filters.length > 0 ? { filters } : {}),
            blocks: [
              { type: "kpi", id: "k_revenue", metric: "revenue" },
              { type: "kpi", id: "k_visits", metric: "visits" },
              { type: "kpi", id: "k_size", metric: "order_size", compare: "none" },
              ...(text
                ? [
                    {
                      type: "text",
                      id: "note",
                      markdown: "Revenue {{revenue.change_pct}}, visits {{visits.change}}.",
                    },
                  ]
                : []),
              {
                type: "line",
                id: "trend",
                ...(text ? { title: "Revenue {{revenue.change_pct}}" } : {}),
                metrics: ["revenue"],
                grain: "month",
              },
              { type: "line", id: "split", metrics: ["revenue"], grain: "month", split: "channel" },
              {
                type: "table",
                id: "channels",
                by: ["channel"],
                metrics: ["revenue", "order_size"],
              },
              { type: "bar", id: "regions", by: "region", metrics: ["revenue"] },
            ],
          };
        }
      }
    }
  }
}
const CI_PAGES = [
  "d-py-fix-l12m-none-t",
  "d-pp-fix-l12m-sel-t",
  "d-py-lcd-ytd-seg-t",
  "d-pp-ld-lcq-per-t",
  "d-py-lcd-all-none-n",
  "d-pp-lcd-l90-sel-t",
];

const QUESTIONS: Record<string, Record<string, unknown>> = {
  month: { metrics: ["revenue"], grain: "month" },
  week: { metrics: ["revenue"], grain: "week" },
  day: { metrics: ["orders"], grain: "day" },
  quarter: { metrics: ["revenue", "order_size"], grain: "quarter" },
  split: { metrics: ["revenue"], grain: "month", by: ["channel"] },
  rows: { metrics: ["revenue", "order_size"], by: ["channel"] },
  twoColumns: { metrics: ["revenue", "customers"], by: ["region", "channel"], limit: 2 },
  rowsOff: { metrics: ["revenue", "order_size"], by: ["channel"], compare: "none" },
  ownFilter: {
    metrics: ["revenue"],
    by: ["channel"],
    filters: [{ column: "amount", op: "gte", value: 50 }],
  },
  ratio: { metrics: ["aov"], by: ["channel"], sort: { by: "aov", order: "asc" } },
  monthOff: { metrics: ["revenue"], grain: "month", compare: "none" },
  visits: { metrics: ["visits"], grain: "month" },
  values: { metrics: ["revenue", "visits"] },
  valueOff: { metrics: ["revenue"], compare: "none" },
};

const FILES = {
  "hatchmark.yaml": {
    version: 1,
    name: "Comparing pages",
    dataDir: "data",
    metricsDir: "metrics",
    dashboardsDir: "dashboards",
    outDir: "dist",
    locale: "en-US",
    currency: "USD",
    timezone: "UTC",
    telemetry: false,
    sources: {
      orders: { type: "csv", path: "data/orders.csv" },
      visits: { type: "csv", path: "data/visits.csv" },
    },
  },
  "data/orders.csv": ORDERS.join("\n"),
  "data/visits.csv": VISITS.join("\n"),
  "metrics/revenue.yaml": metric("orders", { aggregate: "sum", column: "amount" }),
  "metrics/order_size.yaml": metric("orders", { aggregate: "avg", column: "amount" }),
  "metrics/orders.yaml": metric("orders", { aggregate: "count" }),
  "metrics/customers.yaml": metric("orders", { aggregate: "count_distinct", column: "customer" }),
  "metrics/aov.yaml": {
    type: "ratio",
    numerator: "revenue",
    denominator: "orders",
    label: "AOV",
    better: "up",
    format: { type: "number", decimals: 2 },
  },
  "metrics/visits.yaml": metric("visits", { aggregate: "count" }),
  "segments/big.yaml": { label: "Big", filters: [{ column: "amount", op: "gte", value: 20 }] },
  ...Object.fromEntries(
    Object.entries(dashboards).map(([name, page]) => [`dashboards/${name}.yaml`, page]),
  ),
};

let project: Project;
let root: string;
let executor: Awaited<ReturnType<typeof createDuckDbExecutor>>;
let oracle: Oracle;

beforeAll(async () => {
  const written = await writeProject(FILES);
  project = written.project;
  root = written.root;
  expect(written.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  const config = project.config.spec;
  if (config === undefined) throw new Error("invalid hatchmark.yaml");
  executor = await createDuckDbExecutor({ root, config });
  oracle = await Oracle.open();
  await oracle.run(
    `CREATE TABLE orders AS SELECT * FROM read_csv('${root}/data/orders.csv', header = true, columns = {'d': 'DATE', 'region': 'VARCHAR', 'channel': 'VARCHAR', 'customer': 'VARCHAR', 'amount': 'DOUBLE'})`,
  );
}, 120_000);
afterAll(async () => {
  await executor.close();
  oracle.close();
  await removeProjects();
});

async function ask(dashboard: string, question: Record<string, unknown>) {
  const parsed = parseMetricQuery({ ...question, dashboard });
  if (parsed.query === undefined) throw new Error(JSON.stringify(parsed.diagnostics));
  const result = await answerQuery(project, parsed.query, executor);
  expect(
    result.diagnostics.filter((d) => d.severity === "error"),
    dashboard,
  ).toEqual([]);
  if (result.answer === undefined) throw new Error(`no answer on ${dashboard}`);
  return result.answer;
}

function block<T extends DashboardData["blocks"][number]["type"]>(
  data: DashboardData,
  id: string,
  type: T,
) {
  const found = data.blocks.find((b) => b.id === id);
  if (found?.type !== type) throw new Error(`no ${type} block ${id}`);
  return found as Extract<DashboardData["blocks"][number], { type: T }>;
}

function expectSeries(answer: QueryAnswer, chart: LineData, at: string) {
  expect(answer.series?.buckets, at).toEqual(chart.axis.buckets);
  for (const line of answer.series?.lines ?? []) {
    const shown = chart.series.find(
      (s) => s.metric === line.metric && (s.splitValue ?? null) === (line.split ?? null),
    );
    expect(shown, at).toBeDefined();
    expect(line.values, at).toEqual(shown?.values);
    expect(line.partial, at).toEqual(shown?.partial);
  }
}

function expectRows(answer: QueryAnswer, table: TableData, at: string) {
  for (const row of table.rows) {
    const item = answer.rows?.items.find((i) => (i.key.channel ?? null) === (row.keys[0] ?? null));
    for (const m of ["revenue", "order_size"]) {
      expect(item?.values[m]?.value, `${at} ${m} ${JSON.stringify(row.keys)}`).toBe(row.values[m]);
    }
  }
  for (const m of ["revenue", "order_size"]) {
    expect(answer.rows?.total?.values[m]?.value, `${at} total ${m}`).toBe(table.total?.values[m]);
  }
}

describe("series and rows questions on pages that compare", () => {
  for (const name of FULL ? Object.keys(dashboards) : CI_PAGES) {
    it(name, async () => {
      const shown = await run(root, project, name);
      const data = shown.data;
      if (data === undefined) throw new Error(JSON.stringify(shown.diagnostics));
      const answers = Object.fromEntries(
        await Promise.all(
          Object.entries(QUESTIONS).map(async ([key, q]) => [key, await ask(name, q)] as const),
        ),
      ) as Record<string, QueryAnswer>;
      for (const [key, answer] of Object.entries(answers)) {
        expect(answer.provenance.as_of, `${name}/${key}`).toBe(data.asOf);
      }
      const trend = block(data, "trend", "line");
      for (const key of ["month", "monthOff"]) {
        expectSeries(answers[key] as QueryAnswer, trend, `${name}/${key}`);
        expect(answers[key]?.matches.map((m) => m.block)).toContain("trend");
      }
      expectSeries(answers.split as QueryAnswer, block(data, "split", "line"), `${name}/split`);
      const channels = block(data, "channels", "table");
      for (const key of ["rows", "rowsOff"]) {
        expectRows(answers[key] as QueryAnswer, channels, `${name}/${key}`);
        expect(answers[key]?.matches.map((m) => m.block)).toContain("channels");
      }
      expect(answers.rowsOff).toEqual(answers.rows);
      expect(answers.monthOff).toEqual(answers.month);
      const card = block(data, "k_revenue", "kpi");
      const value = answers.values?.values?.[0];
      expect([value?.value, value?.previous, value?.change]).toEqual([
        card.value,
        card.previousValue,
        card.change,
      ]);
      expect(answers.values?.window.compare).not.toBe("none");
    }, 300_000);
  }
});

describe("the same answers against SQL", () => {
  for (const name of ["d-py-fix-l12m-none-t", "d-pp-fix-l12m-sel-t"]) {
    it(name, async () => {
      const where = `d >= DATE '2025-03-01' AND d < DATE '2026-02-15'${name.includes("sel") ? " AND region = 'East'" : ""}`;
      const rows = await ask(name, QUESTIONS.rows as Record<string, unknown>);
      const truth = await oracle.rows(
        `SELECT grouping(channel) AS total, channel, sum(amount) AS revenue, avg(amount) AS order_size FROM orders WHERE ${where} GROUP BY ROLLUP (channel)`,
      );
      for (const r of truth) {
        const got =
          r.total === 1
            ? rows.rows?.total?.values
            : rows.rows?.items.find((i) => (i.key.channel ?? null) === r.channel)?.values;
        expect(got?.revenue?.value).toBeCloseTo(Number(r.revenue), 6);
        expect(got?.order_size?.value).toBeCloseTo(Number(r.order_size), 9);
      }
      const series = await ask(name, QUESTIONS.month as Record<string, unknown>);
      const months = await oracle.rows(
        `SELECT date_trunc('month', d) AS m, sum(amount) AS v FROM orders WHERE ${where} GROUP BY ALL ORDER BY m`,
      );
      const values = series.series?.lines[0]?.values ?? [];
      expect(values.length).toBe(months.length);
      for (const [i, r] of months.entries()) expect(values[i]).toBeCloseTo(Number(r.v), 6);
    }, 120_000);
  }
});
