import { afterAll, expect, it } from "vitest";
import {
  customRangeDashboard,
  type KpiData,
  runDashboard,
  runPeriodData,
} from "../../src/compiler/index.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { renderFragment } from "../../src/render/page.js";
import { PROJECT_DEFAULTS, type Project } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, writeProject } from "./fixture.js";

afterAll(removeProjects);

function configOf(project: Project) {
  const config = project.config.spec;
  if (config === undefined) throw new Error("invalid hatchmark.yaml");
  return config;
}

async function check(
  csv: string,
  period: Record<string, unknown>,
  verify: (block: KpiData, note: string, oracle: Oracle) => Promise<void>,
) {
  const { root, project } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Point captions",
      timezone: "UTC",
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
      title: "Level",
      period,
      blocks: [{ type: "kpi", id: "level", metric: "level" }],
    },
  });
  const executor = await createDuckDbExecutor({ root, config: configOf(project), threads: 1 });
  const oracle = await Oracle.open();
  try {
    await oracle.run(`CREATE TABLE levels AS SELECT * FROM read_csv('${root}/data/levels.csv')`);
    const { data, diagnostics } = await runDashboard(project, "d", executor);
    if (data === undefined) throw new Error(JSON.stringify(diagnostics));
    const block = data.blocks[0];
    if (block?.type !== "kpi") throw new Error(JSON.stringify(diagnostics));
    const note = /class="hm-kpi-note">([^<]*)</.exec(renderFragment(data))?.[1] ?? "";
    await verify(block, note, oracle);
  } finally {
    oracle.close();
    await executor.close();
  }
}

it("uses the instant cutoff of a partial comparison", async () => {
  await check(
    "at,v\n2025-10-14T18:00:00Z,14\n2025-10-15T18:00:00Z,15\n2026-10-15T12:00:00Z,120",
    { asOf: "latest_data", range: { to_date: "month" }, compare: "previous_year" },
    async (block, note, oracle) => {
      const [row] = await oracle.rows(
        `SELECT strftime("at" AT TIME ZONE 'UTC', '%Y-%m-%d') AS day, v FROM levels WHERE "at" >= TIMESTAMPTZ '2025-10-01T00:00:00Z' AND "at" < TIMESTAMPTZ '2025-10-15T12:00:00.000001Z' ORDER BY "at" DESC LIMIT 1`,
      );
      expect(row).toEqual({ day: "2025-10-14", v: 14 });
      expect(block.previousValue).toBe(row?.v);
      expect({ day: block.previousAt, note }).toMatchObject({
        day: row?.day,
        note: expect.stringContaining("vs 14 on Oct 14, 2025"),
      });
    },
  );
});

it("dates an all-time snapshot KPI rather than calling it All time", async () => {
  await check(
    "at,v\n2025-10-14,14\n2026-10-15,120",
    { asOf: "2026-10-20", range: "all_time", compare: "none" },
    async (block, note, oracle) => {
      const [row] = await oracle.rows(
        `SELECT strftime("at", '%Y-%m-%d') AS day, v FROM levels WHERE "at" < DATE '2026-10-21' ORDER BY "at" DESC LIMIT 1`,
      );
      expect(block.value).toBe(row?.v);
      expect({ day: block.currentAt, note }).toMatchObject({
        day: row?.day,
        note: expect.not.stringContaining("All time"),
      });
    },
  );
});

it.each(["month", "year"])("formats an intraday %s window as a day", async (unit) => {
  await check(
    "at,v\n2025-12-31T06:00:00Z,31\n2026-12-31T12:00:00Z,120",
    { asOf: "latest_data", range: { to_date: unit }, compare: "previous_year" },
    async (block, note) => {
      expect(block.previous?.endAt).toBe("2025-12-31T12:00:00.000001");
      expect(block.previousValue).toBe(31);
      expect(block.previousAt).toBe("2025-12-31");
      expect(note).toContain("vs 31 on Dec 31, 2025");
    },
  );
});

it("agrees on a custom comparison with timestamp snapshots and a shared horizon", async () => {
  const { root, project } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Point captions",
      timezone: "UTC",
      sources: {
        left: { type: "csv", path: "data/left.csv", snapshot: "at" },
        right: { type: "csv", path: "data/right.csv", snapshot: "at" },
      },
    },
    "data/left.csv":
      "at,v\n2026-09-01T09:00:00Z,30\n2026-09-30T09:00:00Z,40\n2026-10-14T09:00:00Z,60\n2026-10-15T18:00:00Z,90",
    "data/right.csv":
      "at,v\n2026-09-01T09:00:00Z,10\n2026-09-30T09:00:00Z,10\n2026-10-15T12:00:00Z,20",
    ...Object.fromEntries(
      ["left", "right"].map((table) => [
        `metrics/${table}_level.yaml`,
        metric({
          type: "aggregate",
          table,
          aggregate: "sum",
          column: "v",
          time: "at",
          over_time: "last",
        }),
      ]),
    ),
    "metrics/ratio.yaml": metric({
      type: "ratio",
      numerator: "left_level",
      denominator: "right_level",
    }),
    "dashboards/d.yaml": {
      title: "Level",
      period: {
        asOf: "latest_data",
        range: "last_30_days",
        compare: { shift: { unit: "month", by: 1 } },
      },
      filters: [{ type: "period", id: "p", options: ["last_30_days"], default: "last_30_days" }],
      blocks: [{ type: "kpi", id: "ratio", metric: "ratio" }],
    },
  });
  const executor = await createDuckDbExecutor({ root, config: configOf(project), threads: 1 });
  const oracle = await Oracle.open();
  try {
    for (const table of ["left", "right"]) {
      await oracle.run(
        `CREATE TABLE ${table}_levels AS SELECT * FROM read_csv('${root}/data/${table}.csv')`,
      );
    }
    const reads =
      await oracle.rows(`SELECT 'left' AS part, * FROM (SELECT v, strftime("at" AT TIME ZONE 'UTC', '%Y-%m-%d') AS day FROM left_levels WHERE "at" >= TIMESTAMPTZ '2026-10-01T00:00:00Z' AND "at" < TIMESTAMPTZ '2026-10-15T12:00:00.000001Z' ORDER BY "at" DESC LIMIT 1)
      UNION ALL
      SELECT 'right' AS part, * FROM (SELECT v, strftime("at" AT TIME ZONE 'UTC', '%Y-%m-%d') AS day FROM right_levels WHERE "at" >= TIMESTAMPTZ '2026-10-01T00:00:00Z' AND "at" < TIMESTAMPTZ '2026-10-15T12:00:00.000001Z' ORDER BY "at" DESC LIMIT 1)`);
    expect(reads).toEqual([
      { part: "left", v: 60, day: "2026-10-14" },
      { part: "right", v: 20, day: "2026-10-15" },
    ]);
    const base = await runDashboard(project, "d", executor);
    if (!base.data) throw new Error(JSON.stringify(base.diagnostics));
    const periods = await runPeriodData(project, "d", executor, base.data);
    if (!periods.data?.custom) throw new Error(JSON.stringify(periods.diagnostics));
    const range = { start: "2026-09-01", end: "2026-10-01" };
    const bound = await runDashboard(project, "d", executor, undefined, { p: range });
    const cubed = customRangeDashboard(periods.data.custom, "p", range);
    const server = bound.data?.blocks[0] as KpiData;
    const browser = cubed.blocks[0] as KpiData;
    expect([server.previousValue, browser.previousValue]).toEqual([3, 3]);
    expect([server.previousAt, browser.previousAt]).toEqual([undefined, undefined]);
  } finally {
    oracle.close();
    await executor.close();
  }
});
