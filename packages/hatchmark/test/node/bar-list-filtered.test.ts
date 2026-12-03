import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  BarListData,
  DashboardData,
  KpiData,
  TableData,
} from "@hatchmark/render/compiler/dashboard-data.js";
import { renderFragment } from "@hatchmark/render/page.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runPeriodData } from "../../src/compiler/period-build.js";
import { customRangeDashboard } from "../../src/compiler/period-data.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

type Key = string | number | boolean | null;
type Window = { start: string; end: string };

const ROWS = [
  ["2026-11-03T10:00:00Z", "Chrome", "paid", 120],
  ["2026-11-04T10:00:00Z", "Chrome", "paid", 80],
  ["2026-11-05T10:00:00Z", "Chrome", "refunded", 40],
  ["2026-11-06T10:00:00Z", "Safari", "paid", 60],
  ["2026-11-07T10:00:00Z", "Safari", "refunded", 10],
  ["2026-11-08T10:00:00Z", "Firefox", "refunded", 25],
  ["2026-11-21T10:00:00Z", "Firefox", "refunded", 5],
  ["2026-11-12T10:00:00Z", "Edge", "paid", 30],
  ["2026-11-13T10:00:00Z", "Edge", "paid", -30],
  ["2026-11-14T10:00:00Z", "Opera", "paid", 0],
  ["2026-11-15T10:00:00Z", "", "refunded", 15],
  ["2026-11-02T10:00:00Z", "Vivaldi", "paid", 45],
  ["2026-11-20T10:00:00Z", "Vivaldi", "refunded", 45],
  ["2026-10-20T10:00:00Z", "Brave", "paid", 50],
  ["2026-12-10T10:00:00Z", "Brave", "paid", 50],
] as const;

const order = (body: Record<string, unknown>, format?: unknown) =>
  metric({ type: "aggregate", table: "orders", time: "ordered_at", ...body }, format);
const paid = [{ column: "status", op: "eq", value: "paid" }];
const METRICS = {
  revenue: order({ aggregate: "sum", column: "amount", filters: paid }),
  paid_orders: order({ aggregate: "count", filters: paid }),
  orders: order({ aggregate: "count" }),
  net: order({ aggregate: "sum", column: "amount" }),
  paid_rate: metric(
    { type: "ratio", numerator: "paid_orders", denominator: "orders" },
    { type: "percent" },
  ),
  paid_amounts: order({ aggregate: "count_distinct", column: "amount", filters: paid }),
  amounts: order({ aggregate: "count_distinct", column: "amount" }),
  refunds: order({
    aggregate: "count",
    filters: [{ column: "status", op: "eq", value: "refunded" }],
  }),
  voided: order({ aggregate: "count", filters: [{ column: "status", op: "eq", value: "void" }] }),
  paid_amount_share: metric(
    { type: "ratio", numerator: "paid_amounts", denominator: "amounts" },
    { type: "percent" },
  ),
};
const READS: Record<string, string> = {
  revenue: "status = 'paid'",
  paid_orders: "status = 'paid'",
};
const SQL: Record<string, string> = {
  revenue: "coalesce(sum(amount) FILTER (WHERE status = 'paid'), 0)",
  paid_orders: "count(*) FILTER (WHERE status = 'paid')",
  orders: "count(*)",
  net: "sum(amount)",
  paid_rate: "count(*) FILTER (WHERE status = 'paid') / count(*)",
  paid_amount_share:
    "count(DISTINCT amount) FILTER (WHERE status = 'paid') / count(DISTINCT amount)",
};

const list = (id: string, extra = {}) => ({ type: "bar_list", id, by: "browser", ...extra });
const DASHBOARD = {
  title: "Browsers",
  period: { asOf: "2026-12-15", range: "last_complete_month", compare: "none" },
  filters: [
    {
      type: "period",
      id: "period",
      options: [{ last_complete: "month" }, "all_time"],
      default: { last_complete: "month" },
    },
  ],
  blocks: [
    list("revenue", { metric: "revenue" }),
    list("paid_orders", { metric: "paid_orders" }),
    list("paid_top", { metric: "paid_orders", limit: 2 }),
    list("paid_bottom", { metric: "paid_orders", order: "asc", limit: 2 }),
    list("net", { metric: "net" }),
    list("paid_rate", { metric: "paid_rate" }),
    list("paid_amount_share", { metric: "paid_amount_share" }),
    list("paid_amount_share_asc", { metric: "paid_amount_share", order: "asc" }),
    {
      type: "table",
      id: "table",
      by: ["browser"],
      metrics: ["revenue", "paid_orders"],
      percentOfTotal: ["revenue", "paid_orders"],
    },
    { type: "kpi", id: "kpi_revenue", metric: "revenue" },
    { type: "kpi", id: "kpi_paid_orders", metric: "paid_orders" },
  ],
};

const ONLY = (metric: string) => ({ ...DASHBOARD, blocks: [list(metric, { metric })] });
const SPANS = ["browsers", "refunds", "voided"];

let oracle: Oracle;
const spans: Record<string, unknown> = {};
let csv: string;
let preset: DashboardData;
let custom: DashboardData;

function block<T extends DashboardData["blocks"][number]>(d: DashboardData, id: string): T {
  const found = d.blocks.find((b) => b.id === id);
  if (found === undefined) throw new Error(`no block ${id}`);
  return found as T;
}

const from = (w: Window) =>
  `FROM read_csv('${csv}', types={'browser': 'VARCHAR'}) WHERE ordered_at >= TIMESTAMPTZ '${w.start} 00:00:00+00' AND ordered_at < TIMESTAMPTZ '${w.end} 00:00:00+00'`;

async function grouped(name: string, w: Window, reads: string): Promise<[Key, number][]> {
  const rows = await oracle.rows(
    `SELECT nullif(browser, '') AS k, CAST(${SQL[name]} AS DOUBLE) AS v ${from(w)} AND ${reads} GROUP BY 1`,
  );
  return rows.map((r) => [r.k as Key, r.v as number]);
}

async function expected(name: string, w: Window, direction: "asc" | "desc" = "desc") {
  const sign = direction === "desc" ? -1 : 1;
  return (await grouped(name, w, READS[name] ?? "TRUE")).sort(
    ([ka, a], [kb, b]) =>
      sign * (a - b) || (ka === null ? 1 : kb === null ? -1 : String(ka) < String(kb) ? -1 : 1),
  );
}

const shown = (d: DashboardData, id: string) =>
  block<BarListData>(d, id).rows.map((r) => [r.key, r.value]);
const keys = (d: DashboardData, id: string) => block<BarListData>(d, id).rows.map((r) => r.key);
const NOV = { start: "2026-11-01", end: "2026-12-01" };
const LATE = { start: "2026-11-05", end: "2026-12-01" };

beforeAll(async () => {
  oracle = await Oracle.open();
  const written = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Filtered bar lists",
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => [`metrics/${n}.yaml`, m])),
    "dashboards/browsers.yaml": DASHBOARD,
    "dashboards/refunds.yaml": ONLY("refunds"),
    "dashboards/voided.yaml": ONLY("voided"),
  });
  await mkdir(path.join(written.root, "data"), { recursive: true });
  csv = path.join(written.root, "data", "orders.csv");
  await writeFile(
    csv,
    ["ordered_at,browser,status,amount", ...ROWS.map((r) => r.join(","))].join("\n"),
  );
  const built = await run(written.root, written.project, "browsers");
  expect(built.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  if (built.data === undefined) throw new Error("no data");
  preset = built.data;
  const config = written.project.config.spec;
  if (config === undefined) throw new Error("no config");
  const executor = await createDuckDbExecutor({ root: written.root, config });
  try {
    const periods = await runPeriodData(written.project, "browsers", executor, preset);
    if (periods.data?.custom === undefined) throw new Error("no custom range data");
    custom = customRangeDashboard(periods.data.custom, periods.data.filter, LATE);
    for (const name of SPANS) {
      const base = (await run(written.root, written.project, name)).data;
      if (base === undefined) throw new Error(`no data for ${name}`);
      spans[name] = (await runPeriodData(written.project, name, executor, base)).data?.custom?.span;
    }
  } finally {
    await executor.close();
  }
}, 60_000);

afterAll(async () => {
  oracle.close();
  await removeProjects();
});

describe("a bar list of a filtered metric", () => {
  it("lists only the categories that have a row passing the metric's filters", async () => {
    expect(shown(preset, "revenue")).toEqual(await expected("revenue", NOV));
    expect(shown(preset, "paid_orders")).toEqual(await expected("paid_orders", NOV));
    expect(keys(preset, "revenue")).toEqual(["Chrome", "Safari", "Vivaldi", "Edge", "Opera"]);
  });

  it("keeps a category whose passing rows add up to 0", () => {
    const zero = block<BarListData>(preset, "revenue").rows.filter((r) => r.value === 0);
    expect(zero.map((r) => [r.key, r.rank])).toEqual([
      ["Edge", 4],
      ["Opera", 4],
    ]);
  });

  it("counts only listed categories in top and bottom N of M", () => {
    const top = block<BarListData>(preset, "paid_top");
    const bottom = block<BarListData>(preset, "paid_bottom");
    expect([top.rows.length, top.more]).toEqual([2, 3]);
    expect([bottom.rows.map((r) => r.key), bottom.more]).toEqual([["Opera", "Safari"], 3]);
    const html = renderFragment({ ...preset, blocks: [top, bottom] });
    expect(html).toContain("top 2 of 5");
    expect(html).toContain("bottom 2 of 5");
    expect(html).toContain("3 more categories not shown.");
  });

  it("leaves unfiltered metrics and ratios with an unfiltered denominator as they were", async () => {
    expect(shown(preset, "net")).toEqual(await expected("net", NOV));
    expect(keys(preset, "net")).toContain("Firefox");
    expect(shown(preset, "paid_rate")).toEqual(await expected("paid_rate", NOV));
    const zero = block<BarListData>(preset, "paid_rate").rows.filter((r) => r.value === 0);
    expect(zero.map((r) => r.key)).toEqual(["Firefox", null]);
    expect(shown(preset, "paid_amount_share")).toEqual(await expected("paid_amount_share", NOV));
    expect(shown(preset, "paid_amount_share_asc")).toEqual(
      await expected("paid_amount_share", NOV, "asc"),
    );
    const distinct = block<BarListData>(preset, "paid_amount_share_asc").rows.slice(0, 2);
    expect(distinct.map((r) => [r.key, r.value, r.rank])).toEqual([
      ["Firefox", 0, 1],
      [null, 0, 1],
    ]);
  });

  it("drops categories the same way on a custom range", async () => {
    expect(shown(custom, "revenue")).toEqual(await expected("revenue", LATE));
    expect(shown(custom, "paid_orders")).toEqual(await expected("paid_orders", LATE));
    expect(keys(custom, "revenue")).not.toContain("Vivaldi");
    expect(shown(custom, "net")).toEqual(await expected("net", LATE));
    expect(shown(custom, "paid_rate")).toEqual(await expected("paid_rate", LATE));
  });
});

describe("the custom range span beside a filtered bar list", () => {
  it("spans every day of data whether or not the metric's filters keep a row", () => {
    expect(spans.browsers).toMatchObject({ start: "2026-10-20" });
    expect(spans.refunds).toEqual(spans.browsers);
    expect(spans.voided).toEqual(spans.browsers);
  });
});

describe("totals beside a filtered bar list", () => {
  it("keeps the table rows, total and percent of total, and the KPI equal to SQL", async () => {
    for (const [d, w] of [
      [preset, NOV],
      [custom, LATE],
    ] as const) {
      const table = block<TableData>(d, "table");
      for (const name of ["revenue", "paid_orders"]) {
        const [first] = await oracle.rows(`SELECT CAST(${SQL[name]} AS DOUBLE) AS t ${from(w)}`);
        const total = first?.t as number;
        const all = await grouped(name, w, "TRUE");
        expect([name, table.total?.values[name]]).toEqual([name, total]);
        expect([name, block<KpiData>(d, `kpi_${name}`).value]).toEqual([name, total]);
        const rows = table.rows.map((r) => [r.keys[0], r.values[name], r.share?.[name]]);
        expect(new Set(rows)).toEqual(
          new Set(all.map(([k, v]) => [k, v, total === 0 ? null : v / total])),
        );
        const sum = block<BarListData>(d, name).rows.reduce((s, r) => s + (r.value ?? 0), 0);
        expect([name, sum]).toEqual([name, total]);
      }
    }
  });
});
