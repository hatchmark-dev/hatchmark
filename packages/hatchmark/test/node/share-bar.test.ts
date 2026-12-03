import path from "node:path";
import { renderFragment } from "@hatchmark/render/index.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BarData, DashboardData, Value } from "../../src/compiler/index.js";
import { checkReferences, PROJECT_DEFAULTS, parseSpecFile } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const NY = "America/New_York";
const REGIONS = ["North America", "Europe", "Asia-Pacific", "Latin America", ""];
const METHODS = ["Card", "PayPal", "Apple Pay", "Local methods", ""];

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function orders(): string {
  const rand = random(91);
  const lines = ["order_id,ordered_at,region,method,status,amount,refund,customer_id"];
  for (let i = 0; i < 500; i++) {
    const month = 1 + Math.floor(rand() * 6);
    const day = 1 + Math.floor(rand() * 28);
    const at = `2026-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T${String(Math.floor(rand() * 24)).padStart(2, "0")}:10:00Z`;
    const region = REGIONS[Math.floor(rand() * REGIONS.length)] as string;
    const method = METHODS[Math.floor(rand() * METHODS.length)] as string;
    const status = rand() < 0.12 ? "refunded" : "paid";
    const amount = (15 + rand() * 200).toFixed(2);
    const refund = rand() < 0.2 ? (rand() * 40).toFixed(2) : "0";
    lines.push(
      `${i},${at},${region},${method},${status},${amount},${refund},c${Math.floor(rand() * 70)}`,
    );
  }
  lines.push("9000,2025-12-31T12:00:00Z,Europe,Card,paid,900.00,0,c1");
  lines.push("9001,2026-06-30T16:00:00Z,North America,Card,paid,80.00,0,c2");
  return `${lines.join("\n")}\n`;
}

const paid = [{ column: "status", op: "eq", value: "paid" }];
const usd = { type: "currency", currency: "USD" };
const on = (body: Record<string, unknown>, format: unknown = usd) =>
  metric({ type: "aggregate", table: "orders", time: "ordered_at", ...body }, format);

const METRICS = {
  revenue: on({ label: "Revenue", aggregate: "sum", column: "amount", filters: paid }),
  orders: on({ label: "Orders", aggregate: "count" }, { type: "number" }),
  customers: on(
    { label: "Customers", aggregate: "count_distinct", column: "customer_id" },
    { type: "number" },
  ),
  net: metric(
    {
      label: "Net",
      type: "sql",
      table: "orders",
      sql: "sum(amount) - sum(refund) * 60",
      additive: true,
      time: "ordered_at",
    },
    usd,
  ),
  floor: metric(
    {
      label: "Floor",
      type: "sql",
      table: "orders",
      sql: "coalesce(sum(amount), 99)",
      additive: true,
      time: "ordered_at",
    },
    usd,
  ),
};

const PERIOD = { asOf: "2026-06-30", range: "year_to_date", compare: "none" };
const share = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  type: "bar",
  id,
  metrics: [name],
  split: "method",
  ...extra,
});
const DASHBOARDS = {
  nothing: {
    title: "Nothing",
    period: PERIOD,
    filters: [{ type: "select", id: "region", column: "region", default: "Antarctica" }],
    blocks: [share("orders_none", "orders"), share("floor_none", "floor")],
  },
  shares: {
    title: "Shares",
    period: PERIOD,
    blocks: [
      share("revenue_mix", "revenue"),
      share("orders_mix", "orders", { stack: "percent" }),
      share("net_mix", "net"),
    ],
  },
  filtered: {
    title: "Filtered",
    period: PERIOD,
    filters: [{ type: "select", id: "region", column: "region", default: "Europe" }],
    blocks: [share("europe_mix", "revenue")],
  },
  distinct: {
    title: "Distinct",
    period: PERIOD,
    blocks: [share("customer_mix", "customers")],
  },
};

const CONFIG = {
  ...PROJECT_DEFAULTS,
  name: "Shares",
  timezone: NY,
  sources: { orders: { type: "csv", path: "data/orders.csv" } },
};

let oracle: Oracle;
let project: Awaited<ReturnType<typeof writeProject>>;
let csv: string;
const LOCAL = `(ordered_at AT TIME ZONE '${NY}')`;
const WINDOW = `${LOCAL} >= TIMESTAMP '2026-01-01' AND ${LOCAL} < TIMESTAMP '2026-07-01'`;

function block(data: DashboardData | undefined, id: string): BarData {
  const found = data?.blocks.find((b) => b.id === id);
  if (found?.type !== "bar") throw new Error(`no bar block ${id}`);
  return found;
}

function close(actual: Value | undefined, expected: number | null | undefined): void {
  if (expected === null || expected === undefined) {
    expect(actual ?? null).toBe(null);
    return;
  }
  expect(actual).not.toBe(null);
  expect(Math.abs((actual as number) - expected)).toBeLessThanOrEqual(
    1e-9 * Math.max(1, Math.abs(expected)),
  );
}

async function againstSql(b: BarData, measure: string, where = "TRUE"): Promise<void> {
  const parts = await oracle.rows(
    `SELECT method, CAST(${measure} AS DOUBLE) AS v FROM read_csv('${csv}', all_varchar = false)
     WHERE ${WINDOW} AND ${where} GROUP BY method ORDER BY v DESC NULLS LAST, method NULLS LAST`,
  );
  const [total] = await oracle.rows(
    `SELECT CAST(${measure} AS DOUBLE) AS v FROM read_csv('${csv}') WHERE ${WINDOW} AND ${where}`,
  );
  expect(b.axis).toEqual({ kind: "whole", column: "method" });
  expect(b.orientation).toBe("horizontal");
  expect(b.percent).toBe(true);
  expect(b.series.map((s) => s.splitValue ?? null)).toEqual(parts.map((p) => p.method ?? null));
  close(b.totals?.[0], total?.v as number);
  b.series.forEach((s, k) => {
    const v = parts[k]?.v as number;
    close(s.values[0], v);
    close(s.share?.[0], (total?.v as number) === 0 ? null : v / (total?.v as number));
  });
}

beforeAll(async () => {
  oracle = await Oracle.open();
  project = await writeProject({
    "hatchmark.yaml": CONFIG,
    "data/orders.csv": orders(),
    ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => [`metrics/${n}.yaml`, m])),
    ...Object.fromEntries(Object.entries(DASHBOARDS).map(([n, d]) => [`dashboards/${n}.yaml`, d])),
  });
  csv = path.join(project.root, "data/orders.csv");
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

describe("one bar of shares against a SQL oracle", () => {
  it("keeps the SQL grand total when a filter leaves no parts", async () => {
    const result = await run(project.root, project.project, "nothing");
    expect(result.diagnostics.map((d) => [d.code, d.pointer])).toEqual([
      ["HM4063", "/blocks/1/stack"],
    ]);
    for (const [id, sql] of [
      ["orders_none", "count(*)"],
      ["floor_none", "coalesce(sum(amount), 99)"],
    ] as const) {
      const b = block(result.data, id);
      const [total] = await oracle.rows(
        `SELECT CAST(${sql} AS DOUBLE) AS v FROM read_csv('${csv}') WHERE ${WINDOW} AND region = 'Antarctica'`,
      );
      expect(b.series, id).toEqual([]);
      expect(b.percent, id).toBe(true);
      close(b.totals?.[0], total?.v as number);
    }
  });

  it("checks cleanly except the 100% bar of a distinct count (HM4001)", () => {
    expect(project.diagnostics).toEqual([]);
    expect(
      checkReferences(project.project).map((d) => [d.code, d.file, d.pointer, d.fix ?? null]),
    ).toEqual([["HM4001", "dashboards/distinct.yaml", "/blocks/0/metrics/0", null]]);
  });

  it("splits the window's total into parts, the total recomputed from rows", async () => {
    const result = await run(project.root, project.project, "shares");
    const negative = await oracle.rows(
      `SELECT method FROM read_csv('${csv}') WHERE ${WINDOW} GROUP BY method HAVING sum(amount) - sum(refund) * 60 < 0`,
    );
    expect(negative.length).toBeGreaterThan(0);
    expect(result.diagnostics.map((d) => [d.code, d.pointer])).toEqual([
      ["HM4061", "/blocks/2/stack"],
    ]);
    const paidSum = "sum(amount) FILTER (WHERE status = 'paid')";
    await againstSql(block(result.data, "revenue_mix"), paidSum);
    await againstSql(block(result.data, "orders_mix"), "count(*)");
    await againstSql(block(result.data, "net_mix"), "sum(amount) - sum(refund) * 60");
    const shares = block(result.data, "orders_mix").series.reduce(
      (a, s) => a + (s.share?.[0] ?? 0),
      0,
    );
    expect(Math.abs(shares - 1)).toBeLessThan(1e-9);
  });

  it("keeps the empty method as its own part and leaves December's order out", async () => {
    const result = await run(project.root, project.project, "shares");
    const labels = block(result.data, "revenue_mix").series.map((s) => s.label);
    expect(labels).toContain("(empty)");
    expect(new Set(labels).size).toBe(labels.length);
  });

  it("applies a select filter's default to the parts and the total alike", async () => {
    const result = await run(project.root, project.project, "filtered");
    await againstSql(
      block(result.data, "europe_mix"),
      "sum(amount) FILTER (WHERE status = 'paid')",
      "region = 'Europe'",
    );
  });

  it("refuses to build a 100% bar of a distinct count (HM4001)", async () => {
    const result = await run(project.root, project.project, "distinct");
    expect(result.data).toBeUndefined();
    expect(result.diagnostics.map((d) => d.code)).toContain("HM4001");
  });

  it("draws one bar with a key of values and shares, and a hidden table of the same", async () => {
    const result = await run(project.root, project.project, "shares");
    const data = result.data as DashboardData;
    const html = renderFragment({ ...data, blocks: [block(data, "orders_mix")] });
    const b = block(data, "orders_mix");
    expect(html).toContain('data-hm-kind="bar"');
    expect(html).toContain('data-hm-band="0,20,1"');
    for (const s of b.series) expect(html).toContain(`<th scope="row">${s.label}</th>`);
    expect(html).toContain('<th scope="col">Share</th>');
    expect(html).toContain(">Total</text>");
    expect(html).toContain("Bar stacked to 100% of Orders by method");
  });
});

describe("one bar of shares in the spec", () => {
  const diagnose = (b: Record<string, unknown>) =>
    parseSpecFile(
      "dashboard",
      "dashboards/x.yaml",
      toYaml({ title: "X", period: PERIOD, blocks: [{ type: "bar", metrics: ["revenue"], ...b }] }),
    ).diagnostics.map((d) => [d.code, d.pointer]);

  it("accepts split alone, with or without stack: percent", () => {
    expect(diagnose({ split: "method" })).toEqual([]);
    expect(diagnose({ split: "method", stack: "percent" })).toEqual([]);
  });

  it("needs by, grain or split", () => {
    expect(diagnose({})).toEqual([["HM3001", "/blocks/0/by"]]);
  });

  it("refuses the fields that shape an axis, and any stack but percent", () => {
    expect(
      diagnose({
        split: "method",
        stack: true,
        orientation: "vertical",
        sort: { by: "revenue", order: "asc" },
        limit: 3,
      }),
    ).toEqual([
      ["HM3007", "/blocks/0/orientation"],
      ["HM3007", "/blocks/0/sort"],
      ["HM3007", "/blocks/0/limit"],
      ["HM3007", "/blocks/0/stack"],
    ]);
  });
});
