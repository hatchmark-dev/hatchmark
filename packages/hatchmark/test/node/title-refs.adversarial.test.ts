import { readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { renderDashboardBlocks } from "@hatchmark/render/page.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type BlockData,
  type DashboardData,
  type KpiData,
  type SegmentData,
  stateKey,
  type TextData,
  type TextValue,
} from "../../src/compiler/index.js";
import { combinedState, customRangeDashboard } from "../../src/compiler/period-data.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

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

const AS_OF = "2026-06-30";
const REGIONS: Record<string, string[]> = {
  Americas: ["United States", "Canada"],
  Europe: ["Germany", "France"],
  Asia: ["Japan"],
};

function csv(seed: number): string {
  const random = rng(seed);
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)] as T;
  const rows = ["ordered_at,region,country,channel,status,amount,customer"];
  const start = Date.parse("2025-05-01T00:00:00Z");
  const end = Date.parse(`${AS_OF}T23:00:00Z`);
  for (let i = 0; i < 1200; i++) {
    const at = new Date(start + random() * (end - start)).toISOString();
    const roll = random();
    const region = roll < 0.05 ? "" : roll < 0.1 ? null : pick(Object.keys(REGIONS));
    const country = region ? pick(REGIONS[region] ?? []) : pick(["United States", "Japan"]);
    const amount = random() < 0.04 ? "" : (Math.floor(random() * 30000) / 100).toFixed(2);
    rows.push(
      [
        at,
        region === null ? "" : JSON.stringify(region),
        JSON.stringify(country),
        pick(["Email", "Social", "Paid"]),
        pick(["paid", "paid", "paid", "refunded"]),
        amount,
        `c${Math.floor(random() * 60)}`,
      ].join(","),
    );
  }
  return `${rows.join("\n")}\n`;
}

const METRICS = [
  "revenue",
  "orders",
  "customers",
  "refund_rate",
  "us_revenue",
  "us_share",
  "avg_amount",
];
const SQL: Record<string, string> = {
  revenue: "sum(amount) FILTER (WHERE status = 'paid')",
  orders: "count(*)",
  customers: "count(DISTINCT customer) FILTER (WHERE status = 'paid')",
  refund_rate: "count(*) FILTER (WHERE status = 'refunded') / nullif(count(*), 0)",
  us_revenue: "sum(amount) FILTER (WHERE status = 'paid' AND country = 'United States')",
  us_share:
    "sum(amount) FILTER (WHERE status = 'paid' AND country = 'United States') / nullif(sum(amount) FILTER (WHERE status = 'paid'), 0)",
  avg_amount: "avg(amount)",
};
const refs = (m: string) => `{{${m}}} | {{${m}.previous}} | {{${m}.change}} | {{${m}.change_pct}}`;

const DASHBOARD = {
  title: "Titles",
  period: { asOf: AS_OF, range: "last_12_months", compare: "previous_period" },
  filters: [
    {
      type: "period",
      id: "period",
      options: ["last_30_days", "last_90_days", "last_12_months"],
      default: "last_12_months",
    },
    { type: "select", id: "region", label: "Region", column: "region", multiple: true },
    { type: "segment", id: "segments", segments: ["big"] },
  ],
  blocks: [
    ...METRICS.map((m) => ({ type: "kpi", id: `k_${m}`, metric: m })),
    { type: "text", id: "prose", markdown: METRICS.map(refs).join("\n\n") },
    {
      type: "bar",
      id: "by_channel",
      title: METRICS.map(refs).join(" ; "),
      metrics: ["orders"],
      by: "channel",
    },
    {
      type: "bar",
      id: "escaped",
      title: "Write \\{{revenue}} literally",
      metrics: ["orders"],
      by: "channel",
    },
    {
      type: "bar",
      id: "multiline",
      title: "Orders {{\n\n  orders\n\n}}",
      metrics: ["orders"],
      by: "channel",
    },
    {
      type: "table",
      id: "by_region",
      title: "{{us_share}} of {{revenue}}, {{revenue.change_pct}}",
      by: ["region"],
      metrics: ["orders"],
    },
  ],
};

let root: string;
let oracle: Oracle;
let segments: SegmentData;

const quote = (v: string) => `'${v.replaceAll("'", "''")}'`;
const byId = <T extends BlockData>(data: DashboardData, id: string) =>
  data.blocks.find((b) => b.id === id) as T | undefined;

function near(a: unknown, b: unknown): boolean {
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a ?? null) === (b ?? null) || ((a ?? 0) === 0 && (b ?? 0) === 0);
  }
  return Math.abs(Number(a) - Number(b)) <= 1e-9 * Math.max(1, Math.abs(Number(b)));
}

function where(regions: readonly string[], big: boolean): string {
  return [
    regions.length === 0 ? "TRUE" : `region IN (${regions.map(quote).join(", ")})`,
    big ? "amount >= 100" : "TRUE",
  ].join(" AND ");
}

async function expected(filter: string, span: { start: string; end: string }) {
  const [row] = await oracle.rows(
    `SELECT ${Object.entries(SQL)
      .map(([k, v]) => `${v} AS ${k}`)
      .join(
        ", ",
      )} FROM orders WHERE ${filter} AND CAST(timezone('UTC', ordered_at) AS DATE) >= DATE ${quote(span.start)} AND CAST(timezone('UTC', ordered_at) AS DATE) < DATE ${quote(span.end)}`,
  );
  return row ?? {};
}

/** Every block's title values against the text block and the KPI of the same metric. */
function parity(data: DashboardData, label: string): string[] {
  const problems: string[] = [];
  const prose = byId<TextData>(data, "prose")?.values ?? {};
  for (const block of data.blocks) {
    for (const [name, value] of Object.entries(block.titleValues ?? {})) {
      const compared = "previousValue" in value;
      const text = prose[name];
      const same = compared
        ? JSON.stringify(value) === JSON.stringify(text)
        : JSON.stringify(value) ===
          JSON.stringify({
            value: text?.value,
            ...(text?.presetOnly ? { presetOnly: true, singleOnly: text.singleOnly } : {}),
          });
      if (!same) {
        problems.push(
          `${label} ${block.id}.${name}: ${JSON.stringify(value)} != text ${JSON.stringify(prose[name])}`,
        );
      }
      const k = byId<KpiData>(data, `k_${name}`);
      if (k === undefined || value.presetOnly === true) continue;
      const kpi: TextValue = {
        value: k.value,
        ...(k.previousValue === undefined
          ? {}
          : {
              previousValue: k.previousValue,
              change: k.change ?? null,
              changePct: k.changePct ?? null,
            }),
      };
      const fields = compared
        ? (["value", "previousValue", "change", "changePct"] as const)
        : (["value"] as const);
      for (const field of fields) {
        if (!near(value[field], kpi[field])) {
          problems.push(
            `${label} ${block.id}.${name}.${field}: ${value[field]} != KPI ${kpi[field]}`,
          );
        }
      }
    }
  }
  return problems;
}

/** The title values of the bar against SQL over the raw rows, in the window its KPI reads. */
async function againstSql(
  data: DashboardData,
  filter: string,
  label: string,
  skip: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const span = byId<KpiData>(data, "k_orders")?.current;
  if (span === undefined) return [`${label}: no window`];
  const want = await expected(filter, span);
  const got = byId(data, "by_channel")?.titleValues ?? {};
  return METRICS.filter((m) => !skip.has(m) && !near(got[m]?.value, want[m])).map(
    (m) => `${label} ${m}: ${got[m]?.value} != SQL ${want[m]}`,
  );
}

function titleOf(html: string, id: string): string | undefined {
  return html.match(new RegExp(`<h2 id="hm-${id}-t">([^<]*)</h2>`))?.[1];
}

function proseOf(html: string): string[] {
  const body = html.match(/<div class="hm-prose">([\s\S]*?)<\/div>/)?.[1] ?? "";
  return [...body.matchAll(/<p>([\s\S]*?)<\/p>/g)].map((m) => (m[1] ?? "").replace(/<[^>]+>/g, ""));
}

beforeAll(async () => {
  oracle = await Oracle.open();
  const base = { type: "aggregate", table: "orders", time: "ordered_at" };
  const paid = { column: "status", op: "eq", value: "paid" };
  const project = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "titles",
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "data/orders.csv": csv(11),
    "segments/big.yaml": { label: "Big", filters: [{ column: "amount", op: "gte", value: 100 }] },
    "metrics/revenue.yaml": metric(
      { ...base, aggregate: "sum", column: "amount", filters: [paid] },
      {
        type: "currency",
        currency: "USD",
      },
    ),
    "metrics/orders.yaml": metric({ ...base, aggregate: "count" }),
    "metrics/customers.yaml": metric({
      ...base,
      aggregate: "count_distinct",
      column: "customer",
      filters: [paid],
    }),
    "metrics/refunded.yaml": metric({
      ...base,
      aggregate: "count",
      filters: [{ column: "status", op: "eq", value: "refunded" }],
    }),
    "metrics/refund_rate.yaml": metric(
      { type: "ratio", numerator: "refunded", denominator: "orders" },
      { type: "percent" },
    ),
    "metrics/us_revenue.yaml": metric({
      ...base,
      aggregate: "sum",
      column: "amount",
      filters: [paid, { column: "country", op: "eq", value: "United States" }],
    }),
    "metrics/us_share.yaml": metric(
      { type: "ratio", numerator: "us_revenue", denominator: "revenue" },
      { type: "percent" },
    ),
    "metrics/avg_amount.yaml": metric({ ...base, aggregate: "avg", column: "amount" }),
    "dashboards/d.yaml": DASHBOARD,
  });
  root = project.root;
  await oracle.run(
    `CREATE TABLE orders AS SELECT * FROM read_csv(${quote(path.join(root, "data/orders.csv"))}, header = true, columns = {'ordered_at': 'TIMESTAMPTZ', 'region': 'VARCHAR', 'country': 'VARCHAR', 'channel': 'VARCHAR', 'status': 'VARCHAR', 'amount': 'DECIMAL(18,2)', 'customer': 'VARCHAR'})`,
  );
  const built = await buildProject(root);
  expect(built.code, JSON.stringify(built.report)).toBe(0);
  const html = await readFile(path.join(root, "dist", "d", "index.html"), "utf8");
  const json = html.match(
    /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s,
  );
  segments = readSegments(JSON.parse(json?.[1] ?? "{}"));
});

afterAll(async () => {
  oracle?.close();
  await removeProjects();
});

describe("metric references in card titles", () => {
  it("print what the text block and the KPI of the same metric print, in every built state", () => {
    const problems: string[] = [];
    expect(Object.keys(segments.states).length).toBeGreaterThan(4);
    for (const [key, state] of Object.entries(segments.states)) {
      problems.push(...parity(state.data, key));
      for (const [preset, d] of Object.entries(state.periods?.presets ?? {})) {
        problems.push(...parity(d, `${key} ${preset}`));
      }
    }
    expect(problems).toEqual([]);
  });

  it("match SQL over the raw rows for every region, segment and preset", async () => {
    const problems: string[] = [];
    for (const [key, state] of Object.entries(segments.states)) {
      const filter = where(state.select?.region?.map(String) ?? [], state.selected.includes("big"));
      for (const [preset, d] of Object.entries(state.periods?.presets ?? {})) {
        problems.push(...(await againstSql(d, filter, `${key} ${preset}`)));
      }
    }
    expect(problems).toEqual([]);
  });

  it("follow a custom range the page computes, with a dash for a distinct count", async () => {
    const problems: string[] = [];
    for (const [key, state] of Object.entries(segments.states)) {
      const periods = state.periods;
      if (periods?.custom === undefined) {
        problems.push(`${key}: no custom range`);
        continue;
      }
      const filter = where(state.select?.region?.map(String) ?? [], state.selected.includes("big"));
      for (const range of [
        { start: "2026-02-03", end: "2026-03-17" },
        { start: "2026-06-01", end: "2026-06-30" },
      ]) {
        const d = customRangeDashboard(periods.custom, periods.filter, range);
        const label = `${key} ${range.start}..${range.end}`;
        problems.push(...parity(d, label));
        const customers = byId(d, "by_channel")?.titleValues?.customers;
        if (customers?.presetOnly !== true || customers.value !== null) {
          problems.push(`${label}: customers ${JSON.stringify(customers)} is not withheld`);
        }
        problems.push(...(await againstSql(d, filter, label, new Set(["customers"]))));
      }
    }
    expect(problems).toEqual([]);
  });

  it("follow a set of several regions the page combines", async () => {
    const combine = segments.combine;
    if (combine === undefined) throw new Error("no combine data");
    const problems: string[] = [];
    for (const big of [false, true]) {
      for (const regions of [
        ["Americas", "Europe"],
        ["Americas", "Asia", "Europe"],
      ]) {
        const values = (segments.selects?.[0]?.options ?? []).filter((o) =>
          regions.includes(o.key),
        );
        const state = combinedState(
          combine,
          stateKey([[]], big ? "big" : ""),
          { region: regions },
          { region: values.map((o) => o.value) },
        );
        const label = `${regions.join("+")}${big ? " big" : ""}`;
        if (state === undefined) {
          problems.push(`${label}: no state`);
          continue;
        }
        const filter = where(regions, big);
        for (const [preset, d] of Object.entries(state.periods?.presets ?? {})) {
          problems.push(...parity(d, `${label} ${preset}`));
          const customers = byId(d, "by_channel")?.titleValues?.customers;
          const skip = new Set(customers?.presetOnly === true ? ["customers"] : []);
          problems.push(...(await againstSql(d, filter, `${label} ${preset}`, skip)));
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it("read in the page as the text block reads, after a filter change too", () => {
    for (const [key, state] of Object.entries(segments.states)) {
      for (const d of [state.data, ...Object.values(state.periods?.presets ?? {})]) {
        const html = renderDashboardBlocks(d);
        expect(titleOf(html, "by_channel"), key).toBe(proseOf(html).join(" ; "));
        expect(titleOf(html, "by_region"), key).not.toContain("{{");
        expect(titleOf(html, "escaped"), key).toBe("Write {{revenue}} literally");
        expect(titleOf(html, "multiline"), key).toMatch(/^Orders \d[\d,]*$/);
      }
    }
  });
});
