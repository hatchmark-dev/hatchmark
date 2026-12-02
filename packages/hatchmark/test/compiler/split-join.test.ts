import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { build } from "../../src/cli/commands/build.js";
import type { CommandContext } from "../../src/cli/io.js";
import {
  blockReach,
  combinedState,
  customRangeDashboard,
  joinPage,
  planDashboard,
  splitPage,
  stateKey,
} from "../../src/compiler/index.js";
import type { PageData } from "../../src/compiler/page-state.js";
import { PROJECT_DEFAULTS, type Project } from "../../src/spec/index.js";
import { metric, removeProjects, writeProject } from "../node/fixture.js";

afterAll(removeProjects);

const io = {
  stdout: () => {},
  stderr: () => {},
  cwd: "/",
  env: {},
  stdoutIsTTY: false,
  isAgent: async () => false,
};

const config = {
  ...PROJECT_DEFAULTS,
  name: "Example",
  timezone: "UTC",
  telemetry: false,
  sources: { events: { type: "csv", path: "data/events.csv" } },
};
const period = { asOf: "2026-06-30", range: "last_90_days", compare: "none" };
const periodFilter = {
  type: "period",
  id: "period",
  options: ["last_30_days", "last_90_days"],
  default: "last_90_days",
};
const orders = metric({ type: "aggregate", table: "events", time: "day", aggregate: "count" });

async function built(root: string, split = false) {
  const ctx: CommandContext = {
    io: { ...io, cwd: root },
    root,
    mode: "json",
    color: false,
    quiet: false,
  };
  const manifest = path.join(root, "split.json");
  const result = await build(ctx, {
    freshness: true,
    split,
    cache: false,
    ...(split ? { splitManifest: manifest } : {}),
  });
  expect(result.json).toMatchObject({ ok: true });
  const read = async (file: string) =>
    JSON.parse(await readFile(path.join(root, "dist", file), "utf8"));
  if (split) return JSON.parse(await readFile(manifest, "utf8"));
  const { positional: _, ...page } = await read("_hatchmark/api/dashboards/sales.json");
  return page as PageData;
}

function cut(project: Project, page: PageData) {
  return splitPage(page, blockReach(project, "sales"));
}

it("keeps the keys of a multiple select on exact preset rows, in every part and once joined", async () => {
  const { root, project } = await writeProject({
    "hatchmark.yaml": config,
    "data/events.csv":
      "day,country,customer\n2026-06-15,US,u1\n2026-06-16,CA,c1\n2026-06-17,MX,m1\n",
    "metrics/customers.yaml": metric({
      type: "aggregate",
      table: "events",
      time: "day",
      aggregate: "count_distinct",
      column: "customer",
    }),
    "metrics/orders.yaml": orders,
    "dashboards/sales.yaml": {
      title: "Sales",
      period,
      filters: [
        periodFilter,
        { type: "select", id: "country", column: "country", label: "Country", multiple: true },
      ],
      blocks: [
        { type: "kpi", id: "customers", metric: "customers" },
        { type: "kpi", id: "orders", metric: "orders" },
      ],
    },
  });
  const page = (await built(root)) as PageData;
  const { shell, parts } = cut(project, page);
  const own = parts.find((p) => p.block === "customers");
  if (own === undefined) throw new Error("no customers part");
  const key = stateKey([[]], "");
  const read = (p: PageData) =>
    combinedState(
      p.segments?.combine as never,
      key,
      { country: ["US", "CA"] },
      { country: ["US", "CA"] },
    )?.periods?.presets.last_30_days?.blocks.find((b) => b.id === "customers");
  expect(read(page)).toMatchObject({ value: 2 });
  expect(
    read(
      joinPage(
        shell,
        parts.map((p) => p.page),
      ),
    ),
  ).toMatchObject({ value: 2 });
  expect(read(joinPage(shell, [own.page]))).toMatchObject({ value: 2 });
});

it("gives a text block no query when its id is a query's id", async () => {
  const fixture = (notes: unknown[] = []) =>
    writeProject({
      "hatchmark.yaml": config,
      "data/events.csv": "day,country\n2026-06-15,US\n2026-06-16,CA\n2026-06-17,MX\n",
      "metrics/orders.yaml": orders,
      "dashboards/sales.yaml": {
        title: "Sales",
        period,
        filters: [periodFilter],
        blocks: [{ type: "kpi", id: "orders", metric: "orders" }, ...notes],
      },
    });
  const first = await fixture();
  const [query] = planDashboard(first.project, "sales").plan?.blocks[0]?.queryIds ?? [];
  expect(query).toMatch(/^q_[0-9a-f]+$/);
  const second = await fixture([{ type: "text", id: query, markdown: "Welcome." }]);
  const manifest = await built(second.root, true);
  const entry = manifest.pages[0].parts.find((p: { block: string }) => p.block === query);
  expect(entry.metrics).toEqual([]);
  const part = JSON.parse(await readFile(path.join(second.root, "dist", entry.file), "utf8"));
  expect(part.periods.custom.plan.queries).toEqual([]);
  expect(part.periods.custom.cubes).toEqual({});
});

it("joins custom-range text orders in the page's locale order", async () => {
  const { root, project } = await writeProject({
    "hatchmark.yaml": config,
    "data/events.csv":
      "day,axis_1,axis_2,axis_3\n2026-06-15,Gamma,Alpha,Beta\n2026-06-16,Gamma,Beta,Gamma\n",
    "metrics/orders.yaml": orders,
    "dashboards/sales.yaml": {
      title: "Sales",
      period,
      filters: [periodFilter],
      blocks: [1, 2, 3].map((n) => ({
        type: "table",
        id: `table_${n}`,
        by: [`axis_${n}`],
        metrics: ["orders"],
      })),
    },
  });
  const page = (await built(root)) as PageData;
  const { shell, parts } = cut(project, page);
  const joined = joinPage(
    shell,
    parts.map((p) => p.page),
  );
  expect(joined.periods?.custom?.textOrder).toEqual(page.periods?.custom?.textOrder);
  const range = { start: "2026-06-15", end: "2026-06-17" };
  const custom = (p: PageData) => p.periods?.custom as NonNullable<PageData["periods"]>["custom"];
  expect(customRangeDashboard(custom(joined) as never, "period", range).blocks).toEqual(
    customRangeDashboard(custom(page) as never, "period", range).blocks,
  );
});

it("keeps a block's part free of picks another block's metric chooses in a filter state", async () => {
  const sum = (column: string) =>
    metric({
      type: "aggregate",
      table: "events",
      time: "day",
      aggregate: "sum",
      column,
      filters: [{ column, op: "gt", value: 0 }],
    });
  const revenuePart = async (costTop: "CA" | "MX") => {
    const { root } = await writeProject({
      "hatchmark.yaml": config,
      "data/events.csv": `${[
        "day,channel,region,revenue,cost",
        "2026-06-25,Direct,US,300,10",
        `2026-06-25,Direct,CA,0,${costTop === "CA" ? 300 : 0}`,
        `2026-06-25,Direct,MX,30,${costTop === "MX" ? 300 : 100}`,
        "2026-06-25,Partner,US,10,30",
        "2026-06-25,Partner,CA,250,20",
        "2026-06-25,Partner,MX,20,500",
      ].join("\n")}\n`,
      "metrics/revenue.yaml": sum("revenue"),
      "metrics/cost.yaml": sum("cost"),
      "dashboards/sales.yaml": {
        title: "Sales",
        period,
        filters: [{ type: "select", id: "channel", column: "channel", label: "Channel" }],
        blocks: [
          { type: "bar_list", id: "rev", metric: "revenue", by: "region", limit: 1 },
          { type: "bar_list", id: "cost_bar", metric: "cost", by: "region", limit: 1 },
          { type: "kpi", id: "revenue_kpi", metric: "revenue" },
        ],
      },
    });
    const manifest = await built(root, true);
    const own = manifest.pages[0].parts.find(
      (p: { block: string; pick?: string }) => p.block === "rev" && p.pick === undefined,
    );
    expect(own.metrics).toEqual(["revenue"]);
    return readFile(path.join(root, "dist", own.file), "utf8");
  };
  expect(await revenuePart("CA")).toBe(await revenuePart("MX"));
});

it("lists the same parts whichever value another block's metric ranks first", async () => {
  const page = async (leader: string) => {
    const revenue: Record<string, number> = {
      US: 300,
      Europe: 500,
      "Asia Pacific": 100,
      "Latin America": 400,
    };
    const { root } = await writeProject({
      "hatchmark.yaml": config,
      "data/events.csv": `day,region,revenue,cost\n${Object.entries(revenue)
        .map(([region, amount]) => `2026-06-25,${region},${amount},${region === leader ? 900 : 10}`)
        .join("\n")}\n`,
      "metrics/revenue.yaml": metric({
        type: "aggregate",
        table: "events",
        time: "day",
        aggregate: "sum",
        column: "revenue",
      }),
      "metrics/cost.yaml": metric({
        type: "aggregate",
        table: "events",
        time: "day",
        aggregate: "sum",
        column: "cost",
      }),
      "dashboards/sales.yaml": {
        title: "Sales",
        period,
        filters: [periodFilter],
        blocks: [
          {
            type: "table",
            id: "rev_region",
            by: ["region"],
            metrics: ["revenue"],
            sort: { by: "revenue", order: "desc" },
            limit: 3,
          },
          { type: "bar_list", id: "cost_region", metric: "cost", by: "region", limit: 1 },
          { type: "kpi", id: "rev", metric: "revenue" },
        ],
      },
    });
    const manifest = await built(root, true);
    const html = await readFile(path.join(root, "dist", manifest.pages[0].file), "utf8");
    return { html, parts: manifest.pages[0].parts.map((p: { file: string }) => p.file) };
  };
  const before = await page("Asia Pacific");
  const after = await page("Latin America");
  expect(before.parts).toContain("sales/_blocks/rev_region@region.json");
  expect(after.parts).toEqual(before.parts);
  expect(after.html).toBe(before.html);
});
