import { readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { renderDashboardBlocks, zoomCard } from "@hatchmark/render/page.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type BlockData,
  type DashboardData,
  type KpiData,
  type SegmentData,
  stateKey,
  type TextData,
} from "../../src/compiler/index.js";
import { combinedState, customRangeDashboard } from "../../src/compiler/period-data.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const SWEEP = process.env.HM_SWEEP === "full";

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x9e3779b9) >>> 0;
    let t = s ^ (s >>> 16);
    t = Math.imul(t, 0x85ebca6b) >>> 0;
    t ^= t >>> 13;
    t = Math.imul(t, 0xc2b2ae35) >>> 0;
    return ((t ^ (t >>> 16)) >>> 0) / 4294967296;
  };
}

const AS_OF = "2026-06-17";
const REGIONS = ["Americas", "Europe", "Asia"];

function ordersCsv(): string {
  const random = rng(4096);
  const rows = ["ordered_at,region,status,amount,customer,tier"];
  const start = Date.parse("2024-11-01T00:00:00Z");
  const end = Date.parse(`${AS_OF}T23:59:00Z`);
  for (let i = 0; i < (SWEEP ? 2500 : 900); i++) {
    const at = new Date(start + random() * (end - start)).toISOString();
    const roll = random();
    const region =
      roll < 0.06 ? '""' : roll < 0.12 ? "" : JSON.stringify(REGIONS[Math.floor(random() * 3)]);
    const status = random() < 0.2 ? "refunded" : "paid";
    const amount = random() < 0.03 ? "" : (Math.floor(random() * 40000) / 100).toFixed(2);
    rows.push(
      [
        at,
        region,
        status,
        amount,
        `c${Math.floor(random() * 80)}`,
        random() < 0.4 ? "A" : "B",
      ].join(","),
    );
  }
  return `${rows.join("\n")}\n`;
}

function balancesCsv(): string {
  const random = rng(911);
  const rows = ["d,region,account,balance,tier"];
  const day = Date.parse("2024-11-01T00:00:00Z");
  for (let t = day; t <= Date.parse(`${AS_OF}T00:00:00Z`); t += 86_400_000) {
    const d = new Date(t).toISOString().slice(0, 10);
    if (random() < 0.15 && d !== AS_OF) continue;
    for (let a = 0; a < 12; a++) {
      const region = a === 0 ? "" : a === 1 ? '""' : JSON.stringify(REGIONS[a % 3]);
      rows.push(
        [
          d,
          region,
          `a${a}`,
          (1000 + Math.floor(random() * 90000) / 100).toFixed(2),
          a % 4 === 0 ? "A" : "B",
        ].join(","),
      );
    }
  }
  return `${rows.join("\n")}\n`;
}

const METRICS = ["revenue", "refund_rate", "balance", "orders"];
const refs = (m: string) => `{{${m}}} | {{${m}.previous}} | {{${m}.change}} | {{${m}.change_pct}}`;
const TITLE = METRICS.map(refs).join(" ; ");
const ALL_PRESETS = [
  "last_7_days",
  "last_30_days",
  "last_90_days",
  "last_12_months",
  "month_to_date",
  "quarter_to_date",
  "year_to_date",
  "last_complete_month",
  "last_complete_quarter",
  "last_complete_year",
  "all_time",
];
const PRESETS = SWEEP
  ? ALL_PRESETS
  : ["last_7_days", "month_to_date", "last_complete_quarter", "all_time"];
const FILTERS = [
  { type: "period", id: "period", options: PRESETS, default: "month_to_date" },
  { type: "select", id: "region", label: "Region", column: "region", multiple: true },
  { type: "segment", id: "segments", segments: ["big"] },
];
const base = (compare: string) => ({
  period: { asOf: AS_OF, range: "month_to_date", compare },
  filters: FILTERS,
});

const FULL = (compare: string) => ({
  title: "Full",
  ...base(compare),
  blocks: [
    ...METRICS.map((m) => ({ type: "kpi", id: `k_${m}`, metric: m })),
    { type: "text", id: "prose", markdown: METRICS.map(refs).join("\n\n") },
    { type: "bar", id: "bar", title: TITLE, metrics: ["orders"], by: "status" },
    { type: "line", id: "trend", title: TITLE, metrics: ["orders"], grain: "day" },
  ],
});
const SOLO = {
  title: "Solo",
  ...base("previous_period"),
  blocks: [{ type: "bar", id: "bar", title: TITLE, metrics: ["orders"], by: "status" }],
};
const SOLO_TEXT = {
  title: "Solo text",
  ...base("previous_period"),
  blocks: [
    { type: "bar", id: "bar", title: TITLE, metrics: ["orders"], by: "status" },
    { type: "text", id: "prose", markdown: METRICS.map(refs).join("\n\n") },
  ],
};

let root: string;
let oracle: Oracle;
const segs: Record<string, SegmentData> = {};
const html: Record<string, string> = {};
const quote = (v: string) => `'${v.replaceAll("'", "''")}'`;
const byId = <T extends BlockData>(data: DashboardData, id: string) =>
  data.blocks.find((b) => b.id === id) as T | undefined;

function near(a: unknown, b: unknown): boolean {
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a ?? null) === (b ?? null) || ((a ?? 0) === 0 && (b ?? 0) === 0);
  }
  return Math.abs(Number(a) - Number(b)) <= 1e-9 * Math.max(1, Math.abs(Number(b)));
}

function where(regions: readonly string[], big: boolean, _table: "orders" | "balances"): string {
  const r =
    regions.length === 0
      ? "TRUE"
      : "(" +
        regions
          .map((v) =>
            v === "" ? "region = ''" : v === "null" ? "region IS NULL" : `region = ${quote(v)}`,
          )
          .join(" OR ") +
        ")";
  return [r, big ? "tier = 'A'" : "TRUE"].join(" AND ");
}

async function sql(
  filter: (t: "orders" | "balances") => string,
  span: { start: string; end: string; endAt?: string },
) {
  const w =
    "ordered_at >= TIMESTAMPTZ " +
    quote(`${span.start} 00:00:00+00`) +
    (span.endAt
      ? ` AND ordered_at <= TIMESTAMPTZ ${quote(`${span.endAt}+00`)}`
      : ` AND ordered_at < TIMESTAMPTZ ${quote(`${span.end} 00:00:00+00`)}`);
  const [o] = await oracle.rows(
    "SELECT sum(amount) FILTER (WHERE status='paid') AS revenue, count(*) AS orders, count(*) FILTER (WHERE status='refunded') / nullif(count(*),0) AS refund_rate FROM orders WHERE " +
      filter("orders") +
      " AND " +
      w,
  );
  const [b] = await oracle.rows(
    "WITH s AS (SELECT max(d) AS d FROM balances WHERE d >= DATE " +
      quote(span.start) +
      " AND d < DATE " +
      quote(span.end) +
      ") SELECT (SELECT d FROM s)::VARCHAR AS at, sum(balance) AS balance FROM balances WHERE d = (SELECT d FROM s) AND " +
      filter("balances"),
  );
  return {
    revenue: o?.revenue === null ? null : Number(o?.revenue),
    orders: Number(o?.orders),
    refund_rate: o?.refund_rate === null ? null : Number(o?.refund_rate),
    balance: b?.balance === null || b?.at === null ? null : Number(b?.balance),
  } as Record<string, number | null>;
}

function parity(data: DashboardData, label: string): string[] {
  const problems: string[] = [];
  const prose = byId<TextData>(data, "prose")?.values ?? {};
  for (const id of ["bar", "trend"]) {
    const tv = byId(data, id)?.titleValues ?? {};
    for (const name of METRICS) {
      const t = tv[name];
      if (JSON.stringify(t) !== JSON.stringify(prose[name])) {
        problems.push(
          label +
            " " +
            id +
            "." +
            name +
            ": title " +
            JSON.stringify(t) +
            " != text " +
            JSON.stringify(prose[name]),
        );
      }
      const k = byId<KpiData>(data, `k_${name}`);
      if (!k || t?.presetOnly) continue;
      for (const f of ["value", "previousValue", "change", "changePct", "changeKind"] as const) {
        const a = (t as Record<string, unknown> | undefined)?.[f];
        const b = (k as unknown as Record<string, unknown>)[f];
        if (typeof a === "string" || typeof b === "string" ? a !== b : !near(a, b)) {
          problems.push(`${label} ${id}.${name}.${f}: title ${a} != KPI ${b}`);
        }
      }
    }
  }
  return problems;
}

async function vsSql(
  data: DashboardData,
  filter: (t: "orders" | "balances") => string,
  label: string,
): Promise<string[]> {
  const problems: string[] = [];
  const tv = byId(data, "bar")?.titleValues ?? {};
  for (const name of METRICS) {
    const k = byId<KpiData>(data, `k_${name}`);
    const t = tv[name];
    if (!k?.current || !t || t.presetOnly) continue;
    const cur = await sql(filter, k.current);
    if (!near(t.value, cur[name]))
      problems.push(
        label +
          " " +
          name +
          ": title " +
          t.value +
          " != SQL " +
          cur[name] +
          " " +
          JSON.stringify(k.current),
      );
    if (k.previous && t.previousValue !== undefined) {
      const prev = await sql(filter, k.previous);
      if (!near(t.previousValue, prev[name])) {
        problems.push(
          label +
            " " +
            name +
            " previous: title " +
            t.previousValue +
            " != SQL " +
            prev[name] +
            " " +
            JSON.stringify(k.previous),
        );
      }
    }
  }
  return problems;
}

const titleOf = (h: string, id: string) =>
  h.match(new RegExp(`<h2 id="hm-${id}-t">([^<]*)</h2>`))?.[1];

beforeAll(async () => {
  oracle = await Oracle.open();
  const ob = { type: "aggregate", table: "orders", time: "ordered_at" };
  const paid = { column: "status", op: "eq", value: "paid" };
  const project = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "title attacks",
      timezone: "UTC",
      sources: {
        orders: { type: "csv", path: "data/orders.csv" },
        balances: { type: "csv", path: "data/balances.csv", snapshot: "d" },
      },
    },
    "data/orders.csv": ordersCsv(),
    "data/balances.csv": balancesCsv(),
    "segments/big.yaml": { label: "Big", filters: [{ column: "tier", op: "eq", value: "A" }] },
    "metrics/revenue.yaml": metric(
      { ...ob, aggregate: "sum", column: "amount", filters: [paid] },
      { type: "currency", currency: "USD" },
    ),
    "metrics/orders.yaml": metric({ ...ob, aggregate: "count" }),
    "metrics/refunded.yaml": metric({
      ...ob,
      aggregate: "count",
      filters: [{ column: "status", op: "eq", value: "refunded" }],
    }),
    "metrics/refund_rate.yaml": metric(
      { type: "ratio", numerator: "refunded", denominator: "orders" },
      { type: "percent" },
    ),
    "metrics/balance.yaml": metric(
      {
        type: "aggregate",
        table: "balances",
        time: "d",
        aggregate: "sum",
        column: "balance",
        over_time: "last",
      },
      { type: "currency", currency: "USD" },
    ),
    "dashboards/full.yaml": FULL("previous_period"),
    "dashboards/fullyear.yaml": { ...FULL("previous_year"), title: "Full year" },
    "dashboards/solo.yaml": SOLO,
    "dashboards/solotext.yaml": SOLO_TEXT,
    "dashboards/kpicmp.yaml": {
      title: "Kpi compare",
      ...base("previous_period"),
      blocks: [
        {
          type: "kpi",
          id: "k_yoy",
          metric: "revenue",
          compare: "previous_year",
          title: "Revenue {{revenue.change_pct}} ({{revenue.previous}} before)",
        },
        {
          type: "kpi",
          id: "k_bal",
          metric: "balance",
          compare: "previous_year",
          title: "Balance {{balance.change_pct}} ({{balance.previous}} before, {{balance.change}})",
        },
        {
          type: "kpi",
          id: "k_rate",
          metric: "refund_rate",
          compare: "previous_year",
          title: "Refunds {{refund_rate.change_pct}} ({{refund_rate.previous}})",
        },
        {
          type: "kpi",
          id: "k_page",
          metric: "orders",
          title: "Orders {{orders.change_pct}} ({{orders.previous}})",
        },
        { type: "text", id: "prose", markdown: "{{revenue.change_pct}} {{revenue.previous}}" },
        {
          type: "bar",
          id: "bar",
          title: "Revenue {{revenue.change_pct}} ({{revenue.previous}})",
          metrics: ["orders"],
          by: "status",
        },
      ],
    },
  });
  root = project.root;
  await oracle.run(
    "CREATE TABLE orders AS SELECT * FROM read_csv(" +
      quote(path.join(root, "data/orders.csv")) +
      ", header = true, columns = {'ordered_at': 'TIMESTAMPTZ', 'region': 'VARCHAR', 'status': 'VARCHAR', 'amount': 'DECIMAL(18,2)', 'customer': 'VARCHAR', 'tier': 'VARCHAR'})",
  );
  await oracle.run(
    "CREATE TABLE balances AS SELECT * FROM read_csv(" +
      quote(path.join(root, "data/balances.csv")) +
      ", header = true, columns = {'d': 'DATE', 'region': 'VARCHAR', 'account': 'VARCHAR', 'balance': 'DECIMAL(18,2)', 'tier': 'VARCHAR'})",
  );
  const built = await buildProject(root);
  expect(built.code, JSON.stringify(built.report)).toBe(0);
  for (const d of ["full", "fullyear", "solo", "solotext", "kpicmp"]) {
    html[d] = await readFile(path.join(root, "dist", d, "index.html"), "utf8");
    const json = html[d].match(
      /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s,
    );
    segs[d] = readSegments(JSON.parse(json?.[1] ?? "{}"));
  }
});

afterAll(async () => {
  oracle?.close();
  await removeProjects();
});

function regionsOf(state: { select?: Record<string, unknown[]> }): string[] {
  return (state.select?.region ?? []).map((v) => (v === null ? "null" : String(v)));
}

describe("card title references under attack", () => {
  it("title-only metrics format as the text block formats them", () => {
    const a = titleOf(html.solo ?? "", "bar");
    const b = titleOf(html.solotext ?? "", "bar");
    const diffs: string[] = [];
    for (const [key, st] of Object.entries(segs.solo?.states ?? {})) {
      const other = segs.solotext?.states[key];
      for (const [pr, d] of Object.entries(st.periods?.presets ?? {})) {
        const o = other?.periods?.presets?.[pr];
        const x = titleOf(renderDashboardBlocks(d), "bar");
        const y = o && titleOf(renderDashboardBlocks(o), "bar");
        if (x !== y) diffs.push(`${key} ${pr}: ${x} != ${y}`);
      }
    }
    expect(a).toBe(b);
    expect(diffs).toEqual([]);
  });

  it("a KPI's title equals its tile in every state, preset, custom range and combined select", async () => {
    const s = segs.kpicmp as SegmentData;
    const problems: string[] = [];
    const kpis = [
      ["k_yoy", "revenue"],
      ["k_bal", "balance"],
      ["k_rate", "refund_rate"],
      ["k_page", "orders"],
    ] as const;
    let sqlChecks = 0;
    const check = (d: DashboardData, label: string) => {
      for (const [id, m] of kpis) {
        const k = byId<KpiData>(d, id);
        const t = k?.titleValues?.[m];
        if (!k || !t) {
          problems.push(`${label} ${id} missing`);
          continue;
        }
        if (t.presetOnly || k.presetOnly) {
          if (!(t.presetOnly && k.presetOnly)) {
            problems.push(`${label} ${id} presetOnly title ${t.presetOnly} KPI ${k.presetOnly}`);
          }
          continue;
        }
        for (const f of ["value", "previousValue", "change", "changePct", "changeKind"] as const) {
          const a = (t as unknown as Record<string, unknown>)[f];
          const b = (k as unknown as Record<string, unknown>)[f];
          if (typeof a === "string" || typeof b === "string" ? a !== b : !near(a, b)) {
            problems.push(`${label} ${id}.${f}: title ${a} != KPI ${b}`);
          }
        }
      }
      const bar = byId(d, "bar")?.titleValues?.revenue;
      const prose = byId<TextData>(d, "prose")?.values?.revenue;
      if (JSON.stringify(bar) !== JSON.stringify(prose)) {
        problems.push(`${label} bar ${JSON.stringify(bar)} != text ${JSON.stringify(prose)}`);
      }
    };
    const yearBefore = (at: string) => {
      if (at.slice(5, 10) === "02-29") throw new Error(`no year-before day for ${at}`);
      return `${Number(at.slice(0, 4)) - 1}${at.slice(4)}`;
    };
    const vs = async (
      d: DashboardData,
      regions: string[],
      big: boolean,
      label: string,
      range?: { start: string; end: string },
    ) => {
      check(d, label);
      const f = (t: "orders" | "balances") => where(regions, big, t);
      for (const [id, m] of kpis.slice(0, 3)) {
        const k = byId<KpiData>(d, id);
        const t = k?.titleValues?.[m];
        if (!k?.current || !t || t.presetOnly) continue;
        if (range && (k.current.start !== range.start || k.current.end > range.end)) {
          problems.push(
            `${label} ${id} current ${JSON.stringify(k.current)} is not the picked range`,
          );
        }
        sqlChecks++;
        const prev = await sql(f, {
          start: yearBefore(k.current.start),
          end: yearBefore(k.current.end),
          ...(k.current.endAt ? { endAt: yearBefore(k.current.endAt) } : {}),
        });
        if (!near(t.previousValue, prev[m])) {
          problems.push(
            `${label} ${id} previous: title ${t.previousValue} != SQL ${prev[m]} ${JSON.stringify(k.previous)}`,
          );
        }
      }
    };
    const ranges = [
      { start: "2026-06-01", end: "2026-06-18" },
      { start: "2026-02-10", end: "2026-04-03" },
      { start: "2025-11-15", end: "2026-01-20" },
    ];
    for (const [key, st] of Object.entries(s.states)) {
      const regions = regionsOf(st as never);
      const big = st.selected.includes("big");
      check(st.data, `${key} default`);
      for (const [p, d] of Object.entries(st.periods?.presets ?? {})) {
        await vs(d, regions, big, `${key} ${p}`);
      }
      if (!st.periods?.custom) continue;
      for (const range of ranges) {
        const d = customRangeDashboard(st.periods.custom, st.periods.filter, range);
        await vs(d, regions, big, `${key} ${range.start}`, range);
      }
    }
    const combine = s.combine;
    if (combine === undefined) throw new Error("no combine");
    for (const big of [false, true]) {
      for (const regions of [
        ["Americas", "Europe"],
        ["Americas", "Asia", "Europe"],
      ]) {
        const values = (s.selects?.[0]?.options ?? []).filter((o) => regions.includes(o.key));
        const st = combinedState(
          combine,
          stateKey([[]], big ? "big" : ""),
          { region: regions },
          { region: values.map((o) => o.value) },
        );
        const label = regions.join("+") + (big ? " big" : "");
        if (!st) {
          problems.push(`${label} no state`);
          continue;
        }
        for (const [p, d] of Object.entries(st.periods?.presets ?? {})) {
          await vs(d, regions, big, `${label} ${p}`);
        }
        if (!st.periods?.custom) continue;
        for (const range of ranges) {
          const d = customRangeDashboard(st.periods.custom, st.periods.filter, range);
          await vs(d, regions, big, `${label} ${range.start}`, range);
        }
      }
    }
    const first = Object.values(s.states)[0]?.periods?.presets?.month_to_date;
    expect(
      byId<KpiData>(first as DashboardData, "k_yoy")?.titleValues?.revenue?.previousValue,
    ).not.toBe(byId(first as DashboardData, "bar")?.titleValues?.revenue?.previousValue);
    expect(sqlChecks).toBeGreaterThan(SWEEP ? 400 : 100);
    expect(problems.slice(0, 30)).toEqual([]);
  });

  it("zoomed card keeps the read title of every state and preset", () => {
    const s = segs.full as SegmentData;
    let n = 0;
    for (const [key, st] of Object.entries(s.states)) {
      for (const dd of [st.data, ...Object.values(st.periods?.presets ?? {})]) {
        const h = renderDashboardBlocks(dd);
        const want = titleOf(h, "trend");
        const json = h
          .split('<script type="application/json" data-hm-zoom>')[1]
          ?.split("</script>")[0];
        if (!json) continue;
        const payload = JSON.parse(json);
        const axis = payload.block.axis;
        const b = axis.buckets ?? [];
        if (b.length < 3) continue;
        const zoomed = zoomCard(payload, { from: b[1], to: b[b.length - 2] } as never);
        n++;
        expect(titleOf(zoomed, "trend"), key).toBe(want);
        expect(zoomed.includes("{{"), key).toBe(false);
      }
    }
    expect(n).toBeGreaterThan(10);
  });

  for (const d of ["full", "fullyear"]) {
    it(`${d}: title = text = KPI in every state and preset`, () => {
      const problems: string[] = [];
      const s = segs[d] as SegmentData;
      for (const [key, st] of Object.entries(s.states)) {
        problems.push(...parity(st.data, `${key} default`));
        for (const [p, dd] of Object.entries(st.periods?.presets ?? {}))
          problems.push(...parity(dd, `${key} ${p}`));
      }
      expect(problems.slice(0, 40)).toEqual([]);
    });

    it(`${d}: title = SQL in every state and preset`, async () => {
      const problems: string[] = [];
      const s = segs[d] as SegmentData;
      for (const [key, st] of Object.entries(s.states)) {
        const f = (t: "orders" | "balances") =>
          where(regionsOf(st as never), st.selected.includes("big"), t);
        for (const [p, dd] of Object.entries(st.periods?.presets ?? {}))
          problems.push(...(await vsSql(dd, f, `${key} ${p}`)));
      }
      expect(problems.slice(0, 40)).toEqual([]);
    });

    it(`${d}: custom ranges and combined multi-select`, async () => {
      const problems: string[] = [];
      const s = segs[d] as SegmentData;
      const ranges = [
        { start: "2026-06-01", end: "2026-06-18" },
        { start: "2026-06-10", end: "2026-06-11" },
        { start: "2025-12-29", end: "2026-02-02" },
        { start: "2024-11-01", end: "2026-06-18" },
      ];
      for (const [key, st] of Object.entries(s.states)) {
        if (!st.periods?.custom) {
          problems.push(`${key}: no custom`);
          continue;
        }
        const f = (t: "orders" | "balances") =>
          where(regionsOf(st as never), st.selected.includes("big"), t);
        for (const range of ranges) {
          const dd = customRangeDashboard(st.periods.custom, st.periods.filter, range);
          const label = `${key} ${range.start}..${range.end}`;
          problems.push(...parity(dd, label), ...(await vsSql(dd, f, label)));
        }
      }
      const combine = s.combine;
      if (combine === undefined) throw new Error("no combine");
      for (const big of [false, true]) {
        for (const regions of [
          ["Americas", "Europe"],
          ["Americas", "Asia", "Europe"],
        ]) {
          const values = (s.selects?.[0]?.options ?? []).filter((o) => regions.includes(o.key));
          const st = combinedState(
            combine,
            stateKey([[]], big ? "big" : ""),
            { region: regions },
            { region: values.map((o) => o.value) },
          );
          if (!st) {
            problems.push(`${regions} no state`);
            continue;
          }
          const f = (t: "orders" | "balances") => where(regions, big, t);
          for (const [p, dd] of Object.entries(st.periods?.presets ?? {})) {
            const label = `${regions.join("+") + (big ? " big" : "")} ${p}`;
            problems.push(...parity(dd, label), ...(await vsSql(dd, f, label)));
          }
          if (st.periods?.custom) {
            const dd = customRangeDashboard(
              st.periods.custom,
              st.periods.filter,
              ranges[0] as never,
            );
            const label = `${regions.join("+") + (big ? " big" : "")} custom`;
            problems.push(...parity(dd, label), ...(await vsSql(dd, f, label)));
          }
        }
      }
      expect(problems.slice(0, 40)).toEqual([]);
    });

    it(`${d}: rendered titles never leak braces and equal the prose`, () => {
      const s = segs[d] as SegmentData;
      for (const [key, st] of Object.entries(s.states)) {
        for (const dd of [st.data, ...Object.values(st.periods?.presets ?? {})]) {
          const h = renderDashboardBlocks(dd);
          const prose = [
            ...(h.match(/<div class="hm-prose">([\s\S]*?)<\/div>/)?.[1] ?? "").matchAll(
              /<p>([\s\S]*?)<\/p>/g,
            ),
          ].map((m) => (m[1] ?? "").replace(/<[^>]+>/g, ""));
          expect(titleOf(h, "bar"), key).toBe(prose.join(" ; "));
          expect(h.includes("{{"), key).toBe(false);
        }
      }
    });
  }
});
