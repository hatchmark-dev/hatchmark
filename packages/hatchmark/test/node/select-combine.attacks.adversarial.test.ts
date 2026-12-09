import { readFile } from "node:fs/promises";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, expect, it, vi } from "vitest";
import {
  combinedState,
  type DashboardData,
  type KpiData,
  type SegmentData,
  stateKey,
} from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 120_000 });
afterAll(removeProjects);

const MULTI = { type: "select", id: "category", column: "category", multiple: true };
const TOTAL = { type: "kpi", id: "total", metric: "total" };
const FIXED = { asOf: "2026-06-30", range: "all_time", compare: "none" };
const SUM = { type: "aggregate", table: "events", time: "t", aggregate: "sum", column: "amount" };
const csv = (rows: string[]) => `t,category,amount\n${rows.join("\n")}\n`;
const periodFilter = (range: unknown, options: unknown[] = [range]) => ({
  type: "period",
  id: "period",
  options,
  default: range,
});
const dashboard = (filters: unknown[], blocks: unknown[] = [TOTAL], period: unknown = FIXED) => ({
  title: "D",
  period,
  filters,
  blocks,
});

async function build(options: {
  files: Record<string, string>;
  dashboards: Record<string, unknown>;
  metrics?: Record<string, Record<string, unknown>>;
  sources?: Record<string, unknown>;
  timezone?: string;
  before?: (root: string) => Promise<void>;
}) {
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "combine",
      timezone: options.timezone ?? "UTC",
      sources: options.sources ?? { events: { type: "csv", path: "events.csv" } },
    },
    ...options.files,
    ...Object.fromEntries(
      Object.entries(options.metrics ?? { total: SUM }).map(([k, v]) => [
        `metrics/${k}.yaml`,
        metric(v),
      ]),
    ),
    ...Object.fromEntries(
      Object.entries(options.dashboards).map(([k, v]) => [`dashboards/${k}.yaml`, v]),
    ),
  });
  await options.before?.(root);
  const result = await buildProject(root);
  expect(result.code, JSON.stringify(result.report)).toBe(0);
  return async (name: string): Promise<SegmentData> => {
    const html = await readFile(`${root}/dist/${name}/index.html`, "utf8");
    const json = html.match(
      /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s,
    );
    return readSegments(JSON.parse(json?.[1] ?? "{}"));
  };
}

function combined(data: SegmentData, keys: string[]): DashboardData {
  const values = (data.selects?.[0]?.options ?? []).filter((o) => keys.includes(o.key));
  const state = data.combine
    ? combinedState(
        data.combine,
        stateKey([[]], ""),
        { category: keys },
        { category: values.map((o) => o.value) },
      )
    : undefined;
  if (state === undefined) throw new Error("no combined state");
  return state.data;
}

const kpi = (data: DashboardData | undefined, id = "total") =>
  (data?.blocks.find((b) => b.id === id) as KpiData | undefined)?.value;

async function sql(query: string): Promise<unknown> {
  const oracle = await Oracle.open();
  try {
    return (await oracle.rows(query))[0]?.total;
  } finally {
    oracle.close();
  }
}

it("keeps a value distinct from All when other rows have no value", async () => {
  const state = await build({
    files: { "events.csv": csv(["2026-06-01,A,10", "2026-06-02,,20"]) },
    dashboards: { d: dashboard([MULTI]), single: dashboard([{ ...MULTI, multiple: false }]) },
  });
  const data = await state("d");
  const single = await state("single");
  expect(kpi(single.states[stateKey([["A"]], "")]?.data)).toBe(10);
  expect(single.selects?.[0]?.blanks).toBeUndefined();
  expect(data.selects?.[0]?.blanks).toBe(true);
  expect(kpi(data.states[stateKey([["A"]], "")]?.data)).toBe(10);
  expect(kpi(data.states[stateKey([[]], "")]?.data)).toBe(30);
});

it("adds up every value apart from All, leaving out rows with no value", async () => {
  const state = await build({
    files: { "events.csv": csv(["2026-06-01,A,10", "2026-06-02,B,20", "2026-06-03,,40"]) },
    dashboards: { d: dashboard([MULTI]) },
  });
  const data = await state("d");
  expect(kpi(combined(data, ["A", "B"]))).toBe(30);
  expect(kpi(data.states[stateKey([[]], "")]?.data)).toBe(70);
});

it("keeps a default set of several values exact, as built", async () => {
  const state = await build({
    files: { "events.csv": csv(["2026-06-01,A,10", "2026-06-02,B,20", "2026-06-03,C,40"]) },
    dashboards: { d: dashboard([{ ...MULTI, default: ["A", "B"] }]) },
    metrics: { total: { ...SUM, aggregate: "count_distinct" } },
  });
  const data = await state("d");
  expect(kpi(data.states[stateKey([["A", "B"]], "")]?.data)).toBe(2);
  expect(kpi(combined(data, ["A", "C"]))).toBe(2);
  expect(kpi(data.states[stateKey([["A"]], "")]?.data)).toBe(1);
});

it("keeps every set exact where the select reaches a query with no time column", async () => {
  const state = await build({
    files: { "events.csv": csv(["2026-06-01,A,10", "2026-06-02,B,20", "2026-06-03,C,40"]) },
    dashboards: { d: dashboard([MULTI]) },
    metrics: {
      total: { type: "aggregate", table: "events", aggregate: "count_distinct", column: "amount" },
    },
  });
  const data = await state("d");
  expect(data.combine).toBeUndefined();
  expect(Object.keys(data.states)).toHaveLength(7);
  expect(kpi(data.states[stateKey([["A", "B"]], "")]?.data)).toBe(2);
  expect(kpi(data.states[stateKey([[]], "")]?.data)).toBe(3);
});

it("makes every value All when no row lacks a value", async () => {
  const state = await build({
    files: { "events.csv": csv(["2026-06-01,A,10", "2026-06-02,B,20"]) },
    dashboards: { d: dashboard([{ ...MULTI, default: ["A", "B"] }]) },
  });
  const data = await state("d");
  expect(data.selects?.[0]?.blanks).toBeUndefined();
  expect(Object.keys(data.states).sort()).toEqual(
    [stateKey([[]], ""), stateKey([["A"]], ""), stateKey([["B"]], "")].sort(),
  );
  const all = data.states[stateKey([[]], "")]?.data;
  expect(kpi(all)).toBe(30);
  expect(all?.selectFilters?.[0]?.selected).toEqual([]);
});

it("keeps the exact partial preset of a source the select does not reach", async () => {
  const events = csv([
    "2026-06-01T05:00:00Z,A,10",
    "2026-06-01T06:00:00Z,B,20",
    "2026-06-02T12:00:00Z,C,40",
  ]);
  const other =
    "t,amount\n2026-05-01T12:00:00Z,1\n2026-05-02T08:00:00Z,10\n2026-05-02T20:00:00Z,100\n2026-06-01T12:00:00Z,1\n2026-06-02T12:00:00Z,10\n";
  const range = "month_to_date";
  const state = await build({
    files: { "events.csv": events, "other.csv": other },
    sources: {
      events: { type: "csv", path: "events.csv" },
      other: { type: "csv", path: "other.csv" },
    },
    metrics: { total: SUM, unrelated: { ...SUM, table: "other" } },
    dashboards: {
      d: dashboard(
        [periodFilter(range), MULTI],
        [TOTAL, { ...TOTAL, id: "unrelated", metric: "unrelated" }],
        { asOf: "latest_data", range, compare: "previous_period" },
      ),
    },
  });
  const data = await state("d");
  const previous = (d: DashboardData | undefined) =>
    (d?.blocks.find((b) => b.id === "unrelated") as KpiData | undefined)?.previousValue;
  const want = await sql(
    "SELECT sum(amount) AS total FROM (VALUES (TIMESTAMPTZ '2026-05-01 12:00:00+00',1),(TIMESTAMPTZ '2026-05-02 08:00:00+00',10),(TIMESTAMPTZ '2026-05-02 20:00:00+00',100)) d(t,amount) WHERE t < TIMESTAMPTZ '2026-05-02 12:00:00.000001+00'",
  );
  expect(previous(data.states[stateKey([[]], "")]?.data)).toBe(want);
  expect(previous(combined(data, ["A", "B"]))).toBe(want);
});

it("keeps rows of an empty-text option in a set", async () => {
  const state = await build({
    files: {},
    sources: { events: { type: "parquet", path: "events.parquet" } },
    dashboards: { d: dashboard([{ ...MULTI, default: [""] }]) },
    before: async (root) => {
      const oracle = await Oracle.open();
      try {
        await oracle.run(
          `COPY (SELECT * FROM (VALUES (DATE '2026-06-01','A',10),(DATE '2026-06-02','B',20),(DATE '2026-06-03','',40),(DATE '2026-06-04','C',80)) d(t,category,amount)) TO '${root}/events.parquet' (FORMAT PARQUET)`,
        );
      } finally {
        oracle.close();
      }
    },
  });
  const data = await state("d");
  expect(kpi(data.states[stateKey([[""]], "")]?.data)).toBe(40);
  expect(kpi(combined(data, ["", "A"]))).toBe(
    await sql(
      "SELECT sum(amount) AS total FROM (VALUES ('A',10),('B',20),('',40),('C',80)) d(category,amount) WHERE category IN ('','A')",
    ),
  );
});

it("leaves the first hour of a repeated midnight out of a preset that ends on that day", async () => {
  const range = { start: "2025-11-01", end: "2025-11-02" };
  const state = await build({
    timezone: "America/Havana",
    files: {
      "events.csv": csv([
        "2025-11-01T23:00:00Z,A,10",
        "2025-11-02T04:30:00Z,B,20",
        "2025-11-02T05:30:00Z,B,40",
        "2025-11-03T12:00:00Z,C,80",
      ]),
    },
    dashboards: {
      d: dashboard([periodFilter(range, [range, "all_time"]), MULTI], [TOTAL], {
        asOf: "2025-11-05",
        range,
        compare: "none",
      }),
    },
  });
  const data = await state("d");
  const want = await sql(
    "SELECT sum(amount) AS total FROM (VALUES (TIMESTAMPTZ '2025-11-01 23:00:00+00','A',10),(TIMESTAMPTZ '2025-11-02 04:30:00+00','B',20),(TIMESTAMPTZ '2025-11-02 05:30:00+00','B',40)) d(t,category,amount) WHERE category IN ('A','B') AND CAST(timezone('America/Havana', t) AS DATE) < DATE '2025-11-02'",
  );
  expect(kpi(data.states[stateKey([[]], "")]?.data)).toBe(want);
  expect(kpi(combined(data, ["A", "B"]))).toBe(want);
});

it("builds every set when the select reads numbers in one source and text in another", async () => {
  const numeric =
    "(VALUES (DATE '2026-06-01',1,10),(DATE '2026-06-02',2,20),(DATE '2026-06-03',3,40)) d(t,category,amount)";
  const text =
    "(VALUES (DATE '2026-06-01','01',60),(DATE '2026-06-02','02',80),(DATE '2026-06-03','03',100)) d(t,category,amount)";
  const state = await build({
    files: {},
    sources: {
      events: { type: "parquet", path: "events.parquet" },
      labels: { type: "parquet", path: "labels.parquet" },
    },
    metrics: { total: SUM, other: { ...SUM, table: "labels" } },
    dashboards: { d: dashboard([MULTI], [TOTAL, { ...TOTAL, id: "other", metric: "other" }]) },
    before: async (root) => {
      const oracle = await Oracle.open();
      try {
        await oracle.run(
          `COPY (SELECT * FROM ${numeric}) TO '${root}/events.parquet' (FORMAT PARQUET)`,
        );
        await oracle.run(
          `COPY (SELECT * FROM ${text}) TO '${root}/labels.parquet' (FORMAT PARQUET)`,
        );
      } finally {
        oracle.close();
      }
    },
  });
  const data = await state("d");
  expect(data.combine).toBeUndefined();
  const set = data.states[stateKey([["01", "02"]], "")]?.data;
  expect(kpi(set)).toBe(
    await sql(`SELECT sum(amount) AS total FROM ${numeric} WHERE category IN ('01','02')`),
  );
  expect(kpi(set, "other")).toBe(
    await sql(`SELECT sum(amount) AS total FROM ${text} WHERE category IN ('01','02')`),
  );
});
