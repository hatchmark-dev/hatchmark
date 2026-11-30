import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runDashboard } from "../../src/compiler/index.js";
import {
  createDatabaseStore,
  createDuckDbExecutor,
  nodeProjectHost,
} from "../../src/node/index.js";
import type { ChartRuntimeData } from "../../src/render/describe.js";
import { tooltipOf } from "../../src/render/draw.js";
import { loadProject } from "../../src/spec/index.js";
import { toYaml } from "../yaml.js";
import { copyProject, EXAMPLE } from "./fixture.js";

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function build(blocks: unknown[]) {
  const root = await copyProject(EXAMPLE, "hm-split-order-");
  roots.push(root);
  await writeFile(path.join(root, "dashboards/order.yaml"), toYaml({ title: "Order", blocks }));
  const { project, diagnostics } = await loadProject(nodeProjectHost(root, {}));
  const config = project?.config.spec;
  if (project === undefined || config === undefined) throw new Error(JSON.stringify(diagnostics));
  const databases = createDatabaseStore({ root, env: {} });
  const executor = await createDuckDbExecutor({ root, config, databases });
  try {
    return await runDashboard(project, "order", executor);
  } finally {
    await executor.close();
    await databases.close();
  }
}

type Labelled = { id: string; series?: { label: string; values: (number | null)[] }[] };

const labels = (built: Awaited<ReturnType<typeof build>>, id: string) =>
  ((built.data?.blocks ?? []) as Labelled[]).find((b) => b.id === id)?.series?.map((s) => s.label);

const sum = (values: (number | null)[]) => values.reduce<number>((a, v) => a + (v ?? 0), 0);

describe("stacked series order", { timeout: 60_000 }, () => {
  it("keeps the order of metrics as listed", async () => {
    const built = await build([
      {
        type: "bar",
        id: "bar",
        metrics: ["refunded_orders", "orders", "customers"],
        grain: "month",
        stack: true,
      },
      {
        type: "area",
        id: "area",
        metrics: ["refunded_orders", "orders"],
        grain: "month",
        stack: true,
      },
    ]);
    expect(built.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(labels(built, "bar")).toEqual(["Refunded orders", "Orders", "Customers"]);
    expect(labels(built, "area")).toEqual(["Refunded orders", "Orders"]);
  });

  it("orders split series as split_order lists them, the rest largest first", async () => {
    const split = { metrics: ["orders"], split: "region", stack: true };
    const built = await build([
      { type: "bar", id: "auto", by: "channel", ...split },
      { type: "bar", id: "by", by: "channel", ...split, split_order: ["APAC", "EMEA", "Americas"] },
      {
        type: "bar",
        id: "grain",
        grain: "month",
        ...split,
        split_order: ["APAC", "EMEA", "Americas"],
      },
      { type: "area", id: "area", grain: "month", ...split, split_order: ["APAC"] },
      {
        type: "line",
        id: "line",
        grain: "month",
        metrics: ["orders"],
        split: "region",
        split_order: ["EMEA"],
      },
      {
        type: "bar",
        id: "shares",
        metrics: ["orders"],
        split: "region",
        split_order: ["APAC", "Nowhere"],
      },
    ]);
    expect(built.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(labels(built, "auto")).toEqual(["Americas", "EMEA", "APAC"]);
    expect(labels(built, "by")).toEqual(["APAC", "EMEA", "Americas"]);
    expect(labels(built, "grain")).toEqual(["APAC", "EMEA", "Americas"]);
    expect(labels(built, "area")).toEqual(["APAC", "Americas", "EMEA"]);
    expect(labels(built, "line")).toEqual(["EMEA", "Americas", "APAC"]);
    expect(labels(built, "shares")).toEqual(["APAC", "Americas", "EMEA"]);
    const blocks = (built.data?.blocks ?? []) as Labelled[];
    const totals = (id: string) =>
      Object.fromEntries(
        (blocks.find((b) => b.id === id)?.series ?? []).map((s) => [s.label, sum(s.values)]),
      );
    expect(totals("by")).toEqual(totals("auto"));
    const ordered = (id: string) =>
      (blocks.find((b) => b.id === id) as { ordered?: true } | undefined)?.ordered;
    expect(["auto", "by", "grain", "area", "line", "shares"].map(ordered)).toEqual([
      undefined,
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(
      built.diagnostics
        .filter((d) => d.code === "HM2038")
        .map((d) => [d.severity, d.pointer, d.message]),
    ).toEqual([
      [
        "warning",
        "/blocks/5/split_order/1",
        'split_order names "Nowhere", which "region" has no rows for',
      ],
    ]);
  });

  it("keeps the split_order in tooltips, and sorts by value without it", () => {
    const series = (label: string, v: number) => ({
      label,
      color: 1,
      v: [v],
      text: [String(v)],
      short: [String(v)],
    });
    const chart: ChartRuntimeData = {
      kind: "bar",
      swatch: "square",
      headers: ["Direct"],
      series: [series("APAC", 1), series("EMEA", 2), series("Americas", 3)],
    };
    const rows = (c: ChartRuntimeData) =>
      tooltipOf(c, 0).rows.flatMap((r) => (r.kind === "value" ? [r.label] : []));
    expect(rows(chart)).toEqual(["Americas", "EMEA", "APAC"]);
    expect(rows({ ...chart, ordered: true })).toEqual(["APAC", "EMEA", "Americas"]);
  });
});
