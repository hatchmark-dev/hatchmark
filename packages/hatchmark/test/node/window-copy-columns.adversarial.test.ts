import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, describe, expect, it } from "vitest";
import { periodPage } from "../../src/cli/commands/build.js";
import { explainDashboard, projectColumns, runDashboard } from "../../src/compiler/index.js";
import type { Projection } from "../../src/node/database.js";
import {
  createDuckDbExecutor,
  type DatabaseCopy,
  type DatabaseStore,
  nodeProjectHost,
} from "../../src/node/index.js";
import { loadProject, type Project } from "../../src/spec/index.js";

type Config = NonNullable<Project["config"]["spec"]>;

import { toYaml } from "../yaml.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const GLOBAL_SALES = path.join(REPO_ROOT, "packages", "hatchmark", "examples", "global-sales");
const FULL_SWEEP = process.env.HM_SWEEP === "full";

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface CsvTable {
  path: string;
  types: { name: string; type: string }[];
}

function windowCopyOracleStore(
  root: string,
  origRoot: string,
  csv: Record<string, CsvTable>,
  useProjection: boolean,
): DatabaseStore {
  let projection: Readonly<Record<string, Projection>> = {};
  let seq = 0;
  const cache = path.join(root, ".hatchmark", "cache");
  mkdirSync(cache, { recursive: true });
  return {
    root,
    project(columns) {
      projection = columns;
    },
    async copy(name): Promise<DatabaseCopy> {
      const table = csv[name];
      if (table === undefined) throw new Error(`unknown table ${name}`);
      const projected = useProjection ? projection[name] : undefined;
      const wanted =
        projected === null || projected === undefined
          ? undefined
          : new Set(projected.map((c) => c.toLowerCase()));
      const matched =
        wanted === undefined
          ? table.types
          : table.types.filter((c) => wanted.has(c.name.toLowerCase()));
      const kept = matched.length > 0 ? matched : table.types.slice(0, 1);
      const copied = kept.length === table.types.length ? undefined : kept.map((c) => c.name);
      const rel = path.join(".hatchmark", "cache", `${name}-${seq++}.parquet`);
      const inst = await DuckDBInstance.create(":memory:");
      const con = await inst.connect();
      try {
        const select = kept
          .map((c) => `TRY_CAST("${c.name}" AS ${c.type}) AS "${c.name}"`)
          .join(", ");
        const srcPath = path.join(origRoot, table.path).replaceAll("'", "''");
        const dstPath = path.join(root, rel).replaceAll("'", "''");
        await con.run(
          `COPY (SELECT ${select} FROM read_csv('${srcPath}', header=true, all_varchar=true)) TO '${dstPath}' (FORMAT parquet)`,
        );
      } finally {
        con.closeSync();
        inst.closeSync();
      }
      return {
        file: rel,
        stored_at: "2026-12-01T00:00:00.000Z",
        origin: "database",
        columns: table.types,
        decimals: [],
        ...(copied === undefined ? {} : { copied }),
      };
    },
    async describe(name) {
      const table = csv[name];
      if (table === undefined) throw new Error(`unknown table ${name}`);
      return { columns: table.types, decimals: [], origin: "database" };
    },
    async verify() {},
    checkChars() {},
    async chars() {
      return [];
    },
    async session() {
      throw new Error("no session");
    },
    async close() {},
  };
}

function stripTimestamps(value: unknown): string {
  return JSON.stringify(value, (k, v) =>
    k === "stored_at" || k === "generatedAt" || k === "builtAt" ? undefined : v,
  );
}

async function runProjectVariant(origRoot: string, useProjection: boolean) {
  const loaded = await loadProject(nodeProjectHost(origRoot, {}));
  const project = loaded.project;
  if (project === undefined || project.config.spec === undefined) {
    throw new Error(`failed to load ${origRoot}`);
  }
  const spec = project.config.spec;
  const csv: Record<string, CsvTable> = {};
  const sources: Config["sources"] = {};
  for (const [name, src] of Object.entries(spec.sources ?? {})) {
    const types = project.columnTypes.get(name);
    if (src.type === "csv" && types !== undefined) {
      csv[name] = { path: src.path, types };
      const { path: _p, type: _t, delimiter: _d, ...rest } = src;
      sources[name] = {
        ...rest,
        type: "postgres",
        env: "HM_WINDOW_ORACLE",
        table: name,
        read: "window",
      };
    } else {
      sources[name] = src;
    }
  }
  const config: Config = { ...spec, sources };
  const mutated: Project = { ...project, config: { ...project.config, spec: config } };
  const root = mkdtempSync(path.join(tmpdir(), "hm-win-oracle-"));
  temps.push(root);
  const store = windowCopyOracleStore(root, origRoot, csv, useProjection);
  store.project(projectColumns(mutated));
  const executor = await createDuckDbExecutor({ root, config, databases: store });
  const out: Record<string, string> = {};
  const errors: string[] = [];
  const now = new Date("2026-12-01T00:00:00Z");
  const crossed: Project = { ...mutated, crossfilter: true };
  try {
    for (const name of [...mutated.dashboards.keys()].sort()) {
      const r = await runDashboard(crossed, name, executor, now);
      for (const d of r.diagnostics) {
        if (d.severity === "error" || d.code === "HM2015") {
          errors.push(`${name} run ${d.code} ${d.message}`);
        }
      }
      out[`${name}:run`] =
        stripTimestamps(r.data) + stripTimestamps(r.diagnostics.map((d) => [d.code, d.message]));
      if (r.data !== undefined) {
        const p = await periodPage(crossed, name, executor, r.data, now);
        for (const d of p.diagnostics) {
          if (d.severity === "error" || d.code === "HM2015") {
            errors.push(`${name} period ${d.code} ${d.message}`);
          }
        }
        out[`${name}:page`] =
          stripTimestamps(p.page) + stripTimestamps(p.diagnostics.map((d) => [d.code, d.message]));
      }
      const plain = await runDashboard(mutated, name, executor, now);
      for (const d of plain.diagnostics) {
        if (d.severity === "error") errors.push(`${name} plain ${d.code} ${d.message}`);
      }
      out[`${name}:plain`] = stripTimestamps(plain.data);
      const ex = await explainDashboard(crossed, name, executor, undefined, now);
      for (const d of ex.diagnostics) {
        if (d.severity === "error") errors.push(`${name} explain ${d.code} ${d.message}`);
      }
      out[`${name}:explain`] = stripTimestamps(ex.blocks);
    }
  } finally {
    await executor.close();
  }
  return { out, errors };
}

function createThreeSourceProject(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "hm-win-synth-"));
  temps.push(dir);
  for (const sub of ["data", "metrics", "dashboards", "segments"]) {
    mkdirSync(path.join(dir, sub), { recursive: true });
  }
  const ordersSrc = path.join(GLOBAL_SALES, "data", "orders.csv");
  copyFileSync(ordersSrc, path.join(dir, "data", "orders.csv"));
  const lines = readFileSync(ordersSrc, "utf8").trimEnd().split("\n");
  const header = (lines[0] ?? "").split(",");
  const idx = (col: string) => header.indexOf(col);
  const tiers = ["gold", "silver", "bronze"];
  const devices = ["ios", "android", "web"];
  const clickRows = ["clicked_at,Channel,category,country,region,tier,device,clicks"];
  const customerIds = new Set<string>();
  for (let i = 1; i < lines.length; i++) {
    const cells = (lines[i] ?? "").split(",");
    const rowIdx = i - 1;
    const cid = cells[idx("customer_id")] ?? "";
    if (cid) customerIds.add(cid);
    clickRows.push(
      [
        cells[idx("ordered_at")],
        cells[idx("channel")],
        cells[idx("category")],
        cells[idx("country")],
        cells[idx("region")],
        tiers[rowIdx % 3],
        devices[rowIdx % 7 === 0 ? 2 : rowIdx % 3],
        String(1 + (rowIdx % 5)),
      ].join(","),
    );
  }
  writeFileSync(path.join(dir, "data", "clicks.csv"), `${clickRows.join("\n")}\n`);
  const sortedIds = [...customerIds].sort();
  const vipRows = ["customer_id,since,tier"];
  for (let i = 0; i < sortedIds.length; i += 4) {
    vipRows.push(`${sortedIds[i]},2024-01-01,${i % 8 === 0 ? "gold" : "silver"}`);
  }
  writeFileSync(path.join(dir, "data", "vips.csv"), `${vipRows.join("\n")}\n`);

  writeFileSync(
    path.join(dir, "hatchmark.yaml"),
    toYaml({
      version: 1,
      name: "Three Source Oracle",
      dataDir: "data",
      metricsDir: "metrics",
      dashboardsDir: "dashboards",
      segmentsDir: "segments",
      outDir: "dist",
      locale: "en-US",
      currency: "USD",
      timezone: "America/New_York",
      anchors: { week: "sunday" },
      telemetry: false,
      sources: {
        orders: { type: "csv", path: "data/orders.csv", freshness: { column: "ordered_at" } },
        clicks: { type: "csv", path: "data/clicks.csv" },
        vips: { type: "csv", path: "data/vips.csv" },
      },
    }),
  );

  const metrics: Record<string, unknown> = {
    clicks: {
      label: "Clicks",
      type: "aggregate",
      table: "clicks",
      aggregate: "sum",
      column: "clicks",
      time: "clicked_at",
      format: { type: "number" },
      better: "up",
    },
    conversion: {
      label: "Orders per click",
      type: "ratio",
      numerator: "placed",
      denominator: "clicks",
      format: { type: "number" },
      better: "up",
    },
    customers: {
      label: "Customers",
      type: "aggregate",
      table: "orders",
      aggregate: "count_distinct",
      column: "customer_id",
      time: "ordered_at",
      format: { type: "number" },
      better: "up",
    },
    ios_clicks: {
      label: "iOS clicks",
      type: "aggregate",
      table: "clicks",
      aggregate: "sum",
      column: "clicks",
      filters: [{ column: "device", op: "eq", value: "ios" }],
      time: "clicked_at",
      format: { type: "number" },
      better: "up",
    },
    placed: {
      label: "Placed",
      type: "aggregate",
      table: "orders",
      aggregate: "count",
      time: "ordered_at",
      format: { type: "number" },
      better: "up",
    },
    refund_rate: {
      label: "Refund rate",
      type: "ratio",
      numerator: "refunded",
      denominator: "placed",
      format: { type: "percent" },
      better: "down",
    },
    refunded: {
      label: "Refunded",
      type: "aggregate",
      table: "orders",
      aggregate: "count",
      filters: [{ column: "status", op: "eq", value: "refunded" }],
      time: "ordered_at",
      format: { type: "number" },
      better: "down",
    },
    revenue: {
      label: "Revenue",
      type: "aggregate",
      table: "orders",
      aggregate: "sum",
      column: "amount",
      filters: [{ column: "status", op: "eq", value: "paid" }],
      time: "ordered_at",
      format: { type: "currency" },
      better: "up",
    },
    vip_revenue: {
      label: "VIP revenue",
      type: "aggregate",
      table: "orders",
      aggregate: "sum",
      column: "amount",
      filters: [{ column: "customer_id", op: "in_table", table: "vips", key: "customer_id" }],
      time: "ordered_at",
      format: { type: "currency" },
      better: "up",
    },
  };
  for (const [name, body] of Object.entries(metrics)) {
    writeFileSync(path.join(dir, "metrics", `${name}.yaml`), toYaml(body));
  }

  const segments: Record<string, unknown> = {
    mobile: {
      label: "Mobile",
      filters: [{ column: "device", op: "in", values: ["ios", "android"] }],
    },
    paid: {
      label: "Paid",
      filters: [{ column: "channel", op: "in", values: ["Paid search", "Social", "Affiliate"] }],
    },
    vip: {
      label: "VIP",
      filters: [{ column: "customer_id", op: "in_table", table: "vips", key: "customer_id" }],
    },
  };
  for (const [name, body] of Object.entries(segments)) {
    writeFileSync(path.join(dir, "segments", `${name}.yaml`), toYaml(body));
  }

  const dashboards: Record<string, unknown> = {
    picks: {
      title: "Picks",
      period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
      blocks: [
        { type: "kpi", id: "revenue", metric: "revenue", sparkline: true },
        { type: "kpi", id: "rate", metric: "refund_rate" },
        { type: "kpi", id: "customers", metric: "customers" },
        { type: "line", id: "trend", metrics: ["revenue"], grain: "month", split: "region" },
        { type: "bar_list", id: "by_cat", metric: "clicks", by: "category" },
        { type: "donut", id: "by_channel", metric: "ios_clicks", by: "Channel" },
        { type: "pie", id: "by_tier", metric: "clicks", by: "tier" },
        { type: "map", id: "world", geo: "world-countries", region: "country", value: "clicks" },
        { type: "heatmap", id: "heat", value: "clicks", x: "device", y: "region" },
        { type: "table", id: "t", metrics: ["clicks"], by: ["device"] },
      ],
    },
    filtered: {
      title: "Filtered",
      period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
      filters: [
        {
          type: "period",
          id: "period",
          options: [{ last: 30, unit: "day" }, { to_date: "quarter" }, { last: 12, unit: "month" }],
          default: { last: 12, unit: "month" },
        },
        { type: "select", id: "region", label: "Region", column: "region", multiple: true },
      ],
      blocks: [
        { type: "kpi", id: "customers", metric: "customers" },
        { type: "kpi", id: "revenue", metric: "revenue" },
        { type: "bar", id: "by_cat", metrics: ["clicks"], by: "category" },
        { type: "bar_list", id: "by_country", metric: "revenue", by: "country" },
        { type: "table", id: "by_tier", metrics: ["clicks", "ios_clicks"], by: ["tier"] },
      ],
    },
    ratio: {
      title: "Ratio",
      period: { asOf: "latest_data", range: "last_12_months", compare: "none" },
      blocks: [
        { type: "kpi", id: "conv", metric: "conversion" },
        { type: "kpi", id: "placed", metric: "placed" },
        { type: "kpi", id: "clicks", metric: "clicks" },
        { type: "bar_list", id: "by_tier", metric: "clicks", by: "tier" },
        { type: "bar_list", id: "by_cat", metric: "clicks", by: "category" },
      ],
    },
    segmented: {
      title: "Segmented",
      period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
      filters: [
        { type: "segment", id: "segs", segments: ["paid", "mobile", "vip"] },
        { type: "grain", id: "grain", options: ["week", "month"], default: "month" },
      ],
      blocks: [
        { type: "kpi", id: "rev", metric: "revenue" },
        { type: "kpi", id: "vip", metric: "vip_revenue" },
        {
          type: "text",
          id: "txt",
          markdown: "Revenue {{ revenue }} from {{ customers }} customers",
        },
        {
          type: "line",
          id: "clicks_trend",
          metrics: ["clicks"],
          grain: "month",
          grains: ["week", "month"],
        },
        { type: "bar_list", id: "dev", metric: "clicks", by: "device" },
        { type: "bar", id: "by_tier", metrics: ["clicks"], by: "tier" },
        {
          type: "table",
          id: "by_country",
          metrics: ["revenue", "vip_revenue", "customers"],
          by: ["country"],
        },
        { type: "cohort", id: "coh", metric: "customers", entity: "customer_id", grain: "month" },
      ],
    },
  };
  for (const [name, body] of Object.entries(dashboards)) {
    writeFileSync(path.join(dir, "dashboards", `${name}.yaml`), toYaml(body));
  }
  return dir;
}

async function assertWindowCopyMatchesFull(root: string) {
  const full = await runProjectVariant(root, false);
  const projected = await runProjectVariant(root, true);
  const newErrors = projected.errors.filter((e) => !full.errors.includes(e));
  const diffs = Object.keys({ ...full.out, ...projected.out }).filter(
    (k) => full.out[k] !== projected.out[k],
  );
  expect(newErrors).toEqual([]);
  expect(diffs).toEqual([]);
}

describe("window copy projection matches full-column copy byte for byte", () => {
  it("matches across a 3-source project with crossfilter picks, filters, ratios, and segments", async () => {
    await assertWindowCopyMatchesFull(createThreeSourceProject());
  }, 60_000);

  it("matches across global-sales", async () => {
    await assertWindowCopyMatchesFull(GLOBAL_SALES);
  }, 60_000);

  it.skipIf(!FULL_SWEEP)(
    "matches across every repository example",
    async () => {
      const examplesDir = path.join(REPO_ROOT, "examples");
      for (const entry of readdirSync(examplesDir).sort()) {
        const dir = path.join(examplesDir, entry);
        if (!existsSync(path.join(dir, "dashboards"))) continue;
        await assertWindowCopyMatchesFull(dir);
      }
    },
    180_000,
  );
});
