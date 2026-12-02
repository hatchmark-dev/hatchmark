import { renderFragment } from "@hatchmark/render/page.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { DashboardData } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, removeProjects, run, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 120_000 });

type Row = { month: string; region: string; channel: string; amount: number };
type Scope = Partial<Omit<Row, "amount">>;

const ORDERS: Row[] = [
  { month: "2026-01", region: "East", channel: "Store", amount: 60 },
  { month: "2026-01", region: "East", channel: "Web", amount: 40 },
  { month: "2026-01", region: "West", channel: "Store", amount: 50 },
  { month: "2026-01", region: "West", channel: "Web", amount: 30 },
  { month: "2026-02", region: "East", channel: "Store", amount: 70 },
  { month: "2026-02", region: "East", channel: "Web", amount: 20 },
  { month: "2026-02", region: "West", channel: "Store", amount: 40 },
  { month: "2026-02", region: "West", channel: "Web", amount: 40 },
];

const PLANS: Record<string, Row[]> = {
  region: [
    { month: "2026-01", region: "East", channel: "", amount: 80 },
    { month: "2026-01", region: "West", channel: "", amount: 100 },
    { month: "2026-02", region: "East", channel: "", amount: 90 },
    { month: "2026-02", region: "West", channel: "", amount: 70 },
  ],
  channel: [
    { month: "2026-01", region: "East", channel: "Store", amount: 50 },
    { month: "2026-01", region: "East", channel: "Web", amount: 30 },
    { month: "2026-01", region: "East", channel: "Phone", amount: 10 },
    { month: "2026-01", region: "West", channel: "Store", amount: 50 },
    { month: "2026-01", region: "West", channel: "Web", amount: 50 },
    { month: "2026-02", region: "East", channel: "Store", amount: 60 },
    { month: "2026-02", region: "East", channel: "Web", amount: 30 },
    { month: "2026-02", region: "West", channel: "Store", amount: 40 },
    { month: "2026-02", region: "West", channel: "Web", amount: 30 },
    { month: "2026-02", region: "West", channel: "Phone", amount: 10 },
  ],
  company: [
    { month: "2026-01", region: "", channel: "", amount: 200 },
    { month: "2026-02", region: "", channel: "", amount: 180 },
  ],
};

const LABELS = { region: "Region plan", channel: "Channel plan", company: "Company plan" };

function sum(rows: Row[], scope: Scope): number {
  return rows
    .filter((r) => Object.entries(scope).every(([k, v]) => r[k as keyof Scope] === v))
    .reduce((a, r) => a + r.amount, 0);
}

const csv = (rows: Row[], columns: (keyof Row)[]) =>
  [
    columns.map((c) => (c === "month" ? "month" : c)).join(","),
    ...rows.map((r) => columns.map((c) => (c === "month" ? `${r.month}-01` : r[c])).join(",")),
  ].join("\n");

async function build(orders: Row[], blocks: unknown[]): Promise<DashboardData> {
  const { root, project } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "oracle",
      sources: {
        orders: { type: "csv", path: "data/orders.csv" },
        region_plan: { type: "csv", path: "data/region_plan.csv" },
        channel_plan: { type: "csv", path: "data/channel_plan.csv" },
        company_plan: { type: "csv", path: "data/company_plan.csv" },
      },
    },
    "data/orders.csv": [
      "day,region,channel,amount",
      ...orders.map((r) => `${r.month}-10,${r.region},${r.channel},${r.amount}`),
      "2026-03-05,North,Store,1",
    ].join("\n"),
    "data/region_plan.csv": csv(PLANS.region ?? [], ["month", "region", "amount"]),
    "data/channel_plan.csv": csv(PLANS.channel ?? [], ["month", "region", "channel", "amount"]),
    "data/company_plan.csv": csv(PLANS.company ?? [], ["month", "amount"]),
    "metrics/revenue.yaml": metric({
      type: "aggregate",
      table: "orders",
      aggregate: "sum",
      column: "amount",
      time: "day",
      targets: Object.entries(LABELS).map(([id, label]) => ({
        id,
        label,
        grain: "month",
        table: `${id}_plan`,
        date: "month",
        value: "amount",
      })),
    }),
    "dashboards/d.yaml": {
      title: "D",
      period: {
        asOf: "2026-03-15",
        range: { start: "2026-01-01", end: "2026-03-01" },
        compare: "none",
      },
      blocks,
    },
  });
  const result = await run(root, project, "d");
  if (!result.data) throw new Error(JSON.stringify(result.diagnostics));
  return result.data;
}

type Mark = "tick" | "rule" | "none";
interface Expected {
  label: string;
  plan: keyof typeof LABELS;
  scope: (position: string) => Scope;
  mark: Mark;
  window?: boolean;
}
interface Case {
  id: string;
  block: Record<string, unknown>;
  positions: string[];
  rows: Expected[];
}

const MONTHS = ["2026-01", "2026-02"];
const REGIONS = ["East", "West"];
const region = (p: string): Scope => ({ region: p });
const month = (p: string): Scope => ({ month: p });
const all = (): Scope => ({});
const category = (rest: Record<string, unknown>) => ({
  type: "bar",
  metrics: ["revenue"],
  by: "region",
  orientation: "vertical",
  sort: { by: "region", order: "asc" },
  ...rest,
});
const monthly = (rest: Record<string, unknown>) => ({
  type: "bar",
  metrics: ["revenue"],
  grain: "month",
  orientation: "vertical",
  ...rest,
});

const FULL: Case[] = [
  {
    id: "unsplit_bars",
    block: category({ stack: false, target: "region" }),
    positions: REGIONS,
    rows: [{ label: "Region plan", plan: "region", scope: region, mark: "tick" }],
  },
  {
    id: "unsplit_stacked",
    block: category({ stack: true, target: "region" }),
    positions: REGIONS,
    rows: [{ label: "Region plan", plan: "region", scope: region, mark: "tick" }],
  },
  {
    id: "split_stacked_total",
    block: category({ split: "channel", stack: true, target: "region" }),
    positions: REGIONS,
    rows: [{ label: "Region plan", plan: "region", scope: region, mark: "tick" }],
  },
  {
    id: "split_grouped_total",
    block: category({ split: "channel", stack: false, target: "region" }),
    positions: REGIONS,
    rows: [{ label: "Region plan", plan: "region", scope: region, mark: "none" }],
  },
  {
    id: "split_percent_total",
    block: category({ split: "channel", stack: "percent", target: "region" }),
    positions: REGIONS,
    rows: [{ label: "Region plan", plan: "region", scope: region, mark: "none" }],
  },
  {
    id: "split_grouped_own",
    block: category({ split: "channel", stack: false, target: "channel" }),
    positions: REGIONS,
    rows: [
      {
        label: "Store Channel plan",
        plan: "channel",
        scope: (p) => ({ region: p, channel: "Store" }),
        mark: "tick",
      },
      {
        label: "Web Channel plan",
        plan: "channel",
        scope: (p) => ({ region: p, channel: "Web" }),
        mark: "tick",
      },
      { label: "Total Channel plan", plan: "channel", scope: region, mark: "none" },
    ],
  },
  {
    id: "split_stacked_own",
    block: category({ split: "channel", stack: true, target: "channel" }),
    positions: REGIONS,
    rows: [
      {
        label: "Store Channel plan",
        plan: "channel",
        scope: (p) => ({ region: p, channel: "Store" }),
        mark: "none",
      },
      {
        label: "Web Channel plan",
        plan: "channel",
        scope: (p) => ({ region: p, channel: "Web" }),
        mark: "none",
      },
      { label: "Total Channel plan", plan: "channel", scope: region, mark: "tick" },
    ],
  },
  {
    id: "window_unsplit",
    block: category({ stack: false, target: "company" }),
    positions: REGIONS,
    rows: [{ label: "Company plan", plan: "company", scope: all, mark: "rule", window: true }],
  },
  {
    id: "window_split_stacked",
    block: category({ split: "channel", stack: true, target: "company" }),
    positions: REGIONS,
    rows: [{ label: "Company plan", plan: "company", scope: all, mark: "rule", window: true }],
  },
  {
    id: "window_split_percent",
    block: category({ split: "channel", stack: "percent", target: "company" }),
    positions: REGIONS,
    rows: [{ label: "Company plan", plan: "company", scope: all, mark: "none", window: true }],
  },
  {
    id: "buckets_unsplit",
    block: monthly({ stack: false, target: "region" }),
    positions: MONTHS,
    rows: [{ label: "Region plan", plan: "region", scope: month, mark: "tick" }],
  },
  {
    id: "buckets_split_stacked",
    block: monthly({ split: "region", stack: true, target: "region" }),
    positions: MONTHS,
    rows: [
      {
        label: "East Region plan",
        plan: "region",
        scope: (p) => ({ month: p, region: "East" }),
        mark: "none",
      },
      {
        label: "West Region plan",
        plan: "region",
        scope: (p) => ({ month: p, region: "West" }),
        mark: "none",
      },
      { label: "Total Region plan", plan: "region", scope: month, mark: "tick" },
    ],
  },
  {
    id: "buckets_split_grouped",
    block: monthly({ split: "region", stack: false, target: "region" }),
    positions: MONTHS,
    rows: [
      {
        label: "East Region plan",
        plan: "region",
        scope: (p) => ({ month: p, region: "East" }),
        mark: "tick",
      },
      {
        label: "West Region plan",
        plan: "region",
        scope: (p) => ({ month: p, region: "West" }),
        mark: "tick",
      },
      { label: "Total Region plan", plan: "region", scope: month, mark: "none" },
    ],
  },
];

const STORE_ONLY: Case[] = [
  {
    id: "single_grouped_own",
    block: category({ split: "channel", stack: false, target: "channel" }),
    positions: REGIONS,
    rows: [
      {
        label: "Channel plan",
        plan: "channel",
        scope: (p) => ({ region: p, channel: "Store" }),
        mark: "tick",
      },
      { label: "Total Channel plan", plan: "channel", scope: region, mark: "none" },
    ],
  },
  {
    id: "single_stacked_own",
    block: category({ split: "channel", stack: true, target: "channel" }),
    positions: REGIONS,
    rows: [
      {
        label: "Channel plan",
        plan: "channel",
        scope: (p) => ({ region: p, channel: "Store" }),
        mark: "tick",
      },
      { label: "Total Channel plan", plan: "channel", scope: region, mark: "none" },
    ],
  },
];

const number = new Intl.NumberFormat("en-US");
const percent = (a: number) => `${Math.round(a * 100)}%`;

function section(html: string, id: string): string {
  const start = html.indexOf(`aria-labelledby="hm-${id}-t"`);
  if (start < 0) throw new Error(`no block ${id}`);
  return html.slice(start, html.indexOf("</section>", start));
}

function tooltip(html: string): { label: string; text: string[]; att?: string[] }[] {
  const json = /<script type="application\/json">(.*?)<\/script>/s.exec(html)?.[1];
  return JSON.parse(json ?? "{}").targets ?? [];
}

function srTable(html: string, caption: string): Record<string, string>[] {
  const at = html.indexOf(`<caption>${caption}</caption>`);
  if (at < 0) return [];
  const table = html.slice(at, html.indexOf("</table>", at));
  const heads = [...table.matchAll(/<th scope="col">(.*?)<\/th>/g)].map((m) => m[1] ?? "");
  const body = table.slice(table.indexOf("<tbody>"));
  return [...body.matchAll(/<tr>(.*?)<\/tr>/g)].map((m) => {
    const cells = [...(m[1] ?? "").matchAll(/<t[hd][^>]*>(.*?)<\/t[hd]>/g)].map((c) => c[1] ?? "");
    const offset = heads.length - cells.length;
    return Object.fromEntries(cells.map((c, i) => [heads[i + offset] ?? "", c]));
  });
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

function svgParts(html: string) {
  const svg = html
    .slice(html.indexOf("<svg"), html.indexOf("</svg>"))
    .replace(/<g class="hm-key">.*?<\/g>/gs, "");
  const plot = /data-hm-plot="([\d.,]+)"/.exec(svg)?.[1]?.split(",").map(Number) ?? [];
  const num = (s: string, a: string) => Number(new RegExp(`${a}="([\\d.-]+)"`).exec(s)?.[1]);
  const rects: Box[] = [...svg.matchAll(/<rect [^>]*class="hm-f-f\d+"[^>]*\/>/g)].map((m) => ({
    x: num(m[0], "x"),
    y: num(m[0], "y"),
    w: num(m[0], "width"),
    h: num(m[0], "height"),
  }));
  const marks = [...svg.matchAll(/<line [^>]*class="hm-target[^"]*"[^>]*\/>/g)].map((m) => ({
    x1: num(m[0], "x1"),
    x2: num(m[0], "x2"),
    y: num(m[0], "y1"),
    dashed: m[0].includes("stroke-dasharray"),
  }));
  return { bottom: plot[3] ?? 0, rects, marks };
}

function check(html: string, c: Case, orders: Row[]): void {
  const block = section(html, c.id);
  const tips = tooltip(block);
  const { bottom, rects, marks } = svgParts(block);
  const drawn = c.rows.filter((r) => r.mark !== "none");
  const ticks = marks.filter((m) => !m.dashed);
  const rules = marks.filter((m) => m.dashed);
  expect(ticks.length, `${c.id} ticks`).toBe(
    drawn.filter((r) => r.mark === "tick").length * c.positions.length,
  );
  expect(rules.length, `${c.id} rules`).toBe(drawn.filter((r) => r.mark === "rule").length);
  for (const row of c.rows) {
    const planned = (p: string) => sum(PLANS[row.plan] ?? [], row.scope(p));
    const actual = (p: string) => sum(orders, row.scope(p));
    const label = row.window ? `${row.label} for the period` : row.label;
    const tip = tips.find((t) => t.label === label);
    expect(tip, `${c.id}: tooltip row ${label}`).toBeDefined();
    c.positions.forEach((p, i) => {
      const goal = row.window ? sum(PLANS[row.plan] ?? [], {}) : planned(p);
      const attained = (row.window ? sum(orders, {}) : actual(p)) / goal;
      expect(tip?.text[i], `${c.id} ${label} goal at ${p}`).toBe(number.format(goal));
      expect(tip?.att?.[i], `${c.id} ${label} attained at ${p}`).toBe(percent(attained));
    });
    if (row.window) {
      const [cells] = srTable(block, `${c.id}: ${label}`);
      expect(cells?.Target).toBe(number.format(sum(PLANS[row.plan] ?? [], {})));
      expect(cells?.Attained).toBe(percent(sum(orders, {}) / sum(PLANS[row.plan] ?? [], {})));
    } else {
      const table = srTable(block, `${c.id}: ${LABELS[row.plan]}`);
      c.positions.forEach((p, i) => {
        expect(table[i]?.[row.label], `${c.id} sr ${row.label} at ${p}`).toBe(
          number.format(planned(p)),
        );
        expect(table[i]?.[`${row.label} attained`]).toBe(percent(actual(p) / planned(p)));
      });
    }
    if (row.mark === "tick") {
      c.positions.forEach((p, i) => {
        const mine = drawn.filter((d) => d.mark === "tick");
        const k = mine.indexOf(row);
        const ordered = [...ticks].sort((a, b) => a.x1 - b.x1);
        const at = ordered[i * mine.length + k];
        if (!at) throw new Error(`${c.id}: no tick for ${row.label} at ${p}`);
        const under = rects.filter((r) => r.x >= at.x1 + 2.8 && r.x + r.w <= at.x2 - 2.8);
        const top = Math.min(...under.map((r) => r.y));
        const ratio = (bottom - at.y) / (bottom - top);
        expect(ratio, `${c.id} tick ${row.label} at ${p}`).toBeCloseTo(planned(p) / actual(p), 2);
      });
    }
    if (row.mark === "rule") {
      const rule = rules[0];
      if (!rule) throw new Error(`${c.id}: no rule`);
      const goal = sum(PLANS[row.plan] ?? [], {});
      c.positions.forEach((p, i) => {
        const band = [...rects].sort((a, b) => a.x - b.x);
        const groups = c.positions.length;
        const per = band.length / groups;
        const under = band.slice(i * per, (i + 1) * per);
        const top = Math.min(...under.map((r) => r.y));
        const ratio = (bottom - rule.y) / (bottom - top);
        expect(ratio, `${c.id} rule against ${p}`).toBeCloseTo(
          goal / sum(orders, { region: p }),
          2,
        );
      });
    }
  }
}

afterAll(removeProjects);

describe("every goal, pace and attainment the chart shows matches the plan and actual rows", () => {
  let full: string;
  let storeOnly: string;
  const storeRows = ORDERS.filter((r) => r.channel === "Store");
  beforeAll(async () => {
    full = renderFragment(
      await build(
        ORDERS,
        FULL.map((c) => ({ id: c.id, title: c.id, ...c.block })),
      ),
    );
    storeOnly = renderFragment(
      await build(
        storeRows,
        STORE_ONLY.map((c) => ({ id: c.id, title: c.id, ...c.block })),
      ),
    );
  });

  it.each(FULL.map((c) => [c.id, c] as const))("%s", (_, c) => check(full, c, ORDERS));
  it.each(STORE_ONLY.map((c) => [c.id, c] as const))("%s", (_, c) =>
    check(storeOnly, c, storeRows),
  );
});
