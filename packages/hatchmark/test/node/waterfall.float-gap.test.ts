import { mkdir } from "node:fs/promises";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import {
  customRangeDashboard,
  type DashboardData,
  type WaterfallData,
} from "../../src/compiler/index.js";
import { runPeriodData } from "../../src/compiler/period-build.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { loadAt, metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

afterAll(removeProjects);

type Case = { name: string; snapshots: [string, number][]; flows: [string, number][] };

const CASES: Case[] = [
  {
    name: "cancelling 1e16 flows on one day",
    snapshots: [
      ["2025-01-02", 100],
      ["2025-01-06", 101],
    ],
    flows: [
      ["2025-01-04", 1e16],
      ["2025-01-04", 1],
      ["2025-01-04", -1e16],
    ],
  },
  {
    name: "cancelling 1e16 flows on one day, small one first",
    snapshots: [
      ["2025-01-02", 100],
      ["2025-01-06", 101],
    ],
    flows: [
      ["2025-01-04", 1],
      ["2025-01-04", 1e16],
      ["2025-01-04", -1e16],
    ],
  },
  {
    name: "cancelling 1e16 flows on different days",
    snapshots: [
      ["2025-01-02", 100],
      ["2025-01-06", 101],
    ],
    flows: [
      ["2025-01-03", 1e16],
      ["2025-01-04", 1],
      ["2025-01-05", -1e16],
    ],
  },
  {
    name: "day sums that 15 digits cannot hold",
    snapshots: [
      ["2025-01-02", 100],
      ["2025-01-06", 101],
    ],
    flows: [
      ["2025-01-04", 10000000000000002],
      ["2025-01-04", 1],
      ["2025-01-05", -10000000000000002],
    ],
  },
  {
    name: "a real gap of 1 beside 1e12 flows that cancel exactly",
    snapshots: [
      ["2025-01-02", 100],
      ["2025-01-06", 101],
    ],
    flows: [
      ["2025-01-04", 1e12],
      ["2025-01-05", -1e12],
    ],
  },
  {
    name: "a real gap of 0.01 beside 5e12 flows that cancel",
    snapshots: [
      ["2025-01-02", 100],
      ["2025-01-06", 100.01],
    ],
    flows: [
      ["2025-01-04", 5e12],
      ["2025-01-05", -5e12],
    ],
  },
  {
    name: "a real gap of 1.5 beside 5e11 flows that cancel over four days",
    snapshots: [
      ["2025-01-02", 100],
      ["2025-01-06", 101.5],
    ],
    flows: [
      ["2025-01-03", 5e11],
      ["2025-01-04", -5e11],
      ["2025-01-05", 5e11],
      ["2025-01-06", -5e11],
    ],
  },
  {
    name: "a real gap of 0.03 beside 1e10 flows that cancel over four days",
    snapshots: [
      ["2025-01-02", 1000],
      ["2025-01-06", 1000.03],
    ],
    flows: [
      ["2025-01-03", 1e10],
      ["2025-01-04", -1e10],
      ["2025-01-05", 1e10],
      ["2025-01-06", -1e10],
    ],
  },
  {
    name: "a real gap of 1000 beside 9e14 flows that cancel around a net flow",
    snapshots: [
      ["2025-01-02", 0],
      ["2025-01-06", 1500],
    ],
    flows: [
      ["2025-01-03", 9e14],
      ["2025-01-04", 500],
      ["2025-01-05", -9e14],
    ],
  },
  {
    name: "a real gap of 0.5 on 1e9",
    snapshots: [
      ["2025-01-02", 1e9],
      ["2025-01-06", 1e9 + 10],
    ],
    flows: [["2025-01-04", 9.5]],
  },
  {
    name: "a real gap of 100 on 1e12",
    snapshots: [
      ["2025-01-02", 1e12],
      ["2025-01-06", 1e12 + 1000],
    ],
    flows: [["2025-01-04", 900]],
  },
  {
    name: "a real gap of 0.0001",
    snapshots: [
      ["2025-01-02", 0.001],
      ["2025-01-06", 0.0011],
    ],
    flows: [["2025-01-04", 0]],
  },
];

it.each(CASES)("draws Unexplained only for a real gap, in every path: $name", async (c) => {
  const snapshots: [string, number][] = [
    ...c.snapshots,
    ["2025-01-10", (c.snapshots.at(-1) as [string, number])[1]],
  ];
  const flows: [string, number][] = [...c.flows, ["2025-01-10", 0]];
  const blocks = [{ type: "waterfall", id: "bridge", metric: "bal", steps: ["gain"] }];
  const p = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "T",
      timezone: "UTC",
      sources: {
        c: { type: "parquet", path: "data/c.parquet" },
        s: { type: "parquet", path: "data/s.parquet" },
      },
    },
    "metrics/bal.yaml": metric({
      label: "Bal",
      type: "aggregate",
      table: "s",
      time: "day",
      aggregate: "sum",
      column: "bal",
      over_time: "last",
    }),
    "metrics/gain.yaml": metric({
      label: "Gain",
      type: "aggregate",
      table: "c",
      time: "day",
      aggregate: "sum",
      column: "amt",
    }),
    "dashboards/nonlate.yaml": {
      title: "N",
      period: {
        asOf: "2025-01-31",
        range: { start: "2025-01-03", end: "2025-01-07" },
        compare: "none",
      },
      blocks,
    },
    "dashboards/late.yaml": {
      title: "L",
      period: {
        asOf: "2025-01-31",
        range: { start: "2024-12-20", end: "2025-01-07" },
        compare: "none",
      },
      blocks,
    },
    "dashboards/pick.yaml": {
      title: "P",
      period: { asOf: "2025-01-31", range: "month_to_date", compare: "none" },
      filters: [
        { type: "period", id: "period", options: ["month_to_date"], default: "month_to_date" },
      ],
      blocks,
    },
  });
  await mkdir(path.join(p.root, "data"), { recursive: true });
  const oracle = await Oracle.open();
  try {
    const values = (rows: [string, number][], column: string) =>
      "SELECT * FROM (VALUES " +
      rows
        .map(([day, v], i) => `(${i}, DATE '${day}', CAST(${JSON.stringify(v)} AS DOUBLE))`)
        .join(", ") +
      `) t(o, day, ${column}) ORDER BY o`;
    await oracle.run(
      `CREATE OR REPLACE TABLE ss AS SELECT day, bal FROM (${values(snapshots, "bal")})`,
    );
    await oracle.run(
      `CREATE OR REPLACE TABLE cc AS SELECT day, amt FROM (${values(flows, "amt")})`,
    );
    await oracle.run(`COPY ss TO '${path.join(p.root, "data/s.parquet")}' (FORMAT parquet)`);
    await oracle.run(`COPY cc TO '${path.join(p.root, "data/c.parquet")}' (FORMAT parquet)`);
    const gap = Number(
      (
        await oracle.rows(
          "SELECT CAST((SELECT CAST(bal AS DECIMAL(38,6)) FROM ss WHERE day = DATE '2025-01-06') - (SELECT CAST(bal AS DECIMAL(38,6)) FROM ss WHERE day = DATE '2025-01-02') - (SELECT sum(CAST(amt AS DECIMAL(38,6))) FROM cc WHERE day > DATE '2025-01-02' AND day < DATE '2025-01-07') AS VARCHAR) AS gap",
        )
      )[0]?.gap,
    );
    p.project = (await loadAt(p.root)).project;
    const bridge = (d: DashboardData | undefined) =>
      d?.blocks.find((b) => b.id === "bridge") as WaterfallData;
    const paths: [string, WaterfallData][] = [];
    for (const name of ["nonlate", "late"]) {
      paths.push([`build ${name}`, bridge((await run(p.root, p.project, name)).data)]);
    }
    const base = (await run(p.root, p.project, "pick")).data as DashboardData;
    const executor = await createDuckDbExecutor({
      root: p.root,
      config: p.project.config.spec as never,
    });
    const periods = (await runPeriodData(p.project, "pick", executor, base)).data;
    await executor.close();
    const custom = periods?.custom;
    expect(custom).toBeDefined();
    if (custom === undefined || periods === undefined) return;
    for (const start of ["2025-01-03", custom.span.start]) {
      const range = { start, end: "2025-01-07" };
      paths.push([
        `browser from ${start}`,
        bridge(customRangeDashboard(custom, periods.filter, range)),
      ]);
    }
    for (const [label, b] of paths) {
      expect({ label, window: b.window }).toEqual({
        label,
        window: { start: "2025-01-03", end: "2025-01-07" },
      });
      if (gap === 0) {
        expect({ label, unexplained: b.unexplained }).toEqual({ label, unexplained: undefined });
      } else {
        expect(b.unexplained, label).toBeDefined();
        expect(Math.abs((b.unexplained ?? 0) - gap), label).toBeLessThanOrEqual(
          1e-9 * Math.abs(gap),
        );
      }
    }
  } finally {
    oracle.close();
  }
});
