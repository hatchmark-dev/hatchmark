import { readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { expect, it, vi } from "vitest";
import {
  customRangeDashboard,
  type DashboardData,
  type KpiData,
  type SegmentData,
  type TableData,
} from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, run, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 300_000 });
it("formula literals beyond a double, static and browser custom range", async () => {
  const { root, project } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "L",
      timezone: "UTC",
      sources: { big: { type: "csv", path: "data/big.csv" } },
    },
    "data/big.csv":
      "ts,region,a\n2026-03-01T00:00:00Z,West,9007199254740993\n2026-03-02T00:00:00Z,East,1\n2026-03-04T12:00:00Z,West,0\n",
    "metrics/qa.yaml": metric({
      type: "aggregate",
      table: "big",
      time: "ts",
      aggregate: "sum",
      column: "a",
    }),
    "metrics/lit.yaml": metric({ type: "formula", expr: "qa - 9007199254740993" }),
    "metrics/lit2.yaml": metric({ type: "formula", expr: "(qa - 9007199254740992.5) * 2" }),
    "metrics/lit3.yaml": metric({
      type: "formula",
      expr: "max(qa, 9007199254740993.0) - 9007199254740993",
    }),
    "dashboards/d.yaml": {
      title: "D",
      period: {
        asOf: "2026-03-05",
        range: { start: "2026-03-01", end: "2026-03-03" },
        compare: "none",
      },
      filters: [
        {
          type: "period",
          id: "p",
          options: [{ start: "2026-03-01", end: "2026-03-03" }],
          default: { start: "2026-03-01", end: "2026-03-03" },
          custom: true,
        },
      ],
      blocks: [
        ...["lit", "lit2", "lit3"].map((m) => ({ type: "kpi", id: m, metric: m })),
        { type: "table", id: "t", by: ["region"], metrics: ["lit", "lit2"], limit: 1, other: true },
      ],
    },
  });
  const res = await run(root, project, "d");
  const k = (d: DashboardData | undefined) =>
    ["lit", "lit2", "lit3"].map((m) => (d?.blocks.find((b) => b.id === m) as KpiData)?.value);
  const t = (d: DashboardData | undefined) =>
    JSON.stringify(
      (d?.blocks.find((b) => b.id === "t") as TableData)?.rows.map((r) => [
        r.keys,
        r.kind,
        r.values,
      ]),
    );
  console.log("STATIC", JSON.stringify(k(res.data)), t(res.data));
  await buildProject(root, ["--no-cache"]);
  const html = await readFile(path.join(root, "dist", "d", "index.html"), "utf8");
  const m = html.match(/<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s);
  const seg = readSegments(JSON.parse(m?.[1] ?? "null")) as SegmentData;
  const st = seg.states[""];
  const c = customRangeDashboard(st!.periods!.custom!, st!.periods!.filter, {
    start: "2026-03-01",
    end: "2026-03-03",
  });
  console.log("CUSTOM", JSON.stringify(k(c)), t(c));
  expect([k(res.data), k(c)]).toEqual([
    [1, 3, 1],
    [1, 3, 1],
  ]);
});
