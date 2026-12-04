import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, describe, expect, it } from "vitest";
import { periodPage } from "../../src/cli/commands/build.js";
import { projectColumns, runDashboard } from "../../src/compiler/index.js";
import type { Projection } from "../../src/node/database.js";
import {
  createDuckDbExecutor,
  type DatabaseCopy,
  type DatabaseStore,
} from "../../src/node/index.js";
import { CONFIG, projectFrom } from "../spec/helpers.js";

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function writeProjectedParquet(
  file: string,
  allColumns: readonly { name: string; type: string }[],
  rows: readonly Record<string, string | number>[],
  projection: Projection | undefined,
): Promise<string[] | undefined> {
  const wanted =
    projection === null || projection === undefined
      ? undefined
      : new Set(projection.map((c) => c.toLowerCase()));
  const kept =
    wanted === undefined ? allColumns : allColumns.filter((c) => wanted.has(c.name.toLowerCase()));
  const selected = kept.length > 0 ? kept : allColumns.slice(0, 1);
  const copied = selected.length === allColumns.length ? undefined : selected.map((c) => c.name);
  const instance = await DuckDBInstance.create(":memory:");
  const connection = await instance.connect();
  try {
    const ddl = allColumns.map((c) => `"${c.name}" ${c.type}`).join(", ");
    await connection.run(`CREATE TABLE t (${ddl})`);
    for (const row of rows) {
      const vals = allColumns
        .map((c) => {
          const v = row[c.name];
          return typeof v === "number" ? String(v) : `'${String(v).replaceAll("'", "''")}'`;
        })
        .join(", ");
      await connection.run(`INSERT INTO t VALUES (${vals})`);
    }
    const cols = selected.map((c) => `"${c.name}"`).join(", ");
    await connection.run(
      `COPY (SELECT ${cols} FROM t) TO '${file.replaceAll("'", "''")}' (FORMAT parquet)`,
    );
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
  return copied;
}

function windowCopyStore(
  root: string,
  tables: Record<
    string,
    { columns: { name: string; type: string }[]; rows: Record<string, string | number>[] }
  >,
): DatabaseStore {
  let projection: Readonly<Record<string, Projection>> = {};
  const cacheDir = path.join(root, ".hatchmark", "cache");
  let seq = 0;
  return {
    root,
    project(columns) {
      projection = columns;
    },
    async copy(name): Promise<DatabaseCopy> {
      const table = tables[name];
      if (table === undefined) throw new Error(`unknown table ${name}`);
      await mkdir(cacheDir, { recursive: true });
      const rel = path.join(".hatchmark", "cache", `${name}-${seq++}.parquet`);
      const abs = path.join(root, rel);
      const copied = await writeProjectedParquet(abs, table.columns, table.rows, projection[name]);
      return {
        file: rel,
        stored_at: new Date().toISOString(),
        origin: "database",
        columns: table.columns,
        decimals: [],
        ...(copied === undefined ? {} : { copied }),
      };
    },
    async describe(name) {
      const table = tables[name];
      if (table === undefined) throw new Error(`unknown table ${name}`);
      return { columns: table.columns, decimals: [], origin: "database" };
    },
    async verify() {},
    checkChars() {},
    async chars() {
      return [];
    },
    async session() {
      throw new Error("not used");
    },
    async close() {},
  };
}

describe("postgres window copy column collection", () => {
  it("runs a crossfiltered dashboard with a bar_list grouped by a non-measure column without HM2015", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "hm-win-cols-"));
    roots.push(root);
    await writeFile(path.join(root, "hatchmark.yaml"), "version: 1\n");

    const schema = [
      { name: "day", type: "DATE" },
      { name: "requests", type: "BIGINT" },
      { name: "path", type: "VARCHAR" },
      { name: "state", type: "VARCHAR" },
      { name: "unused", type: "VARCHAR" },
    ];
    const tables = {
      docs_readers: {
        columns: schema,
        rows: [
          { day: "2026-01-10", requests: 120, path: "/docs/start", state: "CA", unused: "a" },
          { day: "2026-01-11", requests: 80, path: "/docs/cli", state: "NY", unused: "b" },
        ],
      },
      docs_bot_readers: {
        columns: schema,
        rows: [
          { day: "2026-01-10", requests: 30, path: "/docs/start", state: "CA", unused: "x" },
          { day: "2026-01-11", requests: 20, path: "/docs/cli", state: "NY", unused: "y" },
        ],
      },
    };

    const config = {
      ...CONFIG,
      sources: {
        docs_readers: {
          type: "postgres" as const,
          env: "DB_URL",
          table: "docs_readers",
          read: "window" as const,
        },
        docs_bot_readers: {
          type: "postgres" as const,
          env: "DB_URL",
          table: "docs_bot_readers",
          read: "window" as const,
        },
      },
    };

    const project = projectFrom({
      config,
      metrics: {
        docs_requests: {
          label: "Docs requests",
          type: "aggregate",
          table: "docs_readers",
          aggregate: "sum",
          column: "requests",
          time: "day",
          format: { type: "number" },
          better: "up",
        },
        bot_requests: {
          label: "Bot requests",
          type: "aggregate",
          table: "docs_bot_readers",
          aggregate: "sum",
          column: "requests",
          time: "day",
          format: { type: "number" },
          better: "up",
        },
      },
      dashboards: {
        docs: {
          title: "Docs",
          period: { asOf: "2026-01-15", range: "last_30_days", compare: "none" },
          blocks: [
            { type: "kpi", id: "total_docs", metric: "docs_requests" },
            { type: "bar_list", id: "bot_paths", metric: "bot_requests", by: "path" },
          ],
        },
      },
      columns: {
        docs_readers: schema.map((c) => c.name),
        docs_bot_readers: schema.map((c) => c.name),
      },
    });
    for (const [name, table] of Object.entries(tables)) {
      project.columnTypes.set(name, table.columns);
    }

    const databases = windowCopyStore(root, tables);
    databases.project(projectColumns(project));

    const spec = project.config.spec;
    if (spec === undefined) throw new Error("missing config spec");
    const executor = await createDuckDbExecutor({
      root,
      config: spec,
      databases,
    });
    try {
      const crossed = { ...project, crossfilter: true as const };
      const result = await runDashboard(crossed, "docs", executor);
      expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      const data = result.data;
      if (data === undefined) throw new Error("missing dashboard data");
      const kpi = data.blocks.find((b) => b.id === "total_docs");
      expect(kpi?.type === "kpi" ? kpi.value : undefined).toBe(200);
      const list = data.blocks.find((b) => b.id === "bot_paths");
      expect(
        list?.type === "bar_list" ? list.rows.map((r) => [r.label, r.value]) : undefined,
      ).toEqual([
        ["/docs/start", 30],
        ["/docs/cli", 20],
      ]);
      const built = await periodPage(
        crossed,
        "docs",
        executor,
        data,
        new Date("2026-01-15T00:00:00Z"),
      );
      expect(built.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      const picks = Object.values(built.page.segments?.picks ?? {});
      const startPick = picks.find((p) => p.select?.path?.[0] === "/docs/start");
      const startKpi = startPick?.blocks[""]?.find((b) => b.id === "total_docs");
      expect(startKpi?.type === "kpi" ? startKpi.value : undefined).toBe(120);
      const cliPick = picks.find((p) => p.select?.path?.[0] === "/docs/cli");
      const cliKpi = cliPick?.blocks[""]?.find((b) => b.id === "total_docs");
      expect(cliKpi?.type === "kpi" ? cliKpi.value : undefined).toBe(80);
    } finally {
      await executor.close();
      await databases.close();
    }
  });

  it("runs crossfiltered dashboards for sibling block types without HM2015", async () => {
    const schema = [
      { name: "day", type: "DATE" },
      { name: "requests", type: "BIGINT" },
      { name: "path", type: "VARCHAR" },
      { name: "state", type: "VARCHAR" },
      { name: "tier", type: "VARCHAR" },
      { name: "agent", type: "VARCHAR" },
      { name: "unused", type: "VARCHAR" },
    ];
    const tables = {
      docs_readers: {
        columns: schema,
        rows: [
          {
            day: "2026-01-10",
            requests: 100,
            path: "/a",
            state: "CA",
            tier: "pro",
            agent: "curl",
            unused: "u1",
          },
          {
            day: "2026-01-11",
            requests: 50,
            path: "/b",
            state: "NY",
            tier: "free",
            agent: "bot",
            unused: "u2",
          },
        ],
      },
      docs_bot_readers: {
        columns: schema,
        rows: [
          {
            day: "2026-01-10",
            requests: 25,
            path: "/a",
            state: "CA",
            tier: "pro",
            agent: "curl",
            unused: "u3",
          },
          {
            day: "2026-01-11",
            requests: 15,
            path: "/b",
            state: "NY",
            tier: "free",
            agent: "bot",
            unused: "u4",
          },
        ],
      },
    };
    const cases: [string, unknown][] = [
      ["bar", { type: "bar", id: "b", metrics: ["bot_requests"], by: "path" }],
      ["pie", { type: "pie", id: "b", metric: "bot_requests", by: "path" }],
      ["donut", { type: "donut", id: "b", metric: "bot_requests", by: "path" }],
      ["table", { type: "table", id: "b", metrics: ["bot_requests"], by: ["path"] }],
      ["map", { type: "map", id: "b", value: "bot_requests", region: "state", geo: "us-states" }],
      ["heatmap", { type: "heatmap", id: "b", value: "bot_requests", x: "tier", y: "agent" }],
    ];
    for (const [label, block] of cases) {
      const root = await mkdtemp(path.join(tmpdir(), "hm-win-sib-"));
      roots.push(root);
      await writeFile(path.join(root, "hatchmark.yaml"), "version: 1\n");
      const project = projectFrom({
        config: {
          ...CONFIG,
          sources: {
            docs_readers: {
              type: "postgres" as const,
              env: "DB_URL",
              table: "docs_readers",
              read: "window" as const,
            },
            docs_bot_readers: {
              type: "postgres" as const,
              env: "DB_URL",
              table: "docs_bot_readers",
              read: "window" as const,
            },
          },
        },
        metrics: {
          docs_requests: {
            label: "Docs requests",
            type: "aggregate",
            table: "docs_readers",
            aggregate: "sum",
            column: "requests",
            time: "day",
            format: { type: "number" },
            better: "up",
          },
          bot_requests: {
            label: "Bot requests",
            type: "aggregate",
            table: "docs_bot_readers",
            aggregate: "sum",
            column: "requests",
            time: "day",
            format: { type: "number" },
            better: "up",
          },
        },
        dashboards: {
          docs: {
            title: "Docs",
            period: { asOf: "2026-01-15", range: "last_30_days", compare: "none" },
            blocks: [{ type: "kpi", id: "total_docs", metric: "docs_requests" }, block],
          },
        },
        columns: {
          docs_readers: schema.map((c) => c.name),
          docs_bot_readers: schema.map((c) => c.name),
        },
      });
      for (const [name, table] of Object.entries(tables)) {
        project.columnTypes.set(name, table.columns);
      }
      const databases = windowCopyStore(root, tables);
      databases.project(projectColumns(project));
      const spec = project.config.spec;
      if (spec === undefined) throw new Error("missing config spec");
      const executor = await createDuckDbExecutor({
        root,
        config: spec,
        databases,
      });
      try {
        const crossed = { ...project, crossfilter: true as const };
        const result = await runDashboard(crossed, "docs", executor);
        expect(
          result.diagnostics.filter((d) => d.severity === "error"),
          label,
        ).toEqual([]);
        const kpi = result.data?.blocks.find((b) => b.id === "total_docs");
        expect(kpi?.type === "kpi" ? kpi.value : undefined, label).toBe(150);
      } finally {
        await executor.close();
        await databases.close();
      }
    }
  });
});
