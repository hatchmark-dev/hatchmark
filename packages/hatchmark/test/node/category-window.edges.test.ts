import { blockHeading } from "@hatchmark/render/index.js";
import { afterAll, describe, expect, it } from "vitest";
import type { BarData, DashboardData, KpiData } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, removeProjects, run, writeProject } from "./fixture.js";

afterAll(removeProjects);

const LAST_7_DAYS = { asOf: "2026-06-10", range: { last: 7, unit: "day" }, compare: "none" };
const category = (id: string, ...metrics: string[]) => ({ type: "bar", id, by: "region", metrics });
const whole = (id: string, m: string) => ({ type: "bar", id, metrics: [m], split: "region" });
const kpi = (m: string) => ({ type: "kpi", id: m, metric: m });

async function build(
  period: Record<string, unknown>,
  csvs: Record<string, string>,
  blocks: unknown[],
  untimed: string[] = [],
) {
  const names = Object.keys(csvs);
  const { root, project } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Captions",
      timezone: "UTC",
      sources: Object.fromEntries(names.map((n) => [n, { type: "csv", path: `${n}.csv` }])),
    },
    "dashboards/d.yaml": { title: "D", period, blocks },
    ...Object.fromEntries(names.map((n) => [`${n}.csv`, `at,region,v\n${csvs[n]}`])),
    ...Object.fromEntries(
      names.map((n) => [
        `metrics/${n}.yaml`,
        metric({
          label: n,
          type: "aggregate",
          table: n,
          aggregate: "sum",
          column: "v",
          ...(untimed.includes(n) ? {} : { time: "at" }),
        }),
      ]),
    ),
  });
  const { data } = await run(root, project, "d", { threads: 1 });
  if (data === undefined) throw new Error("no data");
  const get = <T>(id: string) => data.blocks.find((b) => b.id === id) as T;
  const subtitle = (id: string) =>
    blockHeading(get<BarData>(id), { data } as Parameters<typeof blockHeading>[1]).subtitle;
  return { data: data as DashboardData, get, subtitle };
}

describe("category and whole bar captions at the edges", () => {
  it("names each metric's dates when the metrics read different windows", async () => {
    const { get, subtitle } = await build(
      LAST_7_DAYS,
      {
        fresh:
          "2026-06-02T09:00:00Z,West,32\n2026-06-05T09:00:00Z,West,2\n2026-06-09T09:00:00Z,West,4\n2026-06-10T12:00:00Z,West,16\n",
        stale:
          "2026-06-02T09:00:00Z,West,1\n2026-06-03T09:00:00Z,West,2\n2026-06-08T12:00:00Z,West,8\n",
      },
      [
        kpi("fresh"),
        kpi("stale"),
        category("forward", "fresh", "stale"),
        category("reverse", "stale", "fresh"),
      ],
    );
    expect(get<KpiData>("fresh")).toMatchObject({
      value: 22,
      current: { start: "2026-06-04", end: "2026-06-11" },
    });
    expect(get<KpiData>("stale")).toMatchObject({
      value: 8,
      current: { start: "2026-06-04", end: "2026-06-09" },
    });
    for (const id of ["forward", "reverse"]) {
      expect(Object.fromEntries(get<BarData>(id).series.map((s) => [s.metric, s.values]))).toEqual({
        fresh: [22],
        stale: [8],
      });
    }
    expect(subtitle("forward")).toBe(
      "fresh: Jun 4 – 10, 2026, through 12:00 PM; stale: Jun 4 – 8, 2026, through 12:00 PM",
    );
    expect(subtitle("reverse")).toBe(
      "stale: Jun 4 – 8, 2026, through 12:00 PM; fresh: Jun 4 – 10, 2026, through 12:00 PM",
    );
  });

  it("says all time for a metric with no time column", async () => {
    const { get, subtitle } = await build(
      LAST_7_DAYS,
      {
        inventory:
          "2026-01-01T09:00:00Z,West,2\n2026-06-05T09:00:00Z,West,4\n2026-07-01T09:00:00Z,West,8\n",
      },
      [kpi("inventory"), category("category", "inventory"), whole("whole", "inventory")],
      ["inventory"],
    );
    expect(get<KpiData>("inventory").value).toBe(14);
    expect(get<BarData>("category").series[0]?.values).toEqual([14]);
    expect(get<BarData>("whole").series[0]?.values).toEqual([14]);
    expect(subtitle("category")).toBe("all time");
    expect(subtitle("whole")).toBe("all time");
  });

  it("gives no dates to a window with no complete day", async () => {
    const { get, subtitle } = await build(
      { ...LAST_7_DAYS, range: { start: "2026-06-10", end: "2026-06-15" } },
      { fresh: "2026-06-09T09:00:00Z,West,2\n2026-06-10T12:00:00Z,West,16\n" },
      [kpi("fresh"), category("category", "fresh"), whole("whole", "fresh")],
    );
    expect(get<KpiData>("fresh")).toMatchObject({ value: null, empty: "no_complete_day" });
    expect(get<BarData>("category").reads).toEqual([
      { metrics: ["fresh"], empty: "no_complete_day" },
    ]);
    expect(get<BarData>("whole").series).toEqual([]);
    expect(subtitle("category")).toBe("");
    expect(subtitle("whole")).toBe("");
  });

  it("keeps the dashboard period for data that carries no reads", async () => {
    const { data, get } = await build(
      LAST_7_DAYS,
      { fresh: "2026-06-09T09:00:00Z,West,2\n2026-06-10T12:00:00Z,West,16\n" },
      [category("category", "fresh")],
    );
    const { reads: _, ...legacy } = get<BarData>("category");
    expect(blockHeading(legacy, { data } as Parameters<typeof blockHeading>[1]).subtitle).toBe(
      "Jun 4 – 10, 2026",
    );
  });
});
