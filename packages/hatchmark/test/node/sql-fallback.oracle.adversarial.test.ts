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
import { loadAt, metric, Oracle, removeProjects, writeProject } from "./fixture.js";

const FULL = process.env.HM_SWEEP === "full";
const CASES = Number(process.env.HM_FALLBACK_CASES ?? (FULL ? 400 : 40));
const FIRST = Number(process.env.HM_FALLBACK_SEED ?? 7001);

function rng(seed: number): () => number {
  let s = (seed * 2654435761) >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 2 ** 32;
  };
}
const pick = <T>(rand: () => number, items: readonly T[]): T =>
  items[Math.floor(rand() * items.length)] as T;
const DAY = 86_400_000;
const addDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const lit = (s: string) => `'${s.replaceAll("'", "''")}'`;

interface MetricCase {
  sql: string;
  additive: boolean;
  plain: boolean;
}

function templates(rand: () => number): MetricCase[] {
  const k = () => pick(rand, [0, 0, 7, -3, 99, 1]);
  const all: (() => MetricCase)[] = [
    () => ({ sql: "coalesce(sum(amount), 0)", additive: true, plain: false }),
    () => ({ sql: `coalesce(sum(amount), ${k()})`, additive: true, plain: false }),
    () => ({ sql: "sum(amount)", additive: true, plain: true }),
    () => ({ sql: "count(*)", additive: true, plain: true }),
    () => ({
      sql: "coalesce(sum(amount) FILTER (WHERE status = 'paid'), 0)",
      additive: true,
      plain: false,
    }),
    () => ({
      sql: `CASE WHEN count(*) = 0 THEN ${k()} ELSE coalesce(sum(amount), 0) END`,
      additive: true,
      plain: false,
    }),
    () => ({ sql: `coalesce(avg(amount), ${k()})`, additive: false, plain: false }),
    () => ({ sql: "sum(amount) * 2", additive: true, plain: false }),
    () => ({ sql: "count(distinct customer)", additive: false, plain: false }),
    () => ({ sql: `coalesce(min(amount), ${k()})`, additive: false, plain: false }),
    () => ({
      sql: "coalesce(sum(amount) / nullif(count(*), 0), 10)",
      additive: false,
      plain: false,
    }),
    () => ({
      sql: `coalesce(count(amount), 0) + coalesce(sum(amount), ${pick(rand, [0, 0, 5])})`,
      additive: true,
      plain: false,
    }),
  ];
  const chosen = all.filter(() => rand() < 0.55);
  return (chosen.length > 0 ? chosen : [pick(rand, all)]).map((f) => f());
}

interface Case {
  seed: number;
  csv: string;
  keys: string;
  metrics: Record<string, MetricCase>;
  presets: { start: string; end: string }[];
  seg: string[];
  region: string[];
  ranges: { start: string; end: string }[];
}

const SPAN_START = "2026-09-01";
const AS_OF = "2026-10-31";
const LAST = "2026-10-30";

function generate(seed: number): Case {
  const rand = rng(seed);
  const lines = ["day,customer,region,status,amount,score"];
  const days: string[] = [];
  for (let d = 0; d < 60; d++) {
    const day = addDays(SPAN_START, d);
    if (rand() < 0.45) continue;
    days.push(day);
    const n = 1 + Math.floor(rand() * 3);
    for (let i = 0; i < n; i++) {
      const amount = rand() < 0.2 ? "" : String(Math.floor(rand() * 45) - 5);
      lines.push(
        [
          day,
          pick(rand, ["a", "b", "c", "d", ""]),
          pick(rand, ["east", "west", "north", ""]),
          pick(rand, ["paid", "paid", "void"]),
          amount,
          pick(rand, ["1.5", "2.5", "inf", "-inf", "nan", ""]),
        ].join(","),
      );
    }
  }
  lines.push(`${LAST},z,south,void,,inf`);
  for (const day of days.filter(() => rand() < 0.15)) lines.push(`${day},y,central,paid,,nan`);
  const keys = ["customer", ...["a", "b", "c", "d"].filter(() => rand() < 0.5)].join("\n");
  const metrics = Object.fromEntries(templates(rand).map((m, i) => [`m${i}`, m]));
  const range = () => {
    const start = addDays(SPAN_START, Math.floor(rand() * 58));
    const end = addDays(start, 1 + Math.floor(rand() * 20));
    return { start, end: end > AS_OF ? AS_OF : end };
  };
  const quiet = Array.from({ length: 60 }, (_, d) => addDays(SPAN_START, d)).find(
    (d) => !days.includes(d) && d >= (days[0] ?? SPAN_START),
  );
  const presets = [range(), range()];
  if (quiet !== undefined && rand() < 0.5) presets[1] = { start: quiet, end: addDays(quiet, 1) };
  if (presets[1]?.start === presets[0]?.start && presets[1]?.end === presets[0]?.end) presets.pop();
  const ranges = [
    range(),
    ...(quiet === undefined ? [] : [{ start: quiet, end: addDays(quiet, 1) }]),
  ];
  return {
    seed,
    csv: lines.join("\n"),
    keys,
    metrics,
    presets,
    seg: ["inside", "outside", "east"].filter(() => rand() < 0.35),
    region: ["east", "west", "north"].filter(() => rand() < 0.3),
    ranges,
  };
}

const SEGMENT_SQL: Record<string, string> = {
  inside: "EXISTS (SELECT 1 FROM fo_keys k WHERE k.customer = r.customer)",
  outside: "NOT EXISTS (SELECT 1 FROM fo_keys k WHERE k.customer = r.customer)",
  east: "region IS NOT DISTINCT FROM 'east'",
};

function project(c: Case) {
  const names = Object.keys(c.metrics);
  return {
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "fallback sweep",
      sources: {
        r: { type: "parquet", path: "data/r.parquet" },
        keys: { type: "csv", path: "data/keys.csv" },
      },
    },
    "data/r.csv": c.csv,
    "data/keys.csv": c.keys,
    "segments/inside.yaml": {
      label: "Inside",
      filters: [{ column: "customer", op: "in_table", table: "keys", key: "customer" }],
    },
    "segments/outside.yaml": {
      label: "Outside",
      filters: [{ column: "customer", op: "not_in_table", table: "keys", key: "customer" }],
    },
    "segments/east.yaml": {
      label: "East",
      filters: [{ column: "region", op: "eq", value: "east" }],
    },
    ...Object.fromEntries(
      Object.entries(c.metrics).map(([name, m]) => [
        `metrics/${name}.yaml`,
        metric({ type: "sql", table: "r", time: "day", sql: m.sql, additive: m.additive }),
      ]),
    ),
    "dashboards/d.yaml": {
      title: "Fallbacks",
      period: { asOf: AS_OF, range: c.presets[0], compare: "none" },
      filters: [
        { type: "period", id: "p", options: c.presets, default: c.presets[0] },
        { type: "segment", id: "seg", segments: ["inside", "outside", "east"] },
        { type: "select", id: "region", column: "region", multiple: true },
      ],
      blocks: [
        ...names.flatMap((m) => [
          { type: "kpi", id: `k_${m}`, metric: m },
          { type: "line", id: `l_${m}`, metrics: [m], grain: "day" },
          ...(c.metrics[m]?.additive
            ? [
                { type: "pie", id: `p_${m}`, metric: m, by: "region", limit: 1 },
                {
                  type: "bar",
                  id: `s_${m}`,
                  metrics: [m],
                  grain: "day",
                  split: "region",
                  stack: "percent",
                },
              ]
            : []),
        ]),
        { type: "table", id: "t", by: ["region"], metrics: names },
        { type: "table", id: "o", by: ["region"], metrics: names, limit: 1, other: true },
        { type: "table", id: "x", by: ["score"], metrics: names, limit: 1, other: true },
      ],
    },
  };
}

let oracle: Oracle;
beforeAll(async () => {
  oracle = await Oracle.open();
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

const near = (a: unknown, b: number | null) =>
  b === null
    ? a === null || a === undefined
    : typeof a === "number" && Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b));

function rowFilter(c: Case, range: { start: string; end: string }): string {
  return [
    `day >= DATE ${lit(range.start)}`,
    `day < DATE ${lit(range.end)}`,
    ...c.seg.map((s) => SEGMENT_SQL[s] as string),
    ...(c.region.length > 0 ? [`region IN (${c.region.map(lit).join(", ")})`] : []),
  ].join(" AND ");
}

async function evaluate(
  m: MetricCase,
  where: string,
  by?: string,
): Promise<Map<string, { n: number; v: number | null }>> {
  const rows = await oracle.rows(
    `SELECT ${by === undefined ? "NULL" : `CAST(${by} AS VARCHAR)`} AS g, count(*) AS n, (${m.sql}) AS v FROM fo_rows r WHERE ${where}${by === undefined ? "" : ` GROUP BY ${by}`}`,
  );
  return new Map(
    rows.map((r) => [
      String(r.g),
      { n: Number(r.n), v: r.v === null || r.v === undefined ? null : Number(r.v) },
    ]),
  );
}

async function overNoRows(m: MetricCase): Promise<number | null> {
  const [row] = await oracle.rows(`SELECT (${m.sql}) AS v FROM fo_rows WHERE FALSE`);
  return row?.v === null || row?.v === undefined ? null : Number(row.v);
}

const total = (m: MetricCase, x: { n: number; v: number | null } | undefined) =>
  x === undefined ? null : m.plain && x.n === 0 ? 0 : x.v;

async function bucket(m: MetricCase, x: { n: number; v: number | null } | undefined) {
  if (x !== undefined && x.n > 0) return x.v;
  const empty = await overNoRows(m);
  return m.additive ? (empty ?? 0) : empty;
}

async function check(
  c: Case,
  data: DashboardData | undefined,
  range: { start: string; end: string },
  where: string,
  presetOnly: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const out: string[] = [];
  if (data === undefined) return [`${where}: no data`];
  const filter = rowFilter(c, range);
  const regions = new Map<string, number | null>();
  for (const [name, m] of Object.entries(c.metrics)) {
    const k = data.blocks.find((b) => b.id === `k_${name}`) as KpiData | undefined;
    if (presetOnly.has(name)) {
      if (k?.presetOnly !== true) out.push(`${where} k_${name}: not marked preset-only`);
      continue;
    }
    const want = total(m, (await evaluate(m, filter)).get("null"));
    if (!near(k?.value, want))
      out.push(`${where} k_${name} ${m.sql}: got ${k?.value}, oracle ${want}`);
    const line = data.blocks.find((b) => b.id === `l_${name}`) as LineData | undefined;
    if (line?.axis.kind !== "time") {
      out.push(`${where} l_${name}: no time axis`);
      continue;
    }
    const byDay = await evaluate(m, filter, "day");
    for (const [j, day] of line.axis.buckets.entries()) {
      if (day < range.start || day >= range.end) continue;
      const got = line.series[0]?.values[j];
      const wantDay = await bucket(m, byDay.get(day));
      if (!near(got, wantDay))
        out.push(`${where} l_${name} ${m.sql} ${day}: got ${got}, oracle ${wantDay}`);
    }
    const table = data.blocks.find((b) => b.id === "t") as TableData | undefined;
    const groups = await evaluate(m, filter, "region");
    for (const row of table?.rows ?? []) {
      if (row.kind !== undefined) continue;
      const key = String(row.keys[0] ?? null);
      regions.set(key, null);
      const wantGroup = await bucket(m, groups.get(key));
      if (!near(row.values[name], wantGroup))
        out.push(`${where} t ${key} ${m.sql}: got ${row.values[name]}, oracle ${wantGroup}`);
    }
    if (!near(table?.total?.values[name], want))
      out.push(`${where} t total ${m.sql}: got ${table?.total?.values[name]}, oracle ${want}`);
    if (table !== undefined && regions.size !== groups.size)
      out.push(`${where} t: ${regions.size} rows, oracle ${groups.size}`);
    regions.clear();
    const among = async (keys: string[]) =>
      keys.length === 0
        ? undefined
        : total(
            m,
            (
              await evaluate(
                m,
                `${filter} AND (${keys.map((k) => (k === "null" ? "region IS NULL" : `region = ${lit(k)}`)).join(" OR ")})`,
              )
            ).get("null"),
          );
    const limited = data.blocks.find((b) => b.id === "o") as TableData | undefined;
    const shownRows = new Set(
      (limited?.rows ?? [])
        .filter((r) => r.kind === undefined)
        .map((r) => String(r.keys[0] ?? null)),
    );
    const other = limited?.rows.find((r) => r.kind === "other");
    const wantOther = await among([...groups.keys()].filter((k) => !shownRows.has(k)));
    if ((other === undefined) !== (wantOther === undefined))
      out.push(`${where} o ${m.sql}: Other row ${other === undefined ? "missing" : "unexpected"}`);
    const gotOther = other?.values[name] ?? null;
    const unfoldable = gotOther === null && !m.additive;
    if (other !== undefined && !unfoldable && !near(gotOther, wantOther ?? null))
      out.push(`${where} o Other ${m.sql}: got ${gotOther}, oracle ${wantOther}`);
    if (!m.additive) continue;
    const pie = data.blocks.find((b) => b.id === `p_${name}`) as PieData | undefined;
    const sliced = new Set((pie?.slices ?? []).map((s) => String(s.key ?? null)));
    const positive = [...groups].filter(([k, x]) => !sliced.has(k) && x.v !== null && x.v > 0);
    const wantPie = await among(positive.map(([k]) => k));
    if (!near(pie?.other?.value, wantPie ?? null))
      out.push(`${where} p Other ${m.sql}: got ${pie?.other?.value}, oracle ${wantPie}`);
    const stack = data.blocks.find((b) => b.id === `s_${name}`) as BarData | undefined;
    if (stack?.axis.kind !== "time") {
      out.push(`${where} s_${name}: no time axis`);
      continue;
    }
    const noRows = await overNoRows(m);
    const unshared = noRows !== 0 && noRows !== null;
    const cells = new Map(
      (
        await oracle.rows(
          `SELECT CAST(day AS VARCHAR) AS d, CAST(region AS VARCHAR) AS g, (${m.sql}) AS v FROM fo_rows r WHERE ${filter} GROUP BY day, region`,
        )
      ).map((r) => [JSON.stringify([String(r.d), String(r.g)]), r.v === null ? null : Number(r.v)]),
    );
    for (const [j, day] of stack.axis.buckets.entries()) {
      if (day < range.start || day >= range.end || stack.series.length === 0) continue;
      const wantTotal = await bucket(m, byDay.get(day));
      if (!near(stack.totals?.[j], wantTotal))
        out.push(`${where} s total ${m.sql} ${day}: got ${stack.totals?.[j]}, oracle ${wantTotal}`);
      const parts = stack.series.map((s) => {
        const key = JSON.stringify([day, String(s.splitValue ?? null)]);
        return cells.has(key) ? (cells.get(key) ?? null) : 0;
      });
      let sum = 0;
      for (const [k, s] of stack.series.entries()) {
        const value = parts[k] ?? null;
        const share =
          unshared || value === null || wantTotal === null || wantTotal === 0
            ? null
            : value / wantTotal;
        sum += s.share?.[j] ?? 0;
        if (!near(s.values[j], value) || !near(s.share?.[j], share))
          out.push(
            `${where} s ${m.sql} ${day} ${s.label}: got ${s.values[j]}/${s.share?.[j]}, oracle ${value}/${share}`,
          );
      }
      const real = parts.reduce((a: number, p) => a + (p ?? 0), 0);
      if (
        !unshared &&
        wantTotal !== null &&
        wantTotal !== 0 &&
        near(real, wantTotal) &&
        Math.abs(sum - 1) > 1e-9
      )
        out.push(`${where} s ${m.sql} ${day}: shares sum ${sum}`);
    }
    const scored = data.blocks.find((b) => b.id === "x") as TableData | undefined;
    const scoredOther = scored?.rows.find((r) => r.kind === "other");
    if (scoredOther !== undefined) {
      const display = (v: unknown) =>
        v === null || (typeof v === "number" && !Number.isFinite(v)) ? "null" : String(Number(v));
      const kept = new Set(
        scored?.rows.filter((r) => r.kind === undefined).map((r) => display(r.keys[0])),
      );
      const scores = (
        await oracle.rows(`SELECT DISTINCT score AS k FROM fo_rows r WHERE ${filter}`)
      )
        .map((r) => r.k)
        .filter((k) => !kept.has(display(k === null ? null : Number(k))));
      const match = (k: unknown) => {
        const v = k === null ? null : Number(k);
        if (v === null) return "score IS NULL";
        if (Number.isNaN(v)) return "isnan(score)";
        if (!Number.isFinite(v)) return `score = CAST('${v > 0 ? "inf" : "-inf"}' AS DOUBLE)`;
        return `score = ${v}`;
      };
      const rows = scores.length === 0 ? "FALSE" : `(${scores.map(match).join(" OR ")})`;
      const raw = total(m, (await evaluate(m, `${filter} AND ${rows}`)).get("null"));
      const want = raw !== null && !Number.isFinite(raw) ? null : raw;
      const got = scoredOther.values[name] ?? null;
      if (!(got === null && !m.additive) && !near(got, want))
        out.push(`${where} x Other ${m.sql}: got ${got}, oracle ${want}`);
    }
  }
  return out;
}

describe("SQL metrics with fallbacks against DuckDB over the same rows", {
  timeout: 600_000,
}, () => {
  for (let seed = FIRST; seed < FIRST + CASES; seed++) {
    it(`case ${seed}`, async () => {
      const c = generate(seed);
      const { root } = await writeProject(project(c));
      await oracle.run(
        `CREATE OR REPLACE TABLE fo_rows AS SELECT * FROM read_csv(${lit(`${root}/data/r.csv`)}, header = true, columns = {'day': 'DATE', 'customer': 'VARCHAR', 'region': 'VARCHAR', 'status': 'VARCHAR', 'amount': 'INTEGER', 'score': 'DOUBLE'})`,
      );
      await oracle.run(`COPY fo_rows TO ${lit(`${root}/data/r.parquet`)} (FORMAT parquet)`);
      const { project: loaded } = await loadAt(root);
      await oracle.run(
        `CREATE OR REPLACE TABLE fo_keys AS SELECT * FROM read_csv(${lit(`${root}/data/keys.csv`)}, header = true, columns = {'customer': 'VARCHAR'})`,
      );
      const config = loaded.config.spec;
      if (config === undefined) throw new Error("invalid hatchmark.yaml");
      const executor = await createDuckDbExecutor({ root, config, threads: 1 });
      const failures: string[] = [];
      const bindings = { seg: c.seg, region: c.region };
      const unshared: string[] = [];
      for (const [name, m] of Object.entries(c.metrics)) {
        const empty = await overNoRows(m);
        if (m.additive && empty !== null && empty !== 0) unshared.push(`s_${name}`);
      }
      unshared.sort();
      try {
        for (const preset of c.presets) {
          const run = await runDashboard(loaded, "d", executor, undefined, {
            ...bindings,
            p: preset,
          });
          expect(
            run.diagnostics.filter(
              (d) => d.severity === "error" || (d.code === "HM4063" && d.severity !== "note"),
            ),
          ).toEqual([]);
          expect(
            run.diagnostics
              .filter((d) => d.code === "HM4063")
              .map((d) => /^block "([^"]+)"/.exec(d.message)?.[1])
              .sort(),
          ).toEqual(
            unshared.filter((id) =>
              run.data?.blocks.some((b) => b.id === id && (b as BarData).series.length > 0),
            ),
          );
          failures.push(...(await check(c, run.data, preset, `preset ${JSON.stringify(preset)}`)));
        }
        const base = await runDashboard(loaded, "d", executor, undefined, bindings);
        const periods = await runPeriodData(
          loaded,
          "d",
          executor,
          base.data as DashboardData,
          undefined,
          bindings,
          SPAN_START,
        );
        const custom = periods.data?.custom;
        if (custom === undefined) throw new Error("no custom range cube");
        const expected: string[] = [];
        for (const [name, m] of Object.entries(c.metrics)) {
          const empty = await overNoRows(m);
          if (!m.additive || (empty !== null && empty !== 0)) expected.push(name);
        }
        expect(custom.presetOnly).toEqual(expected.sort());
        const presetOnly = new Set(custom.presetOnly);
        for (const range of c.ranges) {
          if (range.end > custom.span.end) continue;
          const label = JSON.stringify(range);
          const cube = customRangeDashboard(custom, "p", range);
          failures.push(...(await check(c, cube, range, `cube ${label}`, presetOnly)));
          const bound = await runDashboard(loaded, "d", executor, undefined, {
            ...bindings,
            p: range,
          });
          failures.push(...(await check(c, bound.data, range, `executor ${label}`)));
        }
      } finally {
        await executor.close();
      }
      expect(failures, JSON.stringify({ seed, seg: c.seg, region: c.region })).toEqual([]);
    });
  }
});
