import { readFile } from "node:fs/promises";
import path from "node:path";
import type {
  BarListData,
  DashboardData,
  TableData,
} from "@hatchmark/render/compiler/dashboard-data.js";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, describe, expect, it } from "vitest";
import { crossKey } from "../../src/compiler/index.js";
import { runPeriodData } from "../../src/compiler/period-build.js";
import { customRangeDashboard } from "../../src/compiler/period-data.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

afterAll(removeProjects);

const config = {
  ...PROJECT_DEFAULTS,
  name: "Filtered bar lists",
  timezone: "UTC",
  sources: { orders: { type: "csv", path: "data/orders.csv" } },
};
const base = { table: "orders", time: "at" };
const paid = { column: "status", op: "eq", value: "paid" };
const period = { asOf: "2026-12-02", range: "last_complete_month", compare: "none" };

function rows(d: DashboardData | undefined, id: string) {
  const b = d?.blocks.find((x) => x.id === id) as BarListData | undefined;
  return b?.rows.map((r) => [r.key, r.value, r.rank]);
}

describe("a bar list of a ratio with a filtered numerator", () => {
  it("keeps 0% for a filtered distinct-count numerator, ranked at the bottom", async () => {
    const p = await writeProject({
      "hatchmark.yaml": config,
      "data/orders.csv":
        "at,browser,status,customer\n2026-11-05,Chrome,paid,C1\n2026-11-05,Firefox,browsing,C2\n2026-12-02,Chrome,paid,C1\n",
      "metrics/paid.yaml": metric({
        ...base,
        type: "aggregate",
        aggregate: "count_distinct",
        column: "customer",
        filters: [paid],
      }),
      "metrics/all.yaml": metric({
        ...base,
        type: "aggregate",
        aggregate: "count_distinct",
        column: "customer",
      }),
      "metrics/share.yaml": metric(
        { type: "ratio", numerator: "paid", denominator: "all" },
        { type: "percent" },
      ),
      "dashboards/repro.yaml": {
        title: "Repro",
        period,
        blocks: [
          { type: "bar_list", id: "list", metric: "share", by: "browser" },
          {
            type: "bar_list",
            id: "bottom",
            metric: "share",
            by: "browser",
            order: "asc",
            limit: 1,
          },
          { type: "table", id: "table", metrics: ["share"], by: ["browser"] },
        ],
      },
    });
    const out = await run(p.root, p.project, "repro", { threads: 1 });
    expect(out.diagnostics.filter((x) => x.severity === "error")).toEqual([]);
    const table = out.data?.blocks.find((b) => b.id === "table") as TableData | undefined;
    expect(table?.rows.find((r) => r.keys[0] === "Firefox")?.values.share).toBe(0);
    expect(rows(out.data, "list")).toEqual([
      ["Chrome", 1, 1],
      ["Firefox", 0, 2],
    ]);
    expect(rows(out.data, "bottom")).toEqual([["Firefox", 0, 1]]);
  });
  it("ranks a zero one side reads and drops a category neither side reads", async () => {
    const counted = { ...base, type: "aggregate", aggregate: "count_distinct", column: "customer" };
    const p = await writeProject({
      "hatchmark.yaml": config,
      "data/orders.csv":
        "at,browser,status,customer\n2026-11-05,Chrome,paid,C1\n2026-11-05,Safari,refunded,C2\n2026-11-05,Firefox,browsing,C3\n2026-12-02,Chrome,paid,C1\n",
      "metrics/paid.yaml": metric({ ...counted, filters: [paid] }),
      "metrics/completed.yaml": metric({
        ...counted,
        filters: [{ column: "status", op: "in", values: ["paid", "refunded"] }],
      }),
      "metrics/share.yaml": metric(
        { type: "ratio", numerator: "paid", denominator: "completed" },
        { type: "percent" },
      ),
      "dashboards/repro.yaml": {
        title: "Repro",
        period,
        blocks: [
          { type: "bar_list", id: "list", metric: "share", by: "browser", order: "asc", limit: 1 },
          { type: "table", id: "table", metrics: ["share"], by: ["browser"] },
        ],
      },
    });
    const oracle = await Oracle.open();
    try {
      const eligible = await oracle.rows(
        `SELECT browser, CAST(count(DISTINCT customer) FILTER (WHERE status = 'paid') AS DOUBLE) / nullif(count(DISTINCT customer) FILTER (WHERE status IN ('paid', 'refunded')), 0) AS share FROM read_csv('${p.root}/data/orders.csv') WHERE "at" >= DATE '2026-11-01' AND "at" < DATE '2026-12-01' GROUP BY browser HAVING count(*) FILTER (WHERE status IN ('paid', 'refunded')) > 0 ORDER BY share, browser`,
      );
      expect(eligible).toEqual([
        { browser: "Safari", share: 0 },
        { browser: "Chrome", share: 1 },
      ]);
      const out = await run(p.root, p.project, "repro", { threads: 1 });
      expect(out.diagnostics.filter((x) => x.severity === "error")).toEqual([]);
      const table = out.data?.blocks.find((b) => b.id === "table") as TableData | undefined;
      expect(table?.rows.some((r) => r.keys[0] === "Firefox")).toBe(true);
      expect(rows(out.data, "list")).toEqual([["Safari", 0, 1]]);
      const list = out.data?.blocks.find((b) => b.id === "list") as BarListData | undefined;
      expect(list?.more).toBe(1);
    } finally {
      oracle.close();
    }
  });
});

describe("custom dates beside a filtered bar list", () => {
  it.each(["paid", "pending"])(
    "span every day of data when only a filtered list is on the page (%s later)",
    async (status) => {
      const p = await writeProject({
        "hatchmark.yaml": config,
        "data/orders.csv": `at,browser,status\n2026-11-05,Firefox,browsing\n2026-11-28,Chrome,${status}\n2026-12-02,Chrome,pending\n`,
        "metrics/paid.yaml": metric({
          ...base,
          type: "aggregate",
          aggregate: "count",
          filters: [paid],
        }),
        "dashboards/repro.yaml": {
          title: "Repro",
          period,
          filters: [
            {
              type: "period",
              id: "period",
              options: [{ last_complete: "month" }, "all_time"],
              default: { last_complete: "month" },
            },
          ],
          blocks: [{ type: "bar_list", id: "list", metric: "paid", by: "browser" }],
        },
      });
      const out = await run(p.root, p.project, "repro", { threads: 1 });
      expect(out.diagnostics.filter((x) => x.severity === "error")).toEqual([]);
      if (out.data === undefined || p.project.config.spec === undefined) throw new Error("no data");
      const executor = await createDuckDbExecutor({
        root: p.root,
        config: p.project.config.spec,
        threads: 1,
      });
      try {
        const result = await runPeriodData(p.project, "repro", executor, out.data);
        expect(result.diagnostics.filter((x) => x.severity === "error")).toEqual([]);
        const custom = result.data?.custom;
        expect(custom?.span.start).toBe("2026-11-05");
        if (custom === undefined || result.data === undefined) throw new Error("no custom ranges");
        const view = customRangeDashboard(custom, result.data.filter, {
          start: "2026-11-05",
          end: "2026-11-06",
        });
        expect(rows(view, "list")).toEqual([]);
      } finally {
        await executor.close();
      }
    },
  );
});

const ROWS =
  "at,browser,region,status,amount\n2026-11-05,Chrome,East,paid,120\n2026-11-05,Firefox,East,paid,0\n2026-11-05,Edge,East,browsing,100\n2026-11-05,Chrome,West,browsing,120\n2026-11-05,Firefox,West,paid,120\n2026-12-02,Chrome,East,paid,120\n";
type Segments = {
  states: Record<string, { data: DashboardData } | undefined>;
  picks?: Record<string, { blocks: Record<string, { id: string; value?: unknown }[]> } | undefined>;
};
const REGION = [{ type: "select", id: "region", column: "region", default: "East" }];

describe("filters a bar list reads and filters it does not", () => {
  it("keeps a zero from a condition inside SQL that native filters leave out", async () => {
    const p = await writeProject({
      "hatchmark.yaml": config,
      "data/orders.csv": ROWS,
      "metrics/paid_native.yaml": metric({
        ...base,
        type: "aggregate",
        aggregate: "count",
        filters: [paid, { column: "amount", op: "gt", value: 100 }],
      }),
      "metrics/paid_sql.yaml": metric({
        ...base,
        type: "sql",
        sql: "count(CASE WHEN amount > 100 THEN 1 END)",
        additive: true,
        filters: [paid],
      }),
      "dashboards/repro.yaml": {
        title: "Controls",
        period,
        filters: REGION,
        blocks: [
          { type: "bar_list", id: "nat", metric: "paid_native", by: "browser", order: "asc" },
          { type: "bar_list", id: "sql", metric: "paid_sql", by: "browser", order: "asc" },
        ],
      },
    });
    const out = await run(p.root, p.project, "repro", { threads: 1 });
    expect(out.diagnostics.filter((x) => x.severity === "error")).toEqual([]);
    expect(rows(out.data, "nat")).toEqual([["Chrome", 1, 1]]);
    expect(rows(out.data, "sql")).toEqual([
      ["Firefox", 0, 1],
      ["Chrome", 1, 2],
    ]);
  });

  it("picks a kept zero and offers no pick for a dropped category", async () => {
    const p = await writeProject({
      "hatchmark.yaml": config,
      "data/orders.csv": ROWS,
      "metrics/paid_sum.yaml": metric({
        ...base,
        type: "aggregate",
        aggregate: "sum",
        column: "amount",
        filters: [paid],
      }),
      "metrics/orders.yaml": metric({ ...base, type: "aggregate", aggregate: "count" }),
      "dashboards/repro.yaml": {
        title: "Controls",
        period,
        filters: REGION,
        blocks: [
          {
            type: "bar_list",
            id: "list",
            metric: "paid_sum",
            by: "browser",
            order: "asc",
            limit: 1,
          },
          { type: "kpi", id: "count", metric: "orders" },
        ],
      },
    });
    const result = await buildProject(p.root, ["--no-cache"]);
    expect(result.code, JSON.stringify(result.report)).toBe(0);
    const html = await readFile(path.join(p.root, "dist/repro/index.html"), "utf8");
    const embedded = html.match(
      /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s,
    )?.[1];
    const data = readSegments(JSON.parse(embedded ?? "{}") as Segments);
    const header = JSON.stringify([["East"], ""]);
    const other = JSON.stringify([["West"], ""]);
    const list = data.states[header]?.data.blocks.find((b) => b.id === "list") as
      | BarListData
      | undefined;
    expect(list?.rows.map((r) => [r.key, r.value, r.rank])).toEqual([["Firefox", 0, 1]]);
    expect(list?.pick).toEqual({ id: "browser", keys: ["Firefox"], more: ["Chrome"] });
    const value = (key: string, state = header) =>
      data.picks?.[crossKey(state, "browser", key)]?.blocks[""]?.find((b) => b.id === "count")
        ?.value;
    expect(value("Firefox")).toBe(1);
    expect(value("Edge")).toBeUndefined();
    expect(value("Chrome", other)).toBeUndefined();
  });
});
