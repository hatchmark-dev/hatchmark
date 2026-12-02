import { writeFile } from "node:fs/promises";
import path from "node:path";
import { blockHeading, formatDate, formatSpan } from "@hatchmark/render/index.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BarData, DashboardData, DateSpan, MetricRead } from "../../src/compiler/index.js";
import { runDashboard } from "../../src/compiler/index.js";
import { runPeriodData } from "../../src/compiler/period-build.js";
import { customRangeDashboard } from "../../src/compiler/period-data.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { loadAt, Oracle, removeProjects, run, writeExample } from "./fixture.js";
import {
  clipped,
  ended,
  type Horizon,
  horizonOf,
  localBound,
  type Range,
  readRows,
  throughOf,
  type Window,
  wholeDay,
  windowSpan,
} from "./periods.oracle.js";

const FULL = process.env.HM_SWEEP === "full";
const LATE_CUT = "2026-10-20 15:30:00+00";

let oracle: Oracle;
beforeAll(async () => {
  oracle = await Oracle.open();
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

const lateRevenue = {
  label: "Late revenue",
  type: "aggregate",
  table: "late",
  aggregate: "sum",
  column: "amount",
  filters: [{ column: "status", op: "eq", value: "paid" }],
  time: "ordered_at",
  format: { type: "number" },
  better: "up",
};
const storeCount = {
  label: "Stores",
  type: "aggregate",
  table: "stores",
  aggregate: "count",
  format: { type: "number" },
  better: "up",
};

async function project(timezone: string, dashboard: string, spec: unknown) {
  const root = await writeExample(
    {
      timezone,
      sources: {
        orders: { type: "csv", path: "data/orders.csv", freshness: { column: "ordered_at" } },
        late: { type: "csv", path: "data/late.csv", freshness: { column: "ordered_at" } },
        stores: { type: "csv", path: "data/stores.csv" },
      },
    },
    { [dashboard]: spec },
  );
  const orders = path.join(root, "data", "orders.csv");
  const late = path.join(root, "data", "late.csv");
  await oracle.run(
    `COPY (SELECT * FROM read_csv('${orders}', all_varchar=true) WHERE CAST(ordered_at AS TIMESTAMPTZ) < TIMESTAMPTZ '${LATE_CUT}') TO '${late}' (HEADER)`,
  );
  await writeFile(
    path.join(root, "data", "stores.csv"),
    "store_id,region\n1,Americas\n2,Americas\n3,Europe\n4,Asia Pacific\n5,Europe\n",
  );
  await writeFile(path.join(root, "metrics", "late_revenue.yaml"), JSON.stringify(lateRevenue));
  await writeFile(path.join(root, "metrics", "store_count.yaml"), JSON.stringify(storeCount));
  return { root, files: { revenue: orders, late_revenue: late } as Record<string, string> };
}

function oracleSum(timezone: string) {
  const local = `(CAST(ordered_at AS TIMESTAMPTZ) AT TIME ZONE '${timezone}')`;
  return async (file: string, from?: string, before?: string): Promise<number> => {
    const where = [
      "status = 'paid'",
      ...(from === undefined ? [] : [`${local} >= TIMESTAMP '${from}'`]),
      ...(before === undefined ? [] : [`${local} < TIMESTAMP '${before}'`]),
    ];
    const [row] = await oracle.rows(
      `SELECT coalesce(sum(CAST(amount AS DOUBLE)), 0) AS v FROM read_csv('${file}', all_varchar=true) WHERE ${where.join(" AND ")}`,
    );
    return Number(row?.v);
  };
}

const ANCHORS = { week: "sunday", quarter: "01-01", year: "01-01" };
const dayAfter = (day: string) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

type Expected =
  | { all: true; read: { through: string; throughAt?: string } }
  | { all: false; window: Window };

async function expectedReads(
  root: string,
  tz: string,
  asOf: string,
  range: unknown,
): Promise<Record<string, Expected>> {
  const orders = await readRows(root, tz);
  const late = orders.filter(
    (r) => r.t !== null && r.t < Date.parse(LATE_CUT.replace(" ", "T").replace("+00", "Z")),
  );
  const lateOwn = horizonOf(late, asOf === "latest_common_data" ? "latest_data" : asOf, tz);
  const page = asOf === "latest_common_data" ? lateOwn : horizonOf(orders, asOf, tz);
  const own: Record<string, Horizon> = { revenue: page, late_revenue: lateOwn };
  if (range === "all_time")
    return Object.fromEntries(
      Object.entries(own).map(([m, h]) => [m, { all: true, read: throughOf(h) }]),
    );
  const window = ended(range as Range, page, ANCHORS).current;
  const explicit = typeof range === "object" && range !== null && "start" in range;
  return Object.fromEntries(
    Object.entries(own).map(([m, h]) => [
      m,
      { all: false, window: clipped(window, explicit ? wholeDay(h) : h) },
    ]),
  );
}

const clock = (wall: string) => {
  const h = Number(wall.slice(11, 13));
  return `${h % 12 === 0 ? 12 : h % 12}:${wall.slice(14, 16)} ${h < 12 ? "AM" : "PM"}`;
};

function readText(read: MetricRead, locale: string): string | undefined {
  if (read.empty !== undefined) return undefined;
  const w: DateSpan | undefined = read.window;
  if (w === undefined) {
    if (read.through === undefined) return "all time";
    const day = `through ${formatDate(read.through, locale)}`;
    return read.throughAt === undefined ? day : `${day}, ${clock(read.throughAt)}`;
  }
  return formatSpan(w, locale);
}

async function checkBar(
  data: DashboardData,
  id: string,
  files: Record<string, string>,
  sum: ReturnType<typeof oracleSum>,
  label: string,
  expected?: Record<string, Expected>,
  tz = "America/New_York",
): Promise<string[]> {
  const problems: string[] = [];
  const bar = data.blocks.find((b) => b.id === id) as BarData | undefined;
  if (bar === undefined) return [`${label} ${id}: missing`];
  const reads = bar.reads ?? [];
  const caption = blockHeading(bar, { data } as Parameters<typeof blockHeading>[1]).subtitle;
  const byMetric = new Map<string, number>();
  for (const s of bar.series) {
    const total = s.values.reduce<number>((a, v) => a + (typeof v === "number" ? v : 0), 0);
    byMetric.set(s.metric, (byMetric.get(s.metric) ?? 0) + total);
  }
  for (const [metric, got] of byMetric) {
    const read = reads.find((r) => r.metrics.includes(metric));
    if (read === undefined) {
      problems.push(`${label} ${id} ${metric}: no read`);
      continue;
    }
    const text = readText(read, data.locale);
    if (text !== undefined && !caption.includes(text)) {
      problems.push(`${label} ${id} ${metric}: caption "${caption}" lacks "${text}"`);
    }
    const file = files[metric];
    const want = expected?.[metric];
    if (file === undefined || want === undefined) {
      if (Math.abs(got - 5) > 1e-6) problems.push(`${label} ${id} ${metric}: bars ${got}, want 5`);
      continue;
    }
    const shown = read.window
      ? { window: read.window }
      : { through: read.through, ...(read.throughAt ? { throughAt: read.throughAt } : {}) };
    const named = want.all ? want.read : { window: windowSpan(want.window, tz) };
    if (
      JSON.stringify(shown) !== JSON.stringify(named) &&
      !(read.empty && !want.all && want.window[0] === want.window[1])
    )
      problems.push(
        `${label} ${id} ${metric}: read ${JSON.stringify(shown)}, want ${JSON.stringify(named)}`,
      );
    const value = want.all
      ? await sum(file, undefined, want.read.throughAt ?? dayAfter(want.read.through))
      : want.window[0] === want.window[1]
        ? 0
        : await sum(file, want.window[0], localBound(want.window[1], tz));
    if (Math.abs(got - value) > 1e-6 * Math.max(1, Math.abs(value))) {
      problems.push(`${label} ${id} ${metric}: bars ${got}, SQL ${value}`);
    }
  }
  if (
    reads.length > 1 &&
    reads.some(
      (r) => !caption.includes(r.metrics.map((m) => data.metrics[m]?.label ?? m).join(" and ")),
    )
  ) {
    problems.push(`${label} ${id}: caption "${caption}" does not name each read's metrics`);
  }
  return problems;
}

const BARS = [
  { type: "bar", id: "rev", metrics: ["revenue"], by: "channel" },
  { type: "bar", id: "mixed", metrics: ["revenue", "late_revenue"], by: "channel" },
  { type: "bar", id: "mixed_rev", metrics: ["late_revenue", "revenue"], by: "channel" },
  { type: "bar", id: "late", metrics: ["late_revenue"], by: "channel" },
  { type: "bar", id: "whole", metrics: ["revenue"], split: "channel" },
  { type: "bar", id: "stacked", metrics: ["revenue"], by: "region", split: "channel", stack: true },
  { type: "bar", id: "stores", metrics: ["store_count"], by: "region" },
];

type Scenario = { tz: string; asOf: string; range: unknown };
const NY_RANGES: unknown[] = [
  "last_7_days",
  "last_12_months",
  "month_to_date",
  "quarter_to_date",
  "last_complete_month",
  "last_complete_year",
  "all_time",
  { last: 45, unit: "day" },
];
const TZ_RANGES: unknown[] = [
  "last_7_days",
  { last: 2, unit: "day" },
  "month_to_date",
  "last_complete_month",
  "all_time",
];
const TZ_DAYS: [string, string][] = [
  ["America/Santiago", "2026-09-07"],
  ["America/Santiago", "2026-04-06"],
  ["America/New_York", "2026-03-09"],
  ["America/New_York", "2025-11-03"],
  ["Australia/Lord_Howe", "2026-04-06"],
  ["Pacific/Kiritimati", "latest_data"],
  ["Pacific/Pago_Pago", "latest_data"],
  ["UTC", "latest_data"],
  ["America/New_York", "2026-12-20"],
];
const scenarios: Scenario[] = [
  ...NY_RANGES.map((range) => ({ tz: "America/New_York", asOf: "latest_data", range })),
  ...(FULL ? NY_RANGES : ["last_7_days", "all_time"]).map((range) => ({
    tz: "America/New_York",
    asOf: "latest_common_data",
    range,
  })),
  ...(FULL
    ? TZ_DAYS
    : TZ_DAYS.filter(([tz]) => tz === "America/Santiago" || tz === "Pacific/Kiritimati")
  ).flatMap(([tz, asOf]) =>
    (FULL ? TZ_RANGES : ["last_7_days", "month_to_date"]).map((range) => ({ tz, asOf, range })),
  ),
];

describe("bar captions against SQL over the dates they name", () => {
  it("every bar's metrics sum to SQL over their captioned dates, with sources of different freshness", async () => {
    const problems: string[] = [];
    for (const s of scenarios) {
      const label = `${s.tz} ${s.asOf} ${JSON.stringify(s.range)}`;
      const { root, files } = await project(s.tz, "attack", {
        title: "Attack",
        period: { asOf: s.asOf, range: s.range, compare: "none" },
        blocks: BARS,
      });
      const example = await loadAt(root);
      const result = await run(example.root, example.project, "attack");
      if (result.data === undefined)
        throw new Error(`${label}: ${JSON.stringify(result.diagnostics)}`);
      const expected = await expectedReads(root, s.tz, s.asOf, s.range);
      for (const bar of BARS) {
        problems.push(
          ...(await checkBar(result.data, bar.id, files, oracleSum(s.tz), label, expected, s.tz)),
        );
      }
    }
    expect(problems).toEqual([]);
  }, 600_000);

  it("client-side custom ranges caption and sum the same way", async () => {
    const problems: string[] = [];
    for (const tz of FULL ? ["America/New_York", "America/Santiago"] : ["America/New_York"]) {
      const { root, files } = await project(tz, "explorer", {
        title: "Explorer",
        period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
        filters: [
          {
            type: "period",
            id: "period",
            options: ["last_12_months", "month_to_date", "all_time"],
            default: "last_12_months",
          },
        ],
        blocks: [
          { type: "bar", id: "rev", metrics: ["revenue"], by: "channel" },
          { type: "bar", id: "whole", metrics: ["revenue"], split: "channel" },
          { type: "bar", id: "mixed_rev", metrics: ["late_revenue", "revenue"], by: "channel" },
        ],
      });
      const { project: loaded } = await loadAt(root);
      const config = loaded.config.spec;
      if (config === undefined) throw new Error("invalid hatchmark.yaml");
      const executor = await createDuckDbExecutor({ root, config });
      try {
        const base = await runDashboard(loaded, "explorer", executor);
        if (base.data === undefined) throw new Error(JSON.stringify(base.diagnostics));
        const { data: payload } = await runPeriodData(loaded, "explorer", executor, base.data);
        if (payload?.custom === undefined) throw new Error("no custom range data");
        const ranges = [
          { start: "2026-10-25", end: payload.custom.span.end },
          { start: "2026-09-05", end: "2026-09-08" },
          { start: "2026-10-15", end: "2026-10-25" },
          { start: payload.custom.span.start, end: payload.custom.span.end },
        ];
        for (const range of ranges) {
          const data = customRangeDashboard(payload.custom, payload.filter, range);
          const expected = await expectedReads(root, tz, "latest_data", range);
          for (const id of ["rev", "whole", "mixed_rev"]) {
            problems.push(
              ...(await checkBar(
                data,
                id,
                files,
                oracleSum(tz),
                `${tz} ${range.start}..${range.end}`,
                expected,
                tz,
              )),
            );
          }
        }
      } finally {
        await executor.close();
      }
    }
    expect(problems).toEqual([]);
  }, 600_000);
});
