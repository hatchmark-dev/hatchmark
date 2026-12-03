import { mkdir } from "node:fs/promises";
import path from "node:path";
import type {
  DashboardData,
  KpiData,
  TableData,
} from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, describe, expect, it } from "vitest";
import { runDashboard } from "../../src/compiler/index.js";
import { resolvePageState } from "../../src/compiler/page-state.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, writeProject } from "../node/fixture.js";
import { apiDashboards, serveBuild } from "./built.js";

const NOW = new Date("2026-11-04T09:00:00Z");
const base = { type: "aggregate", table: "orders", time: "sold_at" };

async function project(select: Record<string, unknown>, column = "region") {
  const oracle = await Oracle.open();
  const { root, project } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "api-state",
      timezone: "UTC",
      sources: { orders: { type: "parquet", path: "data/orders.parquet" } },
    },
    "segments/big.yaml": { label: "Big", filters: [{ column: "amount", op: "gte", value: 100 }] },
    "metrics/revenue.yaml": metric(
      { ...base, aggregate: "sum", column: "amount" },
      { type: "currency" },
    ),
    "metrics/orders.yaml": metric({ ...base, aggregate: "count" }),
    "dashboards/d.yaml": {
      title: "D",
      period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
      filters: [
        {
          type: "period",
          id: "period",
          options: [{ last: 30, unit: "day" }, "last_12_months"],
          default: "last_12_months",
        },
        { type: "segment", id: "segment", segments: ["big"] },
        { type: "select", id: "sel", column, multiple: true, ...select },
      ],
      blocks: [
        { type: "kpi", id: "k", metric: "revenue" },
        { type: "table", id: "t", by: ["channel"], metrics: ["revenue", "orders"] },
      ],
    },
  });
  await mkdir(path.join(root, "data"), { recursive: true });
  const rows: string[] = [];
  for (let i = 0; i < 240; i++) {
    const at = new Date(NOW.getTime() - ((i * 7919) % 400) * 86_400_000 - 3_600_000).toISOString();
    rows.push(
      `(TIMESTAMPTZ '${at}', '${["Americas", "EMEA", "APAC"][i % 3]}', ${[2024, 2025, 2026][i % 3]}, '${["Web", "Store"][i % 2]}', ${(i * 37) % 250})`,
    );
  }
  await oracle.run(
    `COPY (SELECT * FROM (VALUES ${rows.join(",")}) t(sold_at, region, yr, channel, amount)) TO '${path.join(root, "data", "orders.parquet")}' (FORMAT parquet)`,
  );
  const [page] = (await apiDashboards(await serveBuild(root))).pages;
  const config = project.config.spec;
  if (page === undefined || config === undefined) throw new Error("no page");
  const executor = await createDuckDbExecutor({ root, config });
  const truth = async (bindings: Record<string, unknown>) => {
    const run = await runDashboard(project, "d", executor, NOW, bindings as never);
    if (run.data === undefined) throw new Error(JSON.stringify(run.diagnostics));
    return numbers(run.data);
  };
  return { page, truth, close: () => executor.close() };
}

function numbers(data: DashboardData) {
  const kpi = data.blocks.find((b) => b.id === "k") as KpiData;
  const table = data.blocks.find((b) => b.id === "t") as TableData;
  return { kpi: [kpi.value, kpi.previousValue], rows: table.rows, total: table.total };
}

function answer(page: Parameters<typeof resolvePageState>[0], query: string) {
  const bare = new Set(query.split("&").filter((p) => p !== "" && !p.includes("=")));
  const state = resolvePageState(page, new URLSearchParams(query), bare);
  if ("problem" in state) throw new Error(`${query}: ${state.problem.message}`);
  return state.data;
}

afterAll(removeProjects);

describe("API states agree with the database", () => {
  it("for select values, sets, the full set, custom ranges and segments", async () => {
    const p = await project({});
    try {
      const cases: [string, Record<string, unknown>][] = [
        ["", {}],
        ["sel=EMEA", { sel: ["EMEA"] }],
        ["sel=APAC&sel=EMEA", { sel: ["APAC", "EMEA"] }],
        ["sel=APAC&sel=EMEA&segment=big", { sel: ["APAC", "EMEA"], segment: ["big"] }],
        [
          "sel=APAC&sel=EMEA&period=last_30_days",
          { sel: ["APAC", "EMEA"], period: { last: 30, unit: "day" } },
        ],
        ["sel=APAC&sel=EMEA&sel=Americas", {}],
        [
          "sel=EMEA&period=2026-08-01..2026-09-30",
          { sel: ["EMEA"], period: { start: "2026-08-01", end: "2026-10-01" } },
        ],
        [
          "sel=APAC&sel=EMEA&period=2026-08-01..2026-09-30",
          { sel: ["APAC", "EMEA"], period: { start: "2026-08-01", end: "2026-10-01" } },
        ],
        [
          "segment=big&period=2026-01-01..2026-01-01",
          { segment: ["big"], period: { start: "2026-01-01", end: "2026-01-02" } },
        ],
      ];
      for (const [query, bindings] of cases)
        expect(numbers(answer(p.page, query)), query).toEqual(await p.truth(bindings));
    } finally {
      await p.close();
    }
  }, 240_000);

  it("for a select whose default is every value", async () => {
    const p = await project({ default: ["Americas", "APAC", "EMEA"] });
    try {
      expect(answer(p.page, "")).toEqual(p.page.data);
      const cases: [string, Record<string, unknown>][] = [
        ["", {}],
        ["segment=big", { segment: ["big"] }],
        ["period=last_30_days", { period: { last: 30, unit: "day" } }],
      ];
      for (const [query, bindings] of cases)
        expect(numbers(answer(p.page, query)), query).toEqual(await p.truth(bindings));
    } finally {
      await p.close();
    }
  }, 240_000);

  it("for a set of values of a numeric select column", async () => {
    const p = await project({}, "yr");
    try {
      const options = p.page.segments?.selects?.[0]?.options.slice(0, 2) ?? [];
      expect(options.length).toBe(2);
      const query = options.map((o) => `sel=${encodeURIComponent(o.key)}`).join("&");
      expect(numbers(answer(p.page, query))).toEqual(
        await p.truth({ sel: options.map((o) => o.value) }),
      );
    } finally {
      await p.close();
    }
  }, 240_000);
});
