import { writeFile } from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, describe, expect, it, vi } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, removeProjects, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 120_000 });

afterAll(removeProjects);

type Diagnostic = { code: string; pointer?: string; message: string };

async function checkProject(root: string): Promise<{ code: number; report: unknown }> {
  let stdout = "";
  const code = await cli(["check", "--json", "--cwd", root], {
    stdout: (t) => {
      stdout += t;
    },
    stderr: () => {},
    cwd: root,
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, report: JSON.parse(stdout.trim().split("\n").pop() ?? "null") };
}

const PERIOD = { asOf: "2026-05-31", range: "last_30_days", compare: "none" };

function project(block: Record<string, unknown>) {
  return writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "axes",
      timezone: "UTC",
      sources: {
        orders: { type: "csv", path: "data/orders.csv" },
        visits: { type: "csv", path: "data/visits.csv" },
      },
    },
    "data/orders.csv":
      "ordered_at,channel,Region,amount\n2026-05-02T12:00:00Z,Email,West,10\n2026-05-03T12:00:00Z,Paid,East,20\n",
    "data/visits.csv":
      "day,device,region,visits\n2026-05-02,mobile,West,100\n2026-05-03,desktop,East,50\n",
    "metrics/revenue.yaml": metric({
      type: "aggregate",
      time: "ordered_at",
      table: "orders",
      aggregate: "sum",
      column: "amount",
    }),
    "metrics/visits.yaml": metric({
      type: "aggregate",
      time: "day",
      table: "visits",
      aggregate: "sum",
      column: "visits",
    }),
    "metrics/per_visit.yaml": metric({
      type: "ratio",
      numerator: "revenue",
      denominator: "visits",
    }),
    "dashboards/d.yaml": { title: "D", period: PERIOD, blocks: [{ id: "b", ...block }] },
  });
}

const missing = (report: unknown) =>
  (report as { diagnostics: Diagnostic[] }).diagnostics
    .filter((d) => d.code === "HM2018")
    .map((d) => [d.pointer, d.message]);

describe("by and split columns on a ratio across two sources", () => {
  it.each([
    [
      "the denominator's source lacks the by column",
      { type: "bar", metrics: ["per_visit"], by: "channel" },
      "/blocks/0/by",
      'source "visits" has no column "channel", so "visits" cannot be grouped by it',
    ],
    [
      "the numerator's source lacks the by column",
      { type: "bar", metrics: ["per_visit"], by: "device" },
      "/blocks/0/by",
      'source "orders" has no column "device", so "revenue" cannot be grouped by it',
    ],
    [
      "a source lacks the split column",
      { type: "line", metrics: ["per_visit"], grain: "day", split: "channel" },
      "/blocks/0/split",
      'source "visits" has no column "channel", so "visits" cannot be grouped by it',
    ],
    [
      "a source lacks one of a table's grouping columns",
      { type: "table", metrics: ["per_visit", "visits"], by: ["region", "device"] },
      "/blocks/0/by/1",
      'source "orders" has no column "device", so "revenue" cannot be grouped by it',
    ],
  ])("check reports it when %s, as build does", async (_, block, pointer, message) => {
    const { root } = await project(block);
    for (const result of [await checkProject(root), await buildProject(root)]) {
      expect(result.code).not.toBe(0);
      expect(missing(result.report)).toEqual([[pointer, message]]);
    }
  });

  it("builds when both sources have the column, matching it case-insensitively", async () => {
    const { root } = await project({ type: "bar", metrics: ["per_visit"], by: "region" });
    const checked = await checkProject(root);
    expect(missing(checked.report)).toEqual([]);
    expect(checked.code).toBe(0);
    const built = await buildProject(root);
    expect(missing(built.report)).toEqual([]);
    expect(built.code).toBe(0);
  });
});

describe("by columns the planner does not check against the raw header", () => {
  const single = (files: Record<string, unknown>, blocks: unknown[]) =>
    writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "axes",
        timezone: "UTC",
        sources: { a: { type: "csv", path: "data/a.csv" }, b: { type: "csv", path: "data/b.csv" } },
      },
      "data/b.csv": "amount\n100\n50\n",
      "metrics/a.yaml": metric({
        type: "aggregate",
        table: "a",
        aggregate: "sum",
        column: "amount",
      }),
      "metrics/b.yaml": metric({
        type: "aggregate",
        table: "b",
        aggregate: "sum",
        column: "amount",
      }),
      "dashboards/d.yaml": { title: "D", period: PERIOD, blocks },
      ...files,
    });

  it.each([
    ["region,Region,amount", "Region_1"],
    ["region,region,amount", "region_1"],
    ["region,,amount", "column1"],
    [" Region ,amount", "Region"],
  ])("builds a bar by a column the CSV reader names from the header %j", async (header, by) => {
    const rows =
      header.split(",").length === 3 ? ["US,West,10", "US,East,40"] : ["West,10", "East,40"];
    const { root } = await single({ "data/a.csv": `${[header, ...rows].join("\n")}\n` }, [
      { type: "bar", id: "b", metrics: ["a"], by },
    ]);
    for (const result of [await checkProject(root), await buildProject(root)]) {
      expect(missing(result.report)).toEqual([]);
      expect(result.code).toBe(0);
    }
  });

  it.each([
    ["a gzipped CSV", "data/a.csv.gz", (rows: string) => gzipSync(rows)],
    ["a CSV with a preamble line", "data/a.csv", (rows: string) => `Generated report\n${rows}`],
  ])("builds a bar by a column the reader finds in %s", async (_, file, write) => {
    const { root } = await single(
      {
        "hatchmark.yaml": {
          ...PROJECT_DEFAULTS,
          name: "axes",
          timezone: "UTC",
          sources: { a: { type: "csv", path: file }, b: { type: "csv", path: "data/b.csv" } },
        },
        "metrics/a.yaml": metric({ type: "aggregate", table: "a", aggregate: "count" }),
      },
      [{ type: "bar", id: "b", metrics: ["a"], by: "region" }],
    );
    await writeFile(path.join(root, file), write("region,amount\nWest,10\nEast,40\nEast,20\n"));
    for (const result of [await checkProject(root), await buildProject(root)]) {
      expect(missing(result.report)).toEqual([]);
      expect(result.code).toBe(0);
    }
  });

  it.each([
    [
      "a padded header name the reader trims",
      { type: "csv", path: "data/a.csv" },
      "date, Region ,amount\n",
      { time: "date", column: "amount" },
      " Region ",
    ],
    [
      "a CSV without a header",
      { type: "csv", path: "data/a.csv", header: false },
      "",
      { time: "column0", column: "column2" },
      "device",
    ],
  ])("reports a split column missing from %s", async (_, source, header, fields, split) => {
    const { root } = await single(
      {
        "hatchmark.yaml": {
          ...PROJECT_DEFAULTS,
          name: "axes",
          timezone: "UTC",
          sources: { a: source, b: { type: "csv", path: "data/b.csv" } },
        },
        "data/a.csv": `${header}2026-05-12,East,40\n2026-05-13,West,10\n`,
        "metrics/a.yaml": metric({ type: "aggregate", table: "a", aggregate: "sum", ...fields }),
      },
      [{ type: "line", id: "b", metrics: ["a"], grain: "day", split }],
    );
    for (const result of [await checkProject(root), await buildProject(root)]) {
      expect(result.code).not.toBe(0);
      expect(missing(result.report).map(([pointer]) => pointer)).toEqual(["/blocks/0/split"]);
    }
  });

  it("reports a by column one source of a formula lacks, as for a ratio", async () => {
    const { root } = await single(
      {
        "data/a.csv": "customer_id,amount\n1,10\n2,40\n",
        "metrics/formula.yaml": metric({ type: "formula", expr: "a + b" }),
      },
      [
        { type: "kpi", id: "kept", metric: "a" },
        { type: "bar", id: "b", metrics: ["formula"], by: "customer_id" },
      ],
    );
    for (const result of [await checkProject(root), await buildProject(root)]) {
      const diagnostics = (result.report as { diagnostics: Diagnostic[] }).diagnostics;
      expect(missing(result.report)).toEqual([
        ["/blocks/1/by", 'source "b" has no column "customer_id", so "b" cannot be grouped by it'],
      ]);
      expect(diagnostics.filter((d) => d.code === "HM4023")).toEqual([]);
      expect(result.code).not.toBe(0);
    }
  });
});
