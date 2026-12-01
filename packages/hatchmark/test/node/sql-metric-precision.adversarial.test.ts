import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const csv = (rows: string[]) => ["ordered_at,channel,amount,cents", ...rows].join("\n") + "\n";
const SOURCES: Record<string, string[]> = {
  big: [
    "2026-06-02T10:00:00Z,Wholesale,6000000000000.37,600000000000037",
    "2026-06-03T10:00:00Z,Online,6000000000000.37,600000000000037",
    "2026-06-04T10:00:00Z,Retail,12.10,1210",
  ],
  huge: [
    "2026-06-02T10:00:00Z,Wholesale,50000000000000.37,5000000000000037",
    "2026-06-03T10:00:00Z,Online,50000000000000.37,5000000000000037",
  ],
  small: ["2026-06-02T10:00:00Z,Wholesale,1234567.89,123456789"],
  lo: ["2026-06-02T10:00:00Z,Wholesale,9999999999999.99,1"],
  hi: ["2026-06-02T10:00:00Z,Wholesale,9999999999999.996,1"],
  neg: ["2026-06-02T10:00:00Z,Wholesale,-10000000000000.00,1"],
  cmp: [
    "2026-05-01T10:00:00Z,Wholesale,6000000000000.37,1",
    "2026-05-02T08:00:00Z,Online,6000000000000.37,1",
    "2026-06-02T10:00:00Z,Retail,12.10,1",
  ],
  drift: [
    "2026-06-02T10:00:00Z,W,50000000000000.00,1",
    ...Array.from({ length: 1000 }, () => "2026-06-02T11:00:00Z,W,0.01,1"),
  ],
};
const at = (table: string) => ({ table, time: "ordered_at" });
const sql = (table: string, text: string, additive = false) =>
  metric({ type: "sql", sql: text, additive, ...at(table) });
const nat = (table: string) =>
  metric({ type: "aggregate", aggregate: "sum", column: "amount", ...at(table) });

const METRICS: Record<string, unknown> = {
  big_native: nat("big"),
  big_sql: sql("big", "sum(amount)"),
  big_int: sql("big", "sum(cents)"),
  big_dec: sql("big", "sum(CAST(amount AS DECIMAL(18, 2)))"),
  big_div: sql("big", "sum(cents) / 100"),
  big_cnt: sql("big", "count(*)"),
  big_ratio: metric({ type: "ratio", numerator: "big_sql", denominator: "big_cnt" }),
  huge_dec: sql("huge", "sum(CAST(amount AS DECIMAL(18, 2)))"),
  huge_after: sql("huge", "CAST(sum(amount) AS DECIMAL(38, 2))"),
  small_f32: sql("small", "max(CAST(amount AS FLOAT))"),
  lo_sql: sql("lo", "max(amount)"),
  hi_sql: sql("hi", "max(amount)"),
  neg_sql: sql("neg", "min(amount)"),
  cmp_native: nat("cmp"),
  cmp_sql: sql("cmp", "sum(amount)"),
  big_ncnt: metric({ type: "aggregate", aggregate: "count", ...at("big") }),
  big_nratio: metric({ type: "ratio", numerator: "big_native", denominator: "big_ncnt" }),
  drift_dec: sql("drift", "sum(CAST(amount AS DECIMAL(18, 2)))"),
  drift_after: sql("drift", "CAST(sum(amount) AS DECIMAL(38, 2))"),
  drift_sql: sql("drift", "sum(amount)"),
};
const june = { asOf: "2026-06-30", range: "month_to_date", compare: "none" };
const DASH: Record<string, unknown> = {
  types: {
    title: "T",
    period: june,
    blocks: [
      "big_native",
      "big_sql",
      "big_int",
      "big_dec",
      "big_div",
      "big_ratio",
      "huge_dec",
      "huge_after",
      "small_f32",
      "lo_sql",
      "hi_sql",
      "neg_sql",
      "big_nratio",
      "drift_dec",
      "drift_after",
      "drift_sql",
    ].map((m) => ({ type: "kpi", id: "k_" + m, metric: m })),
  },
  table: {
    title: "T",
    period: june,
    blocks: [
      { type: "table", id: "t_native", by: ["channel"], metrics: ["big_native"] },
      { type: "table", id: "t_sql", by: ["channel"], metrics: ["big_sql"] },
      { type: "line", id: "l_sql", metrics: ["big_sql"], grain: "month" },
      { type: "bar", id: "b_sql", metrics: ["big_sql"], by: "channel" },
    ],
  },
  compare: {
    title: "T",
    period: { ...june, compare: "previous_period" },
    blocks: [
      { type: "kpi", id: "c_native", metric: "cmp_native" },
      { type: "kpi", id: "c_sql", metric: "cmp_sql" },
    ],
  },
};

const files: Record<string, unknown> = {
  "hatchmark.yaml": {
    ...PROJECT_DEFAULTS,
    name: "Adv",
    timezone: "UTC",
    sources: Object.fromEntries(
      Object.keys(SOURCES).map((s) => [s, { type: "csv", path: "data/" + s + ".csv" }]),
    ),
  },
  ...Object.fromEntries(Object.entries(SOURCES).map(([s, r]) => ["data/" + s + ".csv", csv(r)])),
  ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => ["metrics/" + n + ".yaml", m])),
  ...Object.fromEntries(Object.entries(DASH).map(([n, d]) => ["dashboards/" + n + ".yaml", d])),
};
const blocksWarned = (ds: { code: string; message: string }[]) =>
  [
    ...new Set(
      ds
        .filter((d) => d.code === "HM4004")
        .map((d) => d.message.match(/in block "([^"]+)"/)?.[1] ?? ""),
    ),
  ]
    .filter(Boolean)
    .sort();

let w: Awaited<ReturnType<typeof writeProject>>;
let oracle: Oracle;
const runs: Record<string, Awaited<ReturnType<typeof run>>> = {};
beforeAll(async () => {
  w = await writeProject(files);
  for (const d of Object.keys(DASH)) runs[d] = await run(w.root, w.project, d);
  oracle = await Oracle.open();
  for (const s of Object.keys(SOURCES))
    await oracle.run(
      "CREATE TABLE " + s + " AS SELECT * FROM read_csv_auto('" + w.root + "/data/" + s + ".csv')",
    );
}, 120000);
afterAll(async () => {
  oracle.close();
  await removeProjects();
});
const kpi = (d: string, id: string) =>
  (runs[d]?.data?.blocks.find((b) => b.id === id) as { value?: unknown } | undefined)?.value;
const exact = async (q: string) =>
  String((await oracle.rows("SELECT CAST((" + q + ") AS VARCHAR) AS v"))[0]?.v);

describe("HM4004 for sql metrics, adversarial", () => {
  it("warns for float results at or past 1e13 and never for integer, DECIMAL or sub-threshold results", () => {
    expect(blocksWarned(runs.types?.diagnostics ?? [])).toEqual(
      [
        "k_big_div",
        "k_big_native",
        "k_big_nratio",
        "k_big_ratio",
        "k_big_sql",
        "k_drift_sql",
        "k_hi_sql",
        "k_neg_sql",
      ].sort(),
    );
  });
  it("matches DuckDB for a cast on the inputs, and shows why a cast on the result is not exact", async () => {
    expect(Number(await exact("SELECT sum(CAST(amount AS DECIMAL(18, 2))) FROM big"))).toBe(
      kpi("types", "k_big_dec"),
    );
    expect(Number(await exact("SELECT sum(CAST(amount AS DECIMAL(18, 2))) FROM drift"))).toBe(
      kpi("types", "k_drift_dec"),
    );
    expect(await exact("SELECT sum(CAST(amount AS DECIMAL(18, 2))) FROM drift")).toBe(
      "50000000000010.00",
    );
    expect(kpi("types", "k_drift_after")).toBe(
      Number(await exact("SELECT CAST(sum(amount) AS DECIMAL(38, 2)) FROM drift")),
    );
  });
  it("warns in tables (via the total), time series and compare windows", () => {
    expect(blocksWarned(runs.table?.diagnostics ?? [])).toEqual(["l_sql", "t_native", "t_sql"]);
    expect(blocksWarned(runs.compare?.diagnostics ?? [])).toEqual(["c_native", "c_sql"]);
  });
});
