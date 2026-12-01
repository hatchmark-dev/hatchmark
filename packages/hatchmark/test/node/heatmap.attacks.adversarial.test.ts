import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { DashboardData, HeatmapData } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 240_000, hookTimeout: 240_000 });

const FULL = process.env.HM_SWEEP === "full";
const SEEDS = Number(process.env.HM_HEATMAP_SEEDS ?? (FULL ? 12 : 3));
const NY = "America/New_York";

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

const STORES = ["Austin", "Boston", "Chicago", "Denver", "Seattle", "", "Zurich"];
const TIERS = ["Gold", "Silver", "Bronze", ""];
const SIZES = [1, 2, 3, 10];

function rows(seed: number): string {
  const r = rng(seed);
  const lines = ["sold_at,store,tier,size,customer,amount,cost,flag"];
  const n = 300 + Math.floor(r() * 300);
  for (let i = 0; i < n; i++) {
    const day = 1 + Math.floor(r() * 150);
    const at = new Date(Date.UTC(2026, 0, day, Math.floor(r() * 24), Math.floor(r() * 60)));
    const store = STORES[Math.floor(r() * STORES.length)] as string;
    const tier = TIERS[Math.floor(r() * TIERS.length)] as string;
    const size = r() < 0.05 ? "" : String(SIZES[Math.floor(r() * SIZES.length)]);
    const amount = r() < 0.1 ? "" : ((r() < 0.1 ? -1 : 1) * Math.round(r() * 50_000)) / 100;
    const cost = r() < 0.1 ? "" : (Math.round(r() * 20_000) / 100).toString();
    const flag = r() < 0.5 ? "true" : "false";
    lines.push(
      `${at.toISOString()},${store},${tier},${size},c${Math.floor(r() * 40)},${amount},${cost},${flag}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

const sale = (label: string, body: Record<string, unknown>, format: unknown = { type: "number" }) =>
  metric({ label, type: "aggregate", table: "sales", time: "sold_at", ...body }, format);

const METRICS: Record<string, unknown> = {
  revenue: sale("Revenue", { aggregate: "sum", column: "amount" }),
  sales: sale("Sales", { aggregate: "count" }),
  buyers: sale("Buyers", { aggregate: "count_distinct", column: "customer" }),
  average: sale("Average", { aggregate: "avg", column: "amount" }),
  smallest: sale("Smallest", { aggregate: "min", column: "amount" }),
  largest: sale("Largest", { aggregate: "max", column: "amount" }),
  cost: sale("Cost", { aggregate: "sum", column: "cost" }),
  margin: metric({
    label: "Revenue per cost",
    type: "ratio",
    numerator: "revenue",
    denominator: "cost",
  }),
  gold_revenue: sale("Gold revenue", {
    aggregate: "sum",
    column: "amount",
    filters: [{ column: "tier", op: "eq", value: "Gold" }],
  }),
};

const SQL: Record<string, string> = {
  revenue: "coalesce(sum(amount), 0)",
  sales: "count(*)",
  buyers: "count(DISTINCT customer)",
  average: "avg(amount)",
  smallest: "min(amount)",
  largest: "max(amount)",
  cost: "coalesce(sum(cost), 0)",
  margin: "coalesce(sum(amount), 0) / NULLIF(coalesce(sum(cost), 0), 0)",
  gold_revenue: "coalesce(sum(amount) FILTER (WHERE tier = 'Gold'), 0)",
};

const AXES: [y: string, x: string][] = [
  ["store", "tier"],
  ["tier", "size"],
  ["store", "flag"],
];

const RANGES: [unknown, string][] = [
  ["all_time", "d <= DATE '2026-05-20'"],
  [{ last_complete: "month" }, "d >= DATE '2026-04-01' AND d < DATE '2026-05-01'"],
  [{ start: "2026-02-10", end: "2026-03-03" }, "d >= DATE '2026-02-10' AND d < DATE '2026-03-03'"],
  ["month_to_date", "d >= DATE '2026-05-01' AND d <= DATE '2026-05-20'"],
];

interface Case {
  name: string;
  metric: string;
  y: string;
  x: string;
  range: number;
  filter?: string;
}

const CASES: Case[] = Object.keys(METRICS).flatMap((m, i) =>
  AXES.map(([y, x], j) => ({
    name: `${m}_${j}`,
    metric: m,
    y,
    x,
    range: (i + j) % RANGES.length,
    ...((i + j) % 3 === 0 ? { filter: "Boston" } : {}),
  })),
);

let oracle: Oracle;
const projects: { seed: number; project: Awaited<ReturnType<typeof writeProject>> }[] = [];

beforeAll(async () => {
  oracle = await Oracle.open();
  for (let s = 0; s < SEEDS; s++) {
    const seed = 548 + s;
    const dashboards = Object.fromEntries(
      CASES.map((c) => [
        `dashboards/${c.name}.yaml`,
        {
          title: c.name,
          period: { asOf: "2026-05-20", range: RANGES[c.range]?.[0], compare: "none" },
          ...(c.filter === undefined
            ? {}
            : {
                filters: [{ type: "select", id: "store", column: "store", default: c.filter }],
              }),
          blocks: [{ type: "heatmap", id: "grid", y: c.y, x: c.x, value: c.metric, limit: 100 }],
        },
      ]),
    );
    projects.push({
      seed,
      project: await writeProject({
        "hatchmark.yaml": {
          ...PROJECT_DEFAULTS,
          name: "Attacks",
          timezone: NY,
          sources: { sales: { type: "csv", path: "data/sales.csv" } },
        },
        "data/sales.csv": rows(seed),
        ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => [`metrics/${n}.yaml`, m])),
        ...dashboards,
      }),
    });
  }
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

const key = (v: unknown) =>
  v === null || v === undefined || v === "" ? null : typeof v === "bigint" ? Number(v) : v;

async function expected(csv: string, c: Case): Promise<Map<string, number | null>> {
  const where = [
    RANGES[c.range]?.[1] ?? "TRUE",
    ...(c.filter === undefined ? [] : [`store = '${c.filter}'`]),
  ].join(" AND ");
  const found = await oracle.rows(
    `SELECT "${c.y}" AS y, "${c.x}" AS x, ${SQL[c.metric]} AS v FROM (SELECT *, CAST(sold_at AT TIME ZONE '${NY}' AS DATE) AS d FROM read_csv('${csv}', types={'size': 'INTEGER', 'flag': 'BOOLEAN'})) WHERE ${where} GROUP BY ALL`,
  );
  return new Map(
    found.map((r) => [JSON.stringify([key(r.y), key(r.x)]), r.v === null ? null : Number(r.v)]),
  );
}

function actual(b: HeatmapData): Map<string, number | null> {
  const out = new Map<string, number | null>();
  b.rows.forEach((row, i) => {
    b.columns.forEach((column, k) => {
      const cell = b.cells[i]?.[k];
      if (cell) out.set(JSON.stringify([key(row.key), key(column.key)]), cell.value ?? null);
    });
  });
  return out;
}

describe("heatmap cells match SQL for every metric kind, axis type, period and filter", () => {
  it("compares each cell, and each row's and column's place, to an independent query", async () => {
    let cells = 0;
    for (const { project } of projects) {
      const csv = path.join(project.root, "data/sales.csv");
      for (const c of CASES) {
        const data = (await run(project.root, project.project, c.name)).data as DashboardData;
        const b = data.blocks.find((x) => x.id === "grid") as HeatmapData;
        const want = await expected(csv, c);
        const got = actual(b);
        const label = `${c.name} seed ${project.root}`;
        expect([...got.keys()].sort(), label).toEqual([...want.keys()].sort());
        for (const [k, v] of want) {
          const g = got.get(k) ?? null;
          if (v === null) expect(g, `${label} ${k}`).toBe(null);
          else
            expect(Math.abs((g ?? Number.NaN) - v), `${label} ${k}`).toBeLessThanOrEqual(
              1e-9 * Math.max(1, Math.abs(v)),
            );
          cells++;
        }
        const ys = b.rows.map((r) => key(r.key));
        if (c.y === "tier" || c.y === "store") {
          const filled = ys.map(
            (y) => [...want.keys()].filter((k) => JSON.parse(k)[0] === y).length,
          );
          expect(filled, `${label} rows by cells filled`).toEqual(
            [...filled].sort((a, z) => z - a),
          );
        }
        if (c.x === "size") {
          const xs = b.columns.map((x) => key(x.key));
          const numbers = xs.filter((x) => x !== null) as number[];
          expect(numbers, `${label} sizes ascending`).toEqual([...numbers].sort((a, z) => a - z));
          expect(xs.indexOf(null), `${label} empty size last`).toBe(
            xs.includes(null) ? xs.length - 1 : -1,
          );
        }
        if (c.x === "flag")
          expect(b.columns.map((x) => x.key)).toEqual(
            [false, true].filter((f) => b.columns.some((x) => x.key === f)),
          );
      }
    }
    expect(cells).toBeGreaterThan(500);
  });

  it("orders text rows with as many cells by the row's own value from SQL, not a sum of cells", async () => {
    const { project } = projects[0] as (typeof projects)[number];
    const csv = path.join(project.root, "data/sales.csv");
    const c = CASES.find(
      (x) => x.metric === "average" && x.y === "store" && x.filter === undefined,
    );
    if (c === undefined) throw new Error("no average case");
    const b = (await run(project.root, project.project, c.name)).data?.blocks.find(
      (x) => x.id === "grid",
    ) as HeatmapData;
    const where = RANGES[c.range]?.[1] ?? "TRUE";
    const own = new Map(
      (
        await oracle.rows(
          `SELECT store AS y, avg(amount) AS v, count(DISTINCT coalesce(tier, '')) AS n FROM (SELECT *, CAST(sold_at AT TIME ZONE '${NY}' AS DATE) AS d FROM read_csv('${csv}')) WHERE ${where} GROUP BY ALL`,
        )
      ).map((r) => [key(r.y), { v: r.v === null ? null : Number(r.v), n: Number(r.n) }]),
    );
    const ranked = b.rows.map((r) => own.get(key(r.key)));
    for (let i = 1; i < ranked.length; i++) {
      const a = ranked[i - 1];
      const z = ranked[i];
      if (a === undefined || z === undefined || a.n !== z.n || a.v === null || z.v === null)
        continue;
      expect(a.v).toBeGreaterThanOrEqual(z.v);
    }
  });
});
