import { readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { DashboardData, HeatmapData, SegmentData } from "../../src/compiler/index.js";
import { combinedState, customRangeDashboard } from "../../src/compiler/period-data.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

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
const REGIONS = ["West", "East", "North", "South", "Central", "Mountain", "Pacific", ""];
const CHANNELS = ["Email", "Social", "Paid", "Direct", "Referral", ""];
const PLANS = ["Basic", "Pro", "Enterprise"];
const TIERS = ["Gold", "Silver", "Bronze"];
const STATUSES = ["shipped", "shipped", "pending", "returned", "lost", ""];
const TEAMS = [
  "Alpha",
  "Bravo",
  "Charlie",
  "Delta",
  "Echo",
  "Foxtrot",
  "Golf",
  "Hotel",
  "India",
  "Juliet",
  "Kilo",
];

function csv(seed: number, n: number): string {
  const r = rng(seed);
  const pick = <T>(l: readonly T[]) => l[Math.floor(r() * l.length)] as T;
  const lines = ["ordered_at,region,channel,plan,tier,status,team,amount,cost,customer"];
  const start = Date.parse("2025-06-01T00:00:00Z");
  const end = Date.parse(`${AS_OF}T00:00:00Z`) - 1;
  for (let i = 0; i < n; i++) {
    const at = new Date(start + r() * (end - start)).toISOString();
    const region = r() < 0.5 ? (REGIONS[i % 3] as string) : pick(REGIONS);
    const amount =
      r() < 0.05 ? "" : (((r() < 0.08 ? -1 : 1) * Math.floor(r() * 40000)) / 100).toFixed(2);
    const cost = r() < 0.05 ? "" : r() < 0.05 ? "0" : (Math.floor(r() * 9000) / 100).toFixed(2);
    lines.push(
      [
        at,
        region,
        pick(CHANNELS),
        pick(PLANS),
        pick(TIERS),
        pick(STATUSES),
        TEAMS[Math.floor(r() * r() * TEAMS.length)],
        amount,
        cost,
        `c${Math.floor(r() * 50)}`,
      ].join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

const SQL: Record<string, string> = {
  revenue: "coalesce(sum(amount), 0)",
  orders: "count(*)",
  customers: "count(DISTINCT customer)",
  avg_amount: "avg(amount)",
  margin: "coalesce(sum(amount), 0) / nullif(coalesce(sum(cost), 0), 0)",
  return_rate: "count(*) FILTER (WHERE status = 'returned') / nullif(count(*), 0)",
};
const base = { type: "aggregate", table: "orders", time: "ordered_at" };
const METRICS = {
  revenue: metric({ ...base, label: "Revenue", aggregate: "sum", column: "amount" }),
  cost: metric({ ...base, label: "Cost", aggregate: "sum", column: "cost" }),
  orders: metric({ ...base, label: "Orders", aggregate: "count" }),
  returned: metric({
    ...base,
    label: "Returned",
    aggregate: "count",
    filters: [{ column: "status", op: "eq", value: "returned" }],
  }),
  customers: metric({
    ...base,
    label: "Customers",
    aggregate: "count_distinct",
    column: "customer",
  }),
  avg_amount: metric({ ...base, label: "Average", aggregate: "avg", column: "amount" }),
  margin: metric({ label: "Margin", type: "ratio", numerator: "revenue", denominator: "cost" }),
  return_rate: metric(
    { label: "Return rate", type: "ratio", numerator: "returned", denominator: "orders" },
    { type: "percent" },
  ),
};
const HEAT = (value: string, y = "region", x = "channel") => ({
  type: "heatmap",
  id: `h_${value}_${y}`,
  y,
  x,
  value,
  limit: 100,
});
const PERIODS = {
  type: "period",
  id: "period",
  options: ["last_30_days", "last_90_days", "last_12_months", "all_time"],
  default: "last_90_days",
};
const DASHBOARDS: Record<string, unknown> = {
  grid: {
    title: "Grid",
    period: { asOf: AS_OF, range: "last_90_days", compare: "none" },
    filters: [PERIODS, { type: "select", id: "tier", column: "tier", multiple: true }],
    blocks: [
      ...Object.keys(SQL).map((m) => HEAT(m)),
      HEAT("revenue", "channel", "region"),
      HEAT("status"),
      HEAT("team"),
      { type: "bar_list", id: "by_plan", metric: "orders", by: "plan" },
    ],
  },
  picks: {
    title: "Picks",
    period: { asOf: AS_OF, range: "last_90_days", compare: "none" },
    filters: [
      { ...PERIODS, options: ["last_30_days", "last_12_months"], default: "last_12_months" },
      { type: "select", id: "tier", column: "tier" },
    ],
    blocks: [
      HEAT("revenue"),
      HEAT("avg_amount"),
      HEAT("customers"),
      HEAT("status"),
      { type: "bar_list", id: "by_plan", metric: "orders", by: "plan" },
    ],
  },
  combo: {
    title: "Combo",
    period: { asOf: AS_OF, range: "last_90_days", compare: "none" },
    filters: [PERIODS, { type: "select", id: "tier", column: "tier", multiple: true }],
    blocks: [
      HEAT("revenue"),
      HEAT("avg_amount"),
      HEAT("margin"),
      HEAT("return_rate"),
      HEAT("customers"),
    ],
  },
};

let root: string;
let oracle: Oracle;
let seg: SegmentData;
const segs = new Map<string, SegmentData>();
const quote = (v: string) => `'${v.replaceAll("'", "''")}'`;
const collator = new Intl.Collator("en-US", { numeric: true }).compare;
type K = string | number | boolean | null;
const norm = (v: unknown): K => (v === undefined || v === null || v === "" ? null : (v as K));
const cmpKey = (a: K, b: K) =>
  a === b
    ? 0
    : a === null
      ? 1
      : b === null
        ? -1
        : typeof a === "string" && typeof b === "string"
          ? collator(a, b) || (a < b ? -1 : 1)
          : a < b
            ? -1
            : 1;
const near = (a: number | null, b: number | null) =>
  a === null || b === null ? a === b : Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b));

const problems: string[] = [];
let checkedCells = 0;
const withheld: string[] = [];
let checkedViews = 0;

async function checkMetric(b: HeatmapData, where: string, label: string) {
  const metricSql = SQL[b.value];
  if (metricSql === undefined) return;
  if (b.withheld) {
    withheld.push(label);
    return;
  }
  const win = b.window
    ? "CAST(ordered_at AS DATE) >= DATE " +
      quote(b.window.start) +
      " AND CAST(ordered_at AS DATE) < DATE " +
      quote(b.window.end)
    : "TRUE";
  const rows = await oracle.rows(
    'SELECT "' +
      b.y +
      '" AS y, "' +
      b.x +
      '" AS x, grouping("' +
      b.y +
      '") AS gy, grouping("' +
      b.x +
      '") AS gx, ' +
      metricSql +
      " AS v FROM orders WHERE " +
      where +
      " AND " +
      win +
      ' GROUP BY GROUPING SETS (("' +
      b.y +
      '", "' +
      b.x +
      '"), ("' +
      b.y +
      '"), ("' +
      b.x +
      '"))',
  );
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  const cells = new Map<string, number | null>();
  const rowTot = new Map<string, number | null>();
  const colTot = new Map<string, number | null>();
  for (const r of rows) {
    const y = norm(r.y),
      x = norm(r.x);
    if (r.gy === 0 && r.gx === 0) cells.set(JSON.stringify([y, x]), num(r.v));
    else if (r.gy === 0) rowTot.set(JSON.stringify(y), num(r.v));
    else colTot.set(JSON.stringify(x), num(r.v));
  }
  const got = new Map<string, number | null>();
  b.rows.forEach((row, i) => {
    b.columns.forEach((col, k) => {
      const c = b.cells[i]?.[k];
      if (c) got.set(JSON.stringify([norm(row.key), norm(col.key)]), c.value ?? null);
    });
  });
  const gk = [...got.keys()].sort(),
    wk = [...cells.keys()].sort();
  if (JSON.stringify(gk) !== JSON.stringify(wk))
    problems.push(
      label +
        ": cell keys differ: got " +
        gk.length +
        " want " +
        wk.length +
        " missing " +
        wk
          .filter((k) => !got.has(k))
          .slice(0, 3)
          .join(" ") +
        " extra " +
        gk
          .filter((k) => !cells.has(k))
          .slice(0, 3)
          .join(" "),
    );
  for (const [k, v] of cells) {
    if (!got.has(k)) continue;
    checkedCells++;
    if (!near(got.get(k) ?? null, v)) problems.push(`${label} cell ${k}: ${got.get(k)} != ${v}`);
  }
  const expectOrder = (keys: K[], totals: Map<string, number | null>, slot: 0 | 1) => {
    const filled = (k: K) =>
      [...cells.keys()].filter((c) => JSON.stringify(JSON.parse(c)[slot]) === JSON.stringify(k))
        .length;
    return [...keys].sort((a, z) => {
      const f = filled(z) - filled(a);
      if (f !== 0) return f;
      const va = totals.get(JSON.stringify(a)) ?? null,
        vz = totals.get(JSON.stringify(z)) ?? null;
      if (va !== vz) {
        if (va === null) return 1;
        if (vz === null) return -1;
        if (va !== vz) return vz - va;
      }
      return cmpKey(a, z);
    });
  };
  const ys = [...rowTot.keys()].map((k) => JSON.parse(k) as K);
  const xs = [...colTot.keys()].map((k) => JSON.parse(k) as K);
  const wantRows = expectOrder(ys, rowTot, 0);
  const wantCols = expectOrder(xs, colTot, 1);
  const gotRows = b.rows.map((r) => norm(r.key));
  const gotCols = b.columns.map((c) => norm(c.key));
  if (JSON.stringify(gotRows) !== JSON.stringify(wantRows))
    problems.push(
      label +
        " row order: got " +
        JSON.stringify(gotRows) +
        " want " +
        JSON.stringify(wantRows) +
        " totals " +
        JSON.stringify([...rowTot]),
    );
  if (JSON.stringify(gotCols) !== JSON.stringify(wantCols))
    problems.push(
      label +
        " column order: got " +
        JSON.stringify(gotCols) +
        " want " +
        JSON.stringify(wantCols) +
        " totals " +
        JSON.stringify([...colTot]),
    );
}

async function checkCategory(b: HeatmapData, where: string, label: string) {
  const rows = await oracle.rows(
    'SELECT "' +
      b.y +
      '" AS y, "' +
      b.x +
      '" AS x, "' +
      b.value +
      '" AS c, count(*) AS n FROM orders WHERE ' +
      where +
      " GROUP BY ALL",
  );
  const tallies = new Map<string, Map<string, number>>();
  const reach = new Map<string, number>();
  for (const r of rows) {
    const cell = JSON.stringify([norm(r.y), norm(r.x)]);
    const c = JSON.stringify(norm(r.c));
    const t = tallies.get(cell) ?? new Map();
    t.set(c, Number(r.n));
    tallies.set(cell, t);
    if (norm(r.c) !== null) reach.set(c, (reach.get(c) ?? 0) + 1);
  }
  const rank = [...reach.entries()]
    .sort(([a, n], [z, m]) => m - n || cmpKey(JSON.parse(a), JSON.parse(z)))
    .map(([k]) => k);
  const want = new Map<string, { c: string | null; rows: number; others: number }>();
  for (const [cell, t] of tallies) {
    const total = [...t.values()].reduce((s, n) => s + n, 0);
    const best = [...t.entries()]
      .filter(([c]) => c !== "null")
      .sort(([a, n], [z, m]) => m - n || rank.indexOf(a) - rank.indexOf(z))[0];
    want.set(
      cell,
      best
        ? { c: best[0], rows: best[1], others: total - best[1] }
        : { c: null, rows: total, others: 0 },
    );
  }
  const cats = b.categories ?? [];
  const got = new Map<string, { c: string | null; rows: number; others: number }>();
  b.rows.forEach((row, i) => {
    b.columns.forEach((col, k) => {
      const c = b.cells[i]?.[k];
      if (!c) return;
      const cat = c.category === undefined ? undefined : cats[c.category];
      got.set(JSON.stringify([norm(row.key), norm(col.key)]), {
        c: cat ? JSON.stringify(cat.key) : null,
        rows: c.rows ?? -1,
        others: c.others ?? 0,
      });
    });
  });
  if (got.size !== want.size) problems.push(`${label}: category cells ${got.size} != ${want.size}`);
  for (const [k, w] of want) {
    const g = got.get(k);
    checkedCells++;
    if (JSON.stringify(g) !== JSON.stringify(w))
      problems.push(`${label} category cell ${k}: ${JSON.stringify(g)} != ${JSON.stringify(w)}`);
  }
  const won = new Map<string, number>();
  for (const w of want.values()) if (w.c !== null) won.set(w.c, (won.get(w.c) ?? 0) + 1);
  const order = [...won.entries()].sort(
    ([a, n], [z, m]) => m - n || rank.indexOf(a) - rank.indexOf(z),
  );
  const wantCats = order.map(([k, n], i) => ({
    key: JSON.parse(k),
    cells: n,
    slot: order.length > 8 ? (i < 7 ? i + 1 : 0) : i + 1,
  }));
  const gotCats = cats.map((c) => ({ key: c.key, cells: c.cells, slot: c.slot }));
  if (JSON.stringify(gotCats) !== JSON.stringify(wantCats))
    problems.push(`${label} categories: ${JSON.stringify(gotCats)} != ${JSON.stringify(wantCats)}`);
}

const tierWhere = (vals: unknown[] | undefined) =>
  vals && vals.length > 0 ? `tier IN (${vals.map((v) => quote(String(v))).join(",")})` : "TRUE";
const pickWhere = (id: string, value: unknown) =>
  value === undefined ? "TRUE" : `"${id.replace(/_\d+$/, "")}" = ${quote(String(value))}`;

async function checkView(
  d: DashboardData,
  where: string,
  label: string,
  pickId?: string,
  unpicked?: string,
) {
  checkedViews++;
  for (const b of d.blocks) {
    if (b.type !== "heatmap") continue;
    const own =
      pickId !== undefined &&
      (seg.crossfilter?.find((c) => c.id === pickId)?.blocks ?? []).includes(b.id);
    const w = own ? (unpicked ?? where) : where;
    if (b.kind === "metric") await checkMetric(b, w, `${label} ${b.id}${own ? " (own pick)" : ""}`);
    else await checkCategory(b, w, `${label} ${b.id}${own ? " (own pick)" : ""}`);
  }
}

beforeAll(async () => {
  oracle = await Oracle.open();
  const project = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Heat",
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "data/orders.csv": csv(
      Number(process.env.HM_SEED ?? 564),
      Number(process.env.HM_ROWS ?? (process.env.HM_SWEEP === "full" ? 5000 : 800)),
    ),
    ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => [`metrics/${n}.yaml`, m])),
    ...Object.fromEntries(Object.entries(DASHBOARDS).map(([n, s]) => [`dashboards/${n}.yaml`, s])),
  });
  root = project.root;
  await oracle.run(
    "CREATE TABLE orders AS SELECT * FROM read_csv(" +
      quote(path.join(root, "data/orders.csv")) +
      ", header = true, columns = {'ordered_at': 'TIMESTAMPTZ', 'region': 'VARCHAR', 'channel': 'VARCHAR', 'plan': 'VARCHAR', 'tier': 'VARCHAR', 'status': 'VARCHAR', 'team': 'VARCHAR', 'amount': 'DECIMAL(18,2)', 'cost': 'DECIMAL(18,2)', 'customer': 'VARCHAR'})",
  );
  const built = await buildProject(root);
  if (built.code !== 0) throw new Error(JSON.stringify(built.report).slice(0, 2000));
  for (const name of Object.keys(DASHBOARDS)) {
    const html = await readFile(path.join(root, "dist", name, "index.html"), "utf8");
    segs.set(
      name,
      readSegments(
        JSON.parse(
          html.match(
            /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s,
          )?.[1] ?? "{}",
        ),
      ),
    );
  }
});
afterAll(async () => {
  oracle?.close();
  await removeProjects();
});

describe("heatmap cells in every embedded state against GROUPING SETS in SQL", () => {
  it("matches every select state, preset, pick, custom range and combined select, with rows and columns in order", async () => {
    for (const [_name, one] of segs) {
      seg = one;
      if (seg.states === undefined) continue;
      for (const [key, state] of Object.entries(seg.states)) {
        const where = tierWhere(state.select?.tier);
        await checkView(state.data, where, `state ${key} shown`);
        for (const [p, d] of Object.entries(state.periods?.presets ?? {}))
          await checkView(d, where, `state ${key} preset ${p}`);
        const custom = state.periods?.custom;
        if (custom) {
          for (const range of [
            { start: "2026-03-03", end: "2026-04-17" },
            { start: "2025-12-31", end: "2026-01-01" },
          ]) {
            await checkView(
              customRangeDashboard(custom, state.periods?.filter ?? "period", range),
              where,
              `state ${key} custom ${range.start}..${range.end}`,
            );
          }
        }
      }
      for (const [key, pick] of Object.entries(seg.picks ?? {})) {
        const [header = "", id = "", option = ""] = JSON.parse(key) as string[];
        const state = seg.states[header];
        if (state === undefined) {
          problems.push(`no state ${header}`);
          continue;
        }
        const value = pick.select?.[id]?.[0];
        const where = `${tierWhere(state.select?.tier)} AND ${pickWhere(id, value)}`;
        const put = (view: DashboardData, own: unknown[] = []) => ({
          ...view,
          blocks: view.blocks.map(
            (b) => (own as typeof view.blocks).find((o) => o.id === b.id) ?? b,
          ),
        });
        const shown = state.data.periodFilter?.selected;
        await checkView(
          put(state.data, pick.blocks[""] ?? (shown ? pick.blocks[shown] : undefined)),
          where,
          `pick ${key} shown`,
          id,
          tierWhere(state.select?.tier),
        );
        for (const [p, v] of Object.entries(state.periods?.presets ?? {}))
          await checkView(
            put(v, pick.blocks[p]),
            where,
            `pick ${key} preset ${p}`,
            id,
            tierWhere(state.select?.tier),
          );
        void option;
      }
      if (seg.combine) {
        const chosen = { tier: ["Gold", "Silver"] };
        const base = Object.keys(seg.states).find((k) => JSON.parse(k)[0]?.length === 0) ?? "";
        const c = combinedState(seg.combine, base, chosen, chosen);
        if (c === undefined) problems.push("no combined state");
        else {
          const where = tierWhere(chosen.tier);
          await checkView(c.data, where, "combined shown");
          for (const [p, d] of Object.entries(c.periods?.presets ?? {}))
            await checkView(d, where, `combined preset ${p}`);
          if (c.periods?.custom)
            await checkView(
              customRangeDashboard(c.periods.custom, c.periods.filter, {
                start: "2026-03-03",
                end: "2026-04-17",
              }),
              where,
              "combined custom",
            );
        }
      }
    }
    expect(problems).toEqual([]);
    expect(checkedViews).toBeGreaterThan(50);
    expect(checkedCells).toBeGreaterThan(5000);
  });
});
