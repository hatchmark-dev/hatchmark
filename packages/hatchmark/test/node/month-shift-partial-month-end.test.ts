import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const hourly = (from: string, through: string) => {
  const out = ["at,v"];
  for (let t = Date.parse(from + "Z"); t <= Date.parse(through + "Z"); t += 3_600_000) {
    const d = new Date(t);
    out.push(d.toISOString().slice(0, 19).replace("T", " ") + "," + (1 + (d.getUTCDate() % 5)));
  }
  return out.join("\n") + "\n";
};

const RANGES = {
  last_7_days: ["last_7_days", "e - 7"],
  last_30_days: ["last_30_days", "e - 30"],
  last_2_weeks: [{ last: 2, unit: "week" }, "date_trunc('week', d)::DATE - 7"],
  week_to_date: [{ to_date: "week" }, "date_trunc('week', d)::DATE"],
} as const;
const SHIFTS = [
  { unit: "month", by: -1, months: -1 },
  { unit: "quarter", by: -1, months: -3 },
] as const;
const HORIZONS = ["2026-09-30T14:00:00", "2026-02-28T14:00:00", "2028-02-29T10:00:00"];

let oracle: Oracle;
beforeAll(async () => {
  oracle = await Oracle.open();
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

describe("a month or quarter shift of a range that starts mid-month, read partway through a month-end day", () => {
  for (const h of HORIZONS) {
    it(`never reads more of the comparison than the shifted horizon, through ${h}`, async () => {
      const { root, project } = await writeProject({
        "hatchmark.yaml": {
          ...PROJECT_DEFAULTS,
          name: "P",
          timezone: "UTC",
          anchors: { week: "monday", year: "01-01" },
          sources: { orders: { type: "csv", path: "orders.csv" } },
        },
        "orders.csv": hourly(`${Number(h.slice(0, 4)) - 1}-06-01T00:00:00`, h),
        "metrics/orders.yaml": metric({
          type: "aggregate",
          table: "orders",
          aggregate: "sum",
          column: "v",
          time: "at",
        }),
        ...Object.fromEntries(
          Object.entries(RANGES).map(([name, [range]]) => [
            `dashboards/${name}.yaml`,
            {
              title: name,
              period: { asOf: "latest_data", range, compare: "none" },
              blocks: SHIFTS.map((s) => ({
                type: "kpi",
                id: s.unit,
                metric: "orders",
                compare: { shift: { unit: s.unit, by: s.by } },
              })),
            },
          ]),
        ),
      });
      await oracle.run(
        `CREATE OR REPLACE TABLE o AS SELECT * FROM read_csv('${path.join(root, "orders.csv")}', header = true, columns = {'at': 'TIMESTAMP', 'v': 'DOUBLE'})`,
      );
      for (const [name, [, start]] of Object.entries(RANGES)) {
        const { data } = await run(root, project, name, { threads: 1 });
        for (const s of SHIFTS) {
          const kpi = data?.blocks.find((b) => b.id === s.unit) as { previousValue?: number };
          const k = s.months;
          const [want] = await oracle.rows(
            `WITH a AS (SELECT TIMESTAMP '${h.replace("T", " ")}' AS h, DATE '${h.slice(0, 10)}' AS d, DATE '${h.slice(0, 10)}' + 1 AS e),
             b AS (SELECT *, ${start} AS s, h - d::TIMESTAMP AS tod FROM a),
             c AS (SELECT *, (s + INTERVAL (${k}) MONTH)::DATE AS s2,
                     CASE WHEN day(s) = 1 AND day(e) = 1 THEN (e + INTERVAL (${k}) MONTH)::DATE
                          WHEN e - 1 = last_day(e - 1) THEN last_day((e - 1) + INTERVAL (${k}) MONTH) + 1
                          ELSE ((e - 1) + INTERVAL (${k}) MONTH)::DATE + 1 END AS e2,
                     CASE WHEN d = last_day(d) THEN last_day(d + INTERVAL (${k}) MONTH) ELSE (d + INTERVAL (${k}) MONTH)::DATE END AS mapped
                   FROM b)
             SELECT sum(v) AS previous FROM o, c WHERE o."at" >= s2 AND o."at" <= least(mapped, e2 - 1) + tod`,
          );
          expect.soft(kpi.previousValue, `${name} ${s.unit} ${s.by}`).toBe(want?.previous);
        }
      }
    });
  }
});
