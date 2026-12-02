import { mkdir } from "node:fs/promises";
import path from "node:path";
import { renderChartSvg } from "@hatchmark/render/page.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DashboardData, WaterfallData } from "../../src/compiler/index.js";
import { runPeriodData } from "../../src/compiler/period-build.js";
import { customRangeDashboard } from "../../src/compiler/period-data.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { checkReferences, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const NY = "America/New_York";
const REGIONS = ["West", "East", "Central"];
const KINDS = ["new", "expansion", "contraction", "churn", "reactivation"] as const;

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function day(start: string, offset: number): string {
  const t = new Date(`${start}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + offset);
  return t.toISOString().slice(0, 10);
}

function saas(): { changes: string; snapshots: string } {
  const rand = random(2026);
  const arr = new Map<string, { value: number; region: string }>();
  const changes = ["changed_at,customer_id,kind,amount,region"];
  const snapshots = ["snapshot_date,customer_id,arr,region"];
  let next = 0;
  for (let d = 0; d < 365; d++) {
    const date = day("2025-07-01", d);
    const at = `${date}T15:00:00Z`;
    const change = (id: string, kind: string, amount: number) => {
      const entry = arr.get(id);
      if (entry === undefined) return;
      entry.value += amount;
      changes.push(`${at},${id},${kind},${amount},${entry.region}`);
    };
    if (rand() < 0.6) {
      const id = `c${next++}`;
      arr.set(id, { value: 0, region: REGIONS[Math.floor(rand() * 3)] as string });
      change(id, "new", 1000 * (1 + Math.floor(rand() * 20)));
    }
    for (const [id, entry] of arr) {
      const roll = rand();
      if (entry.value > 0 && roll < 0.004) change(id, "expansion", Math.round(entry.value * 0.25));
      else if (entry.value > 1000 && roll < 0.007) change(id, "contraction", -500);
      else if (entry.value > 0 && roll < 0.009) change(id, "churn", -entry.value);
      else if (entry.value === 0 && roll < 0.01) change(id, "reactivation", 3000);
    }
    for (const [id, entry] of arr) {
      if (entry.value > 0) snapshots.push(`${date},${id},${entry.value},${entry.region}`);
    }
  }
  return { changes: `${changes.join("\n")}\n`, snapshots: `${snapshots.join("\n")}\n` };
}

const usd = { type: "currency", currency: "USD" };
const step = (label: string, kind: string) =>
  metric(
    {
      label,
      type: "aggregate",
      table: "changes",
      time: "changed_at",
      aggregate: "sum",
      column: "amount",
      filters: [{ column: "kind", op: "eq", value: kind }],
    },
    usd,
  );
const ARR = metric(
  {
    label: "ARR",
    type: "aggregate",
    table: "snapshots",
    time: "snapshot_date",
    aggregate: "sum",
    column: "arr",
    over_time: "last",
  },
  usd,
);
const METRICS = {
  arr: ARR,
  arr_copy: ARR,
  new_arr: step("New ARR", "new"),
  expansion_arr: step("Expansion ARR", "expansion"),
  contraction_arr: step("Contraction ARR", "contraction"),
  churned_arr: metric(
    {
      label: "Churned ARR",
      type: "sql",
      table: "changes",
      time: "changed_at",
      sql: "sum(amount)",
      additive: true,
      filters: [{ column: "kind", op: "eq", value: "churn" }],
    },
    usd,
  ),
  reactivated_arr: step("Reactivated ARR", "reactivation"),
  avg_arr: metric(
    {
      label: "Average ARR",
      type: "aggregate",
      table: "snapshots",
      time: "snapshot_date",
      aggregate: "avg",
      column: "arr",
      over_time: "last",
    },
    usd,
  ),
  first_arr: metric(
    {
      label: "Opening ARR",
      type: "aggregate",
      table: "snapshots",
      time: "snapshot_date",
      aggregate: "sum",
      column: "arr",
      over_time: "first",
    },
    usd,
  ),
  mean_arr: metric(
    {
      label: "Mean ARR",
      type: "aggregate",
      table: "snapshots",
      time: "snapshot_date",
      aggregate: "sum",
      column: "arr",
      over_time: "avg",
    },
    usd,
  ),
  first_arr_k: metric(
    {
      label: "Opening ARR in thousands",
      type: "formula",
      expr: "first_arr / 1000",
    },
    usd,
  ),
  edge_balance: metric({
    label: "Balance",
    type: "aggregate",
    table: "edge",
    time: "day",
    aggregate: "sum",
    column: "balance",
    over_time: "last",
  }),
  ...Object.fromEntries(
    ["gain", "loss", "decimal_a", "decimal_b", "decimal_c"].map((column) => [
      column,
      metric({
        label: column,
        type: "aggregate",
        table: "edge",
        time: "day",
        aggregate: "sum",
        column,
      }),
    ]),
  ),
  customers: metric({
    label: "Customers",
    type: "aggregate",
    table: "changes",
    time: "changed_at",
    aggregate: "count_distinct",
    column: "customer_id",
  }),
  changes: metric({
    label: "Changes",
    type: "aggregate",
    table: "changes",
    time: "changed_at",
    aggregate: "count",
  }),
};

const STEPS = ["new_arr", "expansion_arr", "contraction_arr", "churned_arr", "reactivated_arr"];
const bridge = (range: unknown) => ({
  title: "ARR bridge",
  period: { asOf: "2026-06-30", range, compare: "none" },
  blocks: [{ type: "waterfall", id: "bridge", metric: "arr", steps: STEPS }],
});
const DASHBOARDS = {
  last_month: bridge({ last_complete: "month" }),
  mtd: bridge("month_to_date"),
  ytd: bridge("year_to_date"),
  rolling: bridge("last_90_days"),
  dates: bridge({ start: "2025-11-15", end: "2026-02-10" }),
  late: bridge({ start: "2025-06-01", end: "2025-09-01" }),
  first_day: bridge({ start: "2025-07-01", end: "2025-08-01" }),
  before: bridge({ start: "2025-05-01", end: "2025-06-01" }),
  all: bridge("all_time"),
  missing: {
    ...bridge({ last_complete: "quarter" }),
    blocks: [{ type: "waterfall", id: "bridge", metric: "arr", steps: STEPS.slice(0, 4) }],
  },
  picker: {
    ...bridge({ last_complete: "quarter" }),
    filters: [
      {
        type: "period",
        id: "period",
        options: [{ last_complete: "quarter" }, "month_to_date", "all_time"],
        default: { last_complete: "quarter" },
      },
    ],
  },
  regions: {
    ...bridge({ last_complete: "quarter" }),
    filters: [{ type: "select", id: "region", column: "region", default: "West" }],
  },
  wrong: {
    title: "Wrong",
    period: { asOf: "2026-06-30", range: "year_to_date", compare: "none" },
    blocks: [
      { type: "waterfall", id: "flow", metric: "new_arr", steps: ["expansion_arr"] },
      { type: "waterfall", id: "average", metric: "avg_arr", steps: ["new_arr"] },
      { type: "waterfall", id: "point_step", metric: "arr", steps: ["new_arr", "arr_copy"] },
      { type: "waterfall", id: "distinct", metric: "arr", steps: ["new_arr", "customers"] },
      { type: "waterfall", id: "units", metric: "arr", steps: ["new_arr", "changes"] },
      { type: "waterfall", id: "first", metric: "first_arr", steps: ["new_arr"] },
      { type: "waterfall", id: "mean", metric: "mean_arr", steps: ["new_arr"] },
      { type: "waterfall", id: "formula", metric: "first_arr_k", steps: ["new_arr"] },
    ],
  },
  gap: {
    title: "Cancelling flows",
    period: {
      asOf: "2026-06-30",
      range: { start: "2026-06-01", end: "2026-06-04" },
      compare: "none",
    },
    blocks: [{ type: "waterfall", id: "bridge", metric: "edge_balance", steps: ["gain", "loss"] }],
  },
  roundoff: {
    title: "Decimal noise",
    period: {
      asOf: "2026-06-30",
      range: { start: "2026-06-02", end: "2026-06-04" },
      compare: "none",
    },
    blocks: [
      {
        type: "waterfall",
        id: "bridge",
        metric: "edge_balance",
        steps: ["decimal_a", "decimal_b", "decimal_c"],
      },
    ],
  },
};

const EDGE = [
  "day,balance,gain,loss,decimal_a,decimal_b,decimal_c",
  "2026-05-31,100,0,0,0,0,0",
  "2026-06-01,101,1000000000000,-1000000000000,0,0,0",
  "2026-06-02,101,0,0,0.1,0.2,-0.3",
  "2026-06-03,101,0,0,0,0,0",
  "2026-06-04,101,0,0,0,0,0",
];

const CONFIG = {
  ...PROJECT_DEFAULTS,
  name: "SaaS",
  timezone: NY,
  sources: {
    changes: { type: "csv", path: "data/changes.csv" },
    snapshots: { type: "csv", path: "data/snapshots.csv" },
    edge: { type: "csv", path: "data/edge.csv" },
  },
};

let oracle: Oracle;
let project: Awaited<ReturnType<typeof writeProject>>;
let changesCsv: string;
let snapshotsCsv: string;

function block(data: DashboardData | undefined): WaterfallData {
  const found = data?.blocks.find((b) => b.id === "bridge");
  if (found === undefined) throw new Error("no bridge block");
  return found as WaterfallData;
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

async function arrIn(from: string, to: string, where = "TRUE"): Promise<number | null> {
  const [row] = await oracle.rows(
    `SELECT CAST(sum(arr) AS DOUBLE) AS v FROM read_csv('${snapshotsCsv}')
     WHERE ${where} AND snapshot_date = (SELECT max(snapshot_date) FROM read_csv('${snapshotsCsv}')
       WHERE snapshot_date >= DATE '${from}' AND snapshot_date < DATE '${to}')`,
  );
  return (row?.v as number | null) ?? null;
}

async function changesIn(from: string, to: string, where = "TRUE"): Promise<Map<string, number>> {
  const rows = await oracle.rows(
    `SELECT kind, CAST(sum(amount) AS DOUBLE) AS v FROM read_csv('${changesCsv}')
     WHERE ${where} AND CAST(changed_at AT TIME ZONE '${NY}' AS DATE) >= DATE '${from}'
       AND CAST(changed_at AT TIME ZONE '${NY}' AS DATE) < DATE '${to}'
     GROUP BY kind`,
  );
  return new Map(rows.map((r) => [r.kind as string, r.v as number]));
}

const THROUGH = "2026-06-30T11:00:00.000001";
const QUARTER = { start: "2026-04-01", end: "2026-07-01", endAt: THROUGH };

function days(from: string, to: string): number {
  return Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
}

async function expectBridge(
  name: keyof typeof DASHBOARDS,
  window: { start: string; end: string; endAt?: string },
  written: number,
): Promise<WaterfallData> {
  const out = await run(project.root, project.project, name);
  const b = block(out.data);
  expect(b.window).toEqual(window);
  close(b.opening, await arrIn(day(window.start, -written), window.start));
  close(b.closing, await arrIn(window.start, window.end));
  const kinds = await changesIn(window.start, window.end);
  b.steps.forEach((s, i) => {
    close(s.value, kinds.get(KINDS[i] as string) ?? 0);
  });
  expect(b.unexplained).toBeUndefined();
  expect(out.diagnostics.filter((d) => d.code === "HM4092")).toEqual([]);
  return b;
}

beforeAll(async () => {
  oracle = await Oracle.open();
  const data = saas();
  project = await writeProject({
    "hatchmark.yaml": CONFIG,
    "data/changes.csv": data.changes,
    "data/snapshots.csv": data.snapshots,
    "data/edge.csv": `${EDGE.join("\n")}\n`,
    ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => [`metrics/${n}.yaml`, m])),
    ...Object.fromEntries(Object.entries(DASHBOARDS).map(([n, d]) => [`dashboards/${n}.yaml`, d])),
  });
  changesCsv = path.join(project.root, "data/changes.csv");
  snapshotsCsv = path.join(project.root, "data/snapshots.csv");
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

describe("waterfall blocks against a SQL oracle", () => {
  it("checks the metric, the steps and their units (HM4090, HM4091)", () => {
    expect(project.diagnostics).toEqual([]);
    const found = checkReferences(project.project).filter((d) => d.file?.startsWith("dashboards/"));
    expect(found.map((d) => [d.code, d.file, d.pointer])).toEqual([
      ["HM4090", "dashboards/wrong.yaml", "/blocks/0/metric"],
      ["HM4090", "dashboards/wrong.yaml", "/blocks/1/metric"],
      ["HM4090", "dashboards/wrong.yaml", "/blocks/2/steps/1"],
      ["HM4090", "dashboards/wrong.yaml", "/blocks/3/steps/1"],
      ["HM4091", "dashboards/wrong.yaml", "/blocks/3/steps"],
      ["HM4091", "dashboards/wrong.yaml", "/blocks/4/steps"],
      ["HM4090", "dashboards/wrong.yaml", "/blocks/5/metric"],
      ["HM4090", "dashboards/wrong.yaml", "/blocks/6/metric"],
      ["HM4090", "dashboards/wrong.yaml", "/blocks/7/metric"],
    ]);
  });

  it.each([
    [
      "an exact gap under cancelling steps",
      "100",
      "101",
      "1000000000000000",
      "0",
      "-1000000000000000",
      1,
    ],
    ["a gap far below one unit at zero", "0", "0.0000000005", "0", "0", "0", 5e-10],
    [
      "no gap under signed decimal cancellation",
      "100",
      "100.1",
      "1000000000000000",
      "0.1",
      "-1000000000000000",
      0,
    ],
  ])("reads DECIMAL sources exactly: %s", async (_, start, end, gain, fraction, loss, expected) => {
    const dec = (v: string) => `CAST('${v}' AS DECIMAL(31,12))`;
    const fixture = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Exact",
        timezone: "UTC",
        sources: { exact: { type: "parquet", path: "data/exact.parquet" } },
      },
      ...Object.fromEntries(
        ["balance", "gain", "fraction", "loss"].map((column) => [
          `metrics/${column}.yaml`,
          metric({
            label: column,
            type: "aggregate",
            table: "exact",
            time: "day",
            aggregate: "sum",
            column,
            ...(column === "balance" ? { over_time: "last" } : {}),
          }),
        ]),
      ),
      "dashboards/d.yaml": {
        title: "Exact",
        period: {
          asOf: "2026-06-30",
          range: { start: "2026-06-01", end: "2026-06-04" },
          compare: "none",
        },
        blocks: [
          {
            type: "waterfall",
            id: "bridge",
            metric: "balance",
            steps: ["gain", "fraction", "loss"],
          },
        ],
      },
    });
    await mkdir(path.join(fixture.root, "data"), { recursive: true });
    await oracle.run(
      `COPY (SELECT * FROM (VALUES
        (DATE '2026-05-31', ${dec(start)}, ${dec("0")}, ${dec("0")}, ${dec("0")}),
        (DATE '2026-06-01', ${dec(end)}, ${dec(gain)}, ${dec(fraction)}, ${dec(loss)}),
        (DATE '2026-06-03', ${dec(end)}, ${dec("0")}, ${dec("0")}, ${dec("0")})
      ) AS t(day, balance, gain, fraction, loss)) TO '${path.join(fixture.root, "data", "exact.parquet")}' (FORMAT parquet)`,
    );
    const out = await run(fixture.root, fixture.project, "d", { threads: 1 });
    const b = block(out.data);
    expect([b.opening, ...b.steps.map((s) => s.value), b.closing]).toEqual(
      [start, gain, fraction, loss, end].map(Number),
    );
    expect([b.unexplained, out.diagnostics.some((d) => d.code === "HM4092")]).toEqual(
      expected === 0 ? [undefined, false] : [expected, true],
    );
  });

  it.each(["spread over days", "packed into two days"])(
    "keeps integer sums exact when a custom range re-adds them from day cubes, %s",
    async (layout) => {
      const range = { start: "2026-06-02", end: "2026-06-23" };
      const date = (i: number) => `2026-06-${String(1 + i).padStart(2, "0")}`;
      const big = 1_000_000_000_000_000;
      const moves =
        layout === "spread over days"
          ? Array.from({ length: 21 }, (_, k) => [1 + k, k < 10 ? big : k === 10 ? 1 : -big])
          : [
              ...Array.from({ length: 10 }, () => [5, big]),
              [5, 1],
              ...Array.from({ length: 10 }, () => [6, -big]),
            ];
      const rows = [
        ...Array.from({ length: 24 }, (_, i) => `${date(i)},100,0`),
        ...moves.map(([i, v]) => `${date(i as number)},0,${v}`),
      ];
      const fixture = await writeProject({
        "hatchmark.yaml": {
          ...PROJECT_DEFAULTS,
          name: "Day cubes",
          timezone: "UTC",
          sources: { edge: { type: "csv", path: "data/edge.csv" } },
        },
        "data/edge.csv": `${["day,balance,moved", ...rows].join("\n")}\n`,
        "metrics/balance.yaml": metric({
          label: "Balance",
          type: "aggregate",
          table: "edge",
          time: "day",
          aggregate: "sum",
          column: "balance",
          over_time: "last",
        }),
        "metrics/moved.yaml": metric({
          label: "Moved",
          type: "aggregate",
          table: "edge",
          time: "day",
          aggregate: "sum",
          column: "moved",
        }),
        "dashboards/d.yaml": {
          title: "Day cubes",
          period: { asOf: "2026-06-30", range, compare: "none" },
          blocks: [{ type: "waterfall", id: "bridge", metric: "balance", steps: ["moved"] }],
          filters: [
            { type: "period", id: "period", default: range, options: [range, "month_to_date"] },
          ],
        },
      });
      const bars = (data: DashboardData | undefined) => {
        const b = block(data);
        return [b.opening, b.steps[0]?.value, b.closing, b.unexplained];
      };
      const base = await run(fixture.root, fixture.project, "d", { threads: 1 });
      expect(bars(base.data)).toEqual([100, 1, 100, -1]);
      const config = fixture.project.config.spec;
      if (config === undefined || base.data === undefined) throw new Error("no build");
      const executor = await createDuckDbExecutor({ root: fixture.root, config, threads: 1 });
      try {
        const { data } = await runPeriodData(fixture.project, "d", executor, base.data);
        const custom = JSON.parse(JSON.stringify(data?.custom));
        expect(bars(customRangeDashboard(custom, "period", range))).toEqual([100, 1, 100, -1]);
      } finally {
        await executor.close();
      }
    },
  );

  it("keeps an exact gap when much larger steps cancel, and ignores decimal noise", async () => {
    const gap = await run(project.root, project.project, "gap");
    expect([block(gap.data).opening, block(gap.data).closing, block(gap.data).unexplained]).toEqual(
      [100, 101, 1],
    );
    expect(gap.diagnostics.some((d) => d.code === "HM4092")).toBe(true);
    const noise = await run(project.root, project.project, "roundoff");
    expect(block(noise.data).unexplained).toBeUndefined();
    expect(noise.diagnostics.some((d) => d.code === "HM4092")).toBe(false);
  });

  it("bridges the last month the horizon completes from the snapshot before it", async () => {
    const b = await expectBridge(
      "last_month",
      { start: "2026-06-01", end: "2026-07-01", endAt: THROUGH },
      30,
    );
    expect(b.steps.map((s) => s.metric)).toEqual(STEPS);
    expect(b.opening).not.toBe(b.closing);
  });

  it("opens a to-date range where its month starts, not at the previous period's elapsed end", async () => {
    await expectBridge("mtd", { start: "2026-06-01", end: "2026-07-01", endAt: THROUGH }, 30);
  });

  it("bridges year to date, a rolling range and a range of dates", async () => {
    await expectBridge("ytd", { start: "2026-01-01", end: "2026-07-01", endAt: THROUGH }, 181);
    await expectBridge("rolling", { start: "2026-04-02", end: "2026-07-01", endAt: THROUGH }, 90);
    await expectBridge(
      "dates",
      { start: "2025-11-15", end: "2026-02-10" },
      days("2025-11-15", "2026-02-10"),
    );
  });

  it("opens at the first day with data when the period starts before the data", async () => {
    for (const name of ["late", "first_day"] as const) {
      const out = await run(project.root, project.project, name);
      const b = block(out.data);
      const end = name === "late" ? "2025-09-01" : "2025-08-01";
      expect(b.window).toEqual({ start: "2025-07-02", end });
      close(b.opening, await arrIn("2025-07-01", "2025-07-02"));
      close(b.closing, await arrIn("2025-07-01", end));
      const kinds = await changesIn("2025-07-02", end);
      b.steps.forEach((s, i) => {
        close(s.value, kinds.get(KINDS[i] as string) ?? 0);
      });
      expect(b.unexplained, name).toBeUndefined();
      expect(out.diagnostics.filter((d) => d.code === "HM4092")).toEqual([]);
    }
  });

  it("still has no bars for a period that ends before the data starts", async () => {
    const b = block((await run(project.root, project.project, "before")).data);
    expect([b.opening, b.closing]).toEqual([null, null]);
  });

  it("opens a custom range that starts with the data at its first day", async () => {
    const preset = (await run(project.root, project.project, "picker")).data;
    const config = project.project.config.spec;
    if (preset === undefined || config === undefined) throw new Error("no data");
    const executor = await createDuckDbExecutor({ root: project.root, config });
    let custom: DashboardData;
    try {
      const periods = (await runPeriodData(project.project, "picker", executor, preset)).data;
      if (periods?.custom === undefined) throw new Error("no custom range data");
      custom = customRangeDashboard(periods.custom, periods.filter, {
        start: "2025-07-01",
        end: "2025-08-10",
      });
    } finally {
      await executor.close();
    }
    const b = block(custom);
    expect(b.window).toEqual({ start: "2025-07-02", end: "2025-08-10" });
    close(b.opening, await arrIn("2025-07-01", "2025-07-02"));
    close(b.closing, await arrIn("2025-07-01", "2025-08-10"));
    const kinds = await changesIn("2025-07-02", "2025-08-10");
    b.steps.forEach((s, i) => {
      close(s.value, kinds.get(KINDS[i] as string) ?? 0);
    });
    expect(b.unexplained).toBeUndefined();
  });

  it("starts all time at zero, before the first change", async () => {
    const out = await run(project.root, project.project, "all");
    const b = block(out.data);
    expect(b.opening).toBe(0);
    close(b.closing, await arrIn("2025-07-01", "2026-07-01"));
    const kinds = await changesIn("2025-07-01", "2026-07-01");
    b.steps.forEach((s, i) => {
      close(s.value, kinds.get(KINDS[i] as string) ?? 0);
    });
    expect(b.unexplained).toBeUndefined();
  });

  it("draws what the steps miss as unexplained and warns (HM4092)", async () => {
    const out = await run(project.root, project.project, "missing");
    const b = block(out.data);
    expect(b.window).toEqual(QUARTER);
    const kinds = await changesIn(QUARTER.start, QUARTER.end);
    expect(kinds.get("reactivation")).toBeGreaterThan(0);
    close(b.unexplained, kinds.get("reactivation"));
    const warning = out.diagnostics.find((d) => d.code === "HM4092");
    expect(warning?.pointer).toBe("/blocks/0/steps");
    const usd = String.raw`\u2212?\$[\d,]+(?:\.\d+)?`;
    expect(warning?.message).toMatch(
      new RegExp(
        `"arr" moves by ${usd} from the start of the period to its end, but its steps add up to ${usd}; the chart draws the other ${usd} as "Unexplained"$`,
      ),
    );
  });

  it("draws an unexplained rest of any size at least 2 px thick, in columns and in rows", async () => {
    const out = await run(project.root, project.project, "missing");
    const b = block(out.data);
    const level = b.steps.reduce((sum, s) => sum + (s.value ?? 0), b.opening ?? 0);
    const tiny = { ...b, unexplained: 0.01, closing: level + 0.01 };
    const data = out.data as DashboardData;
    for (const [width, size] of [
      [900, "height"],
      [300, "width"],
    ] as const) {
      const svg = renderChartSvg(tiny, data, { width });
      const bars = [...svg.matchAll(/<rect x="[^"]*" y="[^"]*" width="([^"]*)" height="([^"]*)"/g)];
      const at = bars.length - 2;
      const drawn = Number(bars[at]?.[size === "height" ? 2 : 1]);
      expect(bars.length, `${width}px`).toBe(b.steps.length + 3);
      expect(drawn, `${width}px`).toBe(2);
    }
  });

  it("recomputes every bar for a custom range of the period filter", async () => {
    const preset = (await run(project.root, project.project, "picker")).data;
    const config = project.project.config.spec;
    if (preset === undefined || config === undefined) throw new Error("no data");
    expect(block(preset).window).toEqual(QUARTER);
    const executor = await createDuckDbExecutor({ root: project.root, config });
    let custom: DashboardData;
    try {
      const periods = (await runPeriodData(project.project, "picker", executor, preset)).data;
      if (periods?.custom === undefined) throw new Error("no custom range data");
      custom = customRangeDashboard(periods.custom, periods.filter, {
        start: "2026-02-01",
        end: "2026-03-15",
      });
    } finally {
      await executor.close();
    }
    const b = block(custom);
    close(b.opening, await arrIn(day("2026-02-01", -42), "2026-02-01"));
    close(b.closing, await arrIn("2026-02-01", "2026-03-15"));
    const kinds = await changesIn("2026-02-01", "2026-03-15");
    b.steps.forEach((s, i) => {
      close(s.value, kinds.get(KINDS[i] as string) ?? 0);
    });
    expect(b.unexplained).toBeUndefined();
  });

  it("recomputes every bar under a select filter", async () => {
    const out = await run(project.root, project.project, "regions");
    const b = block(out.data);
    const where = "region = 'West'";
    expect(b.window).toEqual(QUARTER);
    close(b.opening, await arrIn(day(QUARTER.start, -91), QUARTER.start, where));
    close(b.closing, await arrIn(QUARTER.start, QUARTER.end, where));
    const kinds = await changesIn(QUARTER.start, QUARTER.end, where);
    b.steps.forEach((s, i) => {
      close(s.value, kinds.get(KINDS[i] as string) ?? 0);
    });
    expect(b.unexplained).toBeUndefined();
    expect(b.opening).not.toBe(
      block((await run(project.root, project.project, "missing")).data).opening,
    );
  });
});
