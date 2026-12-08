import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type KpiData, type LineData, runDashboard } from "../../src/compiler/index.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, writeProject } from "./fixture.js";

const FULL = process.env.HM_SWEEP === "full";
vi.setConfig({ testTimeout: 600_000 });

let oracle: Oracle;
beforeAll(async () => {
  oracle = await Oracle.open();
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

const DAY_MS = 86_400_000;
const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const isoUs = (us: number) => {
  const sec = Math.floor(us / 1_000_000);
  return `${new Date(sec * 1000).toISOString().slice(0, 19)}.${String(us - sec * 1_000_000).padStart(6, "0")}Z`;
};
const ld = (zone: string) => `CAST(timezone('${zone}', "at") AS DATE)`;

async function firstInstantUs(zone: string, day: string): Promise<number> {
  const [row] = await oracle.rows(
    `SELECT min(us) AS us FROM (SELECT unnest(range(epoch_us(TIMESTAMPTZ '${day} 00:00:00+00') - 86400000000, epoch_us(TIMESTAMPTZ '${day} 00:00:00+00') + 86400000000, 60000000)) AS us)
     WHERE CAST(timezone('${zone}', make_timestamptz(us)) AS DATE) >= DATE '${day}'`,
  );
  return Number(row?.us);
}

/** The latest local date begun at or before an instant: the max local date over every instant up to it. */
async function readDate(zone: string, us: number): Promise<string> {
  const [row] = await oracle.rows(
    `SELECT strftime(max(CAST(timezone('${zone}', make_timestamptz(us)) AS DATE)), '%Y-%m-%d') AS d
     FROM (SELECT unnest(range(${us} - 2 * 86400000000, ${us}, 1000000)) AS us UNION ALL SELECT ${us})`,
  );
  return row?.d as string;
}

const CASES: [string, string][] = [
  ["America/St_Johns", "2006-10-29"],
  ["America/St_Johns", "2009-11-01"],
  ["America/Goose_Bay", "2010-11-07"],
  ["America/Havana", "2020-11-01"],
  ["America/Santiago", "2024-09-08"],
  ["America/Santiago", "2024-04-07"],
  ["Pacific/Apia", "2011-12-31"],
  ["America/New_York", "2024-11-03"],
];
const OFFSETS_S = FULL
  ? [-3900, -300, -1, 0, 30, 60, 61, 300, 1800, 3540, 3600, 3660, 5700]
  : [-1, 0, 61, 3660];
const SKIPPED: Record<string, string[]> = { "Pacific/Apia": ["2011-12-30"] };

describe("mixed-kind horizons pick the as-of date by local date, and every path matches local dates", () => {
  it.each(FULL ? CASES : CASES.filter(([zone]) => zone === "America/St_Johns"))(
    "%s %s",
    async (zone, day) => {
      const first = await firstInstantUs(zone, day);
      const wrong: unknown[] = [];
      for (const off of OFFSETS_S) {
        const lastUs = first + off * 1_000_000;
        const start = first - 6 * DAY_MS * 1000;
        const events: string[] = ["at,v"];
        let i = 0;
        for (let t = start; t < lastUs; t += 300_000_000, i++)
          events.push(`${isoUs(t)},${(i % 3) + 1}`);
        events.push(`${isoUs(lastUs)},1000`);
        const eventsRead = await readDate(zone, lastUs);
        for (const L of [addDays(day, -2), addDays(day, -1), day, addDays(day, 1)]) {
          if (SKIPPED[zone]?.includes(L)) continue;
          const daily = ["at,v"];
          for (let d = addDays(day, -6); d <= L; d = addDays(d, 1))
            daily.push(`${d},${Number(d.slice(8))}`);
          const dashboards: Record<string, unknown> = {};
          for (const asOf of ["latest_data", "latest_common_data"])
            for (const range of [{ to_date: "day" }, "all_time"])
              dashboards[
                `${asOf === "latest_data" ? "l" : "c"}_${range === "all_time" ? "all" : "day"}`
              ] = {
                title: "D",
                period: { asOf, range, compare: "none" },
                blocks: [
                  { type: "kpi", id: "events", metric: "events" },
                  { type: "kpi", id: "daily", metric: "daily" },
                  { type: "line", id: "chart", metrics: ["events"], grain: "day" },
                ],
              };
          const fx = await writeProject({
            "hatchmark.yaml": {
              ...PROJECT_DEFAULTS,
              name: "Mixed",
              timezone: zone,
              sources: {
                events: { type: "csv", path: "events.csv" },
                daily: { type: "csv", path: "daily.csv" },
              },
            },
            "events.csv": `${events.join("\n")}\n`,
            "daily.csv": `${daily.join("\n")}\n`,
            ...Object.fromEntries(
              ["events", "daily"].map((t) => [
                `metrics/${t}.yaml`,
                metric({ type: "aggregate", table: t, aggregate: "sum", column: "v", time: "at" }),
              ]),
            ),
            ...Object.fromEntries(
              Object.entries(dashboards).map(([n, d]) => [`dashboards/${n}.yaml`, d]),
            ),
          });
          const config = fx.project.config.spec;
          if (!config) throw new Error("the project has no config");
          const executor = await createDuckDbExecutor({ root: fx.root, config, threads: 1 });
          const ev = `read_csv('${path.join(fx.root, "events.csv")}', header=true, columns={'at':'TIMESTAMPTZ','v':'INTEGER'})`;
          const dl = `read_csv('${path.join(fx.root, "daily.csv")}', header=true, columns={'at':'DATE','v':'INTEGER'})`;
          try {
            for (const name of Object.keys(dashboards)) {
              const common = name.startsWith("c");
              const asOfWant = common
                ? eventsRead < L
                  ? eventsRead
                  : L
                : eventsRead > L
                  ? eventsRead
                  : L;
              const r = await runDashboard(
                fx.project,
                name,
                executor,
                new Date("2030-01-01T00:00:00Z"),
              );
              const label = { off, L, eventsRead, name };
              if (r.data?.asOf !== asOfWant) wrong.push({ ...label, asOf: r.data?.asOf, asOfWant });
              const sum = async (src: string, cond: string) => {
                const [row] = await oracle.rows(
                  `SELECT count(*) AS n, sum(v) AS s FROM ${src} WHERE ${cond}`,
                );
                return Number(row?.n) === 0 ? null : Number(row?.s);
              };
              const all = name.endsWith("all");
              const wantEvents = await sum(
                ev,
                all ? `${ld(zone)} <= DATE '${asOfWant}'` : `${ld(zone)} = DATE '${asOfWant}'`,
              );
              const wantDaily = await sum(
                dl,
                all ? `"at" <= DATE '${asOfWant}'` : `"at" = DATE '${asOfWant}'`,
              );
              const kpi = (id: string) =>
                r.data?.blocks.find((b) => b.id === id) as KpiData | undefined;
              if ((kpi("events")?.value ?? null) !== wantEvents)
                wrong.push({
                  ...label,
                  id: "events",
                  got: kpi("events")?.value,
                  want: wantEvents,
                  span: kpi("events")?.current,
                  throughAt: kpi("events")?.throughAt,
                });
              if ((kpi("daily")?.value ?? null) !== wantDaily)
                wrong.push({
                  ...label,
                  id: "daily",
                  got: kpi("daily")?.value,
                  want: wantDaily,
                  span: kpi("daily")?.current,
                });
              const chart = r.data?.blocks.find((b) => b.id === "chart") as LineData | undefined;
              if (chart?.axis.kind === "time") {
                const rows = await oracle.rows(
                  `SELECT strftime(${ld(zone)}, '%Y-%m-%d') AS d, sum(v) AS s FROM ${ev} WHERE ${ld(zone)} <= DATE '${asOfWant}' GROUP BY 1`,
                );
                const byDay = new Map(rows.map((x) => [x.d as string, Number(x.s)]));
                const buckets = chart.axis.buckets;
                const got = buckets.map((b, j) => [b, chart.series[0]?.values[j] ?? 0]);
                const want = buckets.map((b) => [b, byDay.get(b) ?? 0]);
                const missing = [...byDay.keys()].filter(
                  (d) => !buckets.includes(d) && (all || d === asOfWant),
                );
                if (JSON.stringify(got) !== JSON.stringify(want) || missing.length)
                  wrong.push({
                    ...label,
                    id: "chart",
                    got: got.slice(-3),
                    want: want.slice(-3),
                    missing,
                  });
              }
            }
          } finally {
            await executor.close();
          }
        }
      }
      expect(wrong).toEqual([]);
    },
  );
});
