import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DashboardData,
  type DashboardExecutor,
  matchDiagnostics,
  matchReports,
  planDashboard,
  runDashboard,
  symbolSizeDiagnostics,
  thresholdScaleDiagnostics,
} from "../../src/compiler/index.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import type { Project } from "../../src/spec/index.js";
import { checkProject, metric, removeProjects, writeProject } from "./fixture.js";

const STATES = ["California", "Texas", "New York", "Florida", "Ohio", "Atlantis", "Guam"];
const MAPS = ["states", "dots", "bands"];

function csv(): { orders: string; visits: string; signups: string } {
  const orders = ["date,state,channel,amount"];
  for (let i = 0; i < 600; i++) {
    const day = String(1 + (i % 30)).padStart(2, "0");
    orders.push(`2026-09-${day},${STATES[i % STATES.length]},${["web", "store"][i % 2]},${i % 97}`);
  }
  const visits = ["date,state,visits"];
  for (let i = 0; i < 200; i++) {
    const day = String(1 + (i % 31)).padStart(2, "0");
    visits.push(`2026-10-${day},${STATES[i % 5]},${i % 13}`);
  }
  const signups = ["date,plan", "2026-11-01,free", "2026-11-07,pro"];
  return {
    orders: `${orders.join("\n")}\n`,
    visits: `${visits.join("\n")}\n`,
    signups: `${signups.join("\n")}\n`,
  };
}

function counting(inner: DashboardExecutor, seen: Set<string>): DashboardExecutor {
  return {
    horizon: (column) => inner.horizon(column),
    execute(query, context) {
      seen.add(query.id);
      return inner.execute(query, context);
    },
    ...(inner.executeMany === undefined
      ? {}
      : {
          executeMany(query, contexts) {
            seen.add(query.id);
            return inner.executeMany?.(query, contexts) ?? Promise.resolve([]);
          },
        }),
  };
}

describe("running only a page's map blocks", () => {
  let root: string;
  let project: Project;
  const run = async (blocks?: ReadonlySet<string>) => {
    const config = project.config.spec;
    if (config === undefined) throw new Error("invalid hatchmark.yaml");
    const inner = await createDuckDbExecutor({ root, config });
    const seen = new Set<string>();
    try {
      const now = new Date("2026-11-15T00:00:00Z");
      const result = await runDashboard(
        project,
        "page",
        counting(inner, seen),
        now,
        {},
        blocks === undefined ? {} : { blocks },
      );
      return { ...result, seen };
    } finally {
      await inner.close();
    }
  };
  const mapsOf = (data: DashboardData | undefined) =>
    (data?.blocks ?? []).filter((b) => b.type === "map");

  beforeAll(async () => {
    const data = csv();
    const fixture = await writeProject({
      "hatchmark.yaml": {
        version: 1,
        name: "maps",
        dataDir: "data",
        metricsDir: "metrics",
        dashboardsDir: "dashboards",
        outDir: "dist",
        locale: "en-US",
        currency: "USD",
        timezone: "UTC",
        telemetry: false,
        sources: {
          orders: { type: "csv", path: "data/orders.csv" },
          visits: { type: "csv", path: "data/visits.csv" },
          signups: { type: "csv", path: "data/signups.csv" },
        },
      },
      "data/orders.csv": data.orders,
      "data/visits.csv": data.visits,
      "data/signups.csv": data.signups,
      "metrics/revenue.yaml": metric({
        table: "orders",
        type: "aggregate",
        aggregate: "sum",
        column: "amount",
        time: "date",
      }),
      "metrics/orders.yaml": metric({
        table: "orders",
        type: "aggregate",
        aggregate: "count",
        time: "date",
      }),
      "metrics/visits.yaml": metric({
        table: "visits",
        type: "aggregate",
        aggregate: "sum",
        column: "visits",
        time: "date",
      }),
      "metrics/signups.yaml": metric({
        table: "signups",
        type: "aggregate",
        aggregate: "count",
        time: "date",
      }),
      "dashboards/page.yaml": {
        title: "Page",
        period: { asOf: "latest_data", range: "last_90_days", compare: "previous_period" },
        blocks: [
          { type: "kpi", metric: "visits" },
          { type: "kpi", metric: "signups" },
          { type: "kpi", metric: "revenue" },
          { type: "line", metrics: ["visits"], grain: "week" },
          { type: "map", id: "states", geo: "us-states", region: "state", value: "revenue" },
          { type: "bar", metrics: ["revenue"], by: "channel" },
          {
            type: "group",
            blocks: [
              {
                type: "map",
                id: "dots",
                geo: "us-states",
                region: "state",
                value: "orders",
                shape: "symbols",
              },
              { type: "table", by: ["channel"], metrics: ["revenue", "orders"] },
            ],
          },
          {
            type: "map",
            id: "bands",
            geo: "us-states",
            region: "state",
            value: "visits",
            scale: { type: "threshold", breaks: [1000, 2000] },
          },
          { type: "text", markdown: "Visits were {{visits}}." },
        ],
      },
    });
    root = fixture.root;
    project = fixture.project;
  }, 120_000);

  afterAll(removeProjects);

  it("gives the map blocks, their as-of date and their checks exactly as the full page", async () => {
    const full = await run();
    const maps = await run(new Set(MAPS));
    expect(full.data?.asOf).toBe("2026-11-07");
    expect(maps.data?.asOf).toBe(full.data?.asOf);
    expect(maps.data?.blocks.map((b) => b.id)).toEqual(MAPS);
    expect(mapsOf(maps.data)).toEqual(mapsOf(full.data));
    const checks = (data: DashboardData) => ({
      reports: matchReports(data),
      matches: matchDiagnostics(project, data),
      sizes: symbolSizeDiagnostics(project, "page", [data]),
      scales: thresholdScaleDiagnostics(project, "page", [data]),
    });
    const want = checks(full.data as DashboardData);
    expect(want.matches.length).toBeGreaterThan(0);
    expect(checks(maps.data as DashboardData)).toEqual(want);
  });

  it("runs only the queries of the map blocks", async () => {
    const plan = planDashboard(project, "page").plan;
    const mapQueries = new Set(
      plan?.blocks.filter((b) => MAPS.includes(b.blockId)).flatMap((b) => b.queryIds),
    );
    const full = await run();
    const maps = await run(new Set(MAPS));
    expect([...maps.seen].every((id) => mapQueries.has(id))).toBe(true);
    expect(maps.seen.size).toBeLessThan(full.seen.size);
  });

  it("still reports the map checks from hatchmark check", async () => {
    const { report } = (await checkProject(root)) as {
      report: { diagnostics: { code: string }[] };
    };
    expect(report.diagnostics.map((d) => d.code)).toContain("HM4040");
  });
});
