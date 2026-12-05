import { describe, expect, it } from "vitest";
import { type PlannedQuery, projectColumns, queryColumns } from "../../src/compiler/index.js";
import { CONFIG, projectFrom } from "../spec/helpers.js";

function twoPostgresSources(blocks: unknown[], extraColumns?: Record<string, string[]>) {
  const project = projectFrom({
    config: {
      ...CONFIG,
      sources: {
        requests: { type: "postgres", env: "DB_URL", table: "requests" },
        bot_requests: { type: "postgres", env: "DB_URL", table: "bot_requests" },
      },
    },
    metrics: {
      total_requests: {
        label: "Total requests",
        type: "aggregate",
        table: "requests",
        aggregate: "sum",
        column: "count",
        time: "day",
        format: { type: "number" },
        better: "up",
      },
      bot_total: {
        label: "Bot requests",
        type: "aggregate",
        table: "bot_requests",
        aggregate: "sum",
        column: "count",
        time: "day",
        format: { type: "number" },
        better: "up",
      },
    },
    dashboards: {
      overview: {
        title: "Overview",
        blocks,
      },
    },
    columns: extraColumns ?? {
      requests: ["day", "count", "path", "agent", "state", "tier", "unused"],
      bot_requests: ["day", "count", "path", "agent", "state", "tier", "unused"],
    },
  });
  return project;
}

describe("projectColumns", () => {
  it("includes a bar_list grouping column on sibling sources that crossfilter binds", () => {
    const project = twoPostgresSources([
      { type: "kpi", id: "total", metric: "total_requests" },
      { type: "bar_list", id: "top_paths", metric: "bot_total", by: "path" },
    ]);
    const cols = projectColumns(project);
    expect(cols.bot_requests).toEqual(["count", "day", "path"]);
    expect(cols.requests).toEqual(["count", "day", "path"]);
  });

  it("includes crossfilter columns for every crossfilterable sibling block type", () => {
    const cases: [string, unknown, string][] = [
      ["bar", { type: "bar", id: "b", metrics: ["bot_total"], by: "path" }, "path"],
      ["pie", { type: "pie", id: "b", metric: "bot_total", by: "path" }, "path"],
      ["donut", { type: "donut", id: "b", metric: "bot_total", by: "path" }, "path"],
      ["bar_list", { type: "bar_list", id: "b", metric: "bot_total", by: "path" }, "path"],
      ["table", { type: "table", id: "b", metrics: ["bot_total"], by: ["path"] }, "path"],
      [
        "map",
        { type: "map", id: "b", value: "bot_total", region: "state", geo: "us-states" },
        "state",
      ],
      ["heatmap", { type: "heatmap", id: "b", value: "bot_total", x: "tier", y: "agent" }, "agent"],
    ];
    for (const [label, block, column] of cases) {
      const project = twoPostgresSources([
        { type: "kpi", id: "total", metric: "total_requests" },
        block,
      ]);
      const cols = projectColumns(project);
      expect(cols.requests, label).toContain(column);
      expect(cols.bot_requests, label).toContain(column);
      expect(cols.requests, label).not.toContain("unused");
    }
  });

  it("leaves out columns that crossfilter does not bind across sources", () => {
    const project = twoPostgresSources(
      [
        { type: "kpi", id: "total", metric: "total_requests" },
        { type: "bar_list", id: "top_paths", metric: "bot_total", by: "path" },
        { type: "table", id: "multi", metrics: ["bot_total"], by: ["agent", "tier"] },
      ],
      {
        requests: ["day", "count", "agent", "tier", "unused"],
        bot_requests: ["day", "count", "path", "agent", "tier", "unused"],
      },
    );
    const cols = projectColumns(project);
    expect(cols.requests).toEqual(["count", "day"]);
    expect(cols.bot_requests).toEqual(["agent", "count", "day", "path", "tier"]);
  });

  it("leaves out crossfilter columns whose type kind differs between sources", () => {
    const project = twoPostgresSources([
      { type: "kpi", id: "total", metric: "total_requests" },
      { type: "bar_list", id: "top_paths", metric: "bot_total", by: "path" },
    ]);
    project.columnTypes.set("requests", [
      { name: "day", type: "DATE" },
      { name: "count", type: "BIGINT" },
      { name: "path", type: "INTEGER" },
    ]);
    project.columnTypes.set("bot_requests", [
      { name: "day", type: "DATE" },
      { name: "count", type: "BIGINT" },
      { name: "path", type: "VARCHAR" },
    ]);
    const cols = projectColumns(project);
    expect(cols.requests).toEqual(["count", "day"]);
    expect(cols.bot_requests).toEqual(["count", "day", "path"]);
  });

  it("leaves out crossfilter columns on a cross-source ratio when one side lacks the column", () => {
    const project = twoPostgresSources(
      [
        { type: "kpi", id: "share", metric: "bot_share" },
        { type: "bar_list", id: "top_paths", metric: "picker_total", by: "path" },
      ],
      {
        requests: ["day", "count", "unused"],
        bot_requests: ["day", "count", "path", "unused"],
        picker_events: ["day", "count", "path"],
      },
    );
    if (project.config.spec !== undefined) {
      project.config.spec.sources.picker_events = {
        type: "postgres",
        env: "DB_URL",
        table: "picker_events",
      };
    }
    const base = project.metrics.get("bot_total");
    if (base === undefined) throw new Error("missing bot_total");
    project.metrics.set("picker_total", {
      ...base,
      file: "metrics/picker_total.yaml",
      spec: {
        label: "Picker events",
        type: "aggregate",
        table: "picker_events",
        aggregate: "sum",
        column: "count",
        time: "day",
        format: { type: "number" },
        better: "up",
      },
    });
    project.metrics.set("bot_share", {
      ...base,
      file: "metrics/bot_share.yaml",
      spec: {
        label: "Bot share",
        type: "ratio",
        numerator: "bot_total",
        denominator: "total_requests",
        format: { type: "percent", decimals: 1 },
        better: "down",
      },
    });
    const cols = projectColumns(project);
    expect(cols.requests).toEqual(["count", "day"]);
    expect(cols.bot_requests).toEqual(["count", "day"]);
    expect(cols.picker_events).toEqual(["count", "day", "path"]);
  });
});

describe("queryColumns", () => {
  it("collects columns referenced in where and among dimensions", () => {
    const query: PlannedQuery = {
      id: "q_1",
      source: "requests",
      input: { type: "postgres", env: "DB_URL", table: "requests" },
      measures: [
        {
          metric: "total_requests",
          components: [
            {
              id: "total__sum",
              aggregate: "sum",
              column: "count",
              filters: [],
              reaggregate: "sum",
            },
          ],
          combine: { op: "identity", component: "total__sum" },
        },
      ],
      dimensions: [],
      groupingSets: [[]],
      window: { range: "all_time", shift: "none" },
      params: [],
      where: [{ column: "status", op: "eq", value: "ok" }],
      among: {
        dimensions: [{ kind: "column", column: "path" }],
        rows: [["/docs"]],
      },
    };
    expect(queryColumns([query])).toEqual({
      requests: ["count", "path", "status"],
    });
  });
});
