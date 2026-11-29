import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DashboardData, ScatterData } from "../../src/compiler/index.js";
import { checkReferences, PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const REGION: Record<string, string> = {
  "United States": "North America",
  Canada: "North America",
  Mexico: "Latin America",
  Brazil: "Latin America",
  Germany: "Europe",
  France: "Europe",
  "United Kingdom": "Europe",
  Japan: "Asia Pacific",
  Australia: "Asia Pacific",
  India: "Asia Pacific",
  Iceland: "",
};
const COUNTRIES = Object.keys(REGION);
const CHANNELS = ["Online store", "Marketplace", "Retail partners"];

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function orders(): string {
  const rand = random(72);
  const lines = ["order_id,ordered_at,country,region,channel,amount,customer_id,home"];
  for (let i = 0; i < 1600; i++) {
    const month = 1 + Math.floor(rand() * 6);
    const day = 1 + Math.floor(rand() * 28);
    const at = `2026-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T15:00:00Z`;
    const country = COUNTRIES[Math.floor(rand() * COUNTRIES.length)] as string;
    const channel = CHANNELS[Math.floor(rand() * CHANNELS.length)] as string;
    const amount = (15 + rand() * 260).toFixed(2);
    const customer = Math.floor(rand() * 90);
    const home = COUNTRIES[customer % COUNTRIES.length];
    lines.push([i, at, country, REGION[country], channel, amount, `c${customer}`, home].join(","));
  }
  return `${lines.join("\n")}\n`;
}

const on = (body: Record<string, unknown>, format: unknown) =>
  metric({ type: "aggregate", table: "orders", time: "ordered_at", ...body }, format);
const METRICS = {
  revenue: on({ label: "Revenue", aggregate: "sum", column: "amount" }, { type: "currency" }),
  orders: on({ label: "Orders", aggregate: "count", column: "order_id" }, { type: "number" }),
  aov: metric(
    { label: "Average order value", type: "ratio", numerator: "revenue", denominator: "orders" },
    { type: "currency" },
  ),
};

const PERIOD = { asOf: "2026-06-28", range: "year_to_date", compare: "none" };
const scatter = (id: string, extra: Record<string, unknown>) => ({
  type: "scatter",
  id,
  x: "revenue",
  y: "aov",
  by: "country",
  size: "orders",
  ...extra,
});

let oracle: Oracle;
let project: Awaited<ReturnType<typeof writeProject>>;
let result: Awaited<ReturnType<typeof run>>;
let csv: string;
const WINDOW = "ordered_at >= TIMESTAMP '2026-01-01' AND ordered_at < TIMESTAMP '2026-07-01'";

function block(data: DashboardData | undefined, id: string): ScatterData {
  const found = data?.blocks.find((b) => b.id === id);
  if (found?.type !== "scatter") throw new Error(`no scatter block ${id}`);
  return found;
}

const key = (v: unknown) => (v === null || v === undefined ? null : String(v));

beforeAll(async () => {
  oracle = await Oracle.open();
  project = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Scatter colours",
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "data/orders.csv": orders(),
    ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => [`metrics/${n}.yaml`, m])),
    "dashboards/colors.yaml": {
      title: "Colours",
      period: PERIOD,
      blocks: [
        scatter("regions", { color: "region" }),
        scatter("split", { by: "region", color: "channel" }),
        scatter("many", { by: "customer_id", size: undefined, color: "home" }),
        scatter("plain", {}),
      ],
    },
  });
  csv = path.join(project.root, "data/orders.csv");
  result = await run(project.root, project.project, "colors");
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

async function grouped(by: string, color: string) {
  return oracle.rows(
    `SELECT ${by} AS k, ${color} AS c, CAST(sum(amount) AS DOUBLE) AS revenue,
       CAST(count(order_id) AS DOUBLE) AS orders
     FROM read_csv('${csv}', all_varchar = false) WHERE ${WINDOW} GROUP BY ${by}, ${color}`,
  );
}

describe("scatter colour against a SQL oracle", () => {
  it("checks cleanly, and warns only where a category has several colours (HM4072)", () => {
    expect(project.diagnostics).toEqual([]);
    expect(checkReferences(project.project)).toEqual([]);
    expect(result.diagnostics.map((d) => [d.code, d.pointer])).toEqual([
      ["HM4072", "/blocks/1/color"],
    ]);
    expect(result.diagnostics[0]?.message).toContain('draws 5 categories of "region"');
  });

  it("gives each point the numbers of its own rows, and its colour value", async () => {
    for (const [id, by, color] of [
      ["regions", "country", "region"],
      ["split", "region", "channel"],
    ] as const) {
      const b = block(result.data, id);
      const rows = await grouped(by, color);
      expect(b.points).toHaveLength(rows.length);
      for (const p of b.points) {
        const row = rows.find((r) => key(r.k) === key(p.key) && key(r.c) === key(p.color));
        expect(row, `${id} ${p.label} ${p.color}`).toBeDefined();
        expect(p.x).toBeCloseTo(Number(row?.revenue), 6);
        expect(p.size).toBeCloseTo(Number(row?.orders), 6);
        expect(p.y).toBeCloseTo(Number(row?.revenue) / Number(row?.orders), 9);
      }
    }
  });

  it("keys colours by points, most first, with the empty value as its own colour", async () => {
    const b = block(result.data, "regions");
    expect(b.color).toBe("region");
    const counts = await oracle.rows(
      `SELECT region AS c, CAST(count(DISTINCT country) AS INTEGER) AS n FROM read_csv('${csv}')
       WHERE ${WINDOW} GROUP BY region ORDER BY n DESC, region NULLS LAST`,
    );
    expect(b.colors?.map((c) => [key(c.key), c.points])).toEqual(
      counts.map((c) => [key(c.c), Number(c.n)]),
    );
    expect(b.colors?.map((c) => c.slot)).toEqual(counts.map((_, i) => i + 1));
    expect(b.colors?.find((c) => c.key === null)?.label).toBe("(empty)");
    for (const p of b.points) {
      expect(key(b.colors?.[p.group ?? -1]?.key), p.label).toBe(key(p.color));
    }
  });

  it("gives 7 values their own colour past 8 and folds the rest into Other", () => {
    const b = block(result.data, "many");
    const colors = b.colors ?? [];
    expect(colors).toHaveLength(8);
    expect(colors.map((c) => c.slot)).toEqual([1, 2, 3, 4, 5, 6, 7, 0]);
    expect(colors[7]).toEqual({
      label: "Other (4 more)",
      slot: 0,
      points: b.points.filter((p) => p.group === 7).length,
    });
    expect(colors.reduce((n, c) => n + c.points, 0)).toBe(b.points.length);
    const own = new Set(colors.slice(0, 7).map((c) => key(c.key)));
    for (const p of b.points) expect(p.group === 7, p.label).toBe(!own.has(key(p.color)));
    for (let i = 1; i < 7; i++)
      expect((colors[i - 1] as { points: number }).points).toBeGreaterThanOrEqual(
        (colors[i] as { points: number }).points,
      );
  });

  it("stops on a colour column the source does not have, as for by", async () => {
    const bad = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Bad colour",
        timezone: "UTC",
        sources: { orders: { type: "csv", path: "data/orders.csv" } },
      },
      "data/orders.csv": orders(),
      ...Object.fromEntries(Object.entries(METRICS).map(([n, m]) => [`metrics/${n}.yaml`, m])),
      "dashboards/colors.yaml": {
        title: "Colours",
        period: PERIOD,
        blocks: [scatter("regions", { color: "continent" })],
      },
    });
    const out = await run(bad.root, bad.project, "colors");
    const errors = out.diagnostics.filter((d) => d.severity === "error");
    expect(errors.map((d) => d.code)).toEqual(["HM2015"]);
    expect(errors[0]?.message).toContain("continent");
  });

  it("leaves a scatter without colour as it was", () => {
    const b = block(result.data, "plain");
    expect(b.colors).toBeUndefined();
    expect(b.points.every((p) => p.color === undefined && p.group === undefined)).toBe(true);
    const regions = block(result.data, "regions");
    expect(regions.points.map(({ color: _, group: __, ...p }) => p)).toEqual(b.points);
  });
});
