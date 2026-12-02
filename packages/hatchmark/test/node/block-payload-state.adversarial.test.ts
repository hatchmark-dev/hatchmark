import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { blockPayload } from "@hatchmark/render/index.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  combinedState,
  customRangeDashboard,
  type DashboardData,
  type SegmentData,
} from "../../src/compiler/index.js";
import { runPeriodData } from "../../src/compiler/period-build.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { rangeKey } from "../../src/spec/units.js";
import { buildProject, metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const NOW = new Date("2026-11-04T09:00:00Z");
const LOOK = { palette: "bluebell" } as const;
const base = { type: "aggregate", table: "orders", time: "sold_at" };

let segments: SegmentData;
let periods: Awaited<ReturnType<typeof runPeriodData>>["data"];

beforeAll(async () => {
  const oracle = await Oracle.open();
  const { root, project } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "payload-state",
      timezone: "UTC",
      sources: { orders: { type: "parquet", path: "data/orders.parquet" } },
    },
    "segments/big.yaml": { label: "Big", filters: [{ column: "amount", op: "gte", value: 100 }] },
    "segments/small.yaml": {
      label: "Small",
      filters: [{ column: "amount", op: "lt", value: 100 }],
    },
    "metrics/revenue.yaml": metric(
      { ...base, aggregate: "sum", column: "amount" },
      { type: "currency" },
    ),
    "metrics/orders.yaml": metric({ ...base, aggregate: "count" }),
    "dashboards/d.yaml": {
      title: "D",
      period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
      filters: [
        {
          type: "period",
          id: "period",
          options: [{ last: 30, unit: "day" }, "last_12_months"],
          default: "last_12_months",
        },
        { type: "segment", id: "segment", segments: ["big", "small"] },
        { type: "select", id: "region", column: "region", multiple: true },
      ],
      blocks: [
        { type: "kpi", id: "k", metric: "revenue" },
        { type: "table", id: "t", by: ["region"], metrics: ["revenue", "orders"] },
        { type: "bar_list", id: "b", metric: "revenue", by: "channel" },
      ],
    },
  });
  await mkdir(path.join(root, "data"), { recursive: true });
  const rows: string[] = [];
  for (let i = 0; i < 200; i++) {
    const at = new Date(NOW.getTime() - ((i * 7919) % 400) * 86_400_000 - 3_600_000).toISOString();
    rows.push(
      `(TIMESTAMPTZ '${at}', '${["Americas", "EMEA", "APAC"][i % 3]}', '${["Web", "Store"][i % 2]}', ${(i * 37) % 250})`,
    );
  }
  await oracle.run(
    `COPY (SELECT * FROM (VALUES ${rows.join(",")}) t(sold_at, region, channel, amount)) TO '${path.join(root, "data", "orders.parquet")}' (FORMAT parquet)`,
  );
  await oracle.close?.();
  const built = await run(root, project, "d", { now: NOW });
  if (built.data === undefined) throw new Error(JSON.stringify(built.diagnostics));
  const config = project.config.spec;
  if (config === undefined) throw new Error("no project config");
  const site = await buildProject(root);
  if (site.code !== 0) throw new Error(JSON.stringify(site.report).slice(0, 800));
  const html = await readFile(path.join(root, "dist", "d", "index.html"), "utf8");
  segments = readSegments(
    JSON.parse(
      html.match(/<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s)?.[1] ??
        "null",
    ),
  );
  const executor = await createDuckDbExecutor({ root, config });
  try {
    periods = (await runPeriodData(project, "d", executor, built.data, NOW)).data;
  } finally {
    await executor.close();
  }
}, 120_000);
afterAll(removeProjects);

const stateOf = (d: DashboardData) => blockPayload(d, "t", LOOK)?.state;

describe("a payload's state names the filter state its numbers are for", () => {
  it("in every segment and select state", () => {
    for (const [key, s] of Object.entries(segments.states)) {
      const state = stateOf(s.data);
      expect({ segments: state?.segments, region: state?.selects?.region }, key).toEqual({
        segments: s.selected,
        region: (s.select?.region ?? []).map(String),
      });
    }
  });

  it("in every period preset", () => {
    for (const [key, d] of Object.entries(periods?.presets ?? {}))
      expect(stateOf(d)?.period, key).toBe(key);
  });

  it("on a custom range", () => {
    const custom = periods?.custom;
    if (custom === undefined) throw new Error("no custom range data");
    const range = { start: "2026-09-01", end: "2026-10-15" };
    const d = customRangeDashboard(custom, periods?.filter ?? "period", range);
    expect(stateOf(d)?.period).toBe(rangeKey(range));
  });

  it("on a combined multi-value select, and its period presets", () => {
    if (segments.combine === undefined) throw new Error("no combined selects");
    const chosen = { region: ["APAC", "EMEA"] };
    const combined = combinedState(segments.combine, '[[],""]', chosen, chosen);
    if (combined === undefined) throw new Error("no combined state");
    expect(stateOf(combined.data)?.selects?.region).toEqual(chosen.region);
    for (const [key, d] of Object.entries(combined.periods?.presets ?? {})) {
      const state = stateOf(d);
      expect({ period: state?.period, region: state?.selects?.region }, key).toEqual({
        period: key,
        region: chosen.region,
      });
    }
  });
});
