import { afterAll, expect, it } from "vitest";
import {
  customRangeDashboard,
  type KpiData,
  runDashboard,
  runPeriodData,
} from "../../src/compiler/index.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS, type Project } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, writeProject } from "./fixture.js";

afterAll(removeProjects);

function configOf(project: Project) {
  const config = project.config.spec;
  if (config === undefined) throw new Error("invalid hatchmark.yaml");
  return config;
}

async function setup(
  timezone: string,
  csv: string,
  range: { start: string; end: string },
  blocks: number,
  withFilter = false,
) {
  const { root, project } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Snapshot captions",
      timezone,
      sources: { levels: { type: "csv", path: "data/levels.csv", snapshot: "at" } },
    },
    "data/levels.csv": csv,
    "metrics/level.yaml": metric({
      type: "aggregate",
      table: "levels",
      aggregate: "sum",
      column: "v",
      time: "at",
      over_time: "last",
    }),
    "dashboards/d.yaml": {
      title: "Levels",
      period: { asOf: "latest_data", range, compare: blocks > 1 ? "previous_year" : "none" },
      ...(withFilter
        ? { filters: [{ type: "period", id: "p", options: [range], default: range }] }
        : {}),
      blocks: Array.from({ length: blocks }, (_, i) => ({
        type: "kpi",
        id: "k" + i,
        metric: "level",
      })),
    },
  });
  const executor = await createDuckDbExecutor({ root, config: configOf(project), threads: 1 });
  return { root, project, executor };
}

it("preserves the stored calendar day for a DATE snapshot", async () => {
  const range = { start: "2011-12-01", end: "2011-12-31" };
  const { root, project, executor } = await setup(
    "Pacific/Apia",
    "at,v\n2011-12-01,1\n2011-12-29,29\n2011-12-30,30\n2011-12-31,31\n2012-01-01,1",
    range,
    1,
    true,
  );
  const oracle = await Oracle.open();
  try {
    const result = await runDashboard(project, "d", executor);
    if (!result.data) throw new Error(JSON.stringify(result.diagnostics));
    const block = result.data.blocks[0] as KpiData;
    const periods = await runPeriodData(project, "d", executor, result.data);
    const custom = periods.data?.custom;
    if (!custom) throw new Error(JSON.stringify(periods.diagnostics));
    const browser = customRangeDashboard(custom, "p", range).blocks[0] as KpiData;
    const [row] = await oracle.rows(
      `SELECT v, strftime("at", '%Y-%m-%d') AS day FROM read_csv('${root}/data/levels.csv') WHERE "at" >= DATE '2011-12-01' AND "at" < DATE '2011-12-31' ORDER BY "at" DESC LIMIT 1`,
    );
    expect([block.value, browser.value]).toEqual([row?.v, row?.v]);
    expect([block.currentAt, browser.currentAt]).toEqual([row?.day, row?.day]);
  } finally {
    oracle.close();
    await executor.close();
  }
});
