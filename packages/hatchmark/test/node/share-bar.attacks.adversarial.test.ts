import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type {
  BarData,
  DashboardData,
  DateSpan,
} from "@hatchmark/render/compiler/dashboard-data.js";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { renderFragment } from "@hatchmark/render/index.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runDashboard, type SegmentState } from "../../src/compiler/index.js";
import { customRangeDashboard, type PeriodData } from "../../src/compiler/period-data.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { checkReferences, PROJECT_DEFAULTS, type RangeSpec } from "../../src/spec/index.js";
import { buildProject, loadAt, metric, Oracle, removeProjects, writeProject } from "./fixture.js";
import { periodsOf } from "./periods.oracle.js";

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const FULL = process.env.HM_SWEEP === "full";
const RANGES = Number(process.env.HM_SHARE_RANGES ?? (FULL ? 80 : 16));
const TZ = "America/Los_Angeles";

function rng(seed: number): () => number {
  let s = (seed * 2654435761) >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DAY = 86_400_000;
const addDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const GAP = ["2026-03-10", "2026-03-15"] as const;
const REGIONS = ["North America", "Europe", "Asia-Pacific", "Latin America"];
const METHODS: [string | null, number][] = [
  ["Card", 0.4],
  ["PayPal", 0.22],
  ["Apple Pay", 0.15],
  ["Bank transfer", 0.1],
  [null, 0.07],
  ["", 0.06],
];
const pick = <T>(r: number, table: [T, number][]): T => {
  let acc = 0;
  for (const [v, p] of table) {
    acc += p;
    if (r < acc) return v;
  }
  return (table.at(-1) as [T, number])[0];
};
const q = (v: string | null) => (v === null ? "NULL" : `'${v.replaceAll("'", "''")}'`);

function rows(): string[] {
  const rand = rng(4242);
  const out: string[] = [];
  let id = 1;
  for (let day = "2025-12-28"; day <= "2026-07-02"; day = addDays(day, 1)) {
    if (day >= GAP[0] && day < GAP[1]) continue;
    const n = 3 + Math.floor(rand() * 9);
    for (let i = 0; i < n; i++) {
      const hh = String(Math.floor(rand() * 24)).padStart(2, "0");
      const mm = String(Math.floor(rand() * 60)).padStart(2, "0");
      const at = `${day} ${hh}:${mm}:00`;
      const method = pick(rand(), METHODS);
      const region = REGIONS[Math.floor(rand() * REGIONS.length)] as string;
      const status = rand() < 0.15 ? "refunded" : "paid";
      const amount = (5 + rand() * 300).toFixed(2);
      const fee = (Math.floor(rand() * 7) / 10).toString();
      const rr = rand();
      const reason =
        rr < 0.9
          ? "Reason 01"
          : `Reason ${String(2 + Math.floor((rr - 0.9) * 590)).padStart(2, "0")}`;
      const sr = rand();
      const sign = sr < 0.6 ? "Sales" : sr < 0.9 ? "Refunds" : "Chargebacks";
      const delta = sign === "Sales" ? amount : `-${(Number(amount) * 1.5).toFixed(2)}`;
      const io = id % 2 === 0 ? "In" : "Out";
      const bal = io === "In" ? "12.34" : "-12.34";
      const tie = id % 2 === 0 ? "Beta" : "Alpha";
      const customer = `C${String(Math.floor(rand() * 120)).padStart(3, "0")}`;
      out.push(
        "(" +
          [
            id++,
            `TIMESTAMPTZ '${at} ${TZ}'`,
            q(method),
            q(region),
            q(status),
            amount,
            fee,
            q(reason),
            "'United States'",
            q(sign),
            delta,
            q(io),
            bal,
            q(tie),
            q(customer),
          ].join(", ") +
          ")",
      );
    }
  }
  return out;
}

const on = (
  body: Record<string, unknown>,
  format: unknown = { type: "currency", currency: "USD" },
) => metric({ type: "aggregate", table: "orders", time: "ordered_at", ...body }, format);
const num = { type: "number" };
const METRICS: Record<string, unknown> = {
  revenue: on({
    label: "Revenue",
    aggregate: "sum",
    column: "amount",
    filters: [{ column: "status", op: "eq", value: "paid" }],
  }),
  fees: on({ label: "Fees", aggregate: "sum", column: "fee" }),
  orders: on({ label: "Orders", aggregate: "count" }, num),
  net: on({ label: "Net", aggregate: "sum", column: "delta" }),
  balance: on({ label: "Balance", aggregate: "sum", column: "bal" }),
  net_sql: metric(
    {
      label: "Net SQL",
      type: "sql",
      table: "orders",
      time: "ordered_at",
      sql: "sum(delta)",
      additive: true,
    },
    num,
  ),
  customers: on({ label: "Customers", aggregate: "count_distinct", column: "customer_id" }, num),
  aov: on({ label: "AOV", aggregate: "avg", column: "amount" }),
  biggest: on({ label: "Biggest", aggregate: "max", column: "amount" }),
  per_order: metric(
    { label: "Revenue per order", type: "ratio", numerator: "revenue", denominator: "orders" },
    num,
  ),
  sql_plain: metric(
    {
      label: "SQL plain",
      type: "sql",
      table: "orders",
      time: "ordered_at",
      sql: "sum(amount)",
      additive: false,
    },
    num,
  ),
};
const ORACLE: Record<string, string> = {
  revenue: "coalesce(sum(amount) FILTER (WHERE status = 'paid'), 0)",
  fees: "coalesce(sum(fee), 0)",
  orders: "count(*)",
  net: "coalesce(sum(delta), 0)",
  balance: "coalesce(sum(bal), 0)",
  net_sql: "sum(delta)",
};
const whole = (id: string, m: string, split: string, extra: Record<string, unknown> = {}) => ({
  type: "bar",
  id,
  metrics: [m],
  split,
  ...extra,
});
const WHOLES = [
  whole("w_rev_method", "revenue", "method"),
  whole("w_fee_method", "fees", "method"),
  whole("w_orders_reason", "orders", "reason"),
  whole("w_orders_solo", "orders", "solo"),
  whole("w_net_sign", "net", "sign"),
  whole("w_netsql_sign", "net_sql", "sign"),
  whole("w_bal_io", "balance", "io"),
  whole("w_orders_tie", "orders", "tie"),
  whole("w_orders_groups", "orders", "method", {
    groups: [{ label: "Cards", series: ["Card", "Apple Pay"] }],
  }),
];
const BY_PERCENT = {
  type: "bar",
  id: "c_bal_io",
  metrics: ["balance"],
  by: "solo",
  split: "io",
  stack: "percent",
};
const SPLIT: Record<string, string> = Object.fromEntries(WHOLES.map((w) => [w.id, w.split]));
const METRIC_OF: Record<string, string> = Object.fromEntries(
  WHOLES.map((w) => [w.id, w.metrics[0] as string]),
);
const NONADD = ["customers", "aov", "biggest", "per_order", "sql_plain"];

let oracle: Oracle;
let root: string;
let file: string;
let payload: PeriodData;
let segments: Record<string, SegmentState>;
let built: string;

beforeAll(async () => {
  oracle = await Oracle.open();
  const segmentFiles = {
    "segments/europe.yaml": {
      label: "Europe",
      filters: [{ column: "region", op: "eq", value: "Europe" }],
    },
    "segments/big.yaml": { label: "Big", filters: [{ column: "amount", op: "gte", value: 100 }] },
    "segments/nowhere.yaml": {
      label: "Nowhere",
      filters: [{ column: "region", op: "eq", value: "Antarctica" }],
    },
  };
  const written = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Shares",
      timezone: TZ,
      sources: { orders: { type: "parquet", path: "data/orders.parquet" } },
    },
    ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => [`metrics/${n}.yaml`, m])),
    ...segmentFiles,
    "dashboards/d.yaml": {
      title: "Shares",
      period: { asOf: "2026-06-30", range: { to_date: "year" }, compare: "none" },
      filters: [
        {
          type: "period",
          id: "period",
          options: [
            { to_date: "year" },
            { last: 30, unit: "day" },
            { last_complete: "month" },
            { start: GAP[0], end: GAP[1] },
          ],
          default: { to_date: "year" },
        },
        { type: "segment", id: "seg", segments: ["europe", "big", "nowhere"] },
        { type: "select", id: "region", column: "region" },
      ],
      blocks: [...WHOLES, BY_PERCENT],
    },
  });
  root = written.root;
  await mkdir(path.join(root, "data"), { recursive: true });
  file = path.join(root, "data", "orders.parquet");
  await oracle.run("SET TimeZone = 'UTC'");
  await oracle.run(
    "CREATE TABLE o (order_id INTEGER, ordered_at TIMESTAMPTZ, method VARCHAR, region VARCHAR, status VARCHAR, amount DECIMAL(18,2), fee DOUBLE, reason VARCHAR, solo VARCHAR, sign VARCHAR, delta DECIMAL(18,2), io VARCHAR, bal DECIMAL(18,2), tie VARCHAR, customer_id VARCHAR)",
  );
  const all = rows();
  for (let i = 0; i < all.length; i += 300)
    await oracle.run(`INSERT INTO o VALUES ${all.slice(i, i + 300).join(", ")}`);
  await oracle.run(`COPY o TO '${file}' (FORMAT parquet)`);
  await oracle.run(
    "CREATE TABLE raw AS SELECT *, timezone('" +
      TZ +
      "', ordered_at) AS local FROM read_parquet('" +
      file +
      "')",
  );
  const b = await buildProject(root);
  expect(b.report, JSON.stringify(b.report).slice(0, 2000)).toMatchObject({ ok: true });
  built = await readFile(path.join(root, "dist/d/index.html"), "utf8");
  payload = periodsOf(built) as PeriodData;
  const seg = /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s.exec(built);
  segments = seg ? readSegments(JSON.parse(seg[1] as string)).states : {};
});
afterAll(async () => {
  oracle?.close();
  await removeProjects();
});

function windowSql(span: DateSpan): string {
  const at = (bound: string, op: string) =>
    bound.endsWith("Z")
      ? `ordered_at ${op} TIMESTAMPTZ '${bound}'`
      : `local ${op} TIMESTAMP '${bound}'`;
  return [
    span.startAt ? at(span.startAt, ">=") : `local >= TIMESTAMP '${span.start}'`,
    span.endAt ? at(span.endAt, "<") : `local < TIMESTAMP '${span.end}'`,
  ].join(" AND ");
}

const close = (a: number | null | undefined, e: number | null | undefined) =>
  e === null || e === undefined
    ? a === null || a === undefined
    : typeof a === "number" && Math.abs(a - e) <= 1e-9 * Math.max(1, Math.abs(e));

async function checkData(
  data: DashboardData,
  where: string,
  label: string,
  problems: string[],
  skip: string[] = [],
): Promise<void> {
  const span = data.period.current as DateSpan;
  const win = `${windowSql(span)} AND ${where}`;
  for (const id of Object.keys(SPLIT)) {
    if (skip.includes(id)) continue;
    const b = data.blocks.find((x) => x.id === id) as BarData | undefined;
    const tag = `${label} ${id}`;
    if (b === undefined) {
      problems.push(`${tag}: missing`);
      continue;
    }
    if (b.axis.kind !== "whole") {
      problems.push(`${tag}: axis ${b.axis.kind}`);
      continue;
    }
    const col = SPLIT[id] as string;
    const sql = ORACLE[METRIC_OF[id] as string] as string;
    const parts = await oracle.rows(
      "SELECT " +
        col +
        " AS k, CAST(" +
        sql +
        " AS DOUBLE) AS v FROM raw WHERE " +
        win +
        " GROUP BY " +
        col,
    );
    const [tot] = await oracle.rows(`SELECT CAST(${sql} AS DOUBLE) AS v FROM raw WHERE ${win}`);
    const expected = new Map(parts.map((p) => [JSON.stringify(p.k ?? null), p.v as number | null]));
    const total = (tot?.v ?? null) as number | null;
    const folded = b.series.find((s) => s.key.endsWith("~other"));
    const got = new Map(
      b.series.filter((s) => s !== folded).map((s) => [JSON.stringify(s.splitValue ?? null), s]),
    );
    const rest = [...expected.keys()].filter((k) => !got.has(k));
    const missing = folded === undefined ? rest : [];
    const extra = [...got.keys()].filter((k) => !expected.has(k));
    if (folded !== undefined) {
      const values = rest.map((k) => expected.get(k) ?? null);
      const sum = values.some((v) => v !== null)
        ? values.reduce<number>((a, v) => a + (v ?? 0), 0)
        : null;
      if (
        got.size !== 5 ||
        b.otherParts !== rest.length ||
        folded.label !== `Other (${rest.length} more)`
      )
        problems.push(
          `${tag}: ${got.size} parts and Other of ${b.otherParts} for ${rest.length} folded`,
        );
      if (!close(folded.values[0] ?? null, sum))
        problems.push(`${tag}: Other ${folded.values[0]} vs ${sum}`);
      const floor = Math.min(
        ...[...got.values()].map((s) => s.values[0] ?? Number.NEGATIVE_INFINITY),
      );
      if (values.some((v) => (v ?? Number.NEGATIVE_INFINITY) > floor))
        problems.push(`${tag}: a folded part is larger than a shown one`);
    } else if (parts.length > 5) {
      problems.push(`${tag}: ${parts.length} parts and no Other`);
    }
    if (missing.length || extra.length)
      problems.push(
        tag +
          ": parts missing " +
          missing.join("|") +
          " extra " +
          extra.map((k) => `${k}=${got.get(k)?.values[0]}`).join("|"),
      );
    if (parts.length === 0 && b.series.length === 0) continue;
    if (!close(b.totals?.[0] ?? null, total))
      problems.push(`${tag}: total ${b.totals?.[0]} vs ${total}`);
    for (const [k, s] of got) {
      if (!expected.has(k)) continue;
      const v = expected.get(k) ?? null;
      if (!close(s.values[0] ?? null, v))
        problems.push(`${tag} ${k}: value ${s.values[0]} vs ${v}`);
      const sh = total === null || total === 0 || v === null ? null : v / total;
      if (!close(s.share?.[0] ?? null, sh))
        problems.push(`${tag} ${k}: share ${s.share?.[0]} vs ${sh}`);
    }
    if (b.groups === undefined) {
      const vals = b.series
        .filter((s) => s !== folded)
        .map((s) => s.values[0] ?? Number.NEGATIVE_INFINITY);
      for (let i = 1; i < vals.length; i++)
        if ((vals[i] as number) > (vals[i - 1] as number))
          problems.push(`${tag}: order breaks at ${i}`);
    }
  }
}

function ranges(n: number): [string, string][] {
  const rand = rng(77);
  const span = payload.custom?.span as { start: string; end: string };
  const out: [string, string][] = [
    [GAP[0], GAP[1]],
    [addDays(GAP[0], 1), addDays(GAP[0], 2)],
    [span.start, addDays(span.start, 1)],
    [addDays(span.end, -1), span.end],
    [span.start, span.end],
  ];
  const days = Math.round((Date.parse(span.end) - Date.parse(span.start)) / DAY);
  while (out.length < n) {
    const s = addDays(span.start, Math.floor(rand() * (days - 1)));
    const len = 1 + Math.floor(rand() * (rand() < 0.5 ? 4 : 60));
    const e = addDays(s, len);
    out.push([s, [e, span.end].sort()[0] as string]);
  }
  return out;
}

describe("one bar of shares: adversarial", () => {
  it("non-additive metrics are refused (HM4001) and the blocks left out", async () => {
    const bad = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Bad",
        timezone: TZ,
        sources: { orders: { type: "parquet", path: "data/orders.parquet" } },
      },
      ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => [`metrics/${n}.yaml`, m])),
      "dashboards/bad.yaml": {
        title: "Bad",
        period: { asOf: "2026-06-30", range: { to_date: "year" }, compare: "none" },
        blocks: NONADD.map((m) => whole(`n_${m}`, m, "method")),
      },
    });
    await mkdir(path.join(bad.root, "data"), { recursive: true });
    await oracle.run(
      `COPY o TO '${path.join(bad.root, "data", "orders.parquet")}' (FORMAT parquet)`,
    );
    const { project } = await loadAt(bad.root);
    const found = checkReferences(project)
      .filter((d) => d.file === "dashboards/bad.yaml")
      .map((d) => `${d.code} ${d.pointer}`);
    expect(found.sort()).toEqual(NONADD.map((_, i) => `HM4001 /blocks/${i}/metrics/0`).sort());
  });

  it("presets match the oracle", async () => {
    const problems: string[] = [];
    for (const [key, data] of Object.entries(payload.presets))
      await checkData(data as DashboardData, "TRUE", `preset ${key}`, problems);
    expect(problems.slice(0, 20)).toEqual([]);
  });

  it("segment states match the oracle", async () => {
    const SQL: Record<string, string> = {
      europe: "region = 'Europe'",
      big: "amount >= 100",
      nowhere: "region = 'Antarctica'",
    };
    const [{ n: regions } = { n: 0 }] = await oracle.rows(
      "SELECT count(DISTINCT region) AS n FROM o WHERE region IS NOT NULL AND region <> ''",
    );
    expect(Object.keys(segments).length).toBe(8 * (Number(regions) + 1));
    const problems: string[] = [];
    for (const [key, state] of Object.entries(segments)) {
      const region = state.select?.region ?? [];
      const where =
        [
          ...state.selected.map((k) => SQL[k] as string),
          ...region.map((r) => `region = ${"'" + String(r).replaceAll("'", "''") + "'"}`),
        ].join(" AND ") || "TRUE";
      await checkData(state.data, where, `segment [${key}]`, problems);
    }
    expect(problems.slice(0, 20)).toEqual([]);
  });

  it("the runtime custom-range engine matches the oracle", async () => {
    const custom = payload.custom;
    expect(custom).toBeDefined();
    const problems: string[] = [];
    for (const [start, end] of ranges(RANGES)) {
      const data = customRangeDashboard(custom as NonNullable<PeriodData["custom"]>, "period", {
        start,
        end,
      });
      await checkData(data, "TRUE", `custom ${start}..${end}`, problems, ["w_bal_io"]);
    }
    expect(problems.slice(0, 20)).toEqual([]);
  });

  it("a custom range whose exact DECIMAL total is zero shows no shares, like the SQL path", () => {
    const custom = payload.custom as NonNullable<PeriodData["custom"]>;
    const sql = (Object.values(payload.presets)[0] as DashboardData).blocks.find(
      (b) => b.id === "w_bal_io",
    ) as BarData;
    expect(sql.totals?.[0]).toBe(0);
    expect(sql.series.map((s) => s.share?.[0] ?? null)).toEqual([null, null]);
    for (const id of ["w_bal_io", "c_bal_io"]) {
      const data = customRangeDashboard(custom, "period", {
        start: "2026-03-25",
        end: "2026-04-18",
      });
      const b = data.blocks.find((x) => x.id === id) as BarData;
      for (const s of b.series) expect(s.share?.[0] ?? null).toBeNull();
    }
  });

  const drawn = (many: boolean) => {
    const problems: string[] = [];
    for (const [key, data] of Object.entries(payload.presets)) {
      for (const id of Object.keys(SPLIT)) {
        const b = (data as DashboardData).blocks.find((x) => x.id === id) as BarData | undefined;
        if (b === undefined || b.series.length === 0) continue;
        const html = renderFragment({ ...(data as DashboardData), blocks: [b] });
        for (const m of html.matchAll(
          /<svg[^>]*width="([\d.]+)"[^>]*data-hm-kind="bar"[^>]*>(.*?)<\/svg>/gs,
        )) {
          const width = Number(m[1]);
          const bars = [
            ...(m[2] as string).matchAll(/<rect x="([\d.-]+)" y="0" width="([\d.]+)" height="20"/g),
          ].map((r) => [Number(r[1]), Number(r[2])] as const);
          const tag = `${key} ${id} @${width}`;
          if (many !== (id === "w_orders_reason")) continue;
          const signed = b.series.some((s) => (s.values[0] ?? 0) < 0);
          for (const [x, w] of bars)
            if (x < 0 || x + w > width + 1) problems.push(`${tag}: rect ${x}+${w}`);
          if (!signed)
            for (let i = 1; i < bars.length; i++)
              if (
                (bars[i]?.[0] as number) <
                (bars[i - 1]?.[0] as number) + (bars[i - 1]?.[1] as number) - 1e-9
              )
                problems.push(`${tag}: rect ${i} overlaps the one before`);
          const pcts = [
            ...(m[2] as string).matchAll(/font-size="12" text-anchor="end"[^>]*>([^<]*)%</g),
          ].map((r) => Number((r[1] as string).replace(/,/g, "").replace("\u2212", "-")));
          const shown = b.series.filter((s) => typeof s.share?.[0] === "number").length;
          if (pcts.length !== shown)
            problems.push(`${tag}: ${pcts.length} share texts for ${shown} shares`);
          const sum = pcts.reduce((a, v) => a + v, 0);
          if (
            shown > 0 &&
            b.series.every((s) => (s.values[0] ?? 0) >= 0) &&
            Math.abs(sum - 100) > 0.05 * shown + 1e-9
          )
            problems.push(`${tag}: shown shares add to ${sum}`);
        }
      }
    }
    return problems;
  };

  it("draws every part inside the bar, in key order, with displayed shares near 100%", () => {
    expect(drawn(false).slice(0, 20)).toEqual([]);
  });

  it("keeps every sliver of a many-part bar inside the bar and apart from its neighbours", () => {
    expect(drawn(true).slice(0, 20)).toEqual([]);
  });

  it("folds a many-part bar into five parts and Other, each in its own colour", () => {
    const data = Object.values(payload.presets)[0] as DashboardData;
    const b = data.blocks.find((x) => x.id === "w_orders_reason") as BarData;
    expect(b.series.length).toBe(6);
    expect(b.otherParts).toBeGreaterThan(3);
    const html = renderFragment({ ...data, blocks: [b] });
    const svg = /<svg[^>]*data-hm-kind="bar"[^>]*>(.*?)<\/svg>/s.exec(html)?.[1] ?? "";
    const fills = [
      ...svg.matchAll(/<rect x="[\d.-]+" y="0" width="[\d.]+" height="20"[^>]*class="([^"]+)"/g),
    ].map((r) => r[1]);
    expect(new Set(fills).size).toBe(b.series.length);
  });

  it("build-time SQL for a custom range matches the oracle", async () => {
    const { project } = await loadAt(root);
    const config = project.config.spec;
    if (config === undefined) throw new Error("invalid config");
    const executor = await createDuckDbExecutor({ root, config });
    const problems: string[] = [];
    try {
      for (const [start, end] of ranges(Math.min(RANGES, 8))) {
        const { data } = await runDashboard(project, "d", executor, undefined, {
          period: { start, end } as unknown as RangeSpec,
        });
        if (data === undefined) problems.push(`no data ${start}`);
        else await checkData(data, "TRUE", `sql ${start}..${end}`, problems);
      }
    } finally {
      await executor.close();
    }
    expect(problems.slice(0, 20)).toEqual([]);
  });
});
