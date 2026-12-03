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
    name: "no gap: two 9.1e12 day sums whose 15-digit values sit beyond half a unit",
    snapshots: [
      ["2025-01-02", 100],
      ["2025-01-06", 99.919921875],
    ],
    flows: [
      ["2025-01-03", 9100000000000.045],
      ["2025-01-05", -9100000000000.125],
    ],
  },
  {
    name: "no gap: four such days",
    snapshots: [
      ["2025-01-02", 100],
      ["2025-01-06", 99.83984375],
    ],
    flows: [
      ["2025-01-03", 9100000000000.045],
      ["2025-01-04", -9100000000000.125],
      ["2025-01-05", 9100000000000.045],
      ["2025-01-06", -9100000000000.125],
    ],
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
        .map(
          ([day, v], i) =>
            `(${i}, DATE '${day}', CAST(${JSON.stringify(v)} AS DOUBLE), CAST('${v.toFixed(12)}' AS DECIMAL(38,12)))`,
        )
        .join(", ") +
      `) t(o, day, ${column}, ${column}_d) ORDER BY o`;
    await oracle.run(
      `CREATE OR REPLACE TABLE ss AS SELECT day, bal, bal_d FROM (${values(snapshots, "bal")})`,
    );
    await oracle.run(
      `CREATE OR REPLACE TABLE cc AS SELECT day, amt, amt_d FROM (${values(flows, "amt")})`,
    );
    await oracle.run(`COPY ss TO '${path.join(p.root, "data/s.parquet")}' (FORMAT parquet)`);
    await oracle.run(`COPY cc TO '${path.join(p.root, "data/c.parquet")}' (FORMAT parquet)`);
    const gap = Number(
      (
        await oracle.rows(
          "SELECT CAST((SELECT bal_d FROM ss WHERE day = DATE '2025-01-06') - (SELECT bal_d FROM ss WHERE day = DATE '2025-01-02') - (SELECT sum(amt_d) FROM cc WHERE day > DATE '2025-01-02' AND day < DATE '2025-01-07') AS VARCHAR) AS gap",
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
