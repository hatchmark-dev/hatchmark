import { renderFragment } from "@hatchmark/render/page.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type DashboardData, type KpiData, runDashboard } from "../../src/compiler/index.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS, type Project } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, writeProject } from "./fixture.js";

const days: string[] = [];
for (let t = Date.UTC(2026, 8, 1); t <= Date.UTC(2026, 10, 29); t += 86400000) {
  days.push(new Date(t).toISOString().slice(0, 10));
}
const LEVELS = [
  "at,region,value",
  ...days.flatMap((d, i) =>
    d === "2026-11-29"
      ? [d + " 09:00:00,west," + (1000 + i)]
      : [d + " 18:00:00,west," + (1000 + i), d + " 18:00:00,east," + (500 + 2 * i)],
  ),
].join("\n");
const COUNTS = [
  "at,value",
  ...days.filter((d) => d <= "2026-11-28").map((d, i) => d + " 15:00:00," + (100 + i)),
].join("\n");
const TZ = [
  "at,value",
  "2026-09-15T12:00:00Z,10",
  "2026-10-01T02:00:00Z,20",
  "2026-10-15T12:00:00Z,30",
  "2026-11-01T03:30:00Z,40",
  "2026-11-15T12:00:00Z,50",
].join("\n");

const read = (table: string, over: "last" | "first", filters?: unknown[]) => ({
  type: "aggregate",
  table,
  aggregate: "sum",
  column: "value",
  time: "at",
  over_time: over,
  ...(filters ? { filters } : {}),
});
const MTD = { asOf: "latest_data", range: "month_to_date" };

let root = "";
let project: Project;
let oracle: Oracle;
const runs = new Map<string, DashboardData>();

beforeAll(async () => {
  ({ root, project } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      timezone: "America/New_York",
      name: "point captions at instants",
      sources: {
        levels: { type: "csv", path: "data/levels.csv", snapshot: "at" },
        counts: { type: "csv", path: "data/counts.csv", snapshot: "at" },
        zoned: { type: "csv", path: "data/zoned.csv", snapshot: "at" },
      },
    },
    "data/levels.csv": LEVELS,
    "data/counts.csv": COUNTS,
    "data/zoned.csv": TZ,
    "metrics/lvl_last.yaml": metric(read("levels", "last")),
    "metrics/lvl_first.yaml": metric(read("levels", "first")),
    "metrics/east_last.yaml": metric(
      read("levels", "last", [{ column: "region", op: "eq", value: "east" }]),
    ),
    "metrics/east_share.yaml": metric(
      { type: "ratio", numerator: "east_last", denominator: "lvl_last" },
      { type: "percent", decimals: 1 },
    ),
    "metrics/cnt_last.yaml": metric(read("counts", "last")),
    "metrics/per_count.yaml": metric({
      type: "ratio",
      numerator: "lvl_last",
      denominator: "cnt_last",
    }),
    "metrics/z_last.yaml": metric(read("zoned", "last")),
    "metrics/z_first.yaml": metric(read("zoned", "first")),
    "dashboards/mtd.yaml": {
      title: "Month to date",
      period: { ...MTD, compare: "previous_period" },
      blocks: [
        { type: "kpi", id: "last", metric: "lvl_last" },
        { type: "kpi", id: "first", metric: "lvl_first" },
        { type: "kpi", id: "share", metric: "east_share" },
      ],
    },
    "dashboards/cross.yaml": {
      title: "Cross-source ratio",
      period: { ...MTD, compare: "none" },
      blocks: [{ type: "kpi", id: "ratio", metric: "per_count" }],
    },
    "dashboards/zoned.yaml": {
      title: "Offsets near local midnight",
      period: {
        asOf: "2026-11-30",
        range: { start: "2026-10-01", end: "2026-11-01" },
        compare: { shift: { unit: "month", by: -1 } },
      },
      blocks: [
        { type: "kpi", id: "last", metric: "z_last" },
        { type: "kpi", id: "first", metric: "z_first" },
      ],
    },
  }));
  const config = project.config.spec;
  if (config === undefined) throw new Error("invalid hatchmark.yaml");
  const executor = await createDuckDbExecutor({ root, config, threads: 1 });
  try {
    for (const name of ["mtd", "cross", "zoned"]) {
      const result = await runDashboard(project, name, executor);
      if (result.data === undefined) throw new Error("no data for " + name);
      runs.set(name, result.data);
    }
  } finally {
    await executor.close();
  }
  oracle = await Oracle.open();
  const local = (file: string, cast: string) =>
    "SELECT timezone('America/New_York', \"at\"" +
    cast +
    ') AS lt, * EXCLUDE ("at") FROM read_csv(\'' +
    root +
    "/data/" +
    file +
    "')";
  await oracle.run("CREATE TABLE levels AS " + local("levels.csv", "::TIMESTAMPTZ"));
  await oracle.run("CREATE TABLE counts AS " + local("counts.csv", "::TIMESTAMPTZ"));
  await oracle.run("CREATE TABLE zoned AS " + local("zoned.csv", ""));
});

afterAll(async () => {
  oracle?.close();
  await removeProjects();
});

const kpi = (dashboard: string, id: string): KpiData => {
  const block = runs.get(dashboard)?.blocks.find((b) => b.id === id);
  if (block?.type !== "kpi") throw new Error("no kpi " + dashboard + "/" + id);
  return block;
};
const note = (dashboard: string, id: string): string => {
  const data = runs.get(dashboard) as DashboardData;
  const html = renderFragment({ ...data, blocks: [kpi(dashboard, id)] });
  return /class="hm-kpi-note">([^<]*)</.exec(html)?.[1] ?? "";
};

async function snapshotRead(
  table: string,
  pick: "max" | "min",
  start: string,
  end: string,
  where = "TRUE",
): Promise<{ day: string; value: number | null }> {
  const [row] = await oracle.rows(
    "WITH p AS (SELECT " +
      pick +
      "(lt) AS d FROM " +
      table +
      " WHERE lt >= " +
      start +
      " AND lt < " +
      end +
      ") " +
      "SELECT strftime(p.d, '%Y-%m-%d') AS day, (SELECT sum(value) FROM " +
      table +
      " WHERE lt = p.d AND " +
      where +
      ") AS value FROM p",
  );
  return { day: String(row?.day), value: row?.value === null ? null : Number(row?.value) };
}

const HORIZON = "(SELECT max(lt) + INTERVAL 1 MICROSECOND FROM levels)";
const SAME_ELAPSED = "(TIMESTAMP '2026-10-01' + (" + HORIZON + " - TIMESTAMP '2026-11-01'))";

describe("point-in-time captions when a window ends inside a day", () => {
  it("names the day the comparison actually reads when the to-date cut falls before that day's snapshot", async () => {
    for (const [id, pick] of [
      ["last", "max"],
      ["first", "min"],
      ["share", "max"],
    ] as const) {
      const block = kpi("mtd", id);
      expect(block.previous?.endAt, id).toBe("2026-10-29T04:00:00.000001");
      const previous = await snapshotRead("levels", pick, "TIMESTAMP '2026-10-01'", SAME_ELAPSED);
      expect(block.previousAt, id + " previous").toBe(previous.day);
      const current = await snapshotRead("levels", pick, "TIMESTAMP '2026-11-01'", HORIZON);
      expect(block.currentAt, id + " current").toBe(current.day);
      if (id !== "share") expect(block.previousValue, id).toBe(previous.value);
    }
    expect(note("mtd", "last")).toMatch(/^vs 1,671 on Oct 28, 2026/);
  });

  it("keeps the window when a ratio's operands read different days because the other operand's horizon cuts the day", async () => {
    const block = kpi("cross", "ratio");
    const cut =
      "(SELECT least((SELECT max(lt) FROM levels), (SELECT max(lt) FROM counts)) + INTERVAL 1 MICROSECOND)";
    const top = await snapshotRead("levels", "max", "TIMESTAMP '2026-11-01'", cut);
    const bottom = await snapshotRead("counts", "max", "TIMESTAMP '2026-11-01'", cut);
    expect(block.value).toBeCloseTo(Number(top.value) / Number(bottom.value), 12);
    expect(top.day).not.toBe(bottom.day);
    expect(block.currentAt).toBeUndefined();
  });

  it("places offset timestamps on their local day near midnight", async () => {
    for (const [id, pick] of [
      ["last", "max"],
      ["first", "min"],
    ] as const) {
      const block = kpi("zoned", id);
      const current = await snapshotRead(
        "zoned",
        pick,
        "TIMESTAMP '2026-10-01'",
        "TIMESTAMP '2026-11-01'",
      );
      const previous = await snapshotRead(
        "zoned",
        pick,
        "TIMESTAMP '2026-09-01'",
        "TIMESTAMP '2026-10-01'",
      );
      expect([block.currentAt, block.previousAt], id).toEqual([current.day, previous.day]);
      expect([block.value, block.previousValue], id).toEqual([current.value, previous.value]);
    }
  });
});
