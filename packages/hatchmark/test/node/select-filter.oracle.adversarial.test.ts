import { readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type BlockData,
  type DashboardData,
  type KpiData,
  type PeriodData,
  type SegmentData,
  stateKey,
} from "../../src/compiler/index.js";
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
const STATES = ["CA", "California", "ca", "TX", "Texas", "NY", "Atlantis", "", null];
const CHANNELS = ["Email", "Social", "Paid", "", null];

function csv(seed: number): string {
  const random = rng(seed);
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)] as T;
  const cell = (v: string | null) => (v === null ? "" : JSON.stringify(v));
  const rows = ["ordered_at,state,channel,status,amount,customer"];
  const start = Date.parse("2025-05-01T00:00:00Z");
  const end = Date.parse(`${AS_OF}T23:00:00Z`);
  for (let i = 0; i < 900; i++) {
    const at = new Date(start + random() * (end - start)).toISOString();
    const state = pick(STATES);
    const channel = pick(CHANNELS);
    const status = pick(["paid", "paid", "paid", "refunded"]);
    const amount = random() < 0.04 ? "" : (Math.floor(random() * 30000) / 100).toFixed(2);
    rows.push(
      [at, cell(state), cell(channel), status, amount, `c${Math.floor(random() * 40)}`].join(","),
    );
  }
  rows.push(["2026-06-01T10:00:00Z", '"Atlantis"', '"Email"', "paid", "5.00", "c1"].join(","));
  return `${rows.join("\n")}\n`;
}

const PERIOD = { asOf: AS_OF, range: "last_12_months", compare: "previous_period" };
const PRESETS = {
  type: "period",
  id: "period",
  options: ["last_30_days", "last_90_days", "last_12_months"],
  default: "last_12_months",
  custom: false,
};
const KPIS = ["revenue", "orders", "customers", "refund_rate", "avg_amount"].map((m) => ({
  type: "kpi",
  id: `k_${m}`,
  metric: m,
}));
const BLOCKS = [
  ...KPIS,
  { type: "bar", id: "by_channel", metrics: ["revenue"], by: "channel" },
  { type: "table", id: "by_state", by: ["state"], metrics: ["revenue", "customers"] },
];
const MAP_BLOCKS = [
  ...KPIS,
  { type: "map", id: "states", geo: "us-states", region: "state", value: "revenue" },
];

const CHANNEL = (extra: Record<string, unknown> = {}) => ({
  type: "select",
  id: "channel",
  label: "Channel",
  column: "channel",
  ...extra,
});
const STATE = (extra: Record<string, unknown> = {}) => ({
  type: "select",
  id: "state",
  column: "state",
  ...extra,
});

const CHANNEL_OPTIONS = ["Email", "Paid", "Social"];
const slug = (o: string) => o.toLowerCase().replace(" ", "_");
const STATE_OPTIONS = ["Atlantis", "California", "New York", "Texas"];

const dashboard = (filters: unknown[], blocks: unknown[] = BLOCKS) => ({
  title: "D",
  period: PERIOD,
  filters,
  blocks,
});

const DASHBOARDS: Record<string, unknown> = {
  d: dashboard([PRESETS, CHANNEL()]),
  ...Object.fromEntries(
    CHANNEL_OPTIONS.map((o) => [`d_${slug(o)}`, dashboard([PRESETS, CHANNEL({ default: o })])]),
  ),
  m: dashboard([STATE({ default: "CA" })], MAP_BLOCKS),
  ...Object.fromEntries(
    STATE_OPTIONS.map((o) => [`m_${slug(o)}`, dashboard([STATE({ default: o })], MAP_BLOCKS)]),
  ),
  multi: dashboard([CHANNEL({ multiple: true, default: ["Social", "Email"] })]),
  multi_every: dashboard([CHANNEL({ multiple: true, default: ["Social", "Paid", "Email"] })]),
  both: dashboard([
    PRESETS,
    CHANNEL({ default: "Paid" }),
    { type: "segment", id: "segments", segments: ["big"] },
  ]),
  both_big_social: dashboard([
    PRESETS,
    CHANNEL({ default: "Social" }),
    { type: "segment", id: "segments", segments: ["big"], default: ["big"] },
  ]),
  two: dashboard([CHANNEL(), STATE()], KPIS),
};

const SQL: Record<string, string> = {
  revenue: "coalesce(sum(amount) FILTER (WHERE status = 'paid'), 0)",
  orders: "count(*)",
  customers: "count(DISTINCT customer)",
  refund_rate: "count(*) FILTER (WHERE status = 'refunded') / nullif(count(*), 0)",
  avg_amount: "avg(amount)",
};

let root: string;
let oracle: Oracle;
const pages = new Map<string, string>();

function embedded<T>(html: string, attr: string): T | undefined {
  const m = html.match(
    new RegExp(`<script type="application/json" ${attr}[^>]*>(.*?)</script>`, "s"),
  );
  if (!m) return undefined;
  const parsed = JSON.parse(m[1] ?? "null");
  return (attr === "data-hm-segments" ? readSegments(parsed) : parsed) as T;
}

const states = (name: string) => {
  const data = embedded<SegmentData>(pages.get(name) ?? "", "data-hm-segments");
  if (data === undefined) throw new Error(`no filter states in ${name}`);
  return data;
};

const kpi = (data: DashboardData, id: string) =>
  data.blocks.find((b): b is KpiData => b.id === id && b.type === "kpi");

const quote = (v: string) => `'${v.replaceAll("'", "''")}'`;

async function expected(where: string, span: { start: string; end: string }) {
  const [row] = await oracle.rows(
    `SELECT ${Object.entries(SQL)
      .map(([k, v]) => `${v} AS ${k}`)
      .join(
        ", ",
      )} FROM orders WHERE ${where} AND CAST(ordered_at AS DATE) >= DATE ${quote(span.start)} AND CAST(ordered_at AS DATE) < DATE ${quote(span.end)}`,
  );
  return row ?? {};
}

function near(a: unknown, b: unknown): boolean {
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a ?? null) === (b ?? null) || ((a ?? 0) === 0 && (b ?? 0) === 0);
  }
  return Math.abs(Number(a) - Number(b)) <= 1e-9 * Math.max(1, Math.abs(Number(b)));
}

async function checkKpis(data: DashboardData, where: string, label: string): Promise<string[]> {
  const span = kpi(data, "k_orders")?.current;
  if (span === undefined) return [`${label}: no window`];
  const want = await expected(where, span);
  const problems: string[] = [];
  for (const m of Object.keys(SQL)) {
    const got = kpi(data, `k_${m}`)?.value;
    if (!near(got, want[m])) problems.push(`${label} ${m}: ${got} != ${want[m]}`);
  }
  return problems;
}

const blocksOf = (blocks: BlockData[]) => JSON.parse(JSON.stringify(blocks));

beforeAll(async () => {
  oracle = await Oracle.open();
  const base = { type: "aggregate", table: "orders", time: "ordered_at" };
  const project = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "select",
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "data/orders.csv": csv(7),
    "segments/big.yaml": { label: "Big", filters: [{ column: "amount", op: "gte", value: 100 }] },
    "metrics/revenue.yaml": metric({
      ...base,
      aggregate: "sum",
      column: "amount",
      filters: [{ column: "status", op: "eq", value: "paid" }],
    }),
    "metrics/orders.yaml": metric({ ...base, aggregate: "count" }),
    "metrics/customers.yaml": metric({ ...base, aggregate: "count_distinct", column: "customer" }),
    "metrics/refunded.yaml": metric({
      ...base,
      aggregate: "count",
      filters: [{ column: "status", op: "eq", value: "refunded" }],
    }),
    "metrics/refund_rate.yaml": metric(
      { type: "ratio", numerator: "refunded", denominator: "orders" },
      { type: "percent" },
    ),
    "metrics/avg_amount.yaml": metric({ ...base, aggregate: "avg", column: "amount" }),
    ...Object.fromEntries(
      Object.entries(DASHBOARDS).map(([name, spec]) => [`dashboards/${name}.yaml`, spec]),
    ),
  });
  root = project.root;
  await oracle.run(
    `CREATE TABLE orders AS SELECT * FROM read_csv(${quote(path.join(root, "data/orders.csv"))}, header = true, columns = {'ordered_at': 'TIMESTAMPTZ', 'state': 'VARCHAR', 'channel': 'VARCHAR', 'status': 'VARCHAR', 'amount': 'DECIMAL(18,2)', 'customer': 'VARCHAR'})`,
  );
  const built = await buildProject(root);
  expect(built.code, JSON.stringify(built.report)).toBe(0);
  for (const name of Object.keys(DASHBOARDS)) {
    pages.set(name, await readFile(path.join(root, "dist", name, "index.html"), "utf8"));
  }
});

afterAll(async () => {
  oracle?.close();
  await removeProjects();
});

describe("select filter states", () => {
  it("offers every value of the column, leaving out nulls and empty text", () => {
    const data = states("d");
    expect(data.selects?.map((s) => [s.id, s.options.map((o) => o.key)])).toEqual([
      ["channel", CHANNEL_OPTIONS],
    ]);
    expect(Object.keys(data.states).sort()).toEqual(
      [[], ...CHANNEL_OPTIONS.map((o) => [o])].map((k) => stateKey([k], "")).sort(),
    );
  });

  it("gives each value the numbers a build with that default gives", () => {
    const all = states("d");
    for (const option of CHANNEL_OPTIONS) {
      const key = stateKey([[option]], "");
      const own = states(`d_${slug(option)}`).states[key];
      const state = all.states[key];
      expect(own, option).toBeDefined();
      expect(blocksOf(state?.data.blocks ?? []), option).toEqual(blocksOf(own?.data.blocks ?? []));
      const presets = (p: PeriodData | undefined) =>
        Object.fromEntries(
          Object.entries(p?.presets ?? {}).map(([k, v]) => [k, blocksOf(v.blocks)]),
        );
      expect(presets(state?.periods), option).toEqual(presets(own?.periods));
    }
  });

  it("matches SQL over the raw rows for All and each value, in every preset", async () => {
    const data = states("d");
    const problems: string[] = [];
    for (const [key, state] of Object.entries(data.states)) {
      const chosen = state.select?.channel ?? [];
      const where =
        chosen.length === 0
          ? "TRUE"
          : `channel IN (${chosen.map((v) => quote(String(v))).join(", ")})`;
      problems.push(...(await checkKpis(state.data, where, key)));
      for (const [preset, d] of Object.entries(state.periods?.presets ?? {})) {
        problems.push(...(await checkKpis(d, where, `${key} ${preset}`)));
      }
    }
    expect(problems).toEqual([]);
  });

  it("folds every spelling of a map region into one option bound to its name", async () => {
    const data = states("m");
    expect(data.selects?.[0]?.options).toEqual(STATE_OPTIONS.map((key) => ({ key, value: key })));
    const page = pages.get("m") ?? "";
    expect(page).toMatch(
      /aria-checked="true" tabindex="0" data-hm-option="California">California</,
    );
    const spellings: Record<string, string[]> = {
      California: ["CA", "California", "ca"],
      Texas: ["TX", "Texas"],
      "New York": ["NY"],
      Atlantis: ["Atlantis"],
    };
    const problems: string[] = [];
    for (const option of STATE_OPTIONS) {
      const key = stateKey([[option]], "");
      const state = data.states[key];
      if (state === undefined) {
        problems.push(`no state ${option}`);
        continue;
      }
      const where = `state IN (${(spellings[option] ?? []).map(quote).join(", ")})`;
      problems.push(...(await checkKpis(state.data, where, option)));
      const own = states(`m_${slug(option)}`).states[key];
      expect(blocksOf(state.data.blocks), option).toEqual(blocksOf(own?.data.blocks ?? []));
    }
    problems.push(
      ...(await checkKpis(data.states[stateKey([[]], "")]?.data as DashboardData, "TRUE", "All")),
    );
    expect(problems).toEqual([]);
  });

  it("builds All, each value and the shown set of a multiple select", async () => {
    const data = states("multi");
    expect(Object.keys(data.states).sort()).toEqual(
      [[], ["Email", "Social"], ...CHANNEL_OPTIONS.map((o) => [o])]
        .map((set) => stateKey([set], ""))
        .sort(),
    );
    const problems: string[] = [];
    for (const [key, state] of Object.entries(data.states)) {
      const chosen = (state.select?.channel ?? []).map(String);
      expect(JSON.parse(key)[0]).toEqual(CHANNEL_OPTIONS.filter((o) => chosen.includes(o)));
      const where = chosen.length === 0 ? "TRUE" : `channel IN (${chosen.map(quote).join(", ")})`;
      problems.push(...(await checkKpis(state.data, where, key)));
    }
    expect(problems).toEqual([]);
    const shown = data.states[stateKey([["Email", "Social"]], "")];
    expect(shown?.select?.channel).toEqual(["Email", "Social"]);
  });

  it("keeps a multiple select at every value apart from All, which adds the null and empty rows", async () => {
    const data = states("multi_every");
    expect(Object.keys(data.states).sort()).toEqual(
      [[], ...CHANNEL_OPTIONS.map((o) => [o]), CHANNEL_OPTIONS]
        .map((set) => stateKey([set], ""))
        .sort(),
    );
    const every = data.states[stateKey([CHANNEL_OPTIONS], "")];
    expect(every?.select?.channel).toEqual(CHANNEL_OPTIONS);
    const html = pages.get("multi_every") ?? "";
    expect(html).not.toContain("data-hm-select-value>All</span>");
    expect(html.match(/role="option"[^>]*aria-selected="true"/g)).toHaveLength(
      CHANNEL_OPTIONS.length,
    );
    const all = data.states[stateKey([[]], "")];
    expect(all?.select?.channel).toEqual([]);
    const problems = [
      ...(await checkKpis(all?.data as DashboardData, "TRUE", "All")),
      ...(await checkKpis(
        every?.data as DashboardData,
        `channel IN (${CHANNEL_OPTIONS.map(quote).join(", ")})`,
        "every value",
      )),
    ];
    const [nulls] = await oracle.rows(
      "SELECT count(*) AS n FROM orders WHERE channel IS NULL OR channel = ''",
    );
    expect(Number(nulls?.n)).toBeGreaterThan(0);
    expect(problems).toEqual([]);
  });

  it("combines a select filter with segments and presets", async () => {
    const data = states("both");
    expect(Object.keys(data.states)).toHaveLength((CHANNEL_OPTIONS.length + 1) * 2);
    const problems: string[] = [];
    for (const [key, state] of Object.entries(data.states)) {
      const chosen = (state.select?.channel ?? []).map(String);
      const where = [
        chosen.length === 0 ? "TRUE" : `channel IN (${chosen.map(quote).join(", ")})`,
        state.selected.includes("big") ? "amount >= 100" : "TRUE",
      ].join(" AND ");
      problems.push(...(await checkKpis(state.data, where, key)));
      for (const [preset, d] of Object.entries(state.periods?.presets ?? {})) {
        problems.push(...(await checkKpis(d, where, `${key} ${preset}`)));
      }
    }
    expect(problems).toEqual([]);
    const key = stateKey([["Social"]], "big");
    const own = states("both_big_social").states[key];
    expect(blocksOf(data.states[key]?.data.blocks ?? [])).toEqual(blocksOf(own?.data.blocks ?? []));
  });

  it("crosses two select filters, matching raw values exactly without a map", async () => {
    const data = states("two");
    const raw = ["Atlantis", "ca", "CA", "California", "NY", "Texas", "TX"];
    expect(data.selects?.map((x) => x.options.map((o) => o.key))).toEqual([CHANNEL_OPTIONS, raw]);
    expect(Object.keys(data.states)).toHaveLength((CHANNEL_OPTIONS.length + 1) * (raw.length + 1));
    const problems: string[] = [];
    for (const [key, state] of Object.entries(data.states)) {
      const channel = (state.select?.channel ?? []).map(String);
      const region = (state.select?.state ?? []).map(String);
      const where = [
        channel.length === 0 ? "TRUE" : `channel = ${quote(channel[0] ?? "")}`,
        region.length === 0 ? "TRUE" : `state = ${quote(region[0] ?? "")}`,
      ].join(" AND ");
      problems.push(...(await checkKpis(state.data, where, key)));
    }
    expect(problems).toEqual([]);
  });

  it("states the applied value in the page header, with All as a choice", () => {
    const page = pages.get("d_social") ?? "";
    expect(page).toContain('role="radiogroup" aria-label="Channel"');
    expect(page).toMatch(/aria-checked="false" tabindex="-1" data-hm-all>All</);
    expect(page).toMatch(/aria-checked="true" tabindex="0" data-hm-option="Social">Social</);
    expect(pages.get("d") ?? "").toMatch(/aria-checked="true" tabindex="0" data-hm-all>All</);
  });
});
