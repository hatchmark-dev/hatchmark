import { readFile } from "node:fs/promises";
import path from "node:path";
import type { DashboardData, MapData } from "@hatchmark/render/compiler/dashboard-data.js";
import { US_COUNTIES } from "@hatchmark/render/geo/us-counties.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { matchReports } from "../../src/compiler/map-report.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const SWEEP = process.env.HM_SWEEP === "full";

type Status = "matched" | "not_drawn" | "ambiguous" | "unmatched";
type Truth = [raw: string | null, status: Status, id: string | null, weight: number][];

const matched = (id: string, weight: number, ...raws: string[]): Truth =>
  raws.map((raw) => [raw, "matched", id, weight]);

const NAMES: Truth = [
  ...matched("06037", 6, "06037", "6037", "Los Angeles County, CA", "los angeles, california"),
  ...matched("17031", 4, "17031", "Cook County, IL", "COOK COUNTY, ILLINOIS", "Cook, IL"),
  ...matched("48201", 4, "48201", "Harris County, TX", "Harris, Texas"),
  ...matched("29189", 2, "29189", "St. Louis County, MO", "Saint Louis County, MO"),
  ...matched("29510", 1, "29510", "St. Louis city, MO", "Saint Louis City, MO"),
  ...matched("35013", 1, "35013", "Doña Ana County, NM", "Dona Ana, NM"),
  ...matched("22071", 1, "22071", "Orleans Parish, LA", "Orleans, LA"),
  ...matched("02020", 1, "02020", "Anchorage Municipality, AK"),
  ...matched("15003", 1, "15003", "Honolulu County, HI"),
  ...matched("72127", 1, "72127", "San Juan Municipio, PR", "San Juan, Puerto Rico"),
  ...matched("11001", 1, "11001", "District of Columbia, DC"),
  ...matched("09110", 1, "09110", "Capitol Planning Region, CT"),
  ...matched("02158", 1, "02158", "Kusilvak Census Area, AK"),
  ...matched("51059", 1, "51059", "Fairfax County, VA"),
  ...matched("51600", 1, "51600", "Fairfax city, VA"),
  ["09001", "not_drawn", "09001", 2],
  ["Fairfield County, CT", "not_drawn", "09001", 1],
  ["Hartford County, Connecticut", "not_drawn", "09003", 1],
  ["02261", "not_drawn", "02261", 1],
  ["Shannon County, SD", "not_drawn", "46113", 1],
  ["Fairfax, VA", "ambiguous", null, 1],
  ["Baltimore, MD", "ambiguous", null, 1],
  ["Los Angeles County", "unmatched", null, 1],
  ["Washington County", "unmatched", null, 1],
  ["CA", "unmatched", null, 1],
  ["06", "unmatched", null, 1],
  ["99999", "unmatched", null, 1],
  ["Los Angelos County, CA", "unmatched", null, 1],
  ["-6037", "unmatched", null, 1],
  [null, "unmatched", null, 2],
];
const CODES: Truth = [
  ["6037", "matched", "06037", 4],
  ["1001", "matched", "01001", 2],
  ["72127", "matched", "72127", 1],
  ["9110", "matched", "09110", 1],
  ["9001", "not_drawn", "09001", 1],
  ["6", "unmatched", null, 1],
  ["99999", "unmatched", null, 1],
  [null, "unmatched", null, 1],
];

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = seeded(1899);
const weighted = (t: Truth) => {
  let x = rand() * t.reduce((n, e) => n + e[3], 0);
  for (const e of t) {
    x -= e[3];
    if (x < 0) return e[0];
  }
  return t[0]?.[0] ?? null;
};
const cell = (v: string | number | null) => {
  if (v === null) return "";
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};
const day = () => `2026-11-${String(1 + Math.floor(rand() * 28)).padStart(2, "0")}`;

function generate() {
  const n = SWEEP ? 40000 : 4000;
  const sales = ["sale_id,sold_on,county,amount"];
  for (let i = 1; i <= n; i++) {
    const amount =
      rand() < 0.03 ? null : ((rand() < 0.03 ? -1 : 1) * (5 + rand() * 400)).toFixed(2);
    sales.push([i, day(), weighted(NAMES), amount].map(cell).join(","));
  }
  const branches = ["branch_id,opened_on,fips,deposits"];
  for (let i = 1; i <= n / 4; i++)
    branches.push([i, day(), weighted(CODES), (rand() * 1000).toFixed(2)].map(cell).join(","));
  return { sales: `${sales.join("\n")}\n`, branches: `${branches.join("\n")}\n` };
}

const metric = (spec: Record<string, unknown>) => ({
  label: "Metric",
  format: { type: "number" },
  better: "up",
  ...spec,
});
const METRICS = {
  revenue: metric({
    type: "aggregate",
    table: "sales",
    time: "sold_on",
    aggregate: "sum",
    column: "amount",
  }),
  average_sale: metric({
    type: "aggregate",
    table: "sales",
    time: "sold_on",
    aggregate: "avg",
    column: "amount",
  }),
  largest_sale: metric({
    type: "aggregate",
    table: "sales",
    time: "sold_on",
    aggregate: "max",
    column: "amount",
  }),
  deposits: metric({
    type: "aggregate",
    table: "branches",
    time: "opened_on",
    aggregate: "sum",
    column: "deposits",
  }),
};
const MAPS = [
  {
    id: "revenue",
    region: "county",
    value: "revenue",
    table: "sales",
    truth: "names",
    agg: "sum(x.amount::DOUBLE)",
    additive: true,
  },
  {
    id: "average",
    region: "county",
    value: "average_sale",
    table: "sales",
    truth: "names",
    agg: "avg(x.amount::DOUBLE)",
    additive: false,
  },
  {
    id: "largest",
    region: "county",
    value: "largest_sale",
    table: "sales",
    truth: "names",
    agg: "max(x.amount::DOUBLE)",
    additive: false,
  },
  {
    id: "deposits",
    region: "fips",
    value: "deposits",
    table: "branches",
    truth: "codes",
    agg: "sum(x.deposits::DOUBLE)",
    additive: true,
  },
] as const;

let root = "";
let db: Oracle;
let data: DashboardData;
let page = "";
let report: { diagnostics: { code: string; message: string }[]; maps?: unknown[] };

beforeAll(async () => {
  const files = generate();
  const written = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "County joins",
      timezone: "America/Chicago",
      sources: {
        sales: { type: "csv", path: "sales.csv" },
        branches: { type: "csv", path: "branches.csv" },
      },
    },
    "sales.csv": files.sales,
    "branches.csv": files.branches,
    ...Object.fromEntries(Object.entries(METRICS).map(([k, v]) => [`metrics/${k}.yaml`, v])),
    "dashboards/counties.yaml": {
      title: "Counties",
      period: { asOf: "latest_data", range: "all_time", compare: "none" },
      blocks: MAPS.map((s) => ({
        type: "map",
        id: s.id,
        geo: "us-counties",
        region: s.region,
        value: s.value,
      })),
    },
  });
  root = written.root;
  const ran = await run(root, written.project, "counties");
  if (ran.data === undefined) throw new Error(JSON.stringify(ran.diagnostics).slice(0, 2000));
  data = ran.data;
  const built = await buildProject(root);
  report = built.report as typeof report;
  if (built.code !== 0) throw new Error(JSON.stringify(report).slice(0, 2000));
  page = await readFile(path.join(root, "dist", "counties", "index.html"), "utf8");
  db = await Oracle.open();
  for (const t of ["sales", "branches"])
    await db.run(
      `CREATE TABLE ${t} AS SELECT * FROM read_csv('${path.join(root, `${t}.csv`).replaceAll("'", "''")}', all_varchar = true)`,
    );
  await db.run("CREATE TABLE truth (geo VARCHAR, raw VARCHAR, status VARCHAR, id VARCHAR)");
  const lit = (v: unknown) => (v === null ? "NULL" : `'${String(v).replaceAll("'", "''")}'`);
  const rows = [...NAMES.map((e) => ["names", ...e]), ...CODES.map((e) => ["codes", ...e])];
  await db.run(
    `INSERT INTO truth VALUES ${rows.map((r) => `(${r.slice(0, 4).map(lit).join(", ")})`).join(", ")}`,
  );
}, 300_000);

afterAll(async () => {
  db?.close();
  await removeProjects();
});

const mapOf = (id: string) => data.blocks.find((b) => b.type === "map" && b.id === id) as MapData;
const close = (a: number | null | undefined, b: number | null | undefined) =>
  a === b ||
  (typeof a === "number" &&
    typeof b === "number" &&
    Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(b)));

describe("us-counties maps against an independent DuckDB oracle", () => {
  it.each(MAPS)(
    "$id: region values and the total match SQL ROLLUP over hand-matched rows",
    async (s) => {
      const rows = await db.rows(
        `SELECT t.id, ${s.agg} AS v FROM ${s.table} x JOIN truth t ON t.geo = '${s.truth}' AND t.raw IS NOT DISTINCT FROM x.${s.region} WHERE t.status = 'matched' GROUP BY ROLLUP (t.id)`,
      );
      const map = mapOf(s.id);
      const expected = new Map(
        rows
          .filter((r) => r.id !== null)
          .map((r) => [r.id as string, r.v === null ? null : Number(r.v)]),
      );
      const got = new Map(map.regions.map((r) => [r.id, r.value]));
      expect([...got.keys()].sort()).toEqual([...expected.keys()].sort());
      for (const [id, v] of expected)
        expect(close(got.get(id), v), `${s.id}/${id}: ${got.get(id)} vs ${v}`).toBe(true);
      if (s.additive) {
        const total = rows.find((r) => r.id === null)?.v;
        expect(close(map.total, total === null || total === undefined ? null : Number(total))).toBe(
          true,
        );
      }
    },
  );

  it.each(MAPS)("$id: ranks follow the values and every class is the scale's", (s) => {
    const map = mapOf(s.id);
    const values = map.regions.flatMap((r) => (r.value === null ? [] : [r.value]));
    for (const r of map.regions) {
      if (r.value === null) continue;
      const value = r.value;
      expect(r.rank, r.id).toBe(values.filter((v) => v > value).length + 1);
      expect(r.class, r.id).toBe(map.scale.breaks.filter((b) => value >= b).length);
    }
  });

  it.each(MAPS)(
    "$id: the match report counts every row once, by the status the truth table gives",
    async (s) => {
      const rows = await db.rows(
        `SELECT t.status, count(*) AS n FROM ${s.table} x JOIN truth t ON t.geo = '${s.truth}' AND t.raw IS NOT DISTINCT FROM x.${s.region} GROUP BY t.status`,
      );
      const total = await db.rows(`SELECT count(*) AS n FROM ${s.table}`);
      const by = Object.fromEntries(rows.map((r) => [r.status as string, Number(r.n)]));
      const got = matchReports(data).find((r) => r.block === s.id);
      expect(got?.rows).toEqual({
        total: Number(total[0]?.n),
        matched: by.matched ?? 0,
        notDrawn: by.not_drawn ?? 0,
        ambiguous: by.ambiguous ?? 0,
        unmatched: by.unmatched ?? 0,
      });
      const truth = s.truth === "names" ? NAMES : CODES;
      for (const entry of got?.entries ?? []) {
        const raw = entry.key === null ? null : String(entry.key);
        const t = truth.find(([r]) => r === raw);
        expect(t, String(raw)).toBeDefined();
        expect(entry.status, String(raw)).toBe(t?.[1]);
        if (t?.[1] === "matched" || t?.[1] === "not_drawn")
          expect(entry.region, String(raw)).toBe(t[2]);
      }
    },
  );

  it("warns about retired, ambiguous and unmatched values by name", () => {
    const codes = (code: string) =>
      report.diagnostics.filter((d) => d.code === code).map((d) => d.message);
    expect(codes("HM5043").join(" ")).toContain("Fairfield County, CT");
    expect(codes("HM5042").join(" ")).toMatch(
      /Fairfax, VA.*could be Fairfax County, VA \(51059\) or Fairfax city, VA \(51600\)/,
    );
    expect(codes("HM5041").join(" ")).toContain('"Los Angeles County"');
    const typo = matchReports(data)
      .find((r) => r.block === "revenue")
      ?.entries.find((e) => e.key === "Los Angelos County, CA");
    expect(typo?.suggestions?.[0]).toEqual({ id: "06037", name: "Los Angeles County, CA" });
  });

  it("draws every county of the insets the data names once with state lines, lists the top ten, and gives the table and the keys every such county", async () => {
    for (const s of MAPS) {
      const states = await db.rows(
        `SELECT DISTINCT left(t.id, 2) AS state FROM ${s.table} x JOIN truth t ON t.geo = '${s.truth}' AND t.raw = x.${s.region} WHERE t.id IS NOT NULL`,
      );
      const named = new Set(states.map((r) => r.state));
      const hidden = Object.entries({ AK: "02", HI: "15", PR: "72" })
        .filter(([, fips]) => named.size > 0 && !named.has(fips))
        .map(([inset]) => inset);
      expect(mapOf(s.id).hiddenInsets ?? [], s.id).toEqual(hidden);
      const counties = US_COUNTIES.regions.filter(
        (r) => r.inset === undefined || !hidden.includes(r.inset),
      ).length;
      const fig =
        new RegExp(
          `<figure class="hm-chart hm-map" data-hm-map="${s.id}">(.*?)</figure>`,
          "s",
        ).exec(page)?.[1] ?? "";
      const svg = /<svg class="hm-map-svg[^"]*".*?<\/svg>/s.exec(fig)?.[0] ?? "";
      const drawn = [...svg.matchAll(/<path id="hm-[^"]+" d="[^"]*" data-hm-r="([^"]+)"/g)].map(
        (x) => x[1],
      );
      expect(drawn, s.id).toHaveLength(counties);
      expect(new Set(drawn).size, s.id).toBe(counties);
      expect(svg, s.id).toMatch(
        /<path d="M[^"]+" fill="none" class="hm-parent hm-s-card"[^>]* pointer-events="none"\/>/,
      );
      const list = [
        ...fig.matchAll(/<li data-hm-r="([^"]+)"><span class="hm-ml-k">([^<]*)<\/span>/g),
      ].map((x) => [x[1], x[2]]);
      const map = mapOf(s.id);
      const regions = map.regions;
      const people = new Map(US_COUNTIES.regions.map((r) => [r.id, r.population ?? 0]));
      const pool = regions.filter(
        (r) => typeof r.value === "number" && (map.additive || (people.get(r.id) ?? 0) >= 20_000),
      );
      const rankIn = (r: (typeof pool)[number]) =>
        1 + pool.filter((o) => (o.value as number) > (r.value as number)).length;
      expect(list, s.id).toEqual(pool.slice(0, 10).map((r) => [r.id, String(rankIn(r))]));
      expect(fig, s.id).toContain(
        `Highest ${Math.min(10, pool.length)} of ${pool.length.toLocaleString("en-US")} counties${map.additive ? "" : " with 20,000+ people"}</p>`,
      );
      const json = JSON.parse(
        /<script type="application\/json">(.*?)<\/script>/s.exec(fig)?.[1] ?? "{}",
      ) as {
        regions: Record<string, { n: string }>;
        order: string[];
      };
      expect(Object.keys(json.regions), s.id).toHaveLength(counties);
      const withRows = new Set(regions.map((r) => r.id));
      const noData = drawn.filter((id) => !withRows.has(id as string));
      expect(json.order, s.id).toEqual([...regions.map((r) => r.id), ...noData]);
      const table = [
        ...(/<tbody>(.*?)<\/tbody>/s.exec(fig)?.[1] ?? "").matchAll(
          /<tr><th scope="row">([^<]+)<\/th><td[^>]*>([^<]*)<\/td><td>([^<]*)<\/td>/g,
        ),
      ].map((x) => [x[1], x[2], x[3]]);
      expect(table, s.id).toHaveLength(counties);
      const nameOf = (id: string) => json.regions[id]?.n;
      expect(
        table.map(([n]) => n),
        s.id,
      ).toEqual(json.order.map(nameOf));
      for (const row of table.slice(regions.length))
        expect(row.slice(1), s.id).toEqual(["No data", ""]);
      const eleventh = regions[10];
      if (eleventh)
        expect(table[10], s.id).toEqual([
          nameOf(eleventh.id),
          expect.any(String),
          `#${eleventh.rank} of ${regions.length}`,
        ]);
    }
  });
});

describe("us-counties top-10 pool against DuckDB", () => {
  const people = new Map(US_COUNTIES.regions.map((r) => [r.id, r.population as number]));
  let seed = 251;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const lines = ["id,sold_on,county,amount"];
  let n = 0;
  for (const { id } of US_COUNTIES.regions) {
    const allNull = rand() < 0.05;
    for (let k = 0; k < 2; k++)
      lines.push(
        `${++n},2026-11-${String(1 + Math.floor(rand() * 28)).padStart(2, "0")},${id},${allNull ? "" : (rand() * 100).toFixed(2)}`,
      );
  }
  const metric = (aggregate: string) => ({
    label: `M ${aggregate}`,
    format: { type: "number" },
    better: "up",
    type: "aggregate",
    table: "sales",
    time: "sold_on",
    aggregate,
    column: "amount",
  });
  const AGGREGATES = [
    ["avg", "avg(x.amount::DOUBLE)", true],
    ["mx", "max(x.amount::DOUBLE)", true],
    ["s", "coalesce(sum(x.amount::DOUBLE), 0)", false],
  ] as const;
  let poolPage = "";
  let poolData: DashboardData;
  let oracle: Oracle;

  beforeAll(async () => {
    const w = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Pool",
        timezone: "America/New_York",
        sources: { sales: { type: "csv", path: "sales.csv" } },
      },
      "sales.csv": `${lines.join("\n")}\n`,
      "metrics/avg.yaml": metric("avg"),
      "metrics/mx.yaml": metric("max"),
      "metrics/s.yaml": metric("sum"),
      "dashboards/d.yaml": {
        title: "D",
        period: { asOf: "latest_data", range: "all_time", compare: "none" },
        blocks: AGGREGATES.map(([id]) => ({
          type: "map",
          id,
          geo: "us-counties",
          region: "county",
          value: id,
        })),
      },
    });
    const ran = await run(w.root, w.project, "d");
    if (!ran.data) throw new Error(JSON.stringify(ran.diagnostics).slice(0, 2000));
    poolData = ran.data;
    await buildProject(w.root);
    poolPage = await readFile(path.join(w.root, "dist", "d", "index.html"), "utf8");
    oracle = await Oracle.open();
    await oracle.run(
      `CREATE TABLE sales AS SELECT * FROM read_csv('${path.join(w.root, "sales.csv")}', all_varchar = true)`,
    );
    await oracle.run("CREATE TABLE pop (id VARCHAR, p BIGINT)");
    await oracle.run(
      `INSERT INTO pop VALUES ${[...people].map(([k, v]) => `('${k}', ${v})`).join(",")}`,
    );
  }, 600_000);

  afterAll(() => oracle?.close());

  it.each(AGGREGATES)(
    "%s: lists the top ten counties with a value among those the base admits, numbered within them",
    async (id, aggregate, based) => {
      const fig =
        new RegExp(`<figure class="hm-chart hm-map" data-hm-map="${id}">(.*?)</figure>`, "s").exec(
          poolPage,
        )?.[1] ?? "";
      const list = [
        ...fig.matchAll(/<li data-hm-r="([^"]+)"><span class="hm-ml-k">([^<]*)<\/span>/g),
      ].map((x) => [x[1], x[2]]);
      const where = based ? "WHERE p.p >= 20000" : "";
      const valued = await oracle.rows(
        `SELECT x.county AS id, ${aggregate} AS v FROM sales x JOIN pop p ON p.id = x.county ${where} GROUP BY 1 HAVING v IS NOT NULL ORDER BY v DESC, id`,
      );
      const values = valued.map((r) => Number(r.v));
      const rankOf = (v: number) => 1 + values.filter((o) => o > v).length;
      const top = valued.slice(0, 10);
      expect(new Set(list.map(([r]) => r))).toEqual(new Set(top.map((r) => String(r.id))));
      expect(list.map(([, k]) => k)).toEqual(top.map((r) => String(rankOf(Number(r.v)))));
      expect(fig).toContain(
        `Highest 10 of ${valued.length.toLocaleString("en-US")} counties${based ? " with 20,000+ people" : ""}</p>`,
      );
      const map = poolData.blocks.find((b) => b.id === id) as MapData;
      expect(map.regions.some((g) => g.value === null)).toBe(based);
    },
  );
});
