import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type DashboardData, runDashboard } from "../../src/compiler/index.js";
import { createHatchmarkServer } from "../../src/mcp/index.js";
import { createDuckDbExecutor, nodeMcpHost } from "../../src/node/index.js";
import { answerQuery, parseMetricQuery } from "../../src/query/index.js";
import { PROJECT_DEFAULTS, type Project } from "../../src/spec/index.js";
import { metric, removeProjects, run, writeProject } from "./fixture.js";

const period = { asOf: "latest_data", range: "last_30_days", compare: "previous_period" };
const kpi = { type: "kpi", id: "kpi", metric: "revenue" };
const table = {
  type: "table",
  id: "table",
  by: ["state"],
  metrics: ["revenue"],
  percentOfTotal: ["revenue"],
};
const sum = (table: string, column: string, extra: Record<string, unknown> = {}) =>
  metric({ type: "aggregate", table, time: "day", aggregate: "sum", column, ...extra });
const WIDE = [
  "day,amount",
  ...Array.from(
    { length: 365 },
    (_, i) =>
      `${new Date(Date.UTC(2025, 2, 3 + i)).toISOString().slice(0, 10)},${12345678.125 + i / 1000}`,
  ),
];

const FILES = {
  "hatchmark.yaml": {
    ...PROJECT_DEFAULTS,
    name: "Block shapes",
    sources: {
      wide: { type: "csv", path: "wide.csv" },
      sales: { type: "csv", path: "sales.csv" },
      older: { type: "csv", path: "older.csv" },
    },
  },
  "sales.csv": [
    "day,state,channel,status,amount",
    "2026-02-03,CA,Direct,Active,90",
    "2026-03-01,CA,Direct,Active,10",
    "2026-03-01,CA,Retail,Pending,20",
    "2026-03-01,NV,Direct,Closed,30",
    "2026-03-02,NV,Direct,Closed,40",
    "2026-03-02,NV,Retail,Pending,50",
  ].join("\n"),
  "wide.csv": WIDE.join("\n"),
  "older.csv": "day,n\n2026-02-27,11\n",
  "metrics/revenue.yaml": sum("sales", "amount"),
  "metrics/direct.yaml": sum("sales", "amount", {
    filters: [{ column: "channel", op: "eq", value: "Direct" }],
  }),
  "metrics/older.yaml": sum("older", "n"),
  ...Object.fromEntries(
    Array.from({ length: 8 }, (_, i) => [`metrics/r${i + 1}.yaml`, sum("wide", "amount")]),
  ),
  "dashboards/test.yaml": {
    title: "Page",
    period,
    blocks: [
      kpi,
      { type: "text", id: "note", markdown: "A plain note." },
      { type: "map", id: "status_map", geo: "us-states", region: "state", value: "status" },
      { type: "heatmap", id: "status_grid", x: "state", y: "channel", value: "status" },
    ],
  },
  "dashboards/filter.yaml": {
    title: "Filtered",
    period: { ...period, asOf: "latest_common_data" },
    filters: [{ type: "select", id: "state", column: "state", default: "CA" }],
    blocks: [
      kpi,
      { type: "kpi", id: "filtered", metric: "direct" },
      { type: "kpi", id: "older", metric: "older" },
      table,
      { type: "line", id: "line", metrics: ["revenue"], grain: "day" },
      { type: "area", id: "area", metrics: ["revenue"], grain: "day" },
      { type: "bar", id: "time_bar", metrics: ["revenue"], grain: "day" },
      { type: "bar", id: "group_bar", metrics: ["revenue"], by: "channel" },
      { type: "pie", id: "pie", metric: "revenue", by: "channel" },
      { type: "donut", id: "donut", metric: "revenue", by: "channel" },
      { type: "bar_list", id: "bar_list", metric: "revenue", by: "channel" },
      { type: "heatmap", id: "heatmap", x: "state", y: "channel", value: "revenue" },
      { type: "map", id: "map", geo: "us-states", region: "state", value: "revenue" },
    ],
  },
  "dashboards/wide.yaml": {
    title: "Wide",
    period: { asOf: "2026-03-02", range: "last_12_months", compare: "none" },
    blocks: [
      {
        type: "line",
        id: "daily",
        grain: "day",
        metrics: ["r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8"],
      },
    ],
  },
  "dashboards/nested.yaml": {
    title: "Nested rows",
    period,
    blocks: [
      {
        ...table,
        by: ["state", "channel"],
        subtotals: true,
        limit: 1,
        other: true,
        sort: { by: "revenue", order: "desc" },
      },
    ],
  },
  "dashboards/facets.yaml": {
    title: "Facets",
    period,
    blocks: [{ type: "line", id: "faceted", metrics: ["revenue"], grain: "day", facet: "state" }],
  },
  "dashboards/misc.yaml": {
    title: "Misc",
    period,
    blocks: [
      { type: "scatter", id: "scatter", x: "revenue", y: "direct", by: "state" },
      { type: "funnel", id: "funnel", steps: ["revenue", "direct"] },
    ],
  },
  "dashboards/empty.yaml": {
    title: "Empty",
    period,
    filters: [{ type: "select", id: "state", column: "state", options: ["TX"] }],
    blocks: [kpi, table],
  },
};

let project: Project;
let root: string;
let executor: Awaited<ReturnType<typeof createDuckDbExecutor>>;

beforeAll(async () => {
  const written = await writeProject(FILES);
  project = written.project;
  root = written.root;
  const config = project.config.spec;
  if (config === undefined) throw new Error("invalid hatchmark.yaml");
  executor = await createDuckDbExecutor({ root, config });
}, 60_000);
afterAll(async () => {
  await executor.close();
  await removeProjects();
});

async function ask(dashboard: string, block: string, input: Record<string, unknown> = {}) {
  const parsed = parseMetricQuery({ dashboard, block, ...input });
  if (parsed.query === undefined) throw new Error(JSON.stringify(parsed.diagnostics));
  return answerQuery(project, parsed.query, executor);
}

async function page(dashboard: string): Promise<DashboardData> {
  const shown = await run(root, project, dashboard);
  if (shown.data === undefined) throw new Error(JSON.stringify(shown.diagnostics));
  return shown.data;
}

const errors = (r: { diagnostics: { severity: string }[] }) =>
  r.diagnostics.filter((d) => d.severity === "error");

describe("block questions on blocks of every shape", () => {
  it("answers a plain note and column-coloured maps and heatmaps as built", async () => {
    const built = await page("test");
    for (const id of ["note", "status_map", "status_grid"]) {
      const result = await ask("test", id);
      expect(errors(result)).toEqual([]);
      expect(result.answer?.block?.data).toEqual(built.blocks.find((b) => b.id === id));
    }
  });

  it("matches every block under a select default and an older horizon", async () => {
    const built = await page("filter");
    expect(built.asOf).toBe("2026-02-27");
    for (const block of built.blocks) {
      const result = await ask("filter", block.id);
      expect(errors(result)).toEqual([]);
      expect(result.answer?.provenance.as_of).toBe(built.asOf);
      expect(result.answer?.block?.data).toEqual(block);
    }
  });

  it("matches the scatter and the funnel", async () => {
    const built = await page("misc");
    for (const block of built.blocks) {
      const result = await ask("misc", block.id);
      expect(errors(result)).toEqual([]);
      expect(result.answer?.block?.data).toEqual(block);
    }
  });

  it("keeps an empty group set and its total", async () => {
    const built = (await page("empty")).blocks.find((b) => b.id === "table");
    if (built?.type !== "table") throw new Error("no table");
    expect(built.rows).toEqual([]);
    const result = await ask("empty", "table");
    expect(result.answer?.block?.data).toEqual(built);
    expect(result.answer?.rows?.groups).toBe(0);
  });

  it("accepts a shown filter column on a column-coloured map", async () => {
    const result = await ask("test", "status_map", {
      filters: [{ column: "state", op: "eq", value: "CA" }],
    });
    expect(errors(result)).toEqual([]);
    const data = result.answer?.block?.data;
    if (data?.type !== "map") throw new Error("no map");
    const coloured = (id: string) =>
      data.regions.some((r) => r.id === id && r.category !== undefined);
    expect(coloured("CA")).toBe(true);
    expect(coloured("NV")).toBe(false);
  });

  it("gives no formatted rows that would merge two Other rows", async () => {
    const built = (await page("nested")).blocks[0];
    if (built?.type !== "table") throw new Error("no table");
    expect(built.rows.filter((r) => r.kind === "other").map((r) => r.values.revenue)).toEqual([
      20, 50,
    ]);
    const result = await ask("nested", "table");
    expect(result.answer?.block?.data).toEqual(built);
    expect(result.answer?.rows).toBeUndefined();
  });

  it("gives no formatted series for a faceted chart", async () => {
    const built = (await page("facets")).blocks[0];
    const result = await ask("facets", "faceted");
    expect(result.answer?.block?.data).toEqual(built);
    expect(result.answer?.series).toBeUndefined();
  });

  it("refuses a block too large for one tool result with a fix that fits a block", async () => {
    const direct = await ask("wide", "daily");
    expect(JSON.stringify(direct.answer).length).toBeGreaterThan(60_000);
    const [client, server] = InMemoryTransport.createLinkedPair();
    const handle = serveStdio(() => createHatchmarkServer(nodeMcpHost(root, {})), {
      transport: server,
    });
    const c = new Client(
      { name: "test", version: "1" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    try {
      await c.connect(client);
      const result = (await c.callTool({
        name: "query_metric",
        arguments: { dashboard: "wide", block: "daily" },
      })) as { isError?: boolean; structuredContent?: { diagnostics: { help?: string }[] } };
      expect(result.isError).toBe(true);
      expect(result.structuredContent?.diagnostics[0]?.help).toContain("leave out block");
    } finally {
      await c.close();
      await handle.close();
    }
  });
});

describe("a heatmap coloured by a column", () => {
  it("takes a filter on a column its page shows, and refuses one it doesn't", async () => {
    const written = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Membership",
        sources: { data: { type: "csv", path: "data.csv" } },
      },
      "data.csv":
        "city,team,status,owner\nAustin,Alpha,Active,Ann\nBoston,Alpha,Inactive,Bo\nBoston,Beta,Active,Cy\n",
      "dashboards/roster.yaml": {
        title: "Roster",
        period: { asOf: "2026-05-01", range: "all_time", compare: "none" },
        filters: [{ type: "select", id: "city", column: "city" }],
        blocks: [{ type: "heatmap", id: "teams", x: "city", y: "team", value: "status" }],
      },
    });
    const config = written.project.config.spec;
    if (config === undefined) throw new Error("invalid hatchmark.yaml");
    const own = await createDuckDbExecutor({ root: written.root, config });
    try {
      const built = await runDashboard(written.project, "roster", own, undefined, {
        city: "Boston",
      });
      const grid = built.data?.blocks[0];
      if (grid?.type !== "heatmap") throw new Error("no heatmap");
      expect(grid.columns.map((c) => c.key)).toEqual(["Boston"]);
      const ask = async (column: string, value: string) => {
        const parsed = parseMetricQuery({
          dashboard: "roster",
          block: "teams",
          filters: [{ column, op: "eq", value }],
        });
        if (parsed.query === undefined) throw new Error(JSON.stringify(parsed.diagnostics));
        return answerQuery(written.project, parsed.query, own);
      };
      const shown = await ask("city", "Boston");
      expect(errors(shown)).toEqual([]);
      expect(shown.answer?.block?.data).toEqual(grid);
      const hidden = await ask("owner", "Bo");
      expect(hidden.diagnostics.map((d) => d.code)).toEqual(["HM2052"]);
    } finally {
      await own.close();
    }
  });
});

describe("a pick a reader makes on the page's selects and segments", () => {
  for (const kind of ["select", "segment", "cleared segments"] as const) {
    it(kind, async () => {
      const select = kind === "select";
      const clear = kind === "cleared segments";
      const written = await writeProject({
        "hatchmark.yaml": {
          ...PROJECT_DEFAULTS,
          name: "Membership",
          sources: { data: { type: "csv", path: "data.csv" } },
        },
        "data.csv":
          "city,team,status\nAustin,Alpha,Active\nBoston,Alpha,Inactive\nBoston,Beta,Active\n",
        "segments/austin.yaml": {
          label: "Austin",
          filters: [{ column: "city", op: "eq", value: "Austin" }],
        },
        "segments/boston.yaml": {
          label: "Boston",
          filters: [{ column: "city", op: "eq", value: "Boston" }],
        },
        "dashboards/roster.yaml": {
          title: "Roster",
          period: { asOf: "2026-05-01", range: "all_time", compare: "none" },
          filters: select
            ? [
                {
                  type: "select",
                  id: "city",
                  column: "city",
                  default: "Austin",
                  options: ["Austin", "Boston"],
                },
              ]
            : [
                {
                  type: "segment",
                  id: "cities",
                  segments: ["austin", "boston"],
                  default: ["austin"],
                },
              ],
          blocks: [{ type: "heatmap", id: "teams", x: "city", y: "team", value: "status" }],
        },
      });
      const config = written.project.config.spec;
      if (config === undefined) throw new Error("invalid hatchmark.yaml");
      const own = await createDuckDbExecutor({ root: written.root, config });
      try {
        const built = await runDashboard(
          written.project,
          "roster",
          own,
          undefined,
          select ? { city: "Boston" } : { cities: clear ? [] : ["boston"] },
        );
        const grid = built.data?.blocks[0];
        if (grid?.type !== "heatmap") throw new Error("no heatmap");
        expect(grid.columns.map((c) => c.key)).toEqual(clear ? ["Boston", "Austin"] : ["Boston"]);
        const parsed = parseMetricQuery({
          dashboard: "roster",
          block: "teams",
          ...(select
            ? { filters: [{ column: "city", op: "eq", value: "Boston" }] }
            : { segments: clear ? [] : ["boston"] }),
        });
        if (parsed.query === undefined) throw new Error(JSON.stringify(parsed.diagnostics));
        const result = await answerQuery(written.project, parsed.query, own);
        expect(errors(result)).toEqual([]);
        expect(result.answer?.block?.data).toEqual(grid);
      } finally {
        await own.close();
      }
    });
  }
});

describe("a pick on a control that leaves some blocks alone", () => {
  for (const kind of ["select", "segment"] as const) {
    it(kind, async () => {
      const select = kind === "select";
      const written = await writeProject({
        "hatchmark.yaml": {
          ...PROJECT_DEFAULTS,
          name: "Membership",
          sources: {
            data: { type: "csv", path: "data.csv" },
            all: { type: "csv", path: "all.csv" },
          },
        },
        "data.csv":
          "city,team,status\nAustin,Alpha,Active\nBoston,Alpha,Inactive\nBoston,Beta,Active\n",
        "all.csv": "n\n17\n25\n",
        "metrics/total.yaml": metric({
          type: "aggregate",
          table: "all",
          aggregate: "sum",
          column: "n",
        }),
        "segments/boston.yaml": {
          label: "Boston",
          filters: [{ column: "city", op: "eq", value: "Boston" }],
        },
        "dashboards/roster.yaml": {
          title: "Roster",
          period: { asOf: "2026-05-01", range: "all_time", compare: "none" },
          filters: select
            ? [{ type: "select", id: "city", column: "city", options: ["Austin", "Boston"] }]
            : [{ type: "segment", id: "cities", segments: ["boston"] }],
          blocks: [
            { type: "heatmap", id: "teams", x: "city", y: "team", value: "status" },
            { type: "kpi", id: "total", metric: "total" },
          ],
        },
      });
      const config = written.project.config.spec;
      if (config === undefined) throw new Error("invalid hatchmark.yaml");
      const own = await createDuckDbExecutor({ root: written.root, config });
      try {
        const built = await runDashboard(
          written.project,
          "roster",
          own,
          undefined,
          select ? { city: "Boston" } : { cities: ["boston"] },
        );
        for (const block of built.data?.blocks ?? []) {
          const parsed = parseMetricQuery({
            dashboard: "roster",
            block: block.id,
            ...(select
              ? { filters: [{ column: "city", op: "eq", value: "Boston" }] }
              : { segments: ["boston"] }),
          });
          if (parsed.query === undefined) throw new Error(JSON.stringify(parsed.diagnostics));
          const result = await answerQuery(written.project, parsed.query, own);
          expect(errors(result), block.id).toEqual([]);
          expect(result.answer?.block?.data, block.id).toEqual(block);
        }
        const card = built.data?.blocks.find((b) => b.id === "total");
        expect(card?.type === "kpi" ? card.value : undefined).toBe(42);
      } finally {
        await own.close();
      }
    });
  }
});

describe("a metric question on a control its metric's source can't take", () => {
  it("refuses a select pick or segment the metric's source has no column for", async () => {
    const written = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Membership",
        sources: {
          data: { type: "csv", path: "data.csv" },
          all: { type: "csv", path: "all.csv" },
        },
      },
      "data.csv": "city,team,status\nAustin,Alpha,Active\nBoston,Alpha,Inactive\n",
      "all.csv": "n\n17\n25\n",
      "metrics/total.yaml": metric({
        type: "aggregate",
        table: "all",
        aggregate: "sum",
        column: "n",
      }),
      "segments/boston.yaml": {
        label: "Boston",
        filters: [{ column: "city", op: "eq", value: "Boston" }],
      },
      "dashboards/roster.yaml": {
        title: "Roster",
        period: { asOf: "2026-05-01", range: "all_time", compare: "none" },
        filters: [
          { type: "select", id: "city", column: "city", options: ["Austin", "Boston"] },
          { type: "segment", id: "cities", segments: ["boston"] },
        ],
        blocks: [
          { type: "heatmap", id: "teams", x: "city", y: "team", value: "status" },
          { type: "kpi", id: "total", metric: "total" },
        ],
      },
    });
    const config = written.project.config.spec;
    if (config === undefined) throw new Error("invalid hatchmark.yaml");
    const own = await createDuckDbExecutor({ root: written.root, config });
    try {
      for (const asked of [
        { filters: [{ column: "city", op: "eq", value: "Boston" }] },
        { segments: ["boston"] },
      ]) {
        const parsed = parseMetricQuery({ dashboard: "roster", metrics: ["total"], ...asked });
        if (parsed.query === undefined) throw new Error(JSON.stringify(parsed.diagnostics));
        const result = await answerQuery(written.project, parsed.query, own);
        expect(result.answer, JSON.stringify(asked)).toBeUndefined();
        expect(
          result.diagnostics.filter((d) => d.severity === "error").map((d) => d.code),
          JSON.stringify(asked),
        ).not.toEqual([]);
      }
    } finally {
      await own.close();
    }
  });
});
