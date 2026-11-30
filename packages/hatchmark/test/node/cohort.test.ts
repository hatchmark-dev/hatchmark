import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CohortData, DashboardData } from "../../src/compiler/index.js";
import { checkReferences, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const NY = "America/New_York";
const COUNTRIES = ["United States", "United Kingdom", "Canada", "Germany", "Brazil", "India"];
const PLANS = ["Starter", "Team", "Enterprise"];

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const pad = (n: number) => String(n).padStart(2, "0");

function events(): string {
  const rand = random(1911);
  const lines = ["event_id,active_at,customer_id,country,plan,status,amount"];
  let id = 0;
  for (let c = 0; c < 420; c++) {
    const joined = Math.floor(rand() * 19);
    const country = COUNTRIES[Math.floor(rand() ** 1.5 * COUNTRIES.length)] as string;
    const plan = PLANS[Math.floor(rand() * PLANS.length)] as string;
    const keep = 0.55 + rand() * 0.4;
    for (let m = joined; m < 19; m++) {
      if (m > joined && rand() > keep) continue;
      const month = 5 + m;
      const year = 2025 + Math.floor((month - 1) / 12);
      const at = `${year}-${pad(((month - 1) % 12) + 1)}-${pad(1 + Math.floor(rand() * 28))}T${pad(Math.floor(rand() * 24))}:${pad(Math.floor(rand() * 60))}:00Z`;
      const visits = 1 + Math.floor(rand() * 3);
      for (let v = 0; v < visits; v++) {
        const status = rand() < 0.12 ? "refunded" : "paid";
        const amount = (20 + rand() * 480).toFixed(2);
        lines.push(`${id++},${at},c${c},${country},${plan},${status},${amount}`);
      }
    }
  }
  for (let i = 0; i < 25; i++) {
    lines.push(`${id++},2026-0${1 + (i % 9)}-15T12:00:00Z,,Canada,Team,paid,99.00`);
  }
  lines.push(`${id++},,c7,Canada,Team,paid,50.00`);
  lines.push(`${id++},2026-03-31T23:30:00-04:00,c8,Canada,Team,paid,10.00`);
  return `${lines.join("\n")}\n`;
}

const METRICS = {
  customers: metric({
    label: "Active customers",
    type: "aggregate",
    table: "events",
    time: "active_at",
    aggregate: "count_distinct",
    column: "customer_id",
    filters: [{ column: "status", op: "eq", value: "paid" }],
  }),
  revenue: metric(
    {
      label: "Revenue",
      type: "aggregate",
      table: "events",
      time: "active_at",
      aggregate: "sum",
      column: "amount",
      filters: [{ column: "status", op: "eq", value: "paid" }],
    },
    { type: "currency", currency: "USD" },
  ),
  visits: metric({
    label: "Visits",
    type: "aggregate",
    table: "events",
    time: "active_at",
    aggregate: "count",
  }),
};

const PERIOD = { asOf: "2026-11-18", range: "last_12_months", compare: "none" };
const DASHBOARDS = {
  retention: {
    title: "Retention",
    period: PERIOD,
    blocks: [
      { type: "cohort", id: "logos", metric: "customers" },
      { type: "cohort", id: "revenue", metric: "revenue", entity: "customer_id" },
      { type: "cohort", id: "visits", metric: "visits", entity: "customer_id", grain: "quarter" },
      { type: "cohort", id: "weekly", metric: "customers", grain: "week" },
    ],
  },
  filtered: {
    title: "Filtered",
    period: PERIOD,
    filters: [
      { type: "select", id: "country", column: "country", default: "United States" },
      { type: "segment", id: "segments", segments: ["enterprise"], default: ["enterprise"] },
      {
        type: "period",
        id: "range",
        options: ["last_12_months", { last: 3, unit: "month" }],
        default: "last_12_months",
      },
    ],
    blocks: [{ type: "cohort", id: "logos", metric: "customers" }],
  },
  empty: {
    title: "Empty",
    period: { asOf: "2030-03-15", range: "month_to_date", compare: "none" },
    blocks: [{ type: "cohort", id: "nothing", metric: "customers" }],
  },
};

const CONFIG = {
  ...PROJECT_DEFAULTS,
  name: "Cohorts",
  timezone: NY,
  sources: { events: { type: "csv", path: "data/events.csv" } },
};

const LOCAL = `(active_at AT TIME ZONE '${NY}')`;
const END = "TIMESTAMP '2026-11-19'";

let oracle: Oracle;
let project: Awaited<ReturnType<typeof writeProject>>;
let retention: Awaited<ReturnType<typeof run>>;
let csv: string;

function block(data: DashboardData | undefined, id: string): CohortData {
  const found = data?.blocks.find((b) => b.id === id);
  if (found?.type !== "cohort") throw new Error(`no cohort ${id}`);
  return found;
}

function close(actual: number | null | undefined, expected: number | null | undefined): void {
  if (expected === null || expected === undefined) {
    expect(actual ?? null).toBe(null);
    return;
  }
  expect(Math.abs((actual ?? Number.NaN) - expected)).toBeLessThanOrEqual(
    1e-9 * Math.max(1, Math.abs(expected)),
  );
}

type Grid = Map<string, Map<string, number>>;

/**
 * The cohort grid written independently of the compiler: each customer's first bucket over every
 * paid row passing where, then the value per cohort and bucket over rows inside the window.
 */
async function oracleGrid(
  value: string,
  unit: string,
  rows: string,
  where = "TRUE",
): Promise<Grid> {
  const bucket = `CAST(date_trunc('${unit}', ${LOCAL}) AS DATE)`;
  const found = await oracle.rows(
    `WITH f AS (SELECT customer_id AS c, ${bucket} AS b, ${LOCAL} AS t, amount FROM read_csv('${csv}') WHERE ${rows} AND customer_id IS NOT NULL AND active_at IS NOT NULL AND ${where}),
          firsts AS (SELECT c, min(b) AS cohort FROM f GROUP BY c)
     SELECT strftime(cohort, '%Y-%m-%d') AS cohort, strftime(b, '%Y-%m-%d') AS b, CAST(${value} AS DOUBLE) AS v
     FROM f JOIN firsts USING (c) WHERE t < ${END} GROUP BY ALL`,
  );
  const grid: Grid = new Map();
  for (const r of found) {
    const row = grid.get(r.cohort as string) ?? new Map<string, number>();
    row.set(r.b as string, r.v as number);
    grid.set(r.cohort as string, row);
  }
  return grid;
}

function matches(b: CohortData, grid: Grid, buckets: string[]): void {
  expect(b.cohorts.map((c) => c.start)).toEqual(buckets);
  b.cohorts.forEach((row, i) => {
    const expected = grid.get(row.start) ?? new Map<string, number>();
    const later = buckets.slice(i);
    expect(row.cells.length).toBe(later.length);
    const first = expected.get(row.start) ?? 0;
    row.cells.forEach((cell, k) => {
      const v = expected.get(later[k] as string) ?? 0;
      close(cell.value, v);
      close(cell.share, first === 0 ? null : v / first);
    });
  });
  for (let k = 0; k < b.average.length; k++) {
    const rows = b.cohorts.filter((c) => c.cells[k] && !c.cells[k]?.partial);
    const sum = rows.reduce(
      (s, c) => s + (grid.get(c.start)?.get(buckets[buckets.indexOf(c.start) + k] as string) ?? 0),
      0,
    );
    const whole = rows.reduce((s, c) => s + (grid.get(c.start)?.get(c.start) ?? 0), 0);
    close(b.average[k]?.value, sum);
    close(b.average[k]?.share, whole === 0 ? null : sum / whole);
  }
}

const MONTHS = Array.from({ length: 12 }, (_, i) => {
  const m = 11 + i;
  return `${2025 + Math.floor(m / 12)}-${pad((m % 12) + 1)}-01`;
});

beforeAll(async () => {
  oracle = await Oracle.open();
  project = await writeProject({
    "hatchmark.yaml": CONFIG,
    "data/events.csv": events(),
    "segments/enterprise.yaml": {
      label: "Enterprise",
      filters: [{ column: "plan", op: "eq", value: "Enterprise" }],
    },
    ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => [`metrics/${n}.yaml`, m])),
    ...Object.fromEntries(Object.entries(DASHBOARDS).map(([n, d]) => [`dashboards/${n}.yaml`, d])),
  });
  csv = path.join(project.root, "data/events.csv");
  retention = await run(project.root, project.project, "retention");
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

const PAID = "status = 'paid'";

describe("cohort blocks against a SQL oracle", () => {
  it("checks and builds without diagnostics", () => {
    expect(project.diagnostics).toEqual([]);
    expect(checkReferences(project.project)).toEqual([]);
    expect(retention.diagnostics.filter((d) => d.code !== "HM5070")).toEqual([]);
  });

  it("follows distinct customers from their first paid month, ever, including before the window", async () => {
    const b = block(retention.data, "logos");
    expect(b.measure).toBe("active");
    expect(b.grain).toBe("month");
    expect(b.entity).toBe("customer_id");
    matches(b, await oracleGrid("count(DISTINCT c)", "month", PAID), MONTHS);
  });

  it("follows revenue against each cohort's first month", async () => {
    const b = block(retention.data, "revenue");
    expect(b.measure).toBe("value");
    matches(b, await oracleGrid("sum(amount)", "month", PAID), MONTHS);
    expect(b.cohorts.some((c) => c.cells.some((x) => (x.share ?? 0) > 1))).toBe(true);
  });

  it("counts every row of a count metric, joined on the entity's first row of any status", async () => {
    const b = block(retention.data, "visits");
    const grid = await oracleGrid("count(*)", "quarter", "TRUE");
    const quarters = ["2025-10-01", "2026-01-01", "2026-04-01", "2026-07-01", "2026-10-01"];
    matches(
      b,
      grid,
      quarters.filter((q) => b.cohorts.some((c) => c.start === q)),
    );
    expect(b.cohorts.at(-1)?.start).toBe("2026-10-01");
  });

  it("buckets in the project time zone and leaves out rows without a customer or time", async () => {
    const b = block(retention.data, "logos");
    const march = b.cohorts.find((c) => c.start === "2026-03-01");
    const [own] = await oracle.rows(
      `SELECT count(DISTINCT customer_id) AS n FROM read_csv('${csv}') WHERE ${PAID} AND customer_id IS NOT NULL AND CAST(date_trunc('month', ${LOCAL}) AS DATE) = DATE '2026-03-01' AND customer_id IN (SELECT customer_id FROM read_csv('${csv}') WHERE ${PAID} AND active_at IS NOT NULL AND customer_id IS NOT NULL GROUP BY customer_id HAVING min(CAST(date_trunc('month', ${LOCAL}) AS DATE)) = DATE '2026-03-01')`,
    );
    close(march?.cells[0]?.value, own?.n as number);
  });

  it("marks the month the as-of date cuts and keeps rows after it out", () => {
    const b = block(retention.data, "logos");
    for (const row of b.cohorts) {
      const last = row.cells.at(-1);
      expect(last?.partial?.through?.slice(0, 10)).toBe("2026-11-19");
      expect(row.cells.slice(0, -1).every((c) => c.partial === undefined)).toBe(true);
    }
    expect(b.average.length).toBe(11);
  });

  it("starts every weekly cohort on the project's week and keeps the latest 36 with HM5070", () => {
    const b = block(retention.data, "weekly");
    expect(b.cohorts.length).toBe(36);
    expect(b.omitted).toBeGreaterThan(0);
    expect(b.cohorts.every((c) => new Date(`${c.start}T00:00:00Z`).getUTCDay() === 1)).toBe(true);
    expect(retention.diagnostics.map((d) => d.code)).toContain("HM5070");
  });

  it("applies select and segment filters before finding each customer's first month", async () => {
    const filtered = await run(project.root, project.project, "filtered");
    const b = block(filtered.data, "logos");
    const where = "country = 'United States' AND plan = 'Enterprise'";
    matches(b, await oracleGrid("count(DISTINCT c)", "month", PAID, where), MONTHS);
  });

  it("is not moved by the period filter", async () => {
    const filtered = await run(project.root, project.project, "filtered");
    const plan = filtered.data?.blocks.find((x) => x.id === "logos");
    expect(plan?.type).toBe("cohort");
    expect((plan as CohortData).window?.start).toBe("2025-12-01");
  });

  it("shows an empty window as empty", async () => {
    const empty = await run(project.root, project.project, "empty");
    const b = block(empty.data, "nothing");
    expect(b.cohorts).toEqual([]);
    expect(b.average).toEqual([]);
  });
});

describe("cohort block checks", () => {
  it("rejects metrics that cannot be followed per entity and names a missing entity", async () => {
    const bad = await writeProject({
      "hatchmark.yaml": CONFIG,
      "data/events.csv": [
        "event_id,active_at,customer_id,status,amount",
        "1,2026-01-01T00:00:00Z,c1,paid,5",
        "",
      ].join("\n"),
      "metrics/revenue.yaml": METRICS.revenue,
      "metrics/customers.yaml": METRICS.customers,
      "metrics/average.yaml": metric({
        label: "Average",
        type: "aggregate",
        table: "events",
        time: "active_at",
        aggregate: "avg",
        column: "amount",
      }),
      "metrics/per_customer.yaml": metric({
        label: "Revenue per customer",
        type: "ratio",
        numerator: "revenue",
        denominator: "customers",
      }),
      "dashboards/bad.yaml": {
        title: "Bad",
        blocks: [
          { type: "cohort", metric: "average", entity: "customer_id" },
          { type: "cohort", metric: "per_customer", entity: "customer_id" },
          { type: "cohort", metric: "revenue" },
          { type: "cohort", metric: "revenue", entity: "account_id" },
        ],
      },
    });
    const found = checkReferences(bad.project).map((d) => [d.code, d.pointer]);
    expect(found).toEqual([
      ["HM2070", "/blocks/0/metric"],
      ["HM2070", "/blocks/1/metric"],
      ["HM2071", "/blocks/2"],
      ["HM2018", "/blocks/3/entity"],
    ]);
  });
});
