import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decimalNumber, numberUnscaled } from "../../src/compiler/decimal.js";
import { runPeriodData } from "../../src/compiler/period-build.js";
import { type CustomRangeData, customRangeDashboard } from "../../src/compiler/period-data.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

afterAll(removeProjects);

const FULL = process.env.HM_SWEEP === "full";
const SCALES = FULL ? Array.from({ length: 38 }, (_, s) => s) : [2, 18, 37];
const SEEDS = FULL ? 3 : 1;

function rng(seed: number) {
  let s = seed;
  return () => {
    s = (s * 48271) % 2147483647;
    return s;
  };
}

function digits(next: () => number, n: number) {
  let t = String(1 + (next() % 9));
  while (t.length < n) t += String(next() % 10);
  return BigInt(t);
}

interface Row {
  city: string;
  amount: bigint;
  units: bigint;
  day: string;
}

function rowsFor(seed: number): Row[] {
  const next = rng(seed);
  const rows: Row[] = [];
  const day = (d: number) => `2026-11-${String(d).padStart(2, "0")}`;
  const unit = () =>
    next() % 3 === 0 ? 9007199254740993n + BigInt(next() % 1000) : BigInt(next() % 100000);
  const amount = () => {
    const kind = next() % 4;
    const n = kind === 0 ? 1 + (next() % 15) : kind === 1 ? 16 + (next() % 3) : 19 + (next() % 17);
    return digits(next, n) * (next() % 3 === 0 ? -1n : 1n);
  };
  for (const city of ["Austin", "Boston", "Chicago", "Denver", "El Paso", "Fresno"]) {
    for (let i = 0; i < 12; i++) {
      rows.push({ city, amount: amount(), units: unit(), day: day(1 + (next() % 30)) });
    }
    const x = digits(next, 34);
    const d = 1 + (next() % 30);
    rows.push({ city, amount: x, units: 9007199254740993n, day: day(d) });
    rows.push({ city, amount: -x, units: -9007199254740993n, day: day(d) });
    const e = 1 + (next() % 15);
    rows.push({ city, amount: x, units: 9007199254740995n, day: day(e) });
    rows.push({ city, amount: -x + 1n, units: -9007199254740994n, day: day(e + 15) });
  }
  const big = digits(next, 35);
  const a = digits(next, 34);
  rows.push({ city: "Tie A", amount: a, units: 9007199254740993n, day: day(3) });
  rows.push({ city: "Tie A", amount: big - a, units: 1n, day: day(17) });
  rows.push({ city: "Tie B", amount: big, units: 9007199254740994n, day: day(9) });
  const z = digits(next, 33);
  rows.push({ city: "Zero", amount: z, units: 9007199254740993n, day: day(4) });
  rows.push({ city: "Zero", amount: -z - 7n, units: -9007199254740993n, day: day(20) });
  rows.push({ city: "Zero", amount: 7n, units: 0n, day: day(29) });
  rows.push({ city: "Gamma", amount: 5n, units: 5n, day: "2026-10-30" });
  rows.push({ city: "Gamma", amount: 5n, units: 5n, day: "2026-12-14" });
  return rows;
}

const text = (u: bigint, s: number) => {
  const neg = u < 0n;
  const t = (neg ? -u : u).toString().padStart(s + 1, "0");
  return (neg ? "-" : "") + t.slice(0, t.length - s) + (s > 0 ? `.${t.slice(t.length - s)}` : "");
};

const DASH = {
  title: "Money",
  period: { asOf: "2026-12-15", range: "last_complete_month", compare: "none" },
  filters: [
    {
      type: "period",
      id: "period",
      options: [{ last_complete: "month" }, "all_time"],
      default: { last_complete: "month" },
    },
  ],
  blocks: [
    { type: "kpi", id: "k", metric: "money" },
    { type: "kpi", id: "ku", metric: "units" },
    { type: "bar_list", id: "b", metric: "money", by: "city", limit: 20 },
    { type: "bar_list", id: "bu", metric: "units", by: "city", limit: 20 },
    {
      type: "table",
      id: "t",
      by: ["city"],
      metrics: ["money", "units"],
      percentOfTotal: ["money", "units"],
    },
  ],
};

async function build(scale: number, seed: number) {
  const rows = rowsFor(seed);
  const type = `DECIMAL(38,${scale})`;
  const written = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Attack",
      timezone: "UTC",
      sources: { sales: { type: "parquet", path: "data/sales.parquet" } },
    },
    "metrics/money.yaml": metric({
      type: "aggregate",
      table: "sales",
      time: "sold_at",
      aggregate: "sum",
      column: "amount",
    }),
    "metrics/units.yaml": metric({
      type: "aggregate",
      table: "sales",
      time: "sold_at",
      aggregate: "sum",
      column: "units",
    }),
    "dashboards/d.yaml": DASH,
  });
  await mkdir(path.join(written.root, "data"), { recursive: true });
  const file = path.join(written.root, "data", "sales.parquet");
  const oracle = await Oracle.open();
  const values = rows
    .map((r) => `('${r.city}', '${text(r.amount, scale)}', ${r.units}, '${r.day} 12:00:00')`)
    .join(", ");
  await oracle.run(
    `CREATE TABLE sales AS SELECT city, CAST(a AS ${type}) AS amount, CAST(u AS BIGINT) AS units, CAST(t AS TIMESTAMP) AS sold_at FROM (VALUES ${values}) v(city, a, u, t)`,
  );
  await oracle.run(`COPY sales TO '${file}' (FORMAT parquet)`);
  const config = written.project.config.spec;
  const preset = (await run(written.root, written.project, "d")).data;
  if (config === undefined || preset === undefined) throw new Error("no data");
  const executor = await createDuckDbExecutor({ root: written.root, config });
  let custom: CustomRangeData;
  let filter: string | undefined;
  try {
    const periods = (await runPeriodData(written.project, "d", executor, preset)).data;
    if (periods?.custom === undefined) throw new Error("no custom");
    custom = JSON.parse(JSON.stringify(periods.custom));
    filter = periods.filter;
  } finally {
    await executor.close();
  }
  return { oracle, preset, custom, filter, scale };
}

const blocks = (d: DashboardData) =>
  JSON.parse(
    JSON.stringify(d.blocks.map((b) => ({ ...b, window: undefined, current: undefined }))),
  );

for (const scale of SCALES) {
  for (let seed = 1; seed <= SEEDS; seed++) {
    describe(`DECIMAL(38,${scale}) seed ${seed}`, () => {
      let ctx: Awaited<ReturnType<typeof build>>;
      beforeAll(async () => {
        ctx = await build(scale, seed * 7919 + scale);
      }, 120000);
      afterAll(() => ctx?.oracle.close());

      it("custom range over the preset month equals the preset in every block", () => {
        const custom = customRangeDashboard(ctx.custom, ctx.filter as never, {
          start: "2026-11-01",
          end: "2026-12-01",
        });
        const strip = (d: DashboardData) =>
          blocks(d).map((b: Record<string, unknown>) => ({ ...b, empty: undefined }));
        expect(strip(custom)).toEqual(strip(ctx.preset));
      });

      it("sub-ranges match SQL exactly, ties tie and cancellations are exact", async () => {
        const ranges: [string, string][] = [
          ["2026-11-03", "2026-11-18"],
          ["2026-11-01", "2026-11-16"],
          ["2026-11-10", "2026-12-01"],
          ["2026-10-30", "2026-12-01"],
          ["2026-11-04", "2026-11-05"],
        ];
        for (const [start, end] of ranges) {
          const custom = customRangeDashboard(ctx.custom, ctx.filter as never, { start, end });
          const sql = await ctx.oracle.rows(
            `SELECT city, CAST(sum(amount) AS VARCHAR) AS m, CAST(sum(units) AS VARCHAR) AS u FROM sales WHERE CAST(sold_at AS DATE) >= DATE '${start}' AND CAST(sold_at AS DATE) < DATE '${end}' GROUP BY ALL`,
          );
          const toUnscaled = (t: string, s: number) => {
            const [w, f = ""] = t.split(".");
            return BigInt((w ?? "") + f.padEnd(s, "0"));
          };
          const want = new Map(
            sql.map((r) => [
              String(r.city),
              { m: toUnscaled(String(r.m), ctx.scale), u: BigInt(String(r.u)) },
            ]),
          );
          const bar = custom.blocks.find((b) => b.id === "b") as unknown as {
            rows: { key: string; value: number; rank?: number }[];
          };
          const bu = custom.blocks.find((b) => b.id === "bu") as unknown as {
            rows: { key: string; value: number }[];
          };
          for (const r of bar.rows)
            expect([start, r.key, r.value]).toEqual([
              start,
              r.key,
              decimalNumber(want.get(r.key)?.m ?? 0n, ctx.scale),
            ]);
          for (const r of bu.rows)
            expect([start, r.key, r.value]).toEqual([
              start,
              r.key,
              decimalNumber(want.get(r.key)?.u ?? 0n, 0),
            ]);
          const total = [...want.values()].reduce((a, w) => a + w.m, 0n);
          const k = custom.blocks.find((b) => b.id === "k") as unknown as { value: number };
          expect([start, k.value]).toEqual([start, decimalNumber(total, ctx.scale)]);
          const ta = bar.rows.find((r) => r.key === "Tie A");
          const tb = bar.rows.find((r) => r.key === "Tie B");
          if (
            want.has("Tie A") &&
            want.has("Tie B") &&
            want.get("Tie A")?.m === want.get("Tie B")?.m
          )
            expect(ta?.rank).toBe(tb?.rank);
          const zero = bar.rows.find((r) => r.key === "Zero");
          if (want.get("Zero")?.m === 0n) expect(Object.is(zero?.value, 0)).toBe(true);
        }
      });

      it("every cube cell without text spells its value at the column's scale", () => {
        for (const cube of Object.values(ctx.custom.cubes)) {
          for (const [id, s] of Object.entries(cube.decimals ?? {})) {
            (cube.values[id] ?? []).forEach((v, i) => {
              const t = cube.scaled?.[id]?.[i] ?? null;
              if (v === null || t !== null) return;
              expect(numberUnscaled(v, s)).not.toBeUndefined();
            });
          }
        }
      });
    });
  }
}
