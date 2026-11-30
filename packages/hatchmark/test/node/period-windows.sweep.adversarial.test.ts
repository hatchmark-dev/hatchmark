import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { KpiData, LineData, TableData } from "../../src/compiler/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, run, writeProject } from "./fixture.js";

let oracle: Oracle;
beforeAll(async () => {
  oracle = await Oracle.open();
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

const HOUR = 3_600_000;
function rows(from: number, to: number): string {
  const out: string[] = [];
  for (let t = from; t < to; t += HOUR) {
    const h = Math.floor(t / HOUR);
    out.push(
      `${new Date(t).toISOString()},${((h * 7919) % 1000) + 1},${["East", "West", "North"][h % 3]}`,
    );
  }
  out.push(`${new Date(to).toISOString()},5000,East`);
  return `at,v,region\n${out.join("\n")}\n`;
}

const RANGES: [unknown, string][] = [
  ["last_7_days", "d7"],
  ["last_30_days", "d30"],
  ["last_12_months", "m12"],
  [{ last: 3, unit: "month" }, "m3"],
  [{ last: 2, unit: "quarter" }, "q2"],
  ["month_to_date", "mtd"],
  ["quarter_to_date", "qtd"],
  ["year_to_date", "ytd"],
  ["last_complete_month", "lcm"],
  ["last_complete_quarter", "lcq"],
  ["last_complete_year", "lcy"],
  ["all_time", "all"],
];

function written(
  kind: string,
  compare: string,
  A: string,
  E: string,
): { s: string; e: string; ps: string; pe: string } {
  const m = (d: string, n: number) => `(DATE '${d}' + INTERVAL (${n}) MONTH)::DATE`;
  const tm = `date_trunc('month', DATE '${A}')::DATE`;
  const tq = `date_trunc('quarter', DATE '${A}')::DATE`;
  const ty = `date_trunc('year', DATE '${A}')::DATE`;
  const back = (n: number) => (compare === "previous_year" ? 12 : n);
  const prevEnd = (n: number) => m(E, -back(n));
  switch (kind) {
    case "d7":
    case "d30": {
      const n = kind === "d7" ? 7 : 30;
      const s = `(DATE '${E}' - ${n})`;
      return compare === "previous_year"
        ? { s, e: `DATE '${E}'`, ps: `(${s} - INTERVAL 12 MONTH)::DATE`, pe: prevEnd(12) }
        : { s, e: `DATE '${E}'`, ps: `(${s} - ${n})`, pe: s };
    }
    case "m12":
    case "m3":
    case "q2": {
      const n = kind === "m12" ? 12 : kind === "m3" ? 3 : 6;
      const first =
        kind === "q2"
          ? `(${tq} - INTERVAL 3 MONTH)::DATE`
          : `(${tm} - INTERVAL ${n - 1} MONTH)::DATE`;
      return {
        s: first,
        e: `DATE '${E}'`,
        ps: `(${first} - INTERVAL ${back(n)} MONTH)::DATE`,
        pe: prevEnd(n),
      };
    }
    case "mtd":
      return {
        s: tm,
        e: `DATE '${E}'`,
        ps: `(${tm} - INTERVAL ${back(1)} MONTH)::DATE`,
        pe: prevEnd(1),
      };
    case "qtd":
      return {
        s: tq,
        e: `DATE '${E}'`,
        ps: `(${tq} - INTERVAL ${back(3)} MONTH)::DATE`,
        pe: prevEnd(3),
      };
    case "ytd":
      return { s: ty, e: `DATE '${E}'`, ps: `(${ty} - INTERVAL 12 MONTH)::DATE`, pe: prevEnd(12) };
    default: {
      const unit = kind === "lcm" ? "month" : kind === "lcq" ? "quarter" : "year";
      const n = kind === "lcm" ? 1 : kind === "lcq" ? 3 : 12;
      const end = `date_trunc('${unit}', DATE '${E}')::DATE`;
      const s = `(${end} - INTERVAL ${n} MONTH)::DATE`;
      const b = compare === "previous_year" ? 12 : n;
      return {
        s,
        e: end,
        ps: `(${s} - INTERVAL ${b} MONTH)::DATE`,
        pe: `(${end} - INTERVAL ${b} MONTH)::DATE`,
      };
    }
  }
}

async function oracleFor(
  file: string,
  tz: string,
  H: string | undefined,
  kind: string,
  compare: string,
  A: string,
) {
  const E = new Date(Date.parse(`${A}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const partial = H !== undefined;
  const effE = kind.startsWith("lc") && partial ? A : E;
  const w = written(kind, compare, A, effE);
  const src = `(SELECT CAST("at" AS TIMESTAMPTZ) AS t, v FROM read_csv('${file}'))`;
  const hz = partial ? `TIMESTAMPTZ '${H}'` : `timezone('${tz}', DATE '${E}'::TIMESTAMP)`;
  if (kind === "all") {
    const [r] = await oracle.rows(
      `SELECT (SELECT coalesce(sum(v),0) FROM ${src} WHERE t < ${hz}) AS value`,
    );
    return { value: Number(r?.value), previous: null, s: null, ps: null, pe: null, cut: null };
  }
  const hwall = partial ? `timezone('${tz}', ${hz})` : `DATE '${E}'::TIMESTAMP`;
  const cutWall = kind.startsWith("lc")
    ? `(${w.pe})::TIMESTAMP`
    : `least((${w.ps})::TIMESTAMP + (${hwall} - (${w.s})::TIMESTAMP), (${w.pe})::TIMESTAMP)`;
  const curEnd = kind.startsWith("lc") ? `timezone('${tz}', (${w.e})::TIMESTAMP)` : hz;
  const [r] = await oracle.rows(`
    SELECT
      (SELECT coalesce(sum(v),0) FROM ${src} WHERE t >= timezone('${tz}', (${w.s})::TIMESTAMP) AND t < ${curEnd}) AS value,
      (SELECT coalesce(sum(v),0) FROM ${src} WHERE t >= timezone('${tz}', (${w.ps})::TIMESTAMP) AND t < timezone('${tz}', ${cutWall})) AS previous,
      CAST(${w.s} AS VARCHAR) AS s, CAST(${w.ps} AS VARCHAR) AS ps, CAST(${w.pe} AS VARCHAR) AS pe,
      strftime(${cutWall}, '%Y-%m-%dT%H:%M:%S.%f') AS cut`);
  return {
    value: Number(r?.value),
    previous: Number(r?.previous),
    s: r?.s,
    ps: r?.ps,
    pe: r?.pe,
    cut: r?.cut,
  };
}

const CASES: [string, string, string][] = [
  ["America/New_York", "2026-01-31T05:00:00Z", "midnight Jan 31"],
  ["America/New_York", "2026-01-31T17:34:00Z", "12:34 Jan 31"],
  ["America/New_York", "2026-02-01T04:59:00Z", "23:59 Jan 31"],
  ["America/New_York", "2026-03-08T07:30:00Z", "03:30 after spring gap"],
  ["America/New_York", "2026-03-31T22:54:00Z", "18:54 quarter end"],
  ["America/New_York", "2026-11-01T06:30:00Z", "01:30 EST repeated hour"],
  ["America/New_York", "2027-01-01T04:59:00Z", "23:59 Dec 31"],
  ["America/New_York", "2028-02-29T17:34:00Z", "12:34 Feb 29"],
  ["America/New_York", "2028-03-01T04:59:00Z", "23:59 Feb 29"],
  ["America/Havana", "2026-03-08T05:30:00Z", "01:30 after midnight gap"],
  ["America/Havana", "2026-06-30T22:00:00Z", "18:00 half-year end"],
  ["Pacific/Apia", "2011-12-31T10:00:00Z", "midnight after skipped day"],
  ["Pacific/Apia", "2011-12-31T22:34:00Z", "12:34 Dec 31 2011"],
  ["Pacific/Apia", "2012-01-01T09:59:00Z", "23:59 Dec 31 2011"],
  ["Pacific/Apia", "2011-12-29T22:00:00Z", "12:00 day before skip"],
];

const QUICK = new Set([
  "midnight Jan 31",
  "12:34 Jan 31",
  "01:30 EST repeated hour",
  "12:34 Dec 31 2011",
]);
const SWEEP =
  process.env.HM_SWEEP === "full" ? CASES : CASES.filter(([, , label]) => QUICK.has(label));

const local = (instant: string, tz: string) => {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(new Date(instant))
      .map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
};

for (const [tz, H, label] of SWEEP) {
  for (const mode of ["partial", "complete"] as const) {
    describe(`${tz} ${label} ${mode}`, () => {
      for (const [range, kind] of RANGES) {
        for (const compare of kind === "all" ? ["none"] : ["previous_period", "previous_year"]) {
          it(`${kind} ${compare}`, async () => {
            const to = Date.parse(H);
            const from = to - 2 * 366 * 86_400_000 - 40 * 86_400_000;
            const hDay = local(H, tz).slice(0, 10);
            const asOf = mode === "complete" ? hDay : "latest_data";
            const fixture = await writeProject({
              "hatchmark.yaml": {
                ...PROJECT_DEFAULTS,
                name: "s",
                timezone: tz,
                sources: { orders: { type: "csv", path: "orders.csv" } },
              },
              "orders.csv": rows(from, mode === "complete" ? to + 3 * 86_400_000 : to),
              "metrics/orders.yaml": metric({
                type: "aggregate",
                table: "orders",
                aggregate: "sum",
                column: "v",
                time: "at",
              }),
              "dashboards/d.yaml": {
                title: "D",
                period: { asOf, range, compare },
                blocks: [
                  { type: "kpi", id: "k", metric: "orders" },
                  { type: "line", id: "l", metrics: ["orders"], grain: "day" },
                  { type: "table", id: "t", metrics: ["orders"], by: ["region"] },
                ],
              },
            });
            const out = await run(fixture.root, fixture.project, "d");
            const data = out.data;
            const k = data?.blocks.find((b) => b.id === "k") as KpiData;
            const l = data?.blocks.find((b) => b.id === "l") as LineData | undefined;
            const t = data?.blocks.find((b) => b.id === "t") as TableData | undefined;
            const A = mode === "complete" ? hDay : (data?.asOf ?? "");
            const o = await oracleFor(
              path.join(fixture.root, "orders.csv"),
              tz,
              mode === "complete"
                ? undefined
                : new Date(to + 0).toISOString().replace(/\.000Z$/, ".000001Z"),
              kind,
              compare,
              A,
            );
            const lineSum = (l?.series?.[0]?.values ?? []).reduce(
              (a: number, v: number | null) => a + (v ?? 0),
              0,
            );
            const bad: string[] = [];
            if (k?.value !== o.value) bad.push("kpi!=sql");
            if (kind !== "all" && k?.previousValue !== o.previous) bad.push("prev!=sql");
            if (kind !== "all" && k?.current?.start !== o.s) bad.push("start!=sql");
            if (kind !== "all" && k?.previous?.start !== o.ps) bad.push("prevstart!=sql");
            if (
              Math.abs(lineSum - (k?.value ?? 0)) > 1e-6 &&
              !["q2", "m12", "m3", "all"].includes(kind)
            )
              bad.push("line!=kpi");
            if (t?.total?.values?.orders !== k?.value) bad.push("table!=kpi");
            if (
              kind !== "all" &&
              (data?.period?.current?.start !== k?.current?.start ||
                data?.period?.current?.end !== k?.current?.end)
            )
              bad.push("period!=kpi");
            expect(bad, JSON.stringify({ kpi: k, oracle: o })).toEqual([]);
          });
        }
      }
    });
  }
}
