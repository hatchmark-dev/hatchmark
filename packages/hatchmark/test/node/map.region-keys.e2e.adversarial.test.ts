import path from "node:path";
import type { DashboardData, MapData } from "@hatchmark/render/compiler/dashboard-data.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { matchReports } from "../../src/compiler/map-report.js";
import { type GeoId, matchRegion } from "../../src/geo/aliases.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { checkProject, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const COUNTIES = [
  "Los Angeles County, CA",
  "06037",
  "6037",
  "Cook County,\tIL",
  "\tCook, IL\t",
  "Prince George's County, MD",
  "Doña Ana County, NM",
  "Fairfield County, CT",
  "09001",
  "Fairfax, VA",
  "Baltimore, MD",
  "Washington County",
  "17031\t",
  "Narnia",
  "Los Angelos County, CA",
  "St. Louis city, MO",
  "Saint Louis County, MO",
  "San Juan Municipio, PR",
  "Anchorage Municipality, AK",
  null,
];
const STATES = [
  "CA",
  "California",
  "06",
  "Guam",
  "GU",
  "Narnia",
  "tx\t",
  "Texas",
  "Puerto Rico",
  "DC",
  "Georgia",
  "Carolina",
  null,
];
let seed = 7919;
const rnd = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)] as T;
const cell = (v: string | number | null) =>
  v === null
    ? ""
    : /[",\n\t]/.test(String(v))
      ? '"' + String(v).replaceAll('"', '""') + '"'
      : String(v);
const statusOf = (geo: GeoId, raw: string | null) => {
  if (raw === null || raw === "") return { kind: "unmatched", id: null as string | null };
  const m = matchRegion(geo, raw);
  return { kind: m.kind, id: m.kind === "matched" || m.kind === "not_drawn" ? m.id : null };
};
const metric = (spec: Record<string, unknown>) => ({
  label: "Metric",
  format: { type: "number" },
  better: "up",
  ...spec,
});
const MAPS = [
  {
    id: "c_sum",
    region: "unnest",
    geo: "us-counties",
    value: "raw_sum",
    agg: "sum(amount)",
    additive: true,
  },
  {
    id: "c_avg",
    region: "unnest",
    geo: "us-counties",
    value: "raw_avg",
    agg: "sum(amount) / count(*)",
    additive: false,
  },
  {
    id: "s_sum",
    region: "split_part",
    geo: "us-states",
    value: "raw_sum",
    agg: "sum(amount)",
    additive: true,
  },
  {
    id: "s_plain",
    region: "split_part",
    geo: "us-states",
    value: "plain_sum",
    agg: "sum(amount)",
    additive: true,
  },
] as const;
let root = "";
let data: DashboardData;
let db: Oracle;
beforeAll(async () => {
  const lines = ["sale_id,sold_on,unnest,split_part,amount"];
  for (let i = 1; i <= 5000; i++)
    lines.push(
      [
        i,
        "2026-11-" + String(1 + Math.floor(rnd() * 28)).padStart(2, "0"),
        pick(COUNTIES),
        pick(STATES),
        String(Math.floor(rnd() * 1600) / 4 - 50),
      ]
        .map(cell)
        .join(","),
    );
  const written = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Region keys",
      timezone: "UTC",
      sources: { sales: { type: "csv", path: "sales.csv" } },
    },
    "sales.csv": lines.join("\n") + "\n",
    "metrics/raw_sum.yaml": metric({
      type: "sql",
      table: "sales",
      time: "sold_on",
      sql: "sum(amount)",
      additive: true,
    }),
    "metrics/raw_avg.yaml": metric({
      type: "sql",
      table: "sales",
      time: "sold_on",
      sql: "sum(amount) / count(*)",
      additive: false,
    }),
    "metrics/plain_sum.yaml": metric({
      type: "aggregate",
      table: "sales",
      time: "sold_on",
      aggregate: "sum",
      column: "amount",
    }),
    "dashboards/regions.yaml": {
      title: "Regions",
      period: { asOf: "latest_data", range: "all_time", compare: "none" },
      blocks: MAPS.map((m) => ({
        type: "map",
        id: m.id,
        geo: m.geo,
        region: m.region,
        value: m.value,
      })),
    },
  });
  root = written.root;
  const ran = await run(root, written.project, "regions");
  if (ran.data === undefined) throw new Error(JSON.stringify(ran.diagnostics).slice(0, 3000));
  data = ran.data;
  db = await Oracle.open();
  await db.run(
    "CREATE TABLE sales AS SELECT * FROM read_csv('" +
      path.join(root, "sales.csv").replaceAll("'", "''") +
      "', all_varchar = true)",
  );
  await db.run(
    "CREATE TABLE sales2 AS SELECT unnest AS c, split_part AS s, amount::DOUBLE AS amount FROM sales",
  );
  const lit = (v: string | null) => (v === null ? "NULL" : "'" + v.replaceAll("'", "''") + "'");
  await db.run("CREATE TABLE truth (geo VARCHAR, raw VARCHAR, kind VARCHAR, id VARCHAR)");
  const t = [
    ...COUNTIES.map((r) => ["us-counties", r] as const),
    ...STATES.map((r) => ["us-states", r] as const),
  ].map(([g, r]) => {
    const s = statusOf(g as GeoId, r);
    return "(" + [lit(g), lit(r), lit(s.kind), lit(s.id)].join(", ") + ")";
  });
  await db.run("INSERT INTO truth VALUES " + t.join(", "));
}, 300_000);
afterAll(async () => {
  db?.close();
  await removeProjects();
});

const close = (a: unknown, b: unknown) =>
  a === b ||
  (typeof a === "number" &&
    typeof b === "number" &&
    Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b)));
for (const m of MAPS) {
  it(
    m.id +
      ": region values and total match SQL ROLLUP over JS-matched rows; match report counts match",
    async () => {
      const col = m.region === "unnest" ? "c" : "s";
      const rows = await db.rows(
        "SELECT t.id, " +
          m.agg +
          " AS v FROM sales2 x JOIN truth t ON t.geo = '" +
          m.geo +
          "' AND t.raw IS NOT DISTINCT FROM x." +
          col +
          " WHERE t.kind = 'matched' GROUP BY ROLLUP (t.id)",
      );
      const map = data.blocks.find((b) => b.type === "map" && b.id === m.id) as MapData;
      const want = new Map(
        rows.filter((r) => r.id !== null).map((r) => [r.id as string, r.v as number]),
      );
      const got = new Map(map.regions.map((r) => [r.id, r.value]));
      expect([...got.keys()].sort()).toEqual([...want.keys()].sort());
      for (const [id, v] of want)
        expect(close(got.get(id), v), m.id + "/" + id + " " + got.get(id) + " vs " + v).toBe(true);
      if (m.additive) expect(close(map.total, rows.find((r) => r.id === null)?.v)).toBe(true);
      const counts = await db.rows(
        "SELECT t.kind, count(*) AS n FROM sales2 x JOIN truth t ON t.geo = '" +
          m.geo +
          "' AND t.raw IS NOT DISTINCT FROM x." +
          col +
          " GROUP BY t.kind",
      );
      const by = Object.fromEntries(counts.map((r) => [r.kind as string, Number(r.n)]));
      const rep = matchReports(data).find((r) => r.block === m.id);
      expect(rep?.rows).toEqual({
        total: 5000,
        matched: by.matched ?? 0,
        notDrawn: by.not_drawn ?? 0,
        ambiguous: by.ambiguous ?? 0,
        unmatched: by.unmatched ?? 0,
      });
      for (const e of rep?.entries ?? []) {
        const s = statusOf(m.geo, e.key === null ? null : String(e.key));
        expect(e.status, String(e.key)).toBe(s.kind);
        if (s.kind === "matched" || s.kind === "not_drawn")
          expect(e.region, String(e.key)).toBe(s.id);
      }
    },
  );
}

it("columns that would capture the lookup's names are refused at load (HM2017)", async () => {
  for (const name of ["__hm_alias", "__HM_ALIASES", "__Hm_Alias"]) {
    const w = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Capture",
        timezone: "UTC",
        sources: { sales: { type: "csv", path: "sales.csv" } },
      },
      "sales.csv": "sold_on," + name + ",amount\n2026-11-01,CA,1\n",
      "metrics/m.yaml": metric({
        type: "sql",
        table: "sales",
        time: "sold_on",
        sql: "sum(amount)",
        additive: true,
      }),
      "dashboards/d.yaml": {
        title: "D",
        period: { asOf: "latest_data", range: "all_time", compare: "none" },
        blocks: [{ type: "map", id: "m", geo: "us-states", region: name, value: "m" }],
      },
    });
    const checked = await checkProject(w.root);
    const codes = JSON.stringify(checked.report);
    expect(checked.code).not.toBe(0);
    expect(codes).toContain("HM2017");
  }
}, 300_000);
