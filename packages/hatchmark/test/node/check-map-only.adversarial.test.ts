import { afterAll, describe, expect, it } from "vitest";
import {
  type DashboardData,
  matchDiagnostics,
  matchReports,
  runDashboard,
  symbolSizeDiagnostics,
  thresholdScaleDiagnostics,
} from "../../src/compiler/index.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { blockId, leafBlocks } from "../../src/spec/index.js";
import { checkProject, metric, removeProjects, writeProject } from "./fixture.js";

const STATES = [
  "California",
  "Texas",
  "NY",
  "FL",
  "Ohio",
  "Atlantis",
  "Guam",
  "Alaska",
  "Hawaii",
  "",
  "Puerto Rico",
];
const COUNTRIES = ["DEU", "France", "ITA", "Narnia", "USA", "Japan", "ES", ""];

function data() {
  const orders = ["date,state,country,channel,amount,label"];
  for (let i = 0; i < 900; i++) {
    const d = new Date(Date.UTC(2026, 5, 1 + (i % 140))).toISOString().slice(0, 10);
    orders.push(
      `${d},${STATES[i % STATES.length]},${COUNTRIES[i % COUNTRIES.length]},${["web", "store", ""][i % 3]},${i % 97},${i % 5 === 0 ? "x" : String(i)}`,
    );
  }
  const visits = ["date,state,visits"];
  for (let i = 0; i < 300; i++)
    visits.push(
      `${new Date(Date.UTC(2026, 8, 1 + (i % 75))).toISOString().slice(0, 10)},${STATES[i % 6]},${i % 13}`,
    );
  const signups = ["date,plan", "2026-08-01,free", "2026-09-20,pro"];
  return {
    orders: `${orders.join("\n")}\n`,
    visits: `${visits.join("\n")}\n`,
    signups: `${signups.join("\n")}\n`,
  };
}

const t = { type: "aggregate" };
const METRICS = {
  "metrics/revenue.yaml": metric({
    ...t,
    table: "orders",
    aggregate: "sum",
    column: "amount",
    time: "date",
  }),
  "metrics/orders.yaml": metric({ ...t, table: "orders", aggregate: "count", time: "date" }),
  "metrics/web_orders.yaml": metric({
    ...t,
    table: "orders",
    aggregate: "count",
    time: "date",
    filters: [{ column: "channel", op: "eq", value: "web" }],
  }),
  "metrics/web_share.yaml": metric({
    type: "ratio",
    numerator: "web_orders",
    denominator: "orders",
  }),
  "metrics/aov.yaml": metric({
    ...t,
    table: "orders",
    aggregate: "avg",
    column: "amount",
    time: "date",
  }),
  "metrics/visits.yaml": metric({
    ...t,
    table: "visits",
    aggregate: "sum",
    column: "visits",
    time: "date",
  }),
  "metrics/signups.yaml": metric({ ...t, table: "signups", aggregate: "count", time: "date" }),
  "metrics/boom.yaml": metric({
    type: "sql",
    table: "orders",
    additive: false,
    time: "date",
    sql: "sum(CAST(label AS INTEGER))",
  }),
};
const SEGMENTS = {
  "segments/big.yaml": { label: "Big", filters: [{ column: "amount", op: "gte", value: 50 }] },
  "segments/web.yaml": { label: "Web", filters: [{ column: "channel", op: "eq", value: "web" }] },
};
const FILTERS = [
  {
    type: "period",
    id: "period",
    options: [{ last_complete: "month" }, "all_time", "last_90_days"],
    default: "last_90_days",
  },
  { type: "segment", id: "aud", label: "Audience", segments: ["big", "web"], default: ["big"] },
  { type: "select", id: "ch", column: "channel", default: "web" },
];
const P = (asOf: string, extra: Record<string, unknown> = {}) => ({
  asOf,
  range: "last_90_days",
  compare: "previous_period",
  ...extra,
});

const PAGES: Record<string, unknown> = {
  groups: {
    title: "Groups",
    period: P("latest_data"),
    filters: FILTERS,
    blocks: [
      { type: "kpi", metric: "signups" },
      { type: "kpi", metric: "visits" },
      { type: "line", metrics: ["visits"], grain: "week" },
      {
        type: "group",
        blocks: [
          {
            type: "group",
            blocks: [
              { type: "map", geo: "us-states", region: "state", value: "web_share" },
              { type: "kpi", metric: "revenue" },
            ],
          },
          { type: "map", geo: "world-countries", region: "country", value: "aov", focus: "europe" },
          { type: "table", by: ["channel"], metrics: ["revenue"] },
        ],
      },
      {
        type: "map",
        geo: "us-states",
        region: "state",
        values: ["revenue", "orders", "web_share"],
        shape: "symbols",
      },
      {
        type: "map",
        geo: "us-states",
        region: "state",
        value: "visits",
        scale: { type: "threshold", breaks: [1, 2] },
      },
      { type: "map", geo: "us-states", region: "state", value: "channel" },
      {
        type: "map",
        title: "Revenue {{revenue}} at {{aov}} each",
        geo: "world-countries",
        region: "country",
        value: "revenue",
        focus: ["DEU", "FRA", "ITA"],
      },
      { type: "text", markdown: "Signups {{signups}}." },
    ],
  },
  common: {
    title: "Common",
    period: P("latest_common_data"),
    blocks: [
      { type: "kpi", metric: "signups" },
      { type: "map", geo: "us-states", region: "state", value: "revenue" },
      { type: "map", geo: "us-states", region: "state", value: "visits" },
    ],
  },
  fixed: {
    title: "Fixed",
    period: P("2026-12-31"),
    blocks: [
      { type: "kpi", metric: "visits" },
      { type: "map", geo: "us-states", region: "state", value: "orders", shape: "tiles" },
    ],
  },
  fail_nonmap: {
    title: "FailNonMap",
    period: P("latest_data"),
    blocks: [
      { type: "kpi", metric: "boom" },
      { type: "map", geo: "us-states", region: "state", value: "revenue" },
    ],
  },
  fail_map: {
    title: "FailMap",
    period: P("latest_data"),
    blocks: [
      { type: "kpi", metric: "revenue" },
      { type: "map", geo: "us-states", region: "state", value: "boom" },
    ],
  },
  vote: {
    title: "Vote",
    period: P("latest_data"),
    blocks: [
      { type: "kpi", metric: "visits" },
      { type: "line", metrics: ["signups"], grain: "week" },
      {
        type: "group",
        blocks: [
          {
            type: "map",
            geo: "world-countries",
            region: "country",
            values: ["revenue", "aov"],
            focus: "europe",
          },
          { type: "map", geo: "us-states", region: "state", value: "orders", shape: "symbols" },
        ],
      },
    ],
  },
  nomap: { title: "NoMap", period: P("latest_data"), blocks: [{ type: "kpi", metric: "boom" }] },
};

afterAll(removeProjects);

describe("running only a page's map blocks", () => {
  it("gives every map page the same map checks as the full run, and check its errors", async () => {
    const d = data();
    const fx = await writeProject({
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
      "data/orders.csv": d.orders,
      "data/visits.csv": d.visits,
      "data/signups.csv": d.signups,
      ...METRICS,
      ...SEGMENTS,
      ...Object.fromEntries(Object.entries(PAGES).map(([n, p]) => [`dashboards/${n}.yaml`, p])),
    });
    const config = fx.project.config.spec;
    if (config === undefined) throw new Error("invalid hatchmark.yaml");
    const now = new Date("2026-11-15T00:00:00Z");
    const outcomes: Record<string, { full: boolean; maps: boolean }> = {};
    for (const name of Object.keys(PAGES)) {
      const executor = await createDuckDbExecutor({ root: fx.root, config });
      try {
        const file = fx.project.dashboards.get(name);
        const blocks = new Set(
          leafBlocks(file?.spec?.blocks ?? []).flatMap(({ block, index }) =>
            block.type === "map" ? [blockId(block, index)] : [],
          ),
        );
        const full = await runDashboard(fx.project, name, executor, now);
        const maps = await runDashboard(fx.project, name, executor, now, {}, { blocks });
        const checks = (data: DashboardData | undefined) =>
          data && {
            asOf: data.asOf,
            reports: matchReports(data),
            matches: matchDiagnostics(fx.project, data),
            sizes: symbolSizeDiagnostics(fx.project, name, [data]),
            scales: thresholdScaleDiagnostics(fx.project, name, [data]),
            maps: data.blocks.filter((b) => b.type === "map"),
          };
        outcomes[name] = { full: full.data !== undefined, maps: maps.data !== undefined };
        if (full.data !== undefined) expect(checks(maps.data), name).toEqual(checks(full.data));
        if (name === "fail_map") expect(maps.diagnostics, name).toEqual(full.diagnostics);
      } finally {
        await executor.close();
      }
    }
    expect(outcomes).toMatchObject({
      groups: { full: true, maps: true },
      common: { full: true, maps: true },
      fixed: { full: true, maps: true },
      vote: { full: true, maps: true },
      fail_map: { full: false, maps: false },
      fail_nonmap: { full: false, maps: true },
    });
    const errors = async (page: string) => {
      const { report } = (await checkProject(fx.root, [`dashboards/${page}.yaml`])) as {
        report: { diagnostics: { severity: string; code: string }[] };
      };
      return report.diagnostics.filter((x) => x.severity === "error").map((x) => x.code);
    };
    expect(await errors("fail_map")).toEqual(["HM2015"]);
    expect(await errors("fail_nonmap")).toEqual([]);
  }, 600_000);
});
