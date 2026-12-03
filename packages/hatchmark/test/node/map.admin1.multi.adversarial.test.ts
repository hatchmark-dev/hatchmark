import { readFile } from "node:fs/promises";
import path from "node:path";
import type { DashboardData, MapData } from "@hatchmark/render/compiler/dashboard-data.js";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, describe, expect, it } from "vitest";
import { combinedState } from "../../src/compiler/period-data.js";
import { type SegmentData, stateKey } from "../../src/compiler/segment-build.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, writeProject } from "./fixture.js";

afterAll(removeProjects);
function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = seeded(42);
const pick = <X>(l: readonly X[]) => l[Math.floor(rand() * l.length)] as X;
const CA: [string, string | null][] = [
  ["Québec", "CA-QC"],
  ["QC", "CA-QC"],
  ["24", "CA-QC"],
  ["Quebec", "CA-QC"],
  ["Ontario", "CA-ON"],
  ["ON", "CA-ON"],
  ["35", "CA-ON"],
  ["CA-ON", "CA-ON"],
  ["Alberta", "CA-AB"],
  ["AB", "CA-AB"],
  ["Narnia", null],
];
const UK: [string, string | null, string | null][] = [
  ["Wales", "GB-WLS", "TLL"],
  ["Cymru", "GB-WLS", "TLL"],
  ["W92000004", "GB-WLS", "TLL"],
  ["TLL", "GB-WLS", "TLL"],
  ["London", null, "TLI"],
  ["UKI", null, "TLI"],
  ["England", "GB-ENG", null],
  ["Scotland", "GB-SCT", "TLM"],
  ["Atlantis", null, null],
];
const cell = (v: string) => (/[",\s]/.test(v) ? `"${v}"` : v);
const rows: string[] = [];
for (let i = 0; i < 600; i++)
  rows.push(
    [
      `2026-06-${String(1 + Math.floor(rand() * 28)).padStart(2, "0")}`,
      `c${Math.floor(rand() * 60)}`,
      (rand() * 100).toFixed(2),
      cell(pick(CA)[0]),
      cell(pick(UK)[0]),
    ].join(","),
  );
const m = (id: string, geo: string, region: string, value: string) => ({
  type: "map",
  id,
  geo,
  region,
  value,
});

async function build() {
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Multi",
      sources: { s: { type: "csv", path: "s.csv" } },
    },
    "s.csv": `${["d,cust,amount,prov,uk", ...rows].join("\n")}\n`,
    "metrics/revenue.yaml": metric({
      type: "aggregate",
      table: "s",
      time: "d",
      aggregate: "sum",
      column: "amount",
    }),
    "metrics/customers.yaml": metric({
      type: "aggregate",
      table: "s",
      time: "d",
      aggregate: "count_distinct",
      column: "cust",
    }),
    "dashboards/ca.yaml": {
      title: "ca",
      period: { asOf: "2026-06-30", range: "month_to_date", compare: "none" },
      filters: [{ type: "select", id: "prov", column: "prov", multiple: true }],
      blocks: [
        m("rev", "canada-provinces", "prov", "revenue"),
        m("cust", "canada-provinces", "prov", "customers"),
      ],
    },
    "dashboards/uk.yaml": {
      title: "uk",
      period: { asOf: "2026-06-30", range: "month_to_date", compare: "none" },
      filters: [{ type: "select", id: "uk", column: "uk", multiple: true }],
      blocks: [
        m("n", "uk-nations", "uk", "revenue"),
        m("r", "uk-regions", "uk", "revenue"),
        m("rc", "uk-regions", "uk", "customers"),
      ],
    },
  });
  const res = await buildProject(root);
  expect(res.code, JSON.stringify(res.report).slice(0, 2000)).toBe(0);
  const seg = async (n: string) =>
    readSegments(
      JSON.parse(
        /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s.exec(
          await readFile(path.join(root, "dist", n, "index.html"), "utf8"),
        )![1]!,
      ),
    ) as SegmentData;
  return { root, ca: await seg("ca"), uk: await seg("uk") };
}
const close = (a: unknown, b: unknown) =>
  (a ?? null) === null || (b ?? null) === null
    ? (a ?? null) === (b ?? null)
    : Math.abs((a as number) - (b as number)) < 1e-6;

describe("multi-select on admin-1 columns against an independent oracle", () => {
  it("combined (browser) single-geo sets and precomputed shared-column sets match SQL", async () => {
    const { root, ca, uk } = await build();
    const db = await Oracle.open();
    await db.run(
      `CREATE TABLE s AS SELECT * FROM read_csv('${path.join(root, "s.csv")}', all_varchar = true)`,
    );
    await db.run("CREATE TABLE ca(raw VARCHAR, id VARCHAR)");
    await db.run(
      `INSERT INTO ca VALUES ${CA.map(([r, i]) => `('${r}', ${i ? `'${i}'` : "NULL"})`).join(",")}`,
    );
    await db.run("CREATE TABLE uk(raw VARCHAR, n VARCHAR, r VARCHAR)");
    await db.run(
      `INSERT INTO uk VALUES ${UK.map(([r, a, b]) => `('${r}', ${a ? `'${a}'` : "NULL"}, ${b ? `'${b}'` : "NULL"})`).join(",")}`,
    );
    const out: string[] = [];
    const caSets = [
      ["Quebec", "Ontario"],
      ["Quebec", "Alberta", "Narnia"],
      ["Ontario"],
      ["Quebec", "Ontario", "Alberta"],
    ];
    for (const set of caSets) {
      const opts = (ca.selects?.[0]?.options ?? []).filter((o) => set.includes(o.key));
      if (opts.length !== set.length) {
        out.push(
          `ca missing option in ${set}: ${JSON.stringify(ca.selects?.[0]?.options.map((o) => o.key))}`,
        );
        continue;
      }
      let data: DashboardData | undefined;
      if (set.length > 1 && ca.combine)
        data = combinedState(
          ca.combine,
          stateKey([[]], ""),
          { prov: opts.map((o) => o.key) },
          { prov: opts.map((o) => o.value) },
        )?.data;
      else
        data = ca.states[stateKey([opts.map((o) => o.key)], "")]?.data as DashboardData | undefined;
      if (!data) {
        out.push(`ca no data for ${set}`);
        continue;
      }
      const keep = `(s.prov IN (SELECT raw FROM ca WHERE id IN (SELECT id FROM ca WHERE raw IN (${set.map((x) => `'${x}'`).join(",")}))) OR s.prov IN (${set.map((x) => `'${x}'`).join(",")}))`;
      for (const [bid, agg] of (
        [
          ["rev", "sum(amount::DOUBLE)"],
          ["cust", "count(DISTINCT cust)"],
        ] as const
      ).filter(([b]) => !(set.length > 1 && b === "cust"))) {
        const want = await db.rows(
          `SELECT ca.id, ${agg} v FROM s JOIN ca ON ca.raw = s.prov WHERE ca.id IS NOT NULL AND ${keep} GROUP BY ROLLUP (ca.id)`,
        );
        const mp = data.blocks.find((b) => b.id === bid) as MapData;
        for (const w of want) {
          const got =
            w.id === null ? mp.total : (mp.regions.find((r) => r.id === w.id)?.value ?? null);
          if (!close(got, Number(w.v)))
            out.push(`ca ${set} ${bid} ${w.id ?? "total"}: ${got} vs ${w.v}`);
        }
        for (const r of mp.regions)
          if (!want.some((w) => w.id === r.id) && r.value !== null)
            out.push(`ca ${set} ${bid} extra ${r.id}=${r.value}`);
      }
    }
    const ukSets = [
      ["Wales", "London"],
      ["Wales"],
      ["England", "Scotland"],
      ["London", "Atlantis"],
      ["Wales", "England", "Scotland", "London", "Atlantis"],
      ["Scotland", "Atlantis"],
    ];
    for (const set of ukSets) {
      const opts = (uk.selects?.[0]?.options ?? []).filter((o) => set.includes(o.key));
      if (opts.length !== set.length) {
        out.push(
          `uk missing option in ${set}: ${JSON.stringify(uk.selects?.[0]?.options.map((o) => o.key))}`,
        );
        continue;
      }
      let data: DashboardData | undefined;
      const viaCombine = set.length > 1 && (uk.combine?.selects ?? []).includes("uk");
      if (viaCombine)
        data = combinedState(
          uk.combine!,
          stateKey([[]], ""),
          { uk: opts.map((o) => o.key) },
          { uk: opts.map((o) => o.value) },
        )?.data;
      else
        data = Object.entries(uk.states).find(([k]) => {
          try {
            const p = JSON.parse(k);
            return (
              Array.isArray(p) &&
              JSON.stringify([...(p[0] as string[])].sort()) ===
                JSON.stringify(opts.map((o) => o.key).sort())
            );
          } catch {
            return false;
          }
        })?.[1].data as DashboardData | undefined;
      if (!data) {
        out.push(`uk no data for ${set}`);
        continue;
      }

      const lits = set.map((x) => `'${x}'`).join(",");
      const keep = `(s.uk IN (SELECT raw FROM uk WHERE n IN (SELECT n FROM uk WHERE raw IN (${lits}))) OR s.uk IN (SELECT raw FROM uk WHERE r IN (SELECT r FROM uk WHERE raw IN (${lits}))) OR s.uk IN (${lits}))`;
      for (const [bid, col, agg] of (
        [
          ["n", "n", "sum(amount::DOUBLE)"],
          ["r", "r", "sum(amount::DOUBLE)"],
          ["rc", "r", "count(DISTINCT cust)"],
        ] as const
      ).filter(([b]) => !(viaCombine && b === "rc"))) {
        const want = await db.rows(
          `SELECT uk.${col} id, ${agg} v FROM s JOIN uk ON uk.raw = s.uk WHERE uk.${col} IS NOT NULL AND ${keep} GROUP BY ROLLUP (uk.${col})`,
        );
        const mp = data.blocks.find((b) => b.id === bid) as MapData;
        for (const w of want) {
          const got =
            w.id === null ? mp.total : (mp.regions.find((r) => r.id === w.id)?.value ?? null);
          if (!close(got, Number(w.v)))
            out.push(`uk ${set} ${bid} ${w.id ?? "total"}: ${got} vs ${w.v}`);
        }
        for (const r of mp.regions)
          if (!want.some((w) => w.id === r.id) && r.value !== null)
            out.push(`uk ${set} ${bid} extra ${r.id}=${r.value}`);
      }
    }
    db.close();
    expect(out).toEqual([]);
  }, 300000);
});
