import type {
  BarData,
  DashboardData,
  LineData,
} from "@hatchmark/render/compiler/dashboard-data.js";
import { renderFragment } from "@hatchmark/render/page.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runPeriodData } from "../../src/compiler/period-build.js";
import { customRangeDashboard } from "../../src/compiler/period-data.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { checkReferences, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

type Key = string | number | boolean | null;

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const COUNTRIES = [
  "United States",
  "United Kingdom",
  "Canada",
  "Germany",
  "Australia",
  "France",
  "Japan",
  "Mexico",
  "Brazil",
  "Spain",
  "India",
  "",
];
const CHANNELS = ["Online store", "Marketplace", "Retail partners", "Wholesale"];

function orders(): string {
  const rand = rng(1901);
  const lines = ["order_id,ordered_at,country,channel,status,amount,customer_id"];
  for (let i = 0; i < 3000; i++) {
    const t =
      Date.UTC(2026, 0, 1) + Math.floor(rand() * (Date.UTC(2026, 6, 1) - Date.UTC(2026, 0, 1)));
    const country = COUNTRIES[Math.floor(rand() ** 1.6 * COUNTRIES.length)] ?? "";
    const channel = CHANNELS[Math.floor(rand() ** 1.2 * CHANNELS.length)] ?? "";
    const refunded = rand() < (channel === "Wholesale" ? 0.4 : 0.07);
    const amount = (Math.round((5 + rand() * 300) * 4) / 4).toFixed(2);
    lines.push(
      [
        i,
        new Date(t).toISOString().slice(0, 19) + "Z",
        country,
        channel,
        refunded ? "refunded" : "paid",
        amount,
        `c${Math.floor(rand() * 150)}`,
      ].join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

const usd = { type: "currency", currency: "USD" };
const on = (body: Record<string, unknown>, format: unknown = usd) =>
  metric({ type: "aggregate", table: "orders", time: "ordered_at", ...body }, format);
const METRICS = {
  revenue: on({ label: "Revenue", aggregate: "sum", column: "amount" }),
  orders: on({ label: "Orders", aggregate: "count" }, { type: "number" }),
  refunded: on(
    {
      label: "Refunded orders",
      aggregate: "count",
      filters: [{ column: "status", op: "eq", value: "refunded" }],
    },
    { type: "number" },
  ),
  aov: on({ label: "Average order", aggregate: "avg", column: "amount" }),
  customers: on(
    { label: "Customers", aggregate: "count_distinct", column: "customer_id" },
    { type: "number" },
  ),
  refund_rate: metric(
    { type: "ratio", label: "Refund rate", numerator: "refunded", denominator: "orders" },
    { type: "percent" },
  ),
};

const PERIOD = { asOf: "2026-06-30", range: "year_to_date", compare: "none" };
const DASHBOARDS = {
  facets: {
    title: "Facets",
    period: PERIOD,
    filters: [
      {
        type: "period",
        id: "period",
        options: ["year_to_date", { last_complete: "month" }],
        default: "year_to_date",
      },
    ],
    blocks: [
      { type: "line", id: "revenue", metrics: ["revenue"], grain: "month", facet: "country" },
      { type: "line", id: "rate", metrics: ["refund_rate"], grain: "month", facet: "country" },
      { type: "line", id: "aov", metrics: ["aov"], grain: "month", facet: "channel" },
      { type: "line", id: "customers", metrics: ["customers"], grain: "month", facet: "country" },
      {
        type: "area",
        id: "mix",
        metrics: ["revenue"],
        grain: "month",
        split: "channel",
        stack: "percent",
        facet: "country",
      },
      {
        type: "bar",
        id: "channels",
        metrics: ["revenue"],
        by: "channel",
        orientation: "horizontal",
        limit: 3,
        facet: "country",
      },
    ],
  },
  hidden: {
    title: "Hidden",
    period: { ...PERIOD, asOf: "2026-06-15" },
    blocks: [
      {
        type: "line",
        id: "revenue",
        metrics: ["revenue"],
        grain: "month",
        incomplete: "hide",
        facet: "country",
      },
    ],
  },
};

let oracle: Oracle;
let written: Awaited<ReturnType<typeof writeProject>>;
let data: DashboardData;
let hidden: DashboardData;
let diagnostics: { code: string; severity: string }[];

function block<T>(id: string, from: DashboardData = data): T {
  const found = from.blocks.find((b) => b.id === id);
  if (found === undefined) throw new Error(`no block ${id}`);
  return found as T;
}

const MONTH = "strftime(date_trunc('month', ordered_at), '%Y-%m-%d')";

async function ranked(measure: string, where = "TRUE"): Promise<Key[]> {
  const rows = await oracle.rows(
    `SELECT country AS k, ${measure} AS v FROM orders WHERE ${where} GROUP BY country ORDER BY v DESC NULLS LAST, k ASC NULLS LAST`,
  );
  return rows.map((r) => (r.k ?? null) as Key);
}

async function byMonth(
  measure: string,
  keys: Key[],
  where = "TRUE",
): Promise<Map<string, number | null>> {
  const list = keys.filter((k) => k !== null).map((k) => `'${String(k).replaceAll("'", "''")}'`);
  const nulls = keys.includes(null);
  const filter = [
    list.length ? `country IN (${list.join(",")})` : "FALSE",
    nulls ? "country IS NULL" : "FALSE",
  ].join(" OR ");
  const rows = await oracle.rows(
    `SELECT ${MONTH} AS m, ${measure} AS v FROM orders WHERE (${filter}) AND ${where} GROUP BY 1`,
  );
  return new Map(rows.map((r) => [String(r.m), r.v === null ? null : Number(r.v)]));
}

const close = (a: number | null | undefined, b: number | null | undefined) =>
  a === null || a === undefined || b === null || b === undefined
    ? (a ?? null) === (b ?? null) || (a ?? 0) === (b ?? 0)
    : Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b));

async function panelMismatches(
  line: LineData,
  measure: string,
  where = "TRUE",
  zero = true,
): Promise<string[]> {
  const order = await ranked(measure, where);
  const facet = line.facet;
  if (facet === undefined) return ["no facet"];
  const problems: string[] = [];
  const shown = facet.panels.filter((p) => p.other === undefined).map((p) => p.key ?? null);
  const expected = order.length > 9 ? order.slice(0, 8) : order;
  if (JSON.stringify(shown) !== JSON.stringify(expected))
    problems.push(`order ${JSON.stringify(shown)} vs ${JSON.stringify(expected)}`);
  for (const panel of facet.panels) {
    const keys = panel.other === undefined ? [panel.key ?? null] : order.slice(8);
    if (panel.other !== undefined && panel.other !== keys.length)
      problems.push(`other count ${panel.other}`);
    const truth = await byMonth(measure, keys, where);
    line.axis.buckets.forEach((bucket, i) => {
      const got = panel.series[0]?.values[i];
      const want = truth.get(bucket) ?? (zero ? 0 : null);
      if (!close(got, want)) problems.push(`${panel.label} ${bucket}: ${got} vs ${want}`);
    });
  }
  return problems;
}

beforeAll(async () => {
  oracle = await Oracle.open();
  const csv = orders();
  written = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Facets",
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "data/orders.csv": csv,
    ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => [`metrics/${n}.yaml`, m])),
    ...Object.fromEntries(Object.entries(DASHBOARDS).map(([n, d]) => [`dashboards/${n}.yaml`, d])),
  });
  await oracle.run(
    `CREATE TABLE orders AS SELECT * FROM read_csv('${written.root}/data/orders.csv', header = true, columns = {'order_id': 'INTEGER', 'ordered_at': 'TIMESTAMPTZ', 'country': 'VARCHAR', 'channel': 'VARCHAR', 'status': 'VARCHAR', 'amount': 'DECIMAL(18,2)', 'customer_id': 'VARCHAR'})`,
  );
  const result = await run(written.root, written.project, "facets");
  if (result.data === undefined) throw new Error("no data");
  data = result.data;
  diagnostics = result.diagnostics;
  const trimmed = await run(written.root, written.project, "hidden");
  if (trimmed.data === undefined) throw new Error("no data");
  hidden = trimmed.data;
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

describe("faceted charts against SQL", () => {
  it("checks cleanly", () => {
    expect(written.diagnostics).toEqual([]);
    expect(checkReferences(written.project).filter((d) => d.severity !== "note")).toEqual([]);
    expect(diagnostics.filter((d) => d.severity !== "note")).toEqual([]);
  });

  it("orders panels by total and folds the rest into Other, for a sum", async () => {
    const line = block<LineData>("revenue");
    expect(line.facet?.panels).toHaveLength(9);
    expect(line.facet?.panels.at(-1)?.label).toBe("Other (4 more)");
    expect(line.facet?.panels.some((p) => p.key === null && p.label === "(empty)")).toBe(true);
    expect(await panelMismatches(line, "SUM(amount)")).toEqual([]);
  });

  it("ranks and folds a hidden incomplete bucket's chart over the buckets it keeps", async () => {
    const line = block<LineData>("revenue", hidden);
    expect(line.axis.buckets.at(-1)).toBe("2026-05-01");
    expect(
      await panelMismatches(line, "SUM(amount)", "ordered_at < TIMESTAMPTZ '2026-06-01'"),
    ).toEqual([]);
  });

  it("recomputes a ratio from rows in every panel and in Other", async () => {
    expect(
      await panelMismatches(
        block<LineData>("rate"),
        "COUNT(*) FILTER (WHERE status = 'refunded') / COUNT(*)::DOUBLE",
        "TRUE",
        false,
      ),
    ).toEqual([]);
  });

  it("recomputes an average per panel", async () => {
    const line = block<LineData>("aov");
    const truth = await oracle.rows(
      `SELECT channel AS k, ${MONTH} AS m, AVG(amount) AS v FROM orders GROUP BY 1, 2`,
    );
    expect(line.facet?.panels.map((p) => p.key)).toHaveLength(CHANNELS.length);
    for (const panel of line.facet?.panels ?? []) {
      line.axis.buckets.forEach((bucket, i) => {
        const want = truth.find((r) => r.k === panel.key && r.m === bucket)?.v as
          | number
          | undefined;
        expect(close(panel.series[0]?.values[i], want ?? null)).toBe(true);
      });
    }
  });

  it("leaves Other out and counts it when a metric cannot be recomputed from groups", async () => {
    const line = block<LineData>("customers");
    expect(line.facet?.panels).toHaveLength(8);
    expect(line.facet?.omitted).toBe(4);
    const order = await ranked("COUNT(DISTINCT customer_id)");
    for (const panel of line.facet?.panels ?? []) {
      const truth = await byMonth("COUNT(DISTINCT customer_id)", [panel.key ?? null]);
      line.axis.buckets.forEach((bucket, i) => {
        expect(close(panel.series[0]?.values[i], truth.get(bucket) ?? 0)).toBe(true);
      });
    }
    expect(line.facet?.panels.map((p) => p.key)).toEqual(order.slice(0, 8));
  });

  it("keeps the block's series, colours and axis in every panel and stacks each panel to its own total", async () => {
    const area = block<LineData>("mix");
    for (const panel of area.facet?.panels ?? []) {
      expect(panel.series.map((s) => [s.key, s.colorRank])).toEqual(
        area.series.map((s) => [s.key, s.colorRank]),
      );
      const keys =
        panel.other === undefined ? [panel.key ?? null] : (await ranked("SUM(amount)")).slice(8);
      const totals = await byMonth("SUM(amount)", keys);
      area.axis.buckets.forEach((bucket, i) => {
        expect(close(panel.totals?.[i], totals.get(bucket) ?? 0)).toBe(true);
        const shares = panel.series.map((s) => s.share?.[i] ?? 0);
        if ((totals.get(bucket) ?? 0) > 0)
          expect(
            close(
              shares.reduce((a, b) => a + b, 0),
              1,
            ),
          ).toBe(true);
      });
    }
  });

  it("draws every panel of a category bar at the block's categories", async () => {
    const bar = block<BarData>("channels");
    const categories = bar.axis.kind === "category" ? bar.axis.categories : [];
    expect(categories).toHaveLength(3);
    const truth = await oracle.rows(
      "SELECT country AS k, channel AS c, SUM(amount) AS v FROM orders GROUP BY 1, 2",
    );
    for (const panel of (bar.facet?.panels ?? []).filter((p) => p.other === undefined)) {
      categories.forEach((c, i) => {
        const want = truth.find((r) => (r.k ?? null) === (panel.key ?? null) && r.c === c)?.v;
        expect(close(panel.series[0]?.values[i], want === undefined ? 0 : Number(want))).toBe(true);
      });
    }
  });

  it("computes the same panels on a custom range in the page", async () => {
    const config = written.project.config.spec;
    if (config === undefined) throw new Error("no config");
    const executor = await createDuckDbExecutor({ root: written.root, config });
    const periods = await runPeriodData(written.project, "facets", executor, data).finally(() =>
      executor.close(),
    );
    const custom = periods.data?.custom;
    if (custom === undefined) throw new Error("no custom range data");
    const range = { start: "2026-02-01", end: "2026-05-01" };
    const shown = customRangeDashboard(custom, "period", range);
    const where =
      "ordered_at >= TIMESTAMPTZ '2026-02-01 00:00:00+00' AND ordered_at < TIMESTAMPTZ '2026-05-01 00:00:00+00'";
    expect(await panelMismatches(block<LineData>("revenue", shown), "SUM(amount)", where)).toEqual(
      [],
    );
    expect(
      await panelMismatches(
        block<LineData>("rate", shown),
        "COUNT(*) FILTER (WHERE status = 'refunded') / COUNT(*)::DOUBLE",
        where,
        false,
      ),
    ).toEqual([]);
  });

  it("renders one figure per panel with its readout", () => {
    const html = renderFragment(data);
    expect(html.match(/data-hm-chart="revenue-\d+"/g)).toHaveLength(9);
    expect(html).toContain("Other (4 more)");
    expect(html).toContain("4 more countries not shown");
  });
});
