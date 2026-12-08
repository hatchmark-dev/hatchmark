import { afterAll, beforeAll, expect, it } from "vitest";
import {
  customRangeDashboard,
  type DashboardData,
  type ExecutionContext,
  type KpiData,
  type LineData,
  planDashboard,
  pushdownSql,
  runDashboard,
  runPeriodData,
} from "../../src/compiler/index.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

let oracle: Oracle;
beforeAll(async () => {
  oracle = await Oracle.open();
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

const NOW = new Date("2025-01-01T00:00:00Z");
const BLOCKS = [
  { type: "kpi", id: "orders", metric: "orders" },
  { type: "line", id: "daily", metrics: ["orders"], grain: "day" },
];
const sum = (table: string) =>
  metric({ type: "aggregate", table, aggregate: "sum", column: "v", time: "at" });

async function open(files: Record<string, unknown>) {
  const fixture = await writeProject(files);
  const config = fixture.project.config.spec;
  if (config === undefined) throw new Error("invalid hatchmark.yaml");
  const executor = await createDuckDbExecutor({ root: fixture.root, config, threads: 1 });
  return { project: fixture.project, executor };
}

function totalQuery(project: Parameters<typeof planDashboard>[0]) {
  const plan = planDashboard(project, "d").plan;
  const query = plan?.queries.find((q) => q.dimensions.length === 0 && q.window.shift === "none");
  if (plan === undefined || query === undefined) throw new Error("no total query");
  return { plan, query };
}

const kpiOf = (data: DashboardData | undefined) =>
  (data?.blocks.find((b) => b.id === "orders") as KpiData | undefined)?.value;
const dailyOf = (data: DashboardData | undefined) =>
  data?.blocks.find((b) => b.id === "daily") as LineData | undefined;

async function customRange(
  zone: string,
  rows: [string, number][],
  range: { start: string; end: string },
) {
  const { project, executor } = await open({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Midnights",
      timezone: zone,
      sources: { orders: { type: "csv", path: "orders.csv" } },
    },
    "orders.csv": `at,v\n${rows.map(([t, v]) => `${t},${v}`).join("\n")}\n`,
    "metrics/orders.yaml": sum("orders"),
    "dashboards/d.yaml": {
      title: "D",
      period: { asOf: "latest_data", range: "all_time", compare: "none" },
      filters: [{ type: "period", id: "p", options: ["all_time"], default: "all_time" }],
      blocks: BLOCKS,
    },
  });
  try {
    const values = rows.map(([t, v]) => `(TIMESTAMPTZ '${t}', ${v})`).join(",");
    const [row] = await oracle.rows(
      `SELECT sum(v) AS v FROM (VALUES ${values}) t(ts, v)
       WHERE CAST(timezone('${zone}', ts) AS DATE) >= DATE '${range.start}'
         AND CAST(timezone('${zone}', ts) AS DATE) < DATE '${range.end}'`,
    );
    const { plan, query } = totalQuery(project);
    const pushed = pushdownSql(
      {
        name: "orders",
        relation: `(VALUES ${values}) AS orders("at", v)`,
        columns: [
          { name: "at", type: "TIMESTAMP WITH TIME ZONE" },
          { name: "v", type: "INTEGER" },
        ],
      },
      query,
      { asOf: range.end, timezone: zone, anchors: plan.anchors, bindings: { p: range } },
      {},
    );
    const base = await runDashboard(project, "d", executor, NOW);
    const periods = await runPeriodData(project, "d", executor, base.data as DashboardData, NOW);
    const custom = periods.data?.custom;
    if (custom === undefined) throw new Error("no custom range data");
    const local = await runDashboard(project, "d", executor, NOW, { p: range });
    return {
      want: Number(row?.v),
      pushed:
        "reason" in pushed
          ? pushed.reason
          : Number(Object.values((await oracle.rows(pushed.text))[0] ?? {})[0]),
      local: kpiOf(local.data),
      day: dailyOf(local.data)?.series[0]?.values.reduce<number>((s, v) => s + (v ?? 0), 0),
      cube: kpiOf(customRangeDashboard(custom, "p", range)),
    };
  } finally {
    await executor.close();
  }
}

it("pushes a custom range ending at a repeated midnight with the first midnight, as local dates do", async () => {
  const got = await customRange(
    "America/Havana",
    [
      ["2025-11-01T23:00:00Z", 1],
      ["2025-11-02T04:30:00Z", 10],
      ["2025-11-02T05:30:00Z", 100],
    ],
    { start: "2025-11-01", end: "2025-11-02" },
  );
  expect(got.want).toBe(1);
  expect(got).toEqual({ want: 1, pushed: 1, local: 1, day: 1, cube: 1 });
});

it("declines to push a custom range whose last date returns after the next one starts", async () => {
  const got = await customRange(
    "America/St_Johns",
    [
      ["2009-11-01T02:29:30Z", 1],
      ["2009-11-01T02:30:30Z", 10],
      ["2009-11-01T02:45:00Z", 100],
      ["2009-11-01T03:30:00Z", 1000],
      ["2009-11-02T08:00:00Z", 10000],
    ],
    { start: "2009-10-31", end: "2009-11-01" },
  );
  expect(got.want).toBe(101);
  expect(got).toEqual({
    want: 101,
    pushed: expect.stringMatching(/repeat after it starts/),
    local: 101,
    day: 101,
    cube: 101,
  });
});

it("leaves a day with no observed instant empty when a source ends at a skipped midnight's first instant", async () => {
  const zone = "America/Santiago";
  const { project, executor } = await open({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Midnights",
      timezone: zone,
      sources: {
        slow: { type: "csv", path: "slow.csv" },
        fast: { type: "csv", path: "fast.csv" },
      },
    },
    "slow.csv": "at,v\n2024-09-07T23:00:00Z,7\n2024-09-08T03:59:59.999999Z,9\n",
    "fast.csv": "at,v\n2024-09-07T23:00:00Z,3\n2024-09-08T06:00:00Z,5\n",
    "metrics/slow.yaml": sum("slow"),
    "metrics/fast.yaml": sum("fast"),
    "dashboards/d.yaml": {
      title: "D",
      period: { asOf: "latest_data", range: "all_time", compare: "none" },
      blocks: [
        { type: "kpi", id: "slow", metric: "slow" },
        { type: "line", id: "daily", metrics: ["slow", "fast"], grain: "day" },
      ],
    },
  });
  try {
    const [times] = await oracle.rows(
      `SELECT strftime(timezone('${zone}', TIMESTAMPTZ '2024-09-08 04:00:00+00'), '%Y-%m-%d %H:%M') AS first,
        strftime(timezone('${zone}', TIMESTAMPTZ '2024-09-08 03:59:59.999999+00'), '%Y-%m-%d') AS before`,
    );
    expect(times).toEqual({ first: "2024-09-08 01:00", before: "2024-09-07" });
    const { data } = await runDashboard(project, "d", executor, NOW);
    const slow = dailyOf(data)?.series.find((s) => s.metric === "slow");
    expect(slow?.values).toEqual([16, null]);
    expect(slow?.partial).toBeUndefined();
  } finally {
    await executor.close();
  }
});

it("reads a DATE column under an instant cutoff by each date's first instant, in DuckDB and pushed SQL", async () => {
  const zone = "America/Havana";
  const { project, executor } = await open({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Midnights",
      timezone: zone,
      sources: { orders: { type: "csv", path: "orders.csv", freshness: { column: "seen" } } },
    },
    "orders.csv":
      "at,v,seen\n2024-11-02,7,2024-11-02T12:00:00Z\n2024-11-03,9,2024-11-03T04:30:00Z\n",
    "metrics/orders.yaml": sum("orders"),
    "dashboards/d.yaml": {
      title: "D",
      period: { asOf: "2024-11-03", range: "all_time", compare: "none" },
      blocks: BLOCKS,
    },
  });
  try {
    const result = await runDashboard(project, "d", executor, NOW);
    const { plan, query } = totalQuery(project);
    const relation = "(VALUES (DATE '2024-11-02', 7), (DATE '2024-11-03', 9))";
    const context: ExecutionContext = {
      asOf: "2024-11-03",
      timezone: zone,
      anchors: plan.anchors,
      bindings: {},
      asOfInstant: "2024-11-04T05:00:00.000000Z",
      pageThrough: "2024-11-03T04:30:00.000001Z",
      horizons: result.data?.horizons ?? [],
    };
    const pushed = pushdownSql(
      {
        name: "orders",
        relation: `${relation} AS orders("at", v)`,
        columns: [
          { name: "at", type: "DATE" },
          { name: "v", type: "INTEGER" },
        ],
      },
      query,
      context,
      {},
    );
    if ("reason" in pushed) throw new Error(pushed.reason);
    const [row] = await oracle.rows(pushed.text);
    const [oracleRow] = await oracle.rows(
      `SELECT sum(v) AS v FROM ${relation} t(d, v)
       WHERE d <= CAST(timezone('${zone}', TIMESTAMPTZ '2024-11-03 04:30:00+00') AS DATE)`,
    );
    const want = Number(oracleRow?.v);
    expect(want).toBe(16);
    expect([
      kpiOf(result.data),
      dailyOf(result.data)?.series[0]?.values.at(-1),
      Number(Object.values(row ?? {})[0]),
    ]).toEqual([want, 9, want]);
  } finally {
    await executor.close();
  }
});

async function stJohns(csv: string, freshness?: Record<string, unknown>) {
  return open({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Midnights",
      timezone: "America/St_Johns",
      sources: { orders: { type: "csv", path: "orders.csv", ...(freshness ? { freshness } : {}) } },
    },
    "orders.csv": csv,
    "metrics/orders.yaml": sum("orders"),
    "dashboards/d.yaml": {
      title: "D",
      period: { asOf: "2009-11-02", range: "all_time", compare: "none" },
      blocks: BLOCKS,
    },
  });
}

it("declines to push day buckets across a date whose local times return after the next one starts", async () => {
  const zone = "America/St_Johns";
  const rows: [string, number][] = [
    ["2009-11-01T02:29:30Z", 1],
    ["2009-11-01T02:30:30Z", 10],
    ["2009-11-01T02:45:00Z", 100],
    ["2009-11-01T03:30:00Z", 1000],
  ];
  const values = rows.map(([t, v]) => `(TIMESTAMPTZ '${t}', ${v})`).join(",");
  const { project, executor } = await stJohns(
    `at,v\n${rows.map(([t, v]) => `${t},${v}`).join("\n")}\n`,
  );
  try {
    const want = (
      await oracle.rows(
        `SELECT CAST(timezone('${zone}', ts) AS DATE) AS d, sum(v) AS v
         FROM (VALUES ${values}) t(ts, v) GROUP BY d ORDER BY d`,
      )
    ).map((r) => Number(r.v));
    expect(want).toEqual([101, 1010]);
    const { data } = await runDashboard(project, "d", executor, NOW);
    expect(dailyOf(data)?.series[0]?.values).toEqual(want);
    const plan = planDashboard(project, "d").plan;
    const query = plan?.queries.find((q) => q.dimensions.some((d) => d.kind === "time"));
    if (plan === undefined || query === undefined) throw new Error("no day query");
    const pushed = pushdownSql(
      {
        name: "orders",
        relation: `(VALUES ${values}) AS orders("at", v)`,
        columns: [
          { name: "at", type: "TIMESTAMP WITH TIME ZONE" },
          { name: "v", type: "INTEGER" },
        ],
      },
      query,
      { asOf: "2009-11-02", timezone: zone, anchors: plan.anchors, bindings: {} },
      { at: { first: "2009-11-01T02:29:30Z", last: "2009-11-01T03:30:00Z" } },
    );
    expect("reason" in pushed ? pushed.reason : pushed.text).toMatch(/repeat after it starts/);
  } finally {
    await executor.close();
  }
});

it("keeps a DATE row whose date started before an instant cutoff where the clock has gone back past it", async () => {
  const zone = "America/St_Johns";
  const { project, executor } = await stJohns(
    "at,v,seen\n2009-10-31,7,2009-11-01T02:28:00Z\n2009-11-01,9,2009-11-01T02:45:00Z\n",
    { column: "seen" },
  );
  try {
    const [labels] = await oracle.rows(
      `SELECT strftime(timezone('${zone}', TIMESTAMPTZ '2009-11-01 02:30:00+00'), '%Y-%m-%d') AS starts,
              strftime(timezone('${zone}', TIMESTAMPTZ '2009-11-01 02:45:00+00'), '%Y-%m-%d') AS back`,
    );
    expect(labels).toEqual({ starts: "2009-11-01", back: "2009-10-31" });
    const [expected] = await oracle.rows(
      `WITH starts AS (
         SELECT CAST(timezone('${zone}', ts) AS DATE) AS d, min(ts) AS first
         FROM generate_series(TIMESTAMPTZ '2009-10-31 00:00:00+00', TIMESTAMPTZ '2009-11-01 04:00:00+00', INTERVAL '1 minute') t(ts)
         GROUP BY d)
       SELECT sum(v) AS v FROM starts
       JOIN (VALUES (DATE '2009-10-31', 7), (DATE '2009-11-01', 9)) s(d, v) USING (d)
       WHERE first < TIMESTAMPTZ '2009-11-01 02:45:00.000001+00'`,
    );
    expect(Number(expected?.v)).toBe(16);
    const { data } = await runDashboard(project, "d", executor, NOW);
    expect(kpiOf(data)).toBe(16);
  } finally {
    await executor.close();
  }
});

const ROLLED: [string, number][] = [
  ["2009-11-01T02:29:30Z", 1],
  ["2009-11-01T02:30:30Z", 10],
  ["2009-11-01T02:45:00Z", 100],
];
const rolledCsv = `at,v\n${ROLLED.map(([t, v]) => `${t},${v}`).join("\n")}\n`;
const rolledValues = ROLLED.map(([t, v]) => `(TIMESTAMPTZ '${t}', ${v})`).join(",");
const rolledDays = async () =>
  (
    await oracle.rows(
      `SELECT strftime(timezone('America/St_Johns', ts), '%Y-%m-%d') AS d, sum(v) AS v
       FROM (VALUES ${rolledValues}) t(ts, v) GROUP BY d ORDER BY d`,
    )
  ).map((r) => ({ d: r.d as string, v: Number(r.v) }));
const chartOf = (data: DashboardData | undefined) => {
  const line = dailyOf(data);
  const buckets = line?.axis.kind === "time" ? line.axis.buckets : [];
  return buckets.map((d, i) => ({ d, v: line?.series[0]?.values[i] }));
};

it("declines to push day buckets whose last extent date hides a date that returns", async () => {
  const { project, executor } = await stJohns(rolledCsv, { through: "2009-11-01" });
  try {
    const want = await rolledDays();
    expect(want).toEqual([
      { d: "2009-10-31", v: 101 },
      { d: "2009-11-01", v: 10 },
    ]);
    const { data } = await runDashboard(project, "d", executor, NOW);
    expect(chartOf(data)).toEqual(want);
    const plan = planDashboard(project, "d").plan;
    const query = plan?.queries.find((q) => q.dimensions.some((d) => d.kind === "time"));
    if (plan === undefined || query === undefined) throw new Error("no day query");
    const pushed = pushdownSql(
      {
        name: "orders",
        relation: `(VALUES ${rolledValues}) AS orders("at", v)`,
        columns: [
          { name: "at", type: "TIMESTAMP WITH TIME ZONE" },
          { name: "v", type: "INTEGER" },
        ],
      },
      query,
      { asOf: "2009-11-02", timezone: "America/St_Johns", anchors: plan.anchors, bindings: {} },
      { at: { first: "2009-11-01T02:29:30Z", last: "2009-11-01T02:45:00Z" } },
    );
    expect("reason" in pushed ? pushed.reason : pushed.text).toMatch(/repeat after it starts/);
  } finally {
    await executor.close();
  }
});

it("charts a date begun before a horizon that has rolled back into the date before", async () => {
  const { project, executor } = await stJohns(rolledCsv);
  try {
    const { data } = await runDashboard(project, "d", executor, NOW);
    expect(data?.horizons).toEqual([
      { source: "orders", column: "at", through: "2009-11-01T02:45:00.000001Z" },
    ]);
    expect(kpiOf(data)).toBe(111);
    expect(chartOf(data)).toEqual(await rolledDays());
  } finally {
    await executor.close();
  }
});

it("takes the latest date begun before a rolled-back horizon as the as-of date", async () => {
  const fixture = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Midnights",
      timezone: "America/St_Johns",
      sources: { orders: { type: "csv", path: "orders.csv" } },
    },
    "orders.csv": rolledCsv,
    "metrics/orders.yaml": sum("orders"),
    "dashboards/d.yaml": {
      title: "D",
      period: { asOf: "latest_data", range: { to_date: "day" }, compare: "none" },
      blocks: BLOCKS,
    },
  });
  const config = fixture.project.config.spec;
  if (config === undefined) throw new Error("invalid hatchmark.yaml");
  const executor = await createDuckDbExecutor({ root: fixture.root, config, threads: 1 });
  try {
    const { data } = await runDashboard(fixture.project, "d", executor, NOW);
    const [row] = await oracle.rows(
      `SELECT sum(v) AS v FROM (VALUES ${rolledValues}) t(ts, v)
       WHERE CAST(timezone('America/St_Johns', ts) AS DATE) = DATE '2009-11-01'`,
    );
    expect(data?.asOf).toBe("2009-11-01");
    expect(kpiOf(data)).toBe(Number(row?.v));
  } finally {
    await executor.close();
  }
});

it.each([
  ["2011-12-30T09:59:59.999999Z", "2011-12-29T20:00:00Z", 11],
  ["2011-12-29", "2011-12-28", 10],
] as const)(
  "takes the last date before a skipped date as the as-of date (newest value %s)",
  async (latest, first, amount) => {
    const zone = "Pacific/Apia";
    const fixture = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Midnights",
        timezone: zone,
        sources: { orders: { type: "csv", path: "orders.csv" } },
      },
      "orders.csv": `at,v\n${first},1\n${latest},10\n`,
      "metrics/orders.yaml": sum("orders"),
      "dashboards/d.yaml": {
        title: "D",
        period: { asOf: "latest_data", range: { to_date: "day" }, compare: "none" },
        blocks: BLOCKS,
      },
    });
    const [dates] = await oracle.rows(
      `SELECT strftime(timezone('${zone}', TIMESTAMPTZ '2011-12-30 09:59:59.999999+00'), '%Y-%m-%d') AS last,
              strftime(timezone('${zone}', TIMESTAMPTZ '2011-12-30 10:00:00+00'), '%Y-%m-%d') AS next`,
    );
    expect(dates).toEqual({ last: "2011-12-29", next: "2011-12-31" });
    const { data } = await run(fixture.root, fixture.project, "d");
    expect({
      asOf: data?.asOf,
      kpi: kpiOf(data),
      chart: chartOf(data),
      horizon: data?.horizons[0]?.through,
    }).toEqual({
      asOf: "2011-12-29",
      kpi: amount,
      chart: [{ d: "2011-12-29", v: amount }],
      horizon: "2011-12-30T10:00:00.000000Z",
    });
  },
);

it("keeps a measured horizon at a date's first instant exact, in the window and its comparison", async () => {
  const zone = "America/St_Johns";
  const rows: [string, number][] = [
    ["2009-11-01T02:29:30Z", 1],
    ["2009-11-01T02:30:30Z", 10],
    ["2009-11-01T02:45:00Z", 100],
    ["2009-11-01T03:29:59.999999Z", 1000],
  ];
  const fixture = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Midnights",
      timezone: zone,
      sources: { orders: { type: "csv", path: "orders.csv", freshness: { lag: { hours: 1 } } } },
    },
    "orders.csv": `at,v\n${rows.map(([t, v]) => `${t},${v}`).join("\n")}\n`,
    "metrics/orders.yaml": sum("orders"),
    "dashboards/d.yaml": {
      title: "D",
      period: {
        asOf: "2009-11-01",
        range: { last: 7, unit: "day" },
        compare: { shift: { unit: "day", by: 1 } },
      },
      blocks: [{ type: "kpi", id: "orders", metric: "orders" }],
    },
  });
  const values = rows.map(([t, v]) => `(TIMESTAMPTZ '${t}', ${v})`).join(",");
  const within = async (from: string) => {
    const [row] = await oracle.rows(
      `WITH t(ts, v) AS (VALUES ${values}),
       h AS (SELECT max(ts) + INTERVAL '1 microsecond' - INTERVAL '1 hour' AS through FROM t)
       SELECT coalesce(sum(v), 0) AS v FROM t, h
       WHERE CAST(timezone('${zone}', ts) AS DATE) >= DATE '${from}' AND ts < h.through`,
    );
    return Number(row?.v);
  };
  const { data } = await run(fixture.root, fixture.project, "d");
  expect(data?.horizons[0]?.through).toBe("2009-11-01T02:30:00.000000Z");
  const kpi = data?.blocks.find((b) => b.id === "orders") as KpiData | undefined;
  expect([kpi?.value, kpi?.previousValue]).toEqual([
    await within("2009-10-26"),
    await within("2009-10-27"),
  ]);
  expect([kpi?.value, kpi?.previousValue]).toEqual([1, 1]);
});

it("compares a DATE source and a timestamp source by local date when picking the as-of date", async () => {
  const zone = "America/St_Johns";
  const rows = [
    ["2009-11-01T02:29:30Z", 1],
    ["2009-11-01T02:30:30Z", 10],
    ["2009-11-01T02:45:00Z", 100],
  ];
  const { root, project } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Mixed cutoffs",
      timezone: zone,
      sources: {
        events: { type: "csv", path: "events.csv" },
        daily: { type: "csv", path: "daily.csv" },
      },
    },
    "events.csv": `at,v\n${rows.map(([t, v]) => `${t},${v}`).join("\n")}\n`,
    "daily.csv": "at,v\n2009-10-29,3\n2009-10-31,7\n",
    ...Object.fromEntries(
      ["events", "daily"].map((table) => [
        `metrics/${table}.yaml`,
        metric({ type: "aggregate", table, aggregate: "sum", column: "v", time: "at" }),
      ]),
    ),
    ...Object.fromEntries(
      [
        ["d", { to_date: "day" }, "latest_data"],
        ["a", "all_time", "latest_data"],
        ["c", { to_date: "day" }, "latest_common_data"],
      ].map(([name, range, asOf]) => [
        `dashboards/${name}.yaml`,
        {
          title: "D",
          period: { asOf, range, compare: "none" },
          blocks: [
            { type: "kpi", id: "events", metric: "events" },
            { type: "kpi", id: "daily", metric: "daily" },
            { type: "line", id: "chart", metrics: ["events"], grain: "day" },
          ],
        },
      ]),
    ),
  });
  const options = { threads: 1, now: new Date("2025-01-01T00:00:00Z") };
  const values = rows.map(([t, v]) => `(TIMESTAMPTZ '${t}', ${v})`).join(",");
  const [expected] = await oracle.rows(
    `WITH t(ts,v) AS (VALUES ${values}), seen AS (
       SELECT CAST(timezone('${zone}', ts) AS DATE) AS d, v FROM t
     )
     SELECT strftime(max(d), '%Y-%m-%d') AS day, sum(v) AS full,
            sum(v) FILTER (WHERE d = (SELECT max(d) FROM seen)) AS focused,
            strftime(max(d) FILTER (WHERE d < DATE '2009-11-01'), '%Y-%m-%d') AS common_day,
            sum(v) FILTER (WHERE d = DATE '2009-10-31') AS common_total
     FROM seen`,
  );
  const got = async (name: string) => {
    const { data } = await run(root, project, name, options);
    return { asOf: data?.asOf, value: (data?.blocks[0] as KpiData | undefined)?.value };
  };
  expect({ d: await got("d"), a: await got("a"), c: await got("c") }).toEqual({
    d: { asOf: expected?.day, value: Number(expected?.focused) },
    a: { asOf: expected?.day, value: Number(expected?.full) },
    c: { asOf: expected?.common_day, value: Number(expected?.common_total) },
  });
});
