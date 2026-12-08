import { renderFragment } from "@hatchmark/render/page.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type DashboardData, type KpiData, runDashboard } from "../../src/compiler/index.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, writeProject } from "./fixture.js";

const SNAPSHOTS = [
  "at,value",
  "2026-10-15T12:00:00Z,1",
  "2026-11-01T04:30:00Z,2",
  "2026-11-01T05:30:00Z,3",
  "2026-11-15T12:00:00Z,4",
  "2026-12-02T12:00:00Z,5",
].join("\n");
const read = (over: "last" | "first") =>
  metric({
    type: "aggregate",
    table: "levels",
    aggregate: "sum",
    column: "value",
    time: "at",
    over_time: over,
  });

let data: DashboardData;
let oracle: Oracle;
let root = "";

beforeAll(async () => {
  const written = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      timezone: "America/Havana",
      name: "repeated midnight",
      sources: { levels: { type: "csv", path: "data/levels.csv", snapshot: "at" } },
    },
    "data/levels.csv": SNAPSHOTS,
    "metrics/lvl_last.yaml": read("last"),
    "metrics/lvl_first.yaml": read("first"),
    "dashboards/d.yaml": {
      title: "November",
      period: {
        asOf: "2026-11-30",
        range: { start: "2026-11-01", end: "2026-12-01" },
        compare: { shift: { unit: "month", by: -1 } },
      },
      blocks: [
        { type: "kpi", id: "last", metric: "lvl_last" },
        { type: "kpi", id: "first", metric: "lvl_first" },
      ],
    },
  });
  root = written.root;
  const config = written.project.config.spec;
  if (config === undefined) throw new Error("invalid hatchmark.yaml");
  const executor = await createDuckDbExecutor({ root, config, threads: 1 });
  try {
    const result = await runDashboard(written.project, "d", executor);
    if (result.data === undefined) throw new Error("no data");
    data = result.data;
  } finally {
    await executor.close();
  }
  oracle = await Oracle.open();
});

afterAll(async () => {
  oracle?.close();
  await removeProjects();
});

const kpi = (id: string): KpiData => {
  const block = data.blocks.find((b) => b.id === id);
  if (block?.type !== "kpi") throw new Error("no kpi " + id);
  return block;
};

describe("point-in-time captions in an hour a fall-back repeats at midnight", () => {
  it("reads a snapshot in the first of two midnight hours as the new month's, never the compared one's", async () => {
    const [first] = await oracle.rows(
      "SELECT strftime(timezone('America/Havana', \"at\"), '%Y-%m-%d %H:%M') AS wall FROM read_csv('" +
        root +
        "/data/levels.csv') WHERE value = 2",
    );
    expect(first?.wall).toBe("2026-11-01 00:30");
    const block = kpi("last");
    expect(block.previous).toEqual({ start: "2026-10-01", end: "2026-11-01" });
    const [sql] = await oracle.rows(
      `SELECT value FROM read_csv('${root}/data/levels.csv') WHERE CAST(timezone('America/Havana', "at") AS DATE) < DATE '2026-11-01' ORDER BY "at" DESC LIMIT 1`,
    );
    expect(sql?.value).toBe(1);
    expect(block.previousValue).toBe(sql?.value);
    if (block.previousAt !== undefined) expect(block.previousAt < "2026-11-01").toBe(true);
    const note = /class="hm-kpi-note">([^<]*)</.exec(
      renderFragment({ ...data, blocks: [block] }),
    )?.[1];
    expect(note).not.toMatch(/ in Nov$/);
  });
});
