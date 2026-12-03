import path from "node:path";
import type { DashboardData, Series, TimeAxis } from "@hatchmark/render/compiler/dashboard-data.js";
import { type ZoomBlock, type ZoomRange, zoomable, zoomBlock } from "@hatchmark/render/zoom.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadAt, Oracle, removeProjects, run, writeExample } from "./fixture.js";

const SWEEP = process.env.HM_SWEEP === "full";
const TZ = "America/New_York";
const DAY = 86_400_000;
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const addDays = (d: string, n: number) => iso(Date.parse(`${d}T00:00:00Z`) + n * DAY);

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SQL: Record<string, string> = {
  revenue: "sum(amount) FILTER (WHERE status = 'paid')",
  customers: "count(DISTINCT customer_id) FILTER (WHERE status = 'paid')",
  avg_order_value:
    "sum(amount) FILTER (WHERE status = 'paid') / nullif(count(*) FILTER (WHERE status = 'paid'), 0)",
  refund_rate: "(count(*) FILTER (WHERE status = 'refunded'))::DOUBLE / nullif(count(*), 0)",
};

const dashboards = (range: unknown) => ({
  title: "Zoom",
  period: { asOf: "latest_data", range, compare: "none" },
  blocks: [
    {
      type: "line",
      id: "customers_by_region",
      metrics: ["customers"],
      grain: "week",
      split: "region",
    },
    {
      type: "area",
      id: "customers_by_channel",
      metrics: ["customers"],
      grain: "month",
      grains: ["week", "month"],
      split: "channel",
      stack: true,
    },
    { type: "bar", id: "aov", metrics: ["avg_order_value"], grain: "month" },
    { type: "line", id: "refunds", metrics: ["refund_rate", "avg_order_value"], grain: "week" },
    {
      type: "area",
      id: "revenue_share",
      metrics: ["revenue"],
      grain: "month",
      split: "region",
      stack: "percent",
    },
    {
      type: "area",
      id: "customers_by_region_panels",
      metrics: ["customers"],
      grain: "month",
      split: "channel",
      stack: true,
      facet: "region",
    },
  ],
});

let oracle: Oracle;
const pages: [string, DashboardData][] = [];

beforeAll(async () => {
  oracle = await Oracle.open();
  for (const [name, range] of [
    ["fixed", { start: "2025-10-01", end: "2026-10-01" }],
    ["to-date", "last_90_days"],
  ] as const) {
    const root = await writeExample({}, { zoom: dashboards(range) });
    const { project } = await loadAt(root);
    const result = await run(root, project, "zoom");
    if (!result.data) throw new Error(JSON.stringify(result.diagnostics));
    pages.push([name, result.data]);
    if (pages.length === 1) {
      await oracle.run(
        `CREATE TABLE orders AS SELECT *, timezone('${TZ}', ordered_at::TIMESTAMPTZ)::DATE AS day FROM read_csv('${path.join(root, "data", "orders.csv")}')`,
      );
    }
  }
}, 120_000);

afterAll(async () => {
  oracle?.close();
  await removeProjects();
});

const startOf = (axis: TimeAxis, i: number) =>
  i === 0 && (axis.buckets[0] ?? "") < axis.window.start
    ? axis.window.start
    : (axis.buckets[i] ?? "");
const bucketEnd = (axis: TimeAxis, i: number) => axis.buckets[i + 1] ?? axis.window.end;

async function expected(
  series: Series,
  column: string | undefined,
  from: string,
  to: string,
  where = "",
) {
  const split =
    column === undefined || series.splitValue === undefined
      ? ""
      : series.splitValue === null
        ? ` AND ${column} IS NULL`
        : ` AND ${column} = '${String(series.splitValue).replaceAll("'", "''")}'`;
  const [row] = await oracle.rows(
    `SELECT ${SQL[series.metric]} AS v FROM orders WHERE day >= DATE '${from}' AND day < DATE '${to}'${split}${where}`,
  );
  return (row?.v as number | null | undefined) ?? null;
}

const touching = (axis: TimeAxis, range: ZoomRange) => {
  const touched = axis.buckets
    .map((_, i) => i)
    .filter((i) => startOf(axis, i) <= range.to && bucketEnd(axis, i) > range.from);
  return touched.length < 2 || touched.length === axis.buckets.length ? undefined : touched;
};

const close = (a: number | null, b: number | null) =>
  a === null || b === null ? a === b : Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b));

function randomRange(rand: () => number, axis: TimeAxis): ZoomRange {
  const start = axis.buckets[0] ?? axis.window.start;
  const span = Math.round((Date.parse(axis.window.end) - Date.parse(start)) / DAY);
  const a = Math.floor(rand() * (span + 20)) - 10;
  const b = a + Math.floor(rand() * span);
  return { from: addDays(start, a), to: addDays(start, b) };
}

describe("zoom keeps every number as the query computed it", () => {
  it("slices each block to whole buckets and matches SQL per bucket", async () => {
    const rand = seeded(1902);
    let zoomed = 0;
    for (const [name, data] of pages) {
      for (const block of data.blocks.filter(zoomable) as ZoomBlock[]) {
        const splitColumn = splitOf(block.id);
        for (let k = 0; k < (SWEEP ? 60 : 8); k++) {
          const range = randomRange(rand, block.axis);
          const out = zoomBlock(block, range);
          const axis = block.axis;
          const label = `${name} ${block.id} ${range.from}..${range.to}`;
          const grains = block.grains?.options ?? [];
          for (const option of out ? grains : []) {
            const cut = out?.grains?.options.find((o) => o.key === option.key);
            const want = touching(option.axis, range);
            expect(cut?.axis.buckets, `${label} ${option.key}`).toEqual(
              want ? want.map((i) => option.axis.buckets[i]) : option.axis.buckets,
            );
          }
          const touched = touching(axis, range);
          if (!touched) {
            if (grains.some((o) => touching(o.axis, range))) expect(out?.axis, label).toEqual(axis);
            else expect(out, label).toBeUndefined();
            continue;
          }
          if (!out)
            throw new Error(`${name} ${block.id} did not zoom to ${range.from}..${range.to}`);
          zoomed++;
          const first = touched[0] as number;
          expect(out.axis.buckets).toEqual(touched.map((i) => axis.buckets[i]));
          expect(out.axis.window.end).toBe(bucketEnd(axis, touched.at(-1) as number));
          expect(out.axis.window.start).toBe(startOf(axis, first));
          for (const [k2, s] of out.series.entries()) {
            const whole = block.series[k2] as Series;
            for (const [i, value] of s.values.entries()) {
              const at = first + i;
              expect(value).toBe(whole.values[at]);
              const from = i === 0 ? out.axis.window.start : (out.axis.buckets[i] as string);
              const to = out.axis.buckets[i + 1] ?? out.axis.window.end;
              if (value === null) continue;
              const want = await expected(s, splitColumn, from, to);
              expect(
                close(value, want),
                `${name} ${block.id} ${s.key} ${from} ${value} vs ${want}`,
              ).toBe(true);
            }
            expect(s.partial?.map((p) => out.axis.buckets[p.index]) ?? []).toEqual(
              (whole.partial ?? [])
                .filter((p) => p.index >= first && p.index < first + s.values.length)
                .map((p) => axis.buckets[p.index]),
            );
            if (whole.share)
              expect(s.share).toEqual(whole.share.slice(first, first + s.values.length));
          }
          for (const panel of block.facet?.panels ?? []) {
            if (panel.key === undefined) continue;
            const where =
              panel.key === null ? " AND region IS NULL" : ` AND region = '${String(panel.key)}'`;
            const cut = out.facet?.panels.find((p) => p.key === panel.key);
            for (const [k2, s] of (cut?.series ?? []).entries()) {
              expect(s.values).toEqual(
                panel.series[k2]?.values.slice(first, first + s.values.length),
              );
              for (const [i, value] of s.values.entries()) {
                if (value === null) continue;
                const from = i === 0 ? out.axis.window.start : (out.axis.buckets[i] as string);
                const to = out.axis.buckets[i + 1] ?? out.axis.window.end;
                const want = await expected(s, splitColumn, from, to, where);
                expect(close(value, want), `${block.id} ${panel.label} ${s.key} ${from}`).toBe(
                  true,
                );
              }
            }
            for (const [i, total] of (cut?.totals ?? []).entries()) {
              if (total === null) continue;
              const from = i === 0 ? out.axis.window.start : (out.axis.buckets[i] as string);
              const to = out.axis.buckets[i + 1] ?? out.axis.window.end;
              const want = await expected(block.series[0] as Series, undefined, from, to, where);
              expect(close(total, want), `${block.id} ${panel.label} total ${from}`).toBe(true);
            }
          }
          if (block.totals) {
            for (const [i, total] of (out.totals ?? []).entries()) {
              expect(total).toBe(block.totals[first + i]);
              if (total === null || block.series[0]?.splitValue === undefined) continue;
              const from = i === 0 ? out.axis.window.start : (out.axis.buckets[i] as string);
              const to = out.axis.buckets[i + 1] ?? out.axis.window.end;
              const want = await expected(block.series[0] as Series, undefined, from, to);
              expect(close(total, want), `${name} ${block.id} total ${from}`).toBe(true);
            }
          }
        }
      }
    }
    expect(zoomed).toBeGreaterThan(10);
  }, 120_000);
});

const splitOf = (id: string) =>
  dashboards("").blocks.find((b) => b.id === id && "split" in b)?.split as string | undefined;
