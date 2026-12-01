import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DashboardData, FunnelData } from "../../src/compiler/index.js";
import { runPeriodData } from "../../src/compiler/period-build.js";
import { customRangeDashboard } from "../../src/compiler/period-data.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { checkReferences, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const NY = "America/New_York";
const CHANNELS = ["Paid search", "Organic search", "Email", "Social"];
const EVENTS = ["session", "view", "cart", "checkout", "order"] as const;
const KEEP = [0.54, 0.24, 0.41, 0.56];

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function events(): string {
  const rand = random(359);
  const lines = ["event_at,session_id,user_id,event,channel,revenue"];
  let session = 0;
  for (let d = 0; d < 181; d++) {
    const start = new Date(Date.UTC(2026, 0, 1 + d));
    const sessions = 20 + Math.floor(rand() * 30);
    for (let s = 0; s < sessions; s++) {
      const id = `s${session++}`;
      const user = `u${Math.floor(rand() * 400)}`;
      const channel = CHANNELS[Math.floor(rand() * (d < 150 ? 3 : 4))] as string;
      const at = new Date(start.getTime() + Math.floor(rand() * 86_400_000)).toISOString();
      for (let e = 0; e < EVENTS.length; e++) {
        if (e > 0 && rand() > (KEEP[e - 1] as number)) break;
        const revenue = EVENTS[e] === "order" ? (20 + Math.floor(rand() * 200)).toFixed(2) : "0";
        lines.push(`${at},${id},${user},${EVENTS[e]},${channel},${revenue}`);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

const event = (label: string, name: string, aggregate = "count", column?: string) =>
  metric({
    label,
    type: "aggregate",
    table: "events",
    time: "event_at",
    aggregate,
    ...(column === undefined ? {} : { column }),
    filters: [{ column: "event", op: "eq", value: name }],
  });

const METRICS = {
  sessions: event("Sessions", "session"),
  product_viewers: event("Product viewers", "view"),
  carts: event("Carts", "cart"),
  checkouts: event("Checkouts", "checkout"),
  orders: event("Orders", "order"),
  users: event("Users", "session", "count_distinct", "user_id"),
  buyers: event("Buyers", "order", "count_distinct", "user_id"),
  late_orders: metric({
    label: "Orders",
    type: "aggregate",
    table: "late",
    time: "event_at",
    aggregate: "count",
    filters: [{ column: "event", op: "eq", value: "order" }],
  }),
  revenue: metric(
    {
      label: "Revenue",
      type: "aggregate",
      table: "events",
      time: "event_at",
      aggregate: "sum",
      column: "revenue",
    },
    { type: "currency", currency: "USD" },
  ),
  avg_revenue: metric({
    label: "Average order",
    type: "aggregate",
    table: "events",
    time: "event_at",
    aggregate: "avg",
    column: "revenue",
  }),
  conversion: metric(
    { label: "Conversion", type: "ratio", numerator: "orders", denominator: "sessions" },
    { type: "percent" },
  ),
  snapshot_avg: metric({
    label: "Daily sessions",
    type: "aggregate",
    table: "events",
    time: "event_at",
    aggregate: "count",
    over_time: "avg",
    filters: [{ column: "event", op: "eq", value: "session" }],
  }),
  sql_avg: metric({
    label: "SQL average",
    type: "sql",
    table: "events",
    time: "event_at",
    sql: "avg(revenue)",
    additive: false,
  }),
  sql_distinct: metric({
    label: "SQL buyers",
    type: "sql",
    table: "events",
    time: "event_at",
    sql: "count(DISTINCT user_id) FILTER (WHERE event = 'order')",
    additive: false,
  }),
  double_sessions: metric({ label: "Double sessions", type: "formula", expr: "sessions * 2" }),
  all_sessions: metric({
    label: "All sessions",
    type: "aggregate",
    table: "events",
    aggregate: "count",
    filters: [{ column: "event", op: "eq", value: "session" }],
  }),
  share_sql: metric(
    {
      label: "Share",
      type: "sql",
      table: "events",
      time: "event_at",
      sql: "avg(case when event = 'order' then 1 else 0 end)",
      additive: false,
    },
    { type: "percent" },
  ),
};

const STEPS = ["sessions", "product_viewers", "carts", "checkouts", "orders"];
const funnel = (range: unknown, steps = STEPS) => ({
  title: "Checkout",
  period: { asOf: "2026-06-30", range, compare: "none" },
  blocks: [{ type: "funnel", id: "funnel", steps }],
});
const DASHBOARDS = {
  may: funnel({ last_complete: "month" }),
  rolling: funnel("last_90_days"),
  dates: funnel({ start: "2026-02-03", end: "2026-03-17" }),
  all: funnel("all_time"),
  distinct: funnel({ last_complete: "quarter" }, ["users", "buyers"]),
  late: funnel("month_to_date", ["sessions", "product_viewers", "late_orders"]),
  empty: funnel({ start: "2025-03-01", end: "2025-04-01" }),
  social: {
    ...funnel({ start: "2026-01-01", end: "2026-05-01" }),
    filters: [{ type: "select", id: "channel", column: "channel", default: "Social" }],
  },
  email: {
    ...funnel({ last_complete: "quarter" }),
    filters: [{ type: "select", id: "channel", column: "channel", default: "Email" }],
  },
  picker: {
    ...funnel({ last_complete: "quarter" }),
    filters: [
      {
        type: "period",
        id: "period",
        options: [{ last_complete: "quarter" }, "month_to_date", "all_time"],
        default: { last_complete: "quarter" },
      },
    ],
  },
  wrong: {
    title: "Wrong",
    period: { asOf: "2026-06-30", range: "year_to_date", compare: "none" },
    blocks: [
      { type: "funnel", id: "average", steps: ["sessions", "avg_revenue"] },
      { type: "funnel", id: "ratio", steps: ["sessions", "conversion"] },
      { type: "funnel", id: "percent", steps: ["sessions", "share_sql"] },
      { type: "funnel", id: "units", steps: ["sessions", "orders", "revenue"] },
      { type: "funnel", id: "snapshot", steps: ["sessions", "snapshot_avg"] },
      { type: "funnel", id: "sql_avg", steps: ["sessions", "sql_avg"] },
      { type: "funnel", id: "formula", steps: ["sessions", "double_sessions"] },
      { type: "funnel", id: "undated", steps: ["sessions", "all_sessions"] },
      { type: "funnel", id: "sql_distinct", steps: ["users", "sql_distinct"] },
    ],
  },
};

let oracle: Oracle;
let project: Awaited<ReturnType<typeof writeProject>>;
let csv: string;

function block(data: DashboardData | undefined): FunnelData {
  const found = data?.blocks.find((b) => b.id === "funnel");
  if (found === undefined) throw new Error("no funnel block");
  return found as FunnelData;
}

async function oracleFunnel(
  from: string | undefined,
  to: string | undefined,
  steps: string[],
  where = "TRUE",
  through = "TRUE",
): Promise<{ values: (number | null)[]; shares: (number | null)[]; overall: number | null }> {
  const local = `CAST(event_at AT TIME ZONE '${NY}' AS DATE)`;
  const window = [
    from === undefined ? "TRUE" : `${local} >= DATE '${from}'`,
    to === undefined ? "TRUE" : `${local} < DATE '${to}'`,
    through,
  ].join(" AND ");
  const sql: Record<string, string> = {
    sessions: "count(*) FILTER (WHERE event = 'session')",
    product_viewers: "count(*) FILTER (WHERE event = 'view')",
    carts: "count(*) FILTER (WHERE event = 'cart')",
    checkouts: "count(*) FILTER (WHERE event = 'checkout')",
    orders: "count(*) FILTER (WHERE event = 'order')",
    users: "count(DISTINCT user_id) FILTER (WHERE event = 'session')",
    buyers: "count(DISTINCT user_id) FILTER (WHERE event = 'order')",
  };
  const columns = steps.map((s, i) => `CAST(${sql[s]} AS DOUBLE) AS v${i}`);
  const shares = steps
    .slice(1)
    .map(
      (s, i) => `CAST(${sql[s]} AS DOUBLE) / NULLIF(${sql[steps[i] as string]}, 0) AS r${i + 1}`,
    );
  const overall = `CAST(${sql[steps.at(-1) as string]} AS DOUBLE) / NULLIF(${sql[steps[0] as string]}, 0) AS overall`;
  const [row] = await oracle.rows(
    `SELECT ${[...columns, ...shares, overall].join(", ")} FROM read_csv('${csv}') WHERE ${where} AND ${window}`,
  );
  if (row === undefined) throw new Error("no oracle row");
  return {
    values: steps.map((_, i) => (row[`v${i}`] as number | null) ?? null),
    shares: steps.slice(1).map((_, i) => (row[`r${i + 1}`] as number | null) ?? null),
    overall: (row.overall as number | null) ?? null,
  };
}

function close(actual: number | null | undefined, expected: number | null | undefined): void {
  if (expected === null || expected === undefined) {
    expect(actual ?? null).toBe(null);
    return;
  }
  expect(Math.abs((actual ?? Number.NaN) - expected)).toBeLessThanOrEqual(
    1e-12 * Math.max(1, Math.abs(expected)),
  );
}

function expectMatches(b: FunnelData, expected: Awaited<ReturnType<typeof oracleFunnel>>): void {
  b.steps.forEach((s, i) => {
    close(s.value, expected.values[i] === 0 && s.value === null ? null : expected.values[i]);
    if (i === 0) expect(s.fromPrevious).toBeUndefined();
    else close(s.fromPrevious, expected.shares[i - 1]);
  });
  close(b.overall, expected.overall);
}

beforeAll(async () => {
  oracle = await Oracle.open();
  project = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Store",
      timezone: NY,
      sources: {
        events: { type: "csv", path: "data/events.csv" },
        late: { type: "csv", path: "data/late.csv" },
      },
    },
    "data/events.csv": events(),
    "data/late.csv": events()
      .split("\n")
      .filter((line) => line === "" || line.startsWith("event_at") || line < "2026-06-20")
      .join("\n"),
    ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => [`metrics/${n}.yaml`, m])),
    ...Object.fromEntries(Object.entries(DASHBOARDS).map(([n, d]) => [`dashboards/${n}.yaml`, d])),
  });
  csv = path.join(project.root, "data/events.csv");
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

describe("funnel blocks against a SQL oracle", () => {
  it("checks that every step is a count in one unit (HM4093, HM4094)", () => {
    expect(project.diagnostics).toEqual([]);
    const found = checkReferences(project.project).filter((d) => d.file?.startsWith("dashboards/"));
    expect(found.map((d) => [d.code, d.file, d.pointer])).toEqual([
      ["HM4093", "dashboards/wrong.yaml", "/blocks/0/steps/1"],
      ["HM4093", "dashboards/wrong.yaml", "/blocks/1/steps/1"],
      ["HM4093", "dashboards/wrong.yaml", "/blocks/2/steps/1"],
      ["HM4094", "dashboards/wrong.yaml", "/blocks/3/steps"],
      ["HM4093", "dashboards/wrong.yaml", "/blocks/4/steps/1"],
      ["HM4093", "dashboards/wrong.yaml", "/blocks/5/steps/1"],
      ["HM4093", "dashboards/wrong.yaml", "/blocks/6/steps/1"],
      ["HM4095", "dashboards/wrong.yaml", "/blocks/7/steps/1"],
    ]);
  });

  it.each([
    ["the last complete month", "may", "2026-05-01", "2026-06-01", "2026-06-01"],
    ["a range of dates", "dates", "2026-02-03", "2026-03-17", "2026-03-17"],
    ["a rolling range", "rolling", "2026-04-02", undefined, "2026-07-01"],
  ] as const)("reads every step and share over %s", async (_, name, from, to, end) => {
    const out = await run(project.root, project.project, name);
    const b = block(out.data);
    expect(b.window).toMatchObject({ start: from, end });
    expectMatches(b, await oracleFunnel(from, to, STEPS));
    expect(b.steps[1]?.fromPrevious).toBeLessThan(1);
  });

  it("reads all time over every row", async () => {
    const all = block((await run(project.root, project.project, "all")).data);
    expectMatches(all, await oracleFunnel(undefined, undefined, STEPS));
  });

  it("reads every step through the horizon of the step whose source ends first", async () => {
    const b = block((await run(project.root, project.project, "late")).data);
    expect(b.window).toMatchObject({ start: "2026-06-01", end: "2026-06-20" });
    const late = path.join(project.root, "data/late.csv");
    expectMatches(
      b,
      await oracleFunnel(
        "2026-06-01",
        undefined,
        ["sessions", "product_viewers", "orders"],
        "TRUE",
        `event_at <= (SELECT max(event_at) FROM read_csv('${late}'))`,
      ),
    );
  });

  it("reads distinct counts per step, never added up", async () => {
    const b = block((await run(project.root, project.project, "distinct")).data);
    expect(b.window).toEqual({ start: "2026-01-01", end: "2026-04-01" });
    expectMatches(b, await oracleFunnel("2026-01-01", "2026-04-01", ["users", "buyers"]));
  });

  it("recomputes every step under a select filter, including a channel with no rows", async () => {
    const email = block((await run(project.root, project.project, "email")).data);
    expectMatches(
      email,
      await oracleFunnel("2026-01-01", "2026-04-01", STEPS, "channel = 'Email'"),
    );
    const social = block((await run(project.root, project.project, "social")).data);
    expect(social.window).toEqual({ start: "2026-01-01", end: "2026-05-01" });
    expectMatches(
      social,
      await oracleFunnel("2026-01-01", "2026-05-01", STEPS, "channel = 'Social'"),
    );
    expect(social.steps.map((s) => s.value)).toEqual([0, 0, 0, 0, 0]);
    expect(social.steps.map((s) => s.fromPrevious)).toEqual([undefined, null, null, null, null]);
    expect(social.overall).toBe(null);
  });

  it("counts zero with no shares in a window before the first row", async () => {
    const b = block((await run(project.root, project.project, "empty")).data);
    expectMatches(b, await oracleFunnel("2025-03-01", "2025-04-01", STEPS));
    expect(b.overall).toBe(null);
  });

  it("recomputes every step for a custom range of the period filter", async () => {
    const preset = (await run(project.root, project.project, "picker")).data;
    const config = project.project.config.spec;
    if (preset === undefined || config === undefined) throw new Error("no data");
    const executor = await createDuckDbExecutor({ root: project.root, config });
    let custom: DashboardData;
    try {
      const periods = (await runPeriodData(project.project, "picker", executor, preset)).data;
      if (periods?.custom === undefined) throw new Error("no custom range data");
      custom = customRangeDashboard(periods.custom, periods.filter, {
        start: "2026-02-10",
        end: "2026-04-20",
      });
    } finally {
      await executor.close();
    }
    expectMatches(block(custom), await oracleFunnel("2026-02-10", "2026-04-20", STEPS));
  });
});

it("names the lagging step when steps use different time columns of one table", async () => {
  const common = { type: "aggregate", table: "events", aggregate: "count" };
  const period = {
    asOf: "2026-06-30",
    range: { start: "2026-06-10", end: "2026-06-29" },
    compare: "none",
  };
  const setup = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Funnel",
      timezone: "UTC",
      sources: { events: { type: "csv", path: "data/events.csv" } },
    },
    "data/events.csv":
      "session_day,order_day\n2026-06-10,2026-06-01\n2026-06-15,2026-06-02\n2026-06-25,2026-06-03\n",
    "metrics/sessions.yaml": metric({ ...common, label: "Sessions", time: "session_day" }),
    "metrics/orders.yaml": metric({ ...common, label: "Orders", time: "order_day" }),
    "dashboards/funnel.yaml": {
      title: "Funnel",
      period,
      blocks: [{ type: "funnel", steps: ["sessions", "orders"] }],
    },
  });
  expect(checkReferences(setup.project)).toEqual([]);
  const result = await run(setup.root, setup.project, "funnel", { threads: 1 });
  expect(result.data?.blocks[0]).toMatchObject({
    type: "funnel",
    empty: "no_data",
    lagging: "orders",
  });
});
