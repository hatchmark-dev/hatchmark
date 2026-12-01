import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DashboardData, HeatmapData } from "../../src/compiler/index.js";
import { checkReferences, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const NY = "America/New_York";
const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const REGIONS = ["West", "South", "Midwest", "Northeast", ""];
const STATUSES = ["paid", "refunded", "pending", "disputed"];

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function orders(): string {
  const rand = random(548);
  const lines = ["ordered_at,weekday,hour,region,amount,status,channel"];
  for (let d = 0; d < 120; d++) {
    const day = new Date(Date.UTC(2026, 0, 5 + d));
    const n = 8 + Math.floor(rand() * 10);
    for (let i = 0; i < n; i++) {
      const hour = Math.floor(rand() * 24);
      if (hour === 3) continue;
      const at = new Date(day.getTime() + hour * 3_600_000 + 5 * 3_600_000).toISOString();
      const weekday = WEEKDAYS[(day.getUTCDay() + 6) % 7] as string;
      const region = REGIONS[Math.floor(rand() * REGIONS.length)] as string;
      const amount = rand() < 0.05 ? "" : (5 + rand() * 300).toFixed(2);
      const status = region === "West" ? "paid" : (STATUSES[Math.floor(rand() * 4)] as string);
      const channel = rand() < 0.5 ? "Web" : "Store";
      lines.push(`${at},${weekday},${hour},${region},${amount},${status},${channel}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

const MEMBERS = [
  ["France", "EU", 1958],
  ["France", "Euro area", 1999],
  ["France", "Schengen", 1995],
  ["France", "NATO", 1949],
  ["Germany", "EU", 1958],
  ["Germany", "Euro area", 1999],
  ["Germany", "Schengen", 1995],
  ["Germany", "NATO", 1955],
  ["Norway", "EFTA", 1960],
  ["Norway", "EEA", 1994],
  ["Norway", "Schengen", 2001],
  ["Norway", "NATO", 1949],
  ["Ireland", "EU", 1973],
  ["Ireland", "Euro area", 1999],
  ["Switzerland", "EFTA", 1960],
  ["Switzerland", "Schengen", 2008],
  ["Croatia", "EU", 2013],
  ["Croatia", "Euro area", 2023],
  ["Croatia", "Schengen", 2023],
  ["Croatia", "NATO", 2009],
  ["Iceland", "EFTA", 1970],
  ["Iceland", "NATO", 1949],
] as const;

const club = (label: string, aggregate: string, column: string) =>
  metric({ label, type: "aggregate", table: "clubs", aggregate, column });
const order = (label: string, aggregate: string, column?: string) =>
  metric(
    {
      label,
      type: "aggregate",
      table: "orders",
      time: "ordered_at",
      aggregate,
      ...(column === undefined ? {} : { column }),
    },
    aggregate === "count" ? { type: "number" } : { type: "currency", currency: "USD" },
  );

const METRICS = {
  member_since: club("Member since", "min", "joined_year"),
  last_joined: club("Last joined", "max", "joined_year"),
  clubs_joined: club("Clubs", "count", "joined_year"),
  revenue: order("Revenue", "sum", "amount"),
  average_order: order("Average order", "avg", "amount"),
  orders: order("Orders", "count"),
};

const page = (blocks: unknown[], extra: Record<string, unknown> = {}) => ({
  title: "Heatmaps",
  period: { asOf: "2026-05-04", range: "all_time", compare: "none" },
  blocks,
  ...extra,
});

const DASHBOARDS = {
  quilt: page([
    { type: "heatmap", id: "quilt", y: "member", x: "club_name", value: "member_since" },
  ]),
  latest: page([
    { type: "heatmap", id: "quilt", y: "member", x: "club_name", value: "last_joined" },
  ]),
  counts: page([
    { type: "heatmap", id: "quilt", y: "member", x: "club_name", value: "clubs_joined" },
  ]),
  week: page([{ type: "heatmap", id: "week", y: "weekday", x: "hour", value: "revenue" }], {
    period: {
      asOf: "2026-05-04",
      range: { start: "2026-02-01", end: "2026-04-01" },
      compare: "none",
    },
  }),
  average: page([
    { type: "heatmap", id: "week", y: "region", x: "weekday", value: "average_order" },
  ]),
  web: page([{ type: "heatmap", id: "week", y: "region", x: "hour", value: "orders" }], {
    filters: [{ type: "select", id: "channel", column: "channel", default: "Web" }],
  }),
  limited: page([
    { type: "heatmap", id: "week", y: "hour", x: "weekday", value: "orders", limit: 5 },
  ]),
  status: page([{ type: "heatmap", id: "status", y: "region", x: "weekday", value: "status" }]),
  numeric: page([{ type: "heatmap", id: "numeric", y: "region", x: "weekday", value: "hour" }]),
  wrong: page([
    { type: "heatmap", id: "missing", y: "region", x: "nowhere", value: "orders" },
    { type: "heatmap", id: "unknown", y: "region", x: "weekday", value: "nothing" },
  ]),
  twice: page([{ type: "heatmap", id: "twice", y: "label", x: "kind", value: "tone" }]),
};

let oracle: Oracle;
let project: Awaited<ReturnType<typeof writeProject>>;
let csv: string;

function heatmap(data: DashboardData | undefined, id: string): HeatmapData {
  const found = data?.blocks.find((b) => b.id === id);
  if (found === undefined) throw new Error(`no block ${id}`);
  return found as HeatmapData;
}

function grid(b: HeatmapData): Map<string, number | null> {
  const out = new Map<string, number | null>();
  b.rows.forEach((row, r) => {
    b.columns.forEach((column, c) => {
      const cell = b.cells[r]?.[c];
      if (cell !== null && cell !== undefined) {
        out.set(JSON.stringify([row.key, column.key]), cell.value ?? null);
      }
    });
  });
  return out;
}

async function oracleGrid(sql: string): Promise<Map<string, number | null>> {
  const rows = await oracle.rows(sql);
  return new Map(
    rows.map((r) => [
      JSON.stringify([r.y ?? null, typeof r.x === "bigint" ? Number(r.x) : (r.x ?? null)]),
      r.v === null || r.v === undefined ? null : Number(r.v),
    ]),
  );
}

function expectGrid(actual: Map<string, number | null>, expected: Map<string, number | null>) {
  expect([...actual.keys()].sort()).toEqual([...expected.keys()].sort());
  for (const [key, value] of expected) {
    const got = actual.get(key) ?? null;
    if (value === null) expect(got, key).toBe(null);
    else
      expect(Math.abs((got ?? Number.NaN) - value), key).toBeLessThanOrEqual(
        1e-9 * Math.max(1, Math.abs(value)),
      );
  }
}

const local = `CAST(ordered_at AT TIME ZONE '${NY}' AS DATE)`;

beforeAll(async () => {
  oracle = await Oracle.open();
  project = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Heatmaps",
      timezone: NY,
      sources: {
        clubs: { type: "csv", path: "data/clubs.csv" },
        orders: { type: "csv", path: "data/orders.csv" },
        tones: { type: "csv", path: "data/tones.csv" },
        tones_again: { type: "csv", path: "data/tones_again.csv" },
      },
    },
    "data/clubs.csv": `member,club_name,joined_year\n${MEMBERS.map((m) => m.join(",")).join("\n")}\n`,
    "data/orders.csv": orders(),
    "data/tones.csv": "label,kind,tone\na,b,c\n",
    "data/tones_again.csv": "label,kind,tone\na,b,c\n",
    ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => [`metrics/${n}.yaml`, m])),
    ...Object.fromEntries(Object.entries(DASHBOARDS).map(([n, d]) => [`dashboards/${n}.yaml`, d])),
  });
  csv = path.join(project.root, "data/orders.csv");
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

describe("heatmap checks", () => {
  it("reports a missing axis column, an unknown value and an ambiguous source", () => {
    expect(project.diagnostics).toEqual([]);
    const found = checkReferences(project.project).filter((d) => d.file?.startsWith("dashboards/"));
    expect(found.map((d) => [d.code, d.file, d.pointer])).toEqual([
      ["HM2073", "dashboards/numeric.yaml", "/blocks/0/value"],
      ["HM2072", "dashboards/twice.yaml", "/blocks/0/value"],
      ["HM2018", "dashboards/wrong.yaml", "/blocks/0/x"],
      ["HM2003", "dashboards/wrong.yaml", "/blocks/1/value"],
    ]);
  });

  it("warns once about a category column of numbers: in the check when its type is known, else in the build (HM2073)", async () => {
    const checked = checkReferences(project.project).filter((d) => d.code === "HM2073");
    expect(checked.map((d) => [d.pointer, d.severity])).toEqual([["/blocks/0/value", "warning"]]);
    const built = await run(project.root, project.project, "numeric");
    expect(built.diagnostics.filter((d) => d.code === "HM2073")).toEqual([]);
    const untyped = { ...project.project, columnTypes: new Map() };
    const guessed = await run(project.root, untyped, "numeric");
    expect(
      guessed.diagnostics.filter((d) => d.code === "HM2073").map((d) => [d.pointer, d.severity]),
    ).toEqual([["/blocks/0/value", "warning"]]);
  });
});

describe("heatmap cells against a SQL oracle", () => {
  it("draws the quilt: earliest year per pair, darker for earlier, rows by cells filled then earliest year", async () => {
    const b = heatmap((await run(project.root, project.project, "quilt")).data, "quilt");
    expect(b.kind).toBe("metric");
    expect(b.years).toBe(true);
    expect(b.reversed).toBe(true);
    expectGrid(
      grid(b),
      await oracleGrid(
        `SELECT member AS y, club_name AS x, min(joined_year) AS v FROM read_csv('${path.join(project.root, "data/clubs.csv")}') GROUP BY ALL`,
      ),
    );
    expect(b.rows.map((r) => r.key)).toEqual([
      "France",
      "Norway",
      "Germany",
      "Croatia",
      "Iceland",
      "Switzerland",
      "Ireland",
    ]);
    expect(b.columns.map((c) => c.key)).toEqual([
      "NATO",
      "Schengen",
      "EU",
      "Euro area",
      "EFTA",
      "EEA",
    ]);
    expect(b.more).toBe(0);
  });

  it("keeps the ramp's usual direction for the latest year, and treats counts as numbers", async () => {
    const latest = heatmap((await run(project.root, project.project, "latest")).data, "quilt");
    expect(latest.years).toBe(true);
    expect(latest.reversed).toBeUndefined();
    const counts = heatmap((await run(project.root, project.project, "counts")).data, "quilt");
    expect(counts.years).toBeUndefined();
    expect(counts.reversed).toBeUndefined();
  });

  it("sums revenue by weekday and hour inside the period, in calendar order", async () => {
    const b = heatmap((await run(project.root, project.project, "week")).data, "week");
    expect(b.rows.map((r) => r.key)).toEqual(WEEKDAYS);
    const hours = b.columns.map((c) => c.key as number);
    expect(hours).toEqual([...hours].sort((a, z) => a - z));
    expect(hours).not.toContain(3);
    expectGrid(
      grid(b),
      await oracleGrid(
        `SELECT weekday AS y, hour AS x, coalesce(sum(amount), 0) AS v FROM read_csv('${csv}') WHERE ${local} >= DATE '2026-02-01' AND ${local} < DATE '2026-04-01' GROUP BY ALL`,
      ),
    );
    expect(b.window).toEqual({ start: "2026-02-01", end: "2026-04-01" });
  });

  it("reads an average per cell from rows, never from other cells, with an empty region as a row", async () => {
    const b = heatmap((await run(project.root, project.project, "average")).data, "week");
    expectGrid(
      grid(b),
      await oracleGrid(
        `SELECT region AS y, weekday AS x, avg(amount) AS v FROM read_csv('${csv}') WHERE ${local} <= DATE '2026-05-04' GROUP BY ALL`,
      ),
    );
    expect(b.rows.map((r) => r.label)).toContain("(empty)");
    expect(b.columns.map((c) => c.key)).toEqual(WEEKDAYS);
  });

  it("applies a select filter before forming cells", async () => {
    const b = heatmap((await run(project.root, project.project, "web")).data, "week");
    expectGrid(
      grid(b),
      await oracleGrid(
        `SELECT region AS y, hour AS x, count(*) AS v FROM read_csv('${csv}') WHERE channel = 'Web' AND ${local} <= DATE '2026-05-04' GROUP BY ALL`,
      ),
    );
  });

  it("keeps the first rows past a limit and counts the rest", async () => {
    const b = heatmap((await run(project.root, project.project, "limited")).data, "week");
    expect(b.rows.map((r) => r.key)).toEqual([0, 1, 2, 4, 5]);
    expect(b.more).toBe(18);
    expect(b.cells).toHaveLength(5);
  });

  it("colours by a category column: the value with most rows per cell, most cells first", async () => {
    const result = await run(project.root, project.project, "status");
    const b = heatmap(result.data, "status");
    expect(b.kind).toBe("category");
    const rows = await oracle.rows(
      `SELECT region AS y, weekday AS x, status AS c, count(*) AS n FROM read_csv('${csv}') GROUP BY ALL`,
    );
    const best = new Map<string, { c: string; n: number; total: number }>();
    for (const r of rows) {
      const key = JSON.stringify([r.y ?? null, r.x]);
      const was = best.get(key);
      const n = r.n as number;
      const total = (was?.total ?? 0) + n;
      if (was === undefined || n > was.n) best.set(key, { c: r.c as string, n, total });
      else best.set(key, { ...was, total });
    }
    const categories = b.categories ?? [];
    const ties = new Set<string>();
    for (const r of rows) {
      const key = JSON.stringify([r.y ?? null, r.x]);
      const top = best.get(key);
      if (top && r.c !== top.c && r.n === top.n) ties.add(key);
    }
    b.rows.forEach((row, i) => {
      b.columns.forEach((column, k) => {
        const key = JSON.stringify([row.key, column.key]);
        const cell = b.cells[i]?.[k];
        const expected = best.get(key);
        if (expected === undefined) {
          expect(cell).toBe(null);
          return;
        }
        expect(cell?.rows).toBe(expected.n);
        if (!ties.has(key)) expect(categories[cell?.category ?? -1]?.key).toBe(expected.c);
        expect(cell?.others ?? 0).toBe(expected.total - expected.n);
      });
    });
    const cells = categories.map((c) => c.cells);
    expect(cells).toEqual([...cells].sort((a, z) => z - a));
    expect(categories.map((c) => c.slot)).toEqual(categories.map((_, i) => i + 1));
    expect(result.diagnostics.map((d) => d.code)).toContain("HM4097");
  });
});
