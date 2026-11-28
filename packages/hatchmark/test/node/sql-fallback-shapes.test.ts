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
import { metric, Oracle, removeProjects, writeProject } from "./fixture.js";

let oracle: Oracle;
beforeAll(async () => {
  oracle = await Oracle.open();
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const block = <T>(data: DashboardData | undefined, id: string) =>
  data?.blocks.find((b) => b.id === id) as T;
const lit = (v: unknown) => (v === null ? "NULL" : `'${String(v)}'`);
const notIn = (keys: unknown[]) =>
  keys.map((k) => `region IS DISTINCT FROM ${lit(k)}`).join(" AND ") || "TRUE";

async function open(files: Record<string, unknown>, table: string, columns: string) {
  const { root, project } = await writeProject(files);
  await oracle.run(
    `CREATE OR REPLACE TABLE ${table} AS SELECT * FROM read_csv('${root}/data/rows.csv', header = true, columns = {${columns}})`,
  );
  const config = project.config.spec;
  if (config === undefined) throw new Error("invalid hatchmark.yaml");
  return { project, executor: await createDuckDbExecutor({ root, config, threads: 1 }) };
}

const ORDERS = [
  "customer,day,status,region,amount",
  "a,2026-10-16,paid,US,2",
  "a,2026-10-17,paid,US,3",
  "b,2026-10-17,paid,US,5",
  "a,2026-10-17,void,US,7",
  "a,2026-10-17,paid,CA,11",
  ",2026-10-17,paid,MX,13",
  "c,2026-10-18,paid,GB,",
  "c,2026-10-18,paid,FR,1",
  "a,2026-10-24,paid,US,19",
  "d,2026-10-24,paid,DE,4",
].join("\n");

const OTHER_SQL: Record<string, string> = {
  fb99: "coalesce(sum(amount), 99)",
  fb0: "coalesce(sum(amount), 0)",
  case7: "CASE WHEN count(*) = 0 THEN 7 ELSE coalesce(sum(amount), 0) END",
  plain: "sum(amount)",
  cnt: "count(*)",
  dec: "coalesce(sum(amount), 1.5)",
};

function otherProject(names: string[], compare = "none") {
  return open(
    {
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "other rows",
        sources: { rows: { type: "csv", path: "data/rows.csv" } },
      },
      "data/rows.csv": ORDERS,
      ...Object.fromEntries(
        names.map((n) => [
          `metrics/${n}.yaml`,
          metric({ type: "sql", table: "rows", time: "day", sql: OTHER_SQL[n], additive: true }),
        ]),
      ),
      "dashboards/d.yaml": {
        title: "Other rows",
        period: { asOf: "2026-10-31", range: "last_30_days", compare },
        filters: [
          {
            type: "period",
            id: "p",
            options: ["last_30_days", "all_time"],
            default: "last_30_days",
          },
          { type: "select", id: "region", column: "region", multiple: true },
        ],
        blocks: [
          ...names.map((m) => ({ type: "kpi", id: `k_${m}`, metric: m })),
          { type: "table", id: "t", by: ["region"], metrics: names, limit: 2, other: true },
          ...names.map((m) => ({ type: "pie", id: `p_${m}`, metric: m, by: "region", limit: 2 })),
          ...names.map((m) => ({
            type: "line",
            id: `s_${m}`,
            metrics: [m],
            grain: "day",
            split: "region",
          })),
        ],
      },
    },
    "fs_orders",
    "'customer': 'VARCHAR', 'day': 'DATE', 'status': 'VARCHAR', 'region': 'VARCHAR', 'amount': 'INTEGER'",
  );
}

async function orders(sql: string, where: string) {
  const [row] = await oracle.rows(`SELECT (${sql}) AS v FROM fs_orders WHERE ${where}`);
  return num(row?.v);
}

const OCTOBER = "day >= DATE '2026-10-01' AND day < DATE '2026-10-31'";

describe("Other rows of SQL metrics with a fallback for no rows", { timeout: 120_000 }, () => {
  it("equal the SQL over the folded groups in tables and pies, an all-null group included", async () => {
    const names = Object.keys(OTHER_SQL);
    const { project, executor } = await otherProject(names);
    try {
      const run = await runDashboard(project, "d", executor);
      expect(run.diagnostics.filter((d) => d.code === "HM4063")).toEqual([]);
      const table = block<TableData>(run.data, "t");
      const shown = table.rows.filter((r) => r.kind === undefined).map((r) => r.keys[0]);
      const other = table.rows.find((r) => r.kind === "other");
      const got: Record<string, unknown> = {};
      const want: Record<string, unknown> = {};
      for (const n of names) {
        const sql = OTHER_SQL[n] as string;
        got[`t ${n}`] = other?.values[n];
        want[`t ${n}`] = await orders(sql, `${OCTOBER} AND ${notIn(shown)}`);
        const pie = block<PieData>(run.data, `p_${n}`);
        got[`p ${n}`] = pie.other?.value;
        want[`p ${n}`] = await orders(sql, `${OCTOBER} AND ${notIn(pie.slices.map((s) => s.key))}`);
      }
      expect(got).toEqual(want);
      expect(want["t fb99"]).toBe(29);
      expect(want["p dec"]).toBe(16);
    } finally {
      await executor.close();
    }
  });

  it("split lines and custom ranges agree with the SQL per region and day", async () => {
    const names = ["fb99", "fb0", "case7", "dec", "cnt"];
    const { project, executor } = await otherProject(names);
    const bad: string[] = [];
    const check = async (
      data: DashboardData | undefined,
      start: string,
      end: string,
      label: string,
      presetOnly: readonly string[],
    ) => {
      for (const n of names) {
        if (presetOnly.includes(n)) continue;
        const sql = OTHER_SQL[n] as string;
        const range = `day >= DATE '${start}' AND day < DATE '${end}'`;
        const k = block<KpiData>(data, `k_${n}`);
        const total = await orders(sql, range);
        if (k?.value !== total) bad.push(`${label} kpi ${n}: got ${k?.value}, SQL ${total}`);
        const line = block<LineData>(data, `s_${n}`);
        if (line?.axis.kind !== "time") continue;
        for (const s of line.series) {
          for (const [j, day] of line.axis.buckets.entries()) {
            if (day < start || day >= end || day > "2026-10-24") continue;
            const region = s.label === "(empty)" ? null : s.label;
            const want = await orders(
              sql,
              `day = DATE '${day}' AND region IS NOT DISTINCT FROM ${lit(region)}`,
            );
            if (s.values[j] !== want)
              bad.push(`${label} ${n} ${region} ${day}: got ${s.values[j]}, SQL ${want}`);
          }
        }
      }
    };
    try {
      const run = await runDashboard(project, "d", executor);
      await check(run.data, "2026-10-01", "2026-10-31", "preset", []);
      const periods = await runPeriodData(
        project,
        "d",
        executor,
        run.data as DashboardData,
        undefined,
        {},
        "2026-10-01",
      );
      const custom = periods.data?.custom;
      if (custom === undefined) throw new Error("no custom range cube");
      expect(custom.presetOnly).toEqual(["case7", "dec", "fb99"]);
      for (const [start, end] of [
        ["2026-10-17", "2026-10-19"],
        ["2026-10-20", "2026-10-22"],
        ["2026-10-01", "2026-10-31"],
      ] as const) {
        const cube = customRangeDashboard(custom, "p", { start, end });
        await check(cube, start, end, `cube ${start}`, custom.presetOnly);
        const bound = await runDashboard(project, "d", executor, undefined, { p: { start, end } });
        await check(bound.data, start, end, `executor ${start}`, []);
      }
    } finally {
      await executor.close();
    }
    expect(bad).toEqual([]);
  });

  it("note the value over no rows of each preset-only metric for every compare setting", async () => {
    for (const compare of ["previous_period", "previous_year", "none"]) {
      const { project, executor } = await otherProject(["fb99", "case7", "fb0"], compare);
      try {
        const run = await runDashboard(project, "d", executor);
        const periods = await runPeriodData(
          project,
          "d",
          executor,
          run.data as DashboardData,
          undefined,
          {},
          "2026-10-01",
        );
        expect(periods.data?.custom?.presetOnly, compare).toEqual(["case7", "fb99"]);
        expect(
          periods.diagnostics
            .filter((d) => d.code === "HM4041")
            .map((d) => [d.severity, d.message.split(" over no rows")[0]]),
          compare,
        ).toEqual([
          ["note", 'metric "fb99" gives 99'],
          ["note", 'metric "case7" gives 7'],
        ]);
      } finally {
        await executor.close();
      }
    }
  });
});

const SHAPES: Record<string, [string, boolean]> = {
  fallback: ["CASE WHEN count(*) = 0 THEN 99 ELSE sum(amount) END", true],
  zero: ["coalesce(sum(amount), 0)", true],
  plain_sum: ["sum(amount)", true],
  plain_count: ["count(*)", true],
  uniq: ["count(distinct customer)", false],
  avg: ["coalesce(avg(amount), 7)", false],
  min: ["coalesce(min(amount), 8)", false],
  max: ["coalesce(max(amount), 9)", false],
  ratio_sql: ["coalesce(sum(amount) / nullif(count(*), 0), 10)", false],
  filtered: ["coalesce(sum(amount) FILTER (WHERE status = 'paid'), 0)", true],
  nullif: ["nullif(sum(amount), -1)", true],
};

const SCOPE =
  "region IN ('A', 'B', 'C') AND EXISTS (SELECT 1 FROM (VALUES ('a'), ('b'), ('b'), ('c')) k(customer) WHERE k.customer = fs_events.customer)";

async function events(sql: string, where = "TRUE") {
  const [row] = await oracle.rows(
    `SELECT (${sql}) AS v FROM fs_events WHERE (${where}) AND ${SCOPE}`,
  );
  return num(row?.v);
}

describe("SQL metrics of every shape over groups, buckets and ranges without rows", {
  timeout: 120_000,
}, () => {
  it("give what DuckDB gives, keep Other exact, show a 100% stack of a fallback without shares, and need a preset when they cannot add up", async () => {
    const names = Object.keys(SHAPES);
    const { project, executor } = await open(
      {
        "hatchmark.yaml": {
          ...PROJECT_DEFAULTS,
          name: "shapes",
          sources: {
            events: { type: "csv", path: "data/rows.csv" },
            enabled: { type: "csv", path: "data/enabled.csv" },
          },
        },
        "data/rows.csv": [
          "customer,day,region,status,amount",
          "a,2026-01-01,A,paid,40",
          "b,2026-01-02,B,paid,5",
          "c,2026-01-02,C,void,2",
          "a,2026-01-04,A,paid,3",
        ].join("\n"),
        "data/enabled.csv": "customer\na\nb\nb\nc\n",
        "segments/inside.yaml": {
          label: "Inside",
          filters: [{ column: "customer", op: "in_table", table: "enabled", key: "customer" }],
        },
        ...Object.fromEntries(
          Object.entries(SHAPES).map(([m, [sql, additive]]) => [
            `metrics/${m}.yaml`,
            metric({ type: "sql", table: "events", time: "day", sql, additive }),
          ]),
        ),
        "dashboards/d.yaml": {
          title: "Shapes",
          period: {
            asOf: "2026-01-09",
            range: { start: "2026-01-01", end: "2026-01-09" },
            compare: "none",
          },
          filters: [
            { type: "period", id: "p", options: ["last_30_days"], default: "last_30_days" },
            { type: "segment", id: "s", segments: ["inside"], default: ["inside"] },
            { type: "select", id: "r", column: "region", multiple: true, default: ["A", "B", "C"] },
          ],
          blocks: [
            { type: "table", id: "table", by: ["region"], metrics: names, limit: 1, other: true },
            {
              type: "bar",
              id: "stack",
              grain: "day",
              split: "region",
              metrics: ["fallback"],
              stack: "percent",
            },
            ...names.flatMap((m) => [
              { type: "kpi", id: `k_${m}`, metric: m },
              { type: "line", id: `l_${m}`, grain: "day", metrics: [m] },
            ]),
          ],
        },
      },
      "fs_events",
      "'customer': 'VARCHAR', 'day': 'DATE', 'region': 'VARCHAR', 'status': 'VARCHAR', 'amount': 'INTEGER'",
    );
    const bindings = { s: ["inside"], r: ["A", "B", "C"] };
    const hole = { start: "2026-01-03", end: "2026-01-04" };
    try {
      const preset = await runDashboard(project, "d", executor, undefined, bindings);
      const periods = await runPeriodData(
        project,
        "d",
        executor,
        preset.data as DashboardData,
        undefined,
        bindings,
        "2026-01-01",
      );
      const custom = periods.data?.custom;
      if (custom === undefined) throw new Error("no custom range cube");
      const live = await runDashboard(project, "d", executor, undefined, { ...bindings, p: hole });
      const cube = customRangeDashboard(custom, "p", hole);

      const table = block<TableData>(preset.data, "table");
      expect(table.rows.find((r) => r.kind === "other")?.values.fallback).toBe(
        await events(SHAPES.fallback?.[0] as string, "region IN ('B', 'C')"),
      );

      const stack = block<BarData>(preset.data, "stack");
      if (stack.axis.kind !== "time") throw new Error("no time axis");
      const at = stack.axis.buckets.indexOf("2026-01-01");
      expect(stack.totals?.[at]).toBe(
        await events(SHAPES.fallback?.[0] as string, "day = '2026-01-01'"),
      );
      expect(
        Object.fromEntries(stack.series.map((s) => [s.splitValue, [s.values[at], s.share?.[at]]])),
      ).toEqual({ A: [40, null], B: [0, null], C: [0, null] });

      const got: Record<string, unknown> = {};
      const want: Record<string, unknown> = {};
      for (const [m, [sql, additive]] of Object.entries(SHAPES)) {
        const line = block<LineData>(preset.data, `l_${m}`);
        if (line.axis.kind !== "time") throw new Error("no time axis");
        const quiet = line.axis.buckets.indexOf("2026-01-03");
        const empty = await events(sql, "day = '2026-01-03'");
        const plain = m === "plain_sum" || m === "nullif";
        got[m] = {
          whole: block<KpiData>(preset.data, `k_${m}`).value,
          total: table.total?.values[m],
          quiet: line.series[0]?.values[quiet],
          live: block<KpiData>(live.data, `k_${m}`).value,
          cube: block<KpiData>(cube, `k_${m}`).value,
          presetOnly: block<KpiData>(cube, `k_${m}`).presetOnly ?? false,
        };
        const presetOnly = !additive || m === "fallback";
        want[m] = {
          whole: await events(sql),
          total: await events(sql),
          quiet: plain ? 0 : empty,
          live: m === "plain_sum" ? 0 : empty,
          cube: presetOnly ? null : plain ? (m === "plain_sum" ? 0 : null) : empty,
          presetOnly,
        };
      }
      expect(got).toEqual(want);
      expect(custom.presetOnly).toEqual(
        ["avg", "fallback", "max", "min", "ratio_sql", "uniq"].sort(),
      );
    } finally {
      await executor.close();
    }
  });
});
