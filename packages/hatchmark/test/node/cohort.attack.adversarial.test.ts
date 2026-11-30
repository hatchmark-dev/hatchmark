import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CohortData, DashboardData } from "../../src/compiler/index.js";
import { checkReferences, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const TZ = "America/Los_Angeles";
const REGIONS = ["US", "CA", "UK", "DE", "BR", "IN"];
const PLANS = ["Starter", "Team", "Enterprise"];
const pad = (n: number) => String(n).padStart(2, "0");
function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
const localDay = (iso: string) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(iso));

function data(): string {
  const rand = random(279);
  const lines = ["event_id,at,day,customer_id,region,plan,status,amount,order_id,purchase,spend"];
  let id = 0;
  const push = (
    at: string,
    c: string,
    region: string,
    plan: string,
    status: string,
    amount: string,
    order: string,
  ) => {
    const day = at === "" ? "" : localDay(at);
    const buy = status === "paid" && Number(amount) > 200;
    lines.push(
      [
        id++,
        at,
        day,
        c,
        region,
        plan,
        status,
        amount,
        order,
        buy ? order : "",
        buy ? amount : "",
      ].join(","),
    );
  };
  for (let c = 0; c < 320; c++) {
    const joined = Math.floor(rand() * 23);
    let region = REGIONS[Math.floor(rand() * REGIONS.length)] as string;
    let plan = PLANS[Math.floor(rand() * PLANS.length)] as string;
    const switcher = rand() < 0.2;
    const keep = 0.5 + rand() * 0.45;
    for (let m = joined; m < 23; m++) {
      if (m > joined && rand() > keep) continue;
      if (switcher && m > joined && rand() < 0.3) {
        region = REGIONS[Math.floor(rand() * REGIONS.length)] as string;
        plan = PLANS[Math.floor(rand() * PLANS.length)] as string;
      }
      const year = 2025 + Math.floor(m / 12);
      const month = (m % 12) + 1;
      const edge = rand() < 0.25;
      const d = edge ? 1 : 1 + Math.floor(rand() * 28);
      const h = edge ? Math.floor(rand() * 8) : Math.floor(rand() * 24);
      const at =
        year +
        "-" +
        pad(month) +
        "-" +
        pad(d) +
        "T" +
        pad(h) +
        ":" +
        pad(Math.floor(rand() * 60)) +
        ":00Z";
      if (Date.parse(at) >= Date.parse("2026-11-19T08:00:00Z")) continue;
      const visits = 1 + Math.floor(rand() * 3);
      for (let v = 0; v < visits; v++) {
        const status = rand() < 0.15 ? "refunded" : "paid";
        push(
          at,
          `c${c}`,
          region,
          plan,
          status,
          (10 + rand() * 490).toFixed(2),
          `o${c}-${m}-${v % 2}`,
        );
      }
    }
  }
  push("2026-03-08T10:30:00Z", "dst1", "US", "Team", "paid", "10.00", "od1");
  push("2026-11-01T08:30:00Z", "dst2", "US", "Team", "paid", "10.00", "od2");
  push("2026-11-01T09:30:00Z", "dst2", "US", "Team", "paid", "10.00", "od2");
  push("2026-03-01T07:30:00Z", "tz1", "US", "Enterprise", "paid", "20.00", "otz1");
  push("2026-04-01T07:30:00Z", "tz1", "US", "Enterprise", "paid", "20.00", "otz2");
  push("2025-06-10T12:00:00Z", "pre1", "UK", "Enterprise", "paid", "30.00", "op1");
  push("2026-02-10T12:00:00Z", "pre1", "US", "Enterprise", "paid", "30.00", "op2");
  push("2026-05-10T12:00:00Z", "pre1", "US", "Enterprise", "paid", "30.00", "op3");
  push("2026-01-10T12:00:00Z", "ref1", "US", "Enterprise", "refunded", "40.00", "or1");
  push("2026-03-10T12:00:00Z", "ref1", "US", "Enterprise", "paid", "40.00", "or2");
  for (let i = 0; i < 12; i++)
    push(`2026-0${1 + (i % 9)}-15T12:00:00Z`, "", "US", "Team", "paid", "99.00", `on${i}`);
  push("", "nul1", "US", "Team", "paid", "5.00", "onul");
  push("", "c3", "US", "Team", "paid", "5.00", "onul2");
  push("2026-12-05T12:00:00Z", "fut1", "US", "Team", "paid", "5.00", "of1");
  push("2026-12-05T12:00:00Z", "c4", "US", "Team", "paid", "5.00", "of2");
  return `${lines.join("\n")}\n`;
}

const PAID = [{ column: "status", op: "eq", value: "paid" }];
const METRICS = {
  customers: metric({
    label: "Active customers",
    type: "aggregate",
    table: "events",
    time: "at",
    aggregate: "count_distinct",
    column: "customer_id",
    filters: PAID,
  }),
  customers_day: metric({
    label: "Active customers",
    type: "aggregate",
    table: "events",
    time: "day",
    aggregate: "count_distinct",
    column: "customer_id",
    filters: PAID,
  }),
  revenue: metric(
    {
      label: "Revenue",
      type: "aggregate",
      table: "events",
      time: "at",
      aggregate: "sum",
      column: "amount",
      filters: PAID,
    },
    { type: "currency", currency: "USD" },
  ),
  orders: metric({
    label: "Orders",
    type: "aggregate",
    table: "events",
    time: "at",
    aggregate: "count_distinct",
    column: "order_id",
  }),
  purchases: metric({
    label: "Purchases",
    type: "aggregate",
    table: "events",
    time: "at",
    aggregate: "count",
    column: "purchase",
  }),
  spend: metric(
    {
      label: "Spend",
      type: "aggregate",
      table: "events",
      time: "at",
      aggregate: "sum",
      column: "spend",
    },
    { type: "currency", currency: "USD" },
  ),
  ent_customers: metric({
    label: "Enterprise customers",
    type: "aggregate",
    table: "events",
    time: "at",
    aggregate: "count_distinct",
    column: "customer_id",
    segments: ["enterprise"],
  }),
  spend_expr: metric(
    {
      label: "Spend",
      type: "aggregate",
      table: "events",
      time: "at",
      aggregate: "sum",
      value: "spend * 1",
    },
    { type: "currency", currency: "USD" },
  ),
  cust_ex: metric({
    label: "Customers",
    type: "aggregate",
    table: "events",
    time: "at",
    aggregate: "count_distinct",
    column: "customer_id",
    filters: [
      ...PAID,
      { column: "customer_id", op: "not_in_table", table: "excluded", key: "customer_id" },
    ],
  }),
  visits: metric({
    label: "Visits",
    type: "aggregate",
    table: "events",
    time: "at",
    aggregate: "count",
  }),
};
const P12 = { asOf: "2026-11-18", range: "last_12_months", compare: "none" };
const P90 = { asOf: "2026-11-18", range: "last_90_days", compare: "none" };
const DASHBOARDS = {
  q: {
    title: "Q",
    period: P12,
    blocks: [
      { type: "cohort", id: "cq", metric: "customers", grain: "quarter" },
      { type: "cohort", id: "rq", metric: "revenue", entity: "customer_id", grain: "quarter" },
    ],
  },
  w: {
    title: "W",
    period: P90,
    blocks: [
      { type: "cohort", id: "cw", metric: "customers", grain: "week" },
      { type: "cohort", id: "cm", metric: "customers", grain: "month" },
      { type: "cohort", id: "ow", metric: "orders", entity: "customer_id", grain: "week" },
      { type: "cohort", id: "vw", metric: "visits", entity: "customer_id", grain: "month" },
    ],
  },
  d: {
    title: "D",
    period: P12,
    blocks: [
      { type: "cohort", id: "dm", metric: "customers_day", grain: "month" },
      { type: "cohort", id: "dw", metric: "customers_day", grain: "week" },
    ],
  },
  sel: {
    title: "Sel",
    period: P12,
    filters: [
      { type: "select", id: "region", column: "region", multiple: true, default: ["US", "CA"] },
      { type: "segment", id: "segments", segments: ["enterprise"], default: ["enterprise"] },
    ],
    blocks: [
      { type: "cohort", id: "s1", metric: "customers" },
      { type: "cohort", id: "s2", metric: "revenue", entity: "customer_id", grain: "quarter" },
    ],
  },
  pf: {
    title: "PF",
    period: P12,
    filters: [
      {
        type: "period",
        id: "range",
        options: ["last_12_months", "last_90_days"],
        default: "last_90_days",
      },
    ],
    blocks: [{ type: "cohort", id: "p1", metric: "customers" }],
  },
  nul: {
    title: "Nul",
    period: P12,
    blocks: [
      { type: "cohort", id: "pc", metric: "purchases", entity: "customer_id" },
      { type: "cohort", id: "sp", metric: "spend", entity: "customer_id" },
      { type: "cohort", id: "es", metric: "ent_customers" },
    ],
  },
  tab: {
    title: "Tab",
    period: P12,
    filters: [{ type: "segment", id: "segments", segments: ["vip"], default: ["vip"] }],
    blocks: [
      { type: "cohort", id: "t1", metric: "cust_ex" },
      { type: "cohort", id: "t2", metric: "revenue", entity: "customer_id", grain: "quarter" },
    ],
  },
  vx: {
    title: "VX",
    period: P12,
    blocks: [{ type: "cohort", id: "ve", metric: "spend_expr", entity: "customer_id" }],
  },
  hist: {
    title: "Hist",
    period: {
      asOf: "2026-11-18",
      range: { start: "2026-03-15", end: "2026-07-15" },
      compare: "none",
    },
    blocks: [
      { type: "cohort", id: "hm1", metric: "customers", grain: "month" },
      { type: "cohort", id: "hw1", metric: "customers", grain: "week" },
    ],
  },
  nomatch: {
    title: "NM",
    period: P12,
    filters: [{ type: "select", id: "region", column: "region", default: "XX" }],
    blocks: [{ type: "cohort", id: "nm", metric: "customers", grain: "week" }],
  },
};
const CONFIG = {
  ...PROJECT_DEFAULTS,
  name: "Attack",
  timezone: TZ,
  sources: {
    events: { type: "csv", path: "data/events.csv" },
    vips: { type: "csv", path: "data/vips.csv" },
    excluded: { type: "csv", path: "data/excluded.csv" },
  },
};
const ids = (k: number) =>
  Array.from({ length: 320 }, (_, i) => i)
    .filter((i) => i % k === 0)
    .map((i) => `c${i}`);
const VIPS = `${["customer_id", ...ids(3)].join("\n")}\n`;
const EXCL = `${["customer_id", ...ids(7)].join("\n")}\n`;

let oracle: Oracle;
let project: Awaited<ReturnType<typeof writeProject>>;
let csv: string;
const runs = new Map<string, Awaited<ReturnType<typeof run>>>();

function block(d: DashboardData | undefined, id: string): CohortData {
  const f = d?.blocks.find((b) => b.id === id);
  if (f?.type !== "cohort") throw new Error(`no cohort ${id}`);
  return f;
}
const _END = "TIMESTAMP '2026-11-19 00:00:00'";
const STEP: Record<string, string> = {
  day: "1 day",
  week: "7 days",
  month: "1 month",
  quarter: "3 months",
};

interface Spec {
  end?: string;
  value: string;
  unit: string;
  time: "at" | "day";
  rangeStart: string;
  cohortWhere: string;
  cellWhere: string;
}
async function expectGrid(b: CohortData, s: Spec) {
  const END = s.end ?? "TIMESTAMP '2026-11-19 00:00:00'";
  const local = s.time === "at" ? `("at" AT TIME ZONE '${TZ}')` : "CAST(day AS TIMESTAMP)";
  const bucket = `CAST(date_trunc('${s.unit}', ${local}) AS DATE)`;
  const start = `DATE '${s.rangeStart}'`;
  const snapped = `CAST(date_trunc('${s.unit}', ${start}) AS DATE)`;
  const buckets = await oracle.rows(
    "SELECT strftime(b, '%Y-%m-%d') AS b, (b + INTERVAL '" +
      STEP[s.unit] +
      "') > " +
      END +
      " AS partial FROM (SELECT CAST(generate_series AS DATE) AS b FROM generate_series(CAST(" +
      snapped +
      " AS TIMESTAMP), " +
      END +
      " - INTERVAL 1 second, INTERVAL '" +
      STEP[s.unit] +
      "')) WHERE b >= " +
      start,
  );
  const axis = buckets.map((r) => r.b as string);
  const partialAt = new Map(buckets.map((r) => [r.b as string, r.partial as boolean]));
  const cells = await oracle.rows(
    "WITH t AS (SELECT * FROM read_csv('" +
      csv +
      "')), firsts AS (SELECT customer_id AS c, min(" +
      bucket +
      ") AS cohort FROM t WHERE customer_id IS NOT NULL AND " +
      local +
      " IS NOT NULL AND " +
      s.cohortWhere +
      " GROUP BY 1) " +
      "SELECT strftime(cohort, '%Y-%m-%d') AS cohort, strftime(" +
      bucket +
      ", '%Y-%m-%d') AS b, CAST(" +
      s.value +
      " AS DOUBLE) AS v FROM t JOIN firsts ON t.customer_id = firsts.c WHERE " +
      s.cellWhere +
      " AND " +
      local +
      " >= CAST(" +
      start +
      " AS TIMESTAMP) AND " +
      local +
      " < " +
      END +
      " GROUP BY ALL",
  );
  const grid = new Map<string, number>(cells.map((r) => [`${r.cohort}|${r.b}`, r.v as number]));
  const entered = new Set(cells.map((r) => r.cohort as string));
  const names = axis.filter((b) => entered.has(b)).slice(-36);
  const errors: string[] = [];
  const near = (a: number | null | undefined, e: number | null) =>
    e === null
      ? a === null
      : a !== null && a !== undefined && Math.abs(a - e) <= 1e-9 * Math.max(1, Math.abs(e));
  if (JSON.stringify(b.cohorts.map((c) => c.start)) !== JSON.stringify(names))
    errors.push(
      `cohorts ${JSON.stringify(b.cohorts.map((c) => c.start))} vs ${JSON.stringify(names)}`,
    );
  b.cohorts.forEach((row, _i) => {
    const later = axis.slice(axis.indexOf(row.start));
    if (row.cells.length !== later.length)
      errors.push(`${row.start} cells ${row.cells.length} vs ${later.length}`);
    const first = grid.get(`${row.start}|${row.start}`) ?? 0;
    row.cells.forEach((cell, k) => {
      const v = grid.get(`${row.start}|${later[k]}`) ?? 0;
      if (!near(cell.value as number, v))
        errors.push(`${row.start}+${k} value ${cell.value} vs ${v}`);
      if (!near(cell.share as number | null, first === 0 ? null : v / first))
        errors.push(`${row.start}+${k} share ${cell.share} vs ${first === 0 ? null : v / first}`);
      if ((cell.partial !== undefined) !== (partialAt.get(later[k] as string) ?? false))
        errors.push(`${row.start}+${k} partial ${JSON.stringify(cell.partial)}`);
    });
  });
  for (let k = 0; k < Math.max(b.average.length, 1); k++) {
    const rows = b.cohorts.filter((c) => {
      const n = axis[axis.indexOf(c.start) + k];
      return n !== undefined && !partialAt.get(n);
    });
    if (rows.length === 0) {
      if (b.average[k] !== undefined) errors.push(`avg ${k} present`);
      continue;
    }
    const sum = rows.reduce(
      (t, c) => t + (grid.get(`${c.start}|${axis[axis.indexOf(c.start) + k]}`) ?? 0),
      0,
    );
    const whole = rows.reduce((t, c) => t + (grid.get(`${c.start}|${c.start}`) ?? 0), 0);
    if (!near(b.average[k]?.value as number, sum))
      errors.push(`avg ${k} value ${b.average[k]?.value} vs ${sum}`);
    if (!near(b.average[k]?.share as number | null, whole === 0 ? null : sum / whole))
      errors.push(`avg ${k} share ${b.average[k]?.share} vs ${sum / whole}`);
  }
  return errors;
}

beforeAll(async () => {
  oracle = await Oracle.open();
  project = await writeProject({
    "hatchmark.yaml": CONFIG,
    "data/events.csv": data(),
    "data/vips.csv": VIPS,
    "data/excluded.csv": EXCL,
    "segments/vip.yaml": {
      label: "VIP",
      filters: [{ column: "customer_id", op: "in_table", table: "vips", key: "customer_id" }],
    },
    "segments/enterprise.yaml": {
      label: "Enterprise",
      filters: [{ column: "plan", op: "eq", value: "Enterprise" }],
    },
    ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => [`metrics/${n}.yaml`, m])),
    ...Object.fromEntries(Object.entries(DASHBOARDS).map(([n, d]) => [`dashboards/${n}.yaml`, d])),
  });
  csv = path.join(project.root, "data/events.csv");
  for (const name of Object.keys(DASHBOARDS))
    runs.set(name, await run(project.root, project.project, name));
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

const paid = "status = 'paid'";
const sel = "region IN ('US','CA') AND plan = 'Enterprise'";
const VIPQ = "customer_id IN (SELECT customer_id FROM read_csv('" + "VIPS_PATH" + "'))";
const EXQ = "customer_id NOT IN (SELECT customer_id FROM read_csv('" + "EXCL_PATH" + "'))";
describe("cohort attacks", () => {
  it("loads cleanly", () => {
    expect(project.diagnostics).toEqual([]);
    expect(checkReferences(project.project)).toEqual([]);
  });
  const cases: [string, string, Spec][] = [
    [
      "q",
      "cq",
      {
        value: "count(DISTINCT customer_id)",
        unit: "quarter",
        time: "at",
        rangeStart: "2025-12-01",
        cohortWhere: paid,
        cellWhere: paid,
      },
    ],
    [
      "q",
      "rq",
      {
        value: "sum(amount)",
        unit: "quarter",
        time: "at",
        rangeStart: "2025-12-01",
        cohortWhere: paid,
        cellWhere: paid,
      },
    ],
    [
      "w",
      "cw",
      {
        value: "count(DISTINCT customer_id)",
        unit: "week",
        time: "at",
        rangeStart: "2026-08-21",
        cohortWhere: paid,
        cellWhere: paid,
      },
    ],
    [
      "w",
      "cm",
      {
        value: "count(DISTINCT customer_id)",
        unit: "month",
        time: "at",
        rangeStart: "2026-08-21",
        cohortWhere: paid,
        cellWhere: paid,
      },
    ],
    [
      "w",
      "ow",
      {
        value: "count(DISTINCT order_id)",
        unit: "week",
        time: "at",
        rangeStart: "2026-08-21",
        cohortWhere: "TRUE",
        cellWhere: "TRUE",
      },
    ],
    [
      "w",
      "vw",
      {
        value: "count(*)",
        unit: "month",
        time: "at",
        rangeStart: "2026-08-21",
        cohortWhere: "TRUE",
        cellWhere: "TRUE",
      },
    ],
    [
      "d",
      "dm",
      {
        value: "count(DISTINCT customer_id)",
        unit: "month",
        time: "day",
        rangeStart: "2025-12-01",
        cohortWhere: paid,
        cellWhere: paid,
      },
    ],
    [
      "d",
      "dw",
      {
        value: "count(DISTINCT customer_id)",
        unit: "week",
        time: "day",
        rangeStart: "2025-12-01",
        cohortWhere: paid,
        cellWhere: paid,
      },
    ],
    [
      "sel",
      "s1",
      {
        value: "count(DISTINCT customer_id)",
        unit: "month",
        time: "at",
        rangeStart: "2025-12-01",
        cohortWhere: `${paid} AND ${sel}`,
        cellWhere: `${paid} AND ${sel}`,
      },
    ],
    [
      "sel",
      "s2",
      {
        value: "sum(amount)",
        unit: "quarter",
        time: "at",
        rangeStart: "2025-12-01",
        cohortWhere: `${paid} AND ${sel}`,
        cellWhere: `${paid} AND ${sel}`,
      },
    ],
    [
      "nul",
      "pc",
      {
        value: "count(purchase)",
        unit: "month",
        time: "at",
        rangeStart: "2025-12-01",
        cohortWhere: "purchase IS NOT NULL",
        cellWhere: "TRUE",
      },
    ],
    [
      "nul",
      "sp",
      {
        value: "coalesce(sum(spend), 0)",
        unit: "month",
        time: "at",
        rangeStart: "2025-12-01",
        cohortWhere: "spend IS NOT NULL",
        cellWhere: "TRUE",
      },
    ],
    [
      "nul",
      "es",
      {
        value: "count(DISTINCT customer_id)",
        unit: "month",
        time: "at",
        rangeStart: "2025-12-01",
        cohortWhere: "plan = 'Enterprise'",
        cellWhere: "plan = 'Enterprise'",
      },
    ],
    [
      "tab",
      "t1",
      {
        value: "count(DISTINCT customer_id)",
        unit: "month",
        time: "at",
        rangeStart: "2025-12-01",
        cohortWhere: `${paid} AND ${VIPQ} AND ${EXQ}`,
        cellWhere: `${paid} AND ${VIPQ} AND ${EXQ}`,
      },
    ],
    [
      "tab",
      "t2",
      {
        value: "sum(amount)",
        unit: "quarter",
        time: "at",
        rangeStart: "2025-12-01",
        cohortWhere: `${paid} AND ${VIPQ}`,
        cellWhere: `${paid} AND ${VIPQ}`,
      },
    ],
    [
      "hist",
      "hm1",
      {
        end: "TIMESTAMP '2026-07-15 00:00:00'",
        value: "count(DISTINCT customer_id)",
        unit: "month",
        time: "at",
        rangeStart: "2026-03-15",
        cohortWhere: paid,
        cellWhere: paid,
      },
    ],
    [
      "hist",
      "hw1",
      {
        end: "TIMESTAMP '2026-07-15 00:00:00'",
        value: "count(DISTINCT customer_id)",
        unit: "week",
        time: "at",
        rangeStart: "2026-03-15",
        cohortWhere: paid,
        cellWhere: paid,
      },
    ],
  ];
  for (const [d, id, s] of cases) {
    it(`${d}/${id} matches the oracle`, async () => {
      const b = block(runs.get(d)?.data, id);
      const fix = (w: string) =>
        w
          .split("VIPS_PATH")
          .join(path.join(project.root, "data/vips.csv"))
          .split("EXCL_PATH")
          .join(path.join(project.root, "data/excluded.csv"));
      const errors = await expectGrid(b, {
        ...s,
        cohortWhere: fix(s.cohortWhere),
        cellWhere: fix(s.cellWhere),
      });
      expect(errors).toEqual([]);
    });
  }
  it("draws the grid over period.range, whatever the period filter's default", () => {
    const b = block(runs.get("pf")?.data, "p1");
    expect(b.window?.start).toBe("2025-12-01");
  });
  it("leaves out a cohort on a value-expression metric with one HM4023", () => {
    expect(runs.get("vx")?.diagnostics.map((d) => `${d.code}:${d.pointer}`)).toEqual([
      "HM4023:/blocks/0",
    ]);
    expect(runs.get("vx")?.data?.blocks.some((b) => b.id === "ve")).toBe(false);
  });
  it("draws no cohorts when the select filter matches no rows", () => {
    expect(runs.get("nomatch")?.diagnostics).toEqual([]);
    expect(block(runs.get("nomatch")?.data, "nm").cohorts).toEqual([]);
  });
});

describe("cohort cap at 36 and the period filter binding", () => {
  it("keeps 36 real cohorts, drops the oldest past 36 with one HM5070, and ignores a bound period", async () => {
    const days = Array.from({ length: 37 }, (_, i) =>
      new Date(Date.UTC(2026, 2, 1 + i)).toISOString().slice(0, 10),
    );
    const cohort = { type: "cohort", id: "c", metric: "active", grain: "day" };
    const dense = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Cap",
        sources: { e: { type: "csv", path: "data/e.csv" } },
      },
      "data/e.csv": ["entity,d", ...days.map((d, i) => `c${i},${d}`), ""].join("\n"),
      "metrics/active.yaml": metric({
        type: "aggregate",
        aggregate: "count_distinct",
        table: "e",
        time: "d",
        column: "entity",
      }),
      ...Object.fromEntries(
        [36, 37].map((last) => [
          `dashboards/last-${last}.yaml`,
          {
            title: "Cap",
            period: { asOf: days.at(-1), range: { last, unit: "day" }, compare: "none" },
            filters: [
              {
                id: "p",
                type: "period",
                options: [
                  { last, unit: "day" },
                  { last: 3, unit: "day" },
                ],
                default: { last, unit: "day" },
              },
            ],
            blocks: [cohort],
          },
        ]),
      ),
    });
    const { createDuckDbExecutor } = await import("../../src/node/index.js");
    const { runDashboardBindings } = await import("../../src/compiler/index.js");
    const config = dense.project.config.spec;
    if (config === undefined) throw new Error("no config");
    const ex = await createDuckDbExecutor({ root: dense.root, config, threads: 1 });
    try {
      for (const last of [36, 37]) {
        const [base, bound] = await runDashboardBindings(dense.project, `last-${last}`, ex, [
          {},
          { p: { last: 3, unit: "day" } },
        ]);
        expect(base?.data?.blocks).toEqual(bound?.data?.blocks);
        const c = base?.data?.blocks[0];
        if (c?.type !== "cohort") throw new Error(JSON.stringify(base?.diagnostics));
        expect(c.cohorts.length).toBe(36);
        expect(c.cohorts[0]?.start).toBe(days[1]);
        expect(base?.diagnostics.filter((x) => x.code === "HM5070").length).toBe(last - 36);
        expect(c.omitted ?? 0).toBe(last - 36);
      }
    } finally {
      await ex.close();
    }
  });
});

describe("cohort attacks with a source horizon before as-of", () => {
  it("cuts cells at the horizon and marks the partial period", async () => {
    const fresh = await writeProject({
      "hatchmark.yaml": {
        ...CONFIG,
        sources: {
          ...CONFIG.sources,
          events: { type: "csv", path: "data/events.csv", freshness: { through: "2026-11-10" } },
        },
      },
      "data/events.csv": data(),
      "data/vips.csv": VIPS,
      "data/excluded.csv": EXCL,
      "segments/enterprise.yaml": {
        label: "Enterprise",
        filters: [{ column: "plan", op: "eq", value: "Enterprise" }],
      },
      ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => [`metrics/${n}.yaml`, m])),
      "dashboards/h.yaml": {
        title: "H",
        period: P90,
        blocks: [
          { type: "cohort", id: "hm", metric: "customers", grain: "month" },
          { type: "cohort", id: "hw", metric: "customers", grain: "week" },
        ],
      },
    });
    const res = await run(fresh.root, fresh.project, "h");
    for (const id of ["hm", "hw"]) {
      const b = block(res.data, id);
      const oracleErrors = await expectGrid(b, {
        end: "TIMESTAMP '2026-11-11 00:00:00'",
        value: "count(DISTINCT customer_id)",
        unit: id === "hm" ? "month" : "week",
        time: "at",
        rangeStart: "2026-08-21",
        cohortWhere: paid,
        cellWhere: paid,
      });
      expect(oracleErrors).toEqual([]);
    }
  });
});
