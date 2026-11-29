import { readdir, readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type BarData,
  customRangeDashboard,
  type DashboardData,
  type KpiData,
  type LineData,
  type PieData,
  runDashboard,
  runPeriodData,
  type TableData,
} from "../../src/compiler/index.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, loadAt, metric, Oracle, removeProjects, writeProject } from "./fixture.js";

const ROWS = [
  "customer,day,x,status,region,amount,val",
  "a,2026-10-16,inf,paid,US,2,1.0",
  "a,2026-10-17,-inf,paid,US,3,inf",
  "b,2026-10-17,nan,paid,CA,5,2.0",
  "a,2026-10-17,,void,CA,7,nan",
  "a,2026-10-17,1.5,paid,MX,11,3.0",
  ",2026-10-18,2.5,paid,MX,13,-inf",
  "c,2026-10-18,inf,paid,GB,,",
  "c,2026-10-19,3.5,void,FR,1,4.0",
  "a,2026-10-24,nan,paid,DE,4,5.0",
  "d,2026-10-24,-inf,paid,,6,6.0",
].join("\n");
const COLUMNS =
  "'customer': 'VARCHAR', 'day': 'DATE', 'x': 'DOUBLE', 'status': 'VARCHAR', 'region': 'VARCHAR', 'amount': 'INTEGER', 'val': 'DOUBLE'";
const OCTOBER = "day >= DATE '2026-10-01' AND day < DATE '2026-10-31'";

let oracle: Oracle;
beforeAll(async () => {
  oracle = await Oracle.open();
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

async function open(
  rows: string,
  columns: string,
  metrics: Record<string, unknown>,
  blocks: unknown[],
  filters: unknown[] = [],
  asOf = "2026-10-31",
  range: unknown = "last_30_days",
) {
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "non-finite",
      sources: { rows: { type: "parquet", path: "data/rows.parquet" } },
    },
    "data/rows.csv": rows,
    ...Object.fromEntries(Object.entries(metrics).map(([n, m]) => [`metrics/${n}.yaml`, m])),
    "dashboards/d.yaml": {
      title: "Non-finite",
      period: { asOf, range, compare: "none" },
      filters,
      blocks,
    },
  });
  await oracle.run(
    `CREATE OR REPLACE TABLE nf_rows AS SELECT * FROM read_csv('${root}/data/rows.csv', header = true, columns = {${columns}})`,
  );
  await oracle.run(`COPY nf_rows TO '${root}/data/rows.parquet' (FORMAT parquet)`);
  const { project } = await loadAt(root);
  const config = project.config.spec;
  if (config === undefined) throw new Error("invalid hatchmark.yaml");
  return { project, executor: await createDuckDbExecutor({ root, config, threads: 1 }) };
}

const sqlMetric = (sql: string, additive: boolean, filters?: unknown[]) =>
  metric({
    type: "sql",
    table: "rows",
    time: "day",
    sql,
    additive,
    ...(filters ? { filters } : {}),
  });
const shown = (v: unknown) => (typeof v === "number" && !Number.isFinite(v) ? null : v);
const value = (v: unknown) => (v === null || v === undefined ? null : Number(v));
async function sql(text: string, where: string) {
  const [row] = await oracle.rows(`SELECT (${text}) AS v FROM nf_rows WHERE ${where}`);
  return value(row?.v);
}
const text = (v: string) => `'${v.replaceAll("'", "''")}'`;
const same = (v: unknown, column: string) =>
  v === null
    ? `${column} IS NULL`
    : typeof v === "number"
      ? `coalesce(${column} = ${v}, false)`
      : `coalesce(CAST(${column} AS VARCHAR) = ${text(String(v))}, false)`;
const near = (a: unknown, b: number | null) =>
  b === null
    ? a === null || a === undefined
    : typeof a === "number" && Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b));
const block = <T>(data: DashboardData | undefined, id: string) =>
  data?.blocks.find((b) => b.id === id) as T;

describe("Other rows over non-finite keys and values", { timeout: 120_000 }, () => {
  it("equal the SQL over the folded keys, ±Infinity, NaN and NULL keys each matched", async () => {
    const metrics: Record<string, string> = {
      fb99: "coalesce(sum(amount), 99)",
      plain: "sum(amount)",
      vfb: "coalesce(sum(val), 0.5)",
      vplain: "sum(val)",
    };
    const blocks: unknown[] = [];
    for (const by of ["x", "region"]) {
      for (const limit of [1, 2, 3]) {
        blocks.push({
          type: "table",
          id: `t_${by}_${limit}`,
          by: [by],
          metrics: Object.keys(metrics),
          limit,
          other: true,
        });
        for (const m of ["fb99", "plain"])
          blocks.push({ type: "pie", id: `p_${by}_${limit}_${m}`, metric: m, by, limit });
      }
    }
    const { project, executor } = await open(
      ROWS,
      COLUMNS,
      Object.fromEntries(Object.entries(metrics).map(([n, s]) => [n, sqlMetric(s, true)])),
      blocks,
    );
    const bad: string[] = [];
    try {
      const run = await runDashboard(project, "d", executor);
      expect(run.diagnostics.filter((d) => d.severity === "error" || d.code === "HM4063")).toEqual(
        [],
      );
      const groups = async (by: string) =>
        (await oracle.rows(`SELECT DISTINCT ${by} AS k FROM nf_rows WHERE ${OCTOBER}`)).map((r) =>
          r.k === null
            ? null
            : Number.isNaN(Number(r.k)) && by === "x"
              ? Number.NaN
              : by === "x"
                ? Number(r.k)
                : String(r.k),
        );
      const exact = (k: unknown, by: string) =>
        k === null
          ? `${by} IS NULL`
          : typeof k === "number" && Number.isNaN(k)
            ? `isnan(${by})`
            : typeof k === "number" && !Number.isFinite(k)
              ? `${by} = CAST('${k > 0 ? "inf" : "-inf"}' AS DOUBLE)`
              : same(k, by);
      for (const b of run.data?.blocks ?? []) {
        const by = b.id.split("_")[1] as string;
        const all = await groups(by);
        const display = (k: unknown) => JSON.stringify(shown(k));
        const folded = (keys: unknown[]) => {
          const kept = new Set(keys.map(display));
          return all.filter((g) => !kept.has(display(g)));
        };
        const over = (keys: unknown[]) =>
          keys.length === 0 ? "FALSE" : `(${keys.map((k) => exact(k, by)).join(" OR ")})`;
        if (b.type === "table") {
          const t = b as TableData;
          const other = t.rows.find((r) => r.kind === "other");
          if (other === undefined) continue;
          const rest = folded(t.rows.filter((r) => r.kind === undefined).map((r) => r.keys[0]));
          for (const [n, s] of Object.entries(metrics)) {
            const want = shown(await sql(s, `${OCTOBER} AND ${over(rest)}`));
            if (!near(other.values[n], want as number | null))
              bad.push(`${b.id} Other ${n}: got ${other.values[n]}, SQL ${want}`);
          }
        }
        if (b.type === "pie") {
          const p = b as PieData;
          if (p.other === undefined) continue;
          const m = b.id.split("_")[3] as string;
          const rest = folded(p.slices.map((s) => s.key));
          const positive: unknown[] = [];
          for (const g of rest) {
            const v = await sql(metrics[m] as string, `${OCTOBER} AND ${exact(g, by)}`);
            if (v !== null && Number.isFinite(v) && v > 0) positive.push(g);
          }
          const want = shown(await sql(metrics[m] as string, `${OCTOBER} AND ${over(positive)}`));
          if (!near(p.other.value, want as number | null))
            bad.push(`${b.id} Other: got ${p.other.value}, SQL ${want}`);
        }
      }
    } finally {
      await executor.close();
    }
    expect(bad).toEqual([]);
  });

  it("re-reads a DOUBLE infinity group as itself, not as NULL", async () => {
    const { project, executor } = await open(
      "day,region,status,amount\n2026-01-01,1.5,paid,40\n2026-01-01,inf,paid,5\n2026-01-02,2.5,paid,2\n2026-01-04,1.5,paid,3\n",
      "'day': 'DATE', 'region': 'DOUBLE', 'status': 'VARCHAR', 'amount': 'INTEGER'",
      {
        n: metric({ type: "aggregate", table: "rows", time: "day", aggregate: "count" }),
        fallback: sqlMetric("coalesce(sum(amount), 99)", true, [
          { column: "status", op: "eq", value: "paid" },
        ]),
      },
      [
        {
          type: "table",
          id: "t",
          by: ["region"],
          metrics: ["n", "fallback"],
          limit: 1,
          other: true,
        },
      ],
      [],
      "2026-01-09",
      { start: "2026-01-01", end: "2026-01-09" },
    );
    try {
      const run = await runDashboard(project, "d", executor);
      const other = block<TableData>(run.data, "t").rows.find((r) => r.kind === "other");
      expect(other?.values.fallback).toBe(await sql("coalesce(sum(amount), 99)", "region <> 1.5"));
      expect(other?.values.fallback).toBe(7);
    } finally {
      await executor.close();
    }
  });
});

describe("100% stacks of SQL metrics with a fallback for no rows", { timeout: 120_000 }, () => {
  it("divide each segment of a stack by the exact SQL total when no rows give 0 or null, and show no shares otherwise", async () => {
    const metrics: Record<string, string> = {
      fb99: "coalesce(sum(amount), 99)",
      plain: "sum(amount)",
      fb0: "coalesce(sum(amount), 0)",
    };
    const blocks = Object.keys(metrics).flatMap((m) => [
      { type: "area", id: `a_${m}`, metrics: [m], grain: "day", split: "region", stack: "percent" },
      { type: "bar", id: `b_${m}`, metrics: [m], by: "status", split: "region", stack: "percent" },
      { type: "bar", id: `s_${m}`, metrics: [m], by: "status", split: "region", stack: true },
    ]);
    const { project, executor } = await open(
      ROWS,
      COLUMNS,
      Object.fromEntries(Object.entries(metrics).map(([n, s]) => [n, sqlMetric(s, true)])),
      blocks,
    );
    const bad: string[] = [];
    try {
      const run = await runDashboard(project, "d", executor);
      expect(
        run.diagnostics
          .filter((d) => d.code === "HM4063")
          .map((d) => [d.severity, d.pointer, d.help !== undefined]),
      ).toEqual([
        ["note", "/blocks/0/stack", true],
        ["note", "/blocks/1/stack", true],
        ["note", "/blocks/2/stack", true],
      ]);
      for (const b of run.data?.blocks ?? []) {
        const s = metrics[b.id.slice(2)] as string;
        const unshared = b.id.endsWith("fb99");
        const d = b as BarData;
        const positions: unknown[] =
          d.axis.kind === "time"
            ? d.axis.buckets
            : d.axis.kind === "category"
              ? d.axis.categories
              : [];
        for (const [j, pos] of positions.entries()) {
          if (d.axis.kind === "time" && (String(pos) < "2026-10-01" || String(pos) > "2026-10-24"))
            continue;
          const at = d.axis.kind === "time" ? `day = DATE '${pos}'` : same(pos, "status");
          const [whole] = await oracle.rows(
            `SELECT (${s}) AS v, count(*) AS n FROM nf_rows WHERE ${OCTOBER} AND ${at}`,
          );
          const total = whole?.v === null && Number(whole?.n) === 0 ? 0 : value(whole?.v);
          if (!near(d.totals?.[j], total))
            bad.push(`${b.id} ${pos}: total ${d.totals?.[j]}, SQL ${total}`);
          let sum = 0;
          let real = false;
          const shares = d.series.map((x) => x.share?.[j] ?? null);
          for (const [k, x] of d.series.entries()) {
            const where = `${OCTOBER} AND ${at} AND ${same(x.splitValue ?? null, "region")}`;
            const [row] = await oracle.rows(
              `SELECT (${s}) AS v, count(amount) AS inputs, count(*) AS n FROM nf_rows WHERE ${where}`,
            );
            const share = shares[k] ?? null;
            if (unshared) {
              const shownValue = Number(row?.n ?? 0) === 0 ? 0 : value(row?.v);
              if (b.id.startsWith("s_") ? x.share !== undefined : share !== null)
                bad.push(`${b.id} ${pos} ${x.splitValue}: share ${share}`);
              if (!near(x.values[j], shownValue))
                bad.push(`${b.id} ${pos} ${x.splitValue}: value ${x.values[j]}, SQL ${shownValue}`);
              continue;
            }
            const part = Number(row?.inputs ?? 0) === 0 ? 0 : value(row?.v);
            if (part !== 0 && part !== null) real = true;
            if (share === null) continue;
            sum += share;
            const want = total === null || total === 0 || part === null ? null : part / total;
            if (!near(share, want))
              bad.push(`${b.id} ${pos} ${x.splitValue}: share ${share}, want ${want}`);
          }
          if (unshared) continue;
          if (
            shares.some((x) => x !== null) &&
            Math.abs(sum - 1) > 1e-9 &&
            total !== 0 &&
            total !== null
          )
            bad.push(`${b.id} ${pos}: shares sum ${sum}`);
          if (real && shares.every((x) => x === null)) bad.push(`${b.id} ${pos}: no shares`);
        }
      }
    } finally {
      await executor.close();
    }
    expect(bad).toEqual([]);
  });

  it("show the values of an all-null region but no shares, and Other as the SQL over the folded rows", async () => {
    const { project, executor } = await open(
      "day,region,status,amount\n2026-01-01,A,paid,40\n2026-01-01,B,paid,\n2026-01-02,C,void,2\n2026-01-04,A,paid,3\n",
      "'day': 'DATE', 'region': 'VARCHAR', 'status': 'VARCHAR', 'amount': 'INTEGER'",
      {
        fallback: sqlMetric("coalesce(sum(amount), 99)", true, [
          { column: "status", op: "eq", value: "paid" },
        ]),
        null_sql: sqlMetric("nullif(sum(amount), -1)", true, [
          { column: "status", op: "eq", value: "paid" },
        ]),
        n: metric({ type: "aggregate", table: "rows", time: "day", aggregate: "count" }),
      },
      [
        {
          type: "table",
          id: "limited",
          by: ["region"],
          metrics: ["n", "null_sql"],
          limit: 1,
          other: true,
        },
        {
          type: "bar",
          id: "stack",
          grain: "day",
          split: "region",
          metrics: ["fallback"],
          stack: "percent",
        },
      ],
      [],
      "2026-01-09",
      { start: "2026-01-01", end: "2026-01-09" },
    );
    try {
      const run = await runDashboard(project, "d", executor);
      const stack = block<BarData>(run.data, "stack");
      if (stack.axis.kind !== "time") throw new Error("no time axis");
      const at = stack.axis.buckets.indexOf("2026-01-01");
      expect(stack.totals?.[at]).toBe(
        await sql("coalesce(sum(amount), 99)", "status = 'paid' AND day = DATE '2026-01-01'"),
      );
      expect(
        Object.fromEntries(stack.series.map((s) => [s.splitValue, [s.values[at], s.share?.[at]]])),
      ).toEqual({
        A: [
          await sql(
            "coalesce(sum(amount), 99)",
            "status = 'paid' AND day = DATE '2026-01-01' AND region = 'A'",
          ),
          null,
        ],
        B: [
          await sql(
            "coalesce(sum(amount), 99)",
            "status = 'paid' AND day = DATE '2026-01-01' AND region = 'B'",
          ),
          null,
        ],
      });
      expect(stack.series.every((s) => s.share?.every((v) => v === null))).toBe(true);
      const other = block<TableData>(run.data, "limited").rows.find((r) => r.kind === "other");
      expect(other?.values.null_sql ?? null).toBe(
        await sql("nullif(sum(amount), -1)", "status = 'paid' AND region IN ('B', 'C')"),
      );
    } finally {
      await executor.close();
    }
  });
});

describe("Other rows and 100% stacks at the limits of doubles", { timeout: 120_000 }, () => {
  const FALLBACK = "coalesce(sum(amount), 99)";
  const PAID = [{ column: "status", op: "eq", value: "paid" }];
  const DOUBLES = "'day': 'DATE', 'region': 'VARCHAR', 'status': 'VARCHAR', 'amount': 'DOUBLE'";
  const run = async (rows: string) => {
    const opened = await open(
      `day,region,status,amount\n${rows}`,
      DOUBLES,
      {
        fallback: sqlMetric(FALLBACK, true, PAID),
        n: metric({ type: "aggregate", table: "rows", time: "day", aggregate: "count" }),
      },
      [
        {
          type: "table",
          id: "limited",
          by: ["region"],
          metrics: ["n", "fallback"],
          limit: 1,
          other: true,
        },
        {
          type: "bar",
          id: "stack",
          grain: "day",
          split: "region",
          metrics: ["fallback"],
          stack: "percent",
        },
      ],
      [],
      "2026-01-09",
      { start: "2026-01-01", end: "2026-01-09" },
    );
    try {
      return await runDashboard(opened.project, "d", opened.executor);
    } finally {
      await opened.executor.close();
    }
  };
  const stackOn = async (rows: string) => {
    const result = await run(rows);
    const stack = block<BarData>(result.data, "stack");
    if (stack.axis.kind !== "time") throw new Error("no time axis");
    const at = stack.axis.buckets.indexOf("2026-01-01");
    const day = "status = 'paid' AND day = DATE '2026-01-01'";
    expect(stack.totals?.[at]).toBe(await sql(FALLBACK, day));
    for (const s of stack.series) {
      const [row] = await oracle.rows(
        `SELECT (${FALLBACK}) AS v FROM nf_rows WHERE ${day} AND region = ${text(String(s.splitValue))}`,
      );
      expect([s.splitValue, s.values[at]]).toEqual([s.splitValue, value(row?.v)]);
    }
    expect(stack.series.flatMap((s) => s.share ?? []).filter((v) => v !== null)).toEqual([]);
    expect(
      result.diagnostics.filter((d) => d.code === "HM4063").map((d) => [d.severity, d.pointer]),
    ).toEqual([["note", "/blocks/1/stack"]]);
  };

  it("give Other what DuckDB gives over folded groups that overflow to ±Infinity", async () => {
    const result = await run(
      "2026-01-01,A,paid,40\n2026-01-01,B,paid,1e308\n2026-01-01,C,paid,-1e308\n2026-01-01,B,paid,1e308\n2026-01-01,C,paid,-1e308\n2026-01-02,A,paid,3\n2026-01-02,A,paid,1\n",
    );
    const other = block<TableData>(result.data, "limited").rows.find((r) => r.kind === "other");
    const want = await sql(FALLBACK, "status = 'paid' AND region IN ('B', 'C')");
    expect(want).not.toBeNull();
    expect(other?.values.fallback ?? null).toBe(shown(want));
    expect(result.diagnostics.filter((d) => d.code === "HM4063" && d.severity !== "note")).toEqual(
      [],
    );
  });

  it("show no shares when an all-null segment gives the same value as a real one", async () => {
    await stackOn(
      "2026-01-01,A,paid,40\n2026-01-01,B,paid,\n2026-01-01,C,paid,99\n2026-01-02,A,paid,1\n",
    );
  });

  it("show no shares when an all-null segment is lost in the rounding of a large total", async () => {
    await stackOn(
      "2026-01-01,A,paid,1000000000000\n2026-01-01,B,paid,\n2026-01-01,C,paid,99\n2026-01-02,A,paid,1\n",
    );
  });

  it("give Other what DuckDB gives when the folded groups overflow a double only when added up", async () => {
    const { project, executor } = await open(
      "day,g,v\n2026-10-17,X,1.7e308\n2026-10-17,A,1e308\n2026-10-17,C,-1e308\n2026-10-18,B,1e308\n",
      "'day': 'DATE', 'g': 'VARCHAR', 'v': 'DOUBLE'",
      {
        plain: sqlMetric("sum(v)", true),
        fb: sqlMetric("coalesce(sum(v), 99)", true),
        agg: metric({
          type: "aggregate",
          table: "rows",
          time: "day",
          aggregate: "sum",
          column: "v",
        }),
      },
      [
        {
          type: "table",
          id: "ov",
          by: ["g"],
          metrics: ["plain", "fb", "agg"],
          limit: 1,
          other: true,
        },
      ],
    );
    try {
      const run = await runDashboard(project, "d", executor);
      const rows = block<TableData>(run.data, "ov").rows;
      expect(rows.filter((r) => r.kind === undefined).map((r) => r.keys[0])).toEqual(["X"]);
      const want = await sql("sum(v)", "g <> 'X'");
      expect(want).not.toBeNull();
      expect(Number.isFinite(want)).toBe(true);
      expect(rows.find((r) => r.kind === "other")?.values).toEqual({
        plain: want,
        fb: await sql("coalesce(sum(v), 99)", "g <> 'X'"),
        agg: want,
      });
      expect(run.diagnostics.filter((d) => d.code === "HM4063")).toEqual([]);
    } finally {
      await executor.close();
    }
  });

  it("list no percentages on the page for a plain stack of a metric with a fallback", async () => {
    const page = async (sqlText: string) => {
      const { root } = await writeProject({
        "hatchmark.yaml": {
          ...PROJECT_DEFAULTS,
          name: "stacked",
          sources: { rows: { type: "csv", path: "data/rows.csv" } },
        },
        "data/rows.csv":
          "customer,day,status,region,amount\na,2026-10-17,paid,US,30\nb,2026-10-17,paid,CA,14\nc,2026-10-18,paid,GB,\n",
        "metrics/m.yaml": sqlMetric(sqlText, true),
        "dashboards/d.yaml": {
          title: "Stacked",
          period: { asOf: "2026-10-31", range: "last_30_days", compare: "none" },
          blocks: [
            { type: "bar", id: "s", metrics: ["m"], by: "status", split: "region", stack: true },
          ],
        },
      });
      const built = await buildProject(root);
      expect(built.code).toBe(0);
      const dir = (await readdir(`${root}/dist`)).find(
        (d) => !d.startsWith("_") && !d.endsWith(".html"),
      );
      const html = await readFile(`${root}/dist/${dir}/index.html`, "utf8");
      return {
        percents: html.match(/\d[\d.,]*\s?\(\d[\d.,]*\s?%\)/g) ?? [],
        pct: html.includes('"pct":'),
      };
    };
    const exact = await page("coalesce(sum(amount), 0)");
    expect(exact.percents.length).toBeGreaterThan(0);
    expect(exact.pct).toBe(true);
    expect(await page("coalesce(sum(amount), 99)")).toEqual({ percents: [], pct: false });
  });
});

describe("Empty windows of SQL metrics against DuckDB", { timeout: 120_000 }, () => {
  it("give the SQL over the window in presets and custom ranges, or need a preset", async () => {
    const metrics: Record<string, [string, boolean]> = {
      fb0: ["coalesce(sum(amount), 0)", true],
      cnt: ["count(*)", true],
      plain: ["sum(amount)", true],
      fb99: ["coalesce(sum(amount), 99)", true],
      case7: ["CASE WHEN count(*) = 0 THEN 7 ELSE coalesce(sum(amount), 0) END", true],
      avg7: ["coalesce(avg(amount), 7)", false],
      uniq: ["count(DISTINCT customer)", false],
      min8: ["coalesce(min(amount), 8)", false],
      max9: ["coalesce(max(amount), 9)", false],
      ratio: ["coalesce(sum(amount) / nullif(count(*), 0), 10)", false],
      avg: ["avg(amount)", false],
    };
    const blocks = Object.keys(metrics).flatMap((m) => [
      { type: "kpi", id: `k_${m}`, metric: m },
      { type: "line", id: `l_${m}`, metrics: [m], grain: "day" },
    ]);
    const { project, executor } = await open(
      ROWS,
      COLUMNS,
      Object.fromEntries(
        Object.entries(metrics).map(([n, [s, additive]]) => [n, sqlMetric(s, additive)]),
      ),
      [...blocks, { type: "table", id: "t", by: ["region"], metrics: Object.keys(metrics) }],
      [
        {
          type: "period",
          id: "p",
          options: ["last_30_days", "last_7_days"],
          default: "last_30_days",
        },
      ],
    );
    const bad: string[] = [];
    try {
      const base = await runDashboard(project, "d", executor);
      const periods = await runPeriodData(
        project,
        "d",
        executor,
        base.data as DashboardData,
        undefined,
        {},
        "2026-10-01",
      );
      const custom = periods.data?.custom;
      if (custom === undefined) throw new Error("no custom range cube");
      expect(custom.presetOnly).toEqual([
        "avg",
        "avg7",
        "case7",
        "fb99",
        "max9",
        "min8",
        "ratio",
        "uniq",
      ]);
      const check = async (
        data: DashboardData | undefined,
        start: string,
        end: string,
        label: string,
        skip: readonly string[],
      ) => {
        for (const [n, [s, additive]] of Object.entries(metrics)) {
          const k = block<KpiData>(data, `k_${n}`);
          if (skip.includes(n)) {
            if (k?.presetOnly !== true) bad.push(`${label} ${n}: not preset-only`);
            continue;
          }
          const [row] = await oracle.rows(
            `SELECT (${s}) AS v, count(*) AS c FROM nf_rows WHERE day >= DATE '${start}' AND day < DATE '${end}'`,
          );
          const raw = value(row?.v);
          const want = raw === null && additive && Number(row?.c) === 0 ? 0 : raw;
          if (!near(k?.value, want)) bad.push(`${label} kpi ${n}: got ${k?.value}, SQL ${want}`);
          const line = block<LineData>(data, `l_${n}`);
          if (line?.axis.kind !== "time") continue;
          for (const [j, day] of line.axis.buckets.entries()) {
            if (day < start || day >= end || day > "2026-10-24") continue;
            const one = await sql(s, `day = DATE '${day}'`);
            const wantDay = one === null && additive ? 0 : one;
            if (!near(line.series[0]?.values[j], wantDay))
              bad.push(
                `${label} line ${n} ${day}: got ${line.series[0]?.values[j]}, SQL ${wantDay}`,
              );
          }
        }
      };
      for (const [start, end] of [
        ["2026-10-20", "2026-10-24"],
        ["2026-10-21", "2026-10-22"],
        ["2026-10-17", "2026-10-21"],
      ] as const) {
        await check(
          customRangeDashboard(custom, "p", { start, end }),
          start,
          end,
          `cube ${start}`,
          custom.presetOnly,
        );
        const bound = await runDashboard(project, "d", executor, undefined, { p: { start, end } });
        await check(bound.data, start, end, `executor ${start}`, []);
      }
      await check(base.data, "2026-10-01", "2026-10-31", "preset", []);
    } finally {
      await executor.close();
    }
    expect(bad).toEqual([]);
  });
});
