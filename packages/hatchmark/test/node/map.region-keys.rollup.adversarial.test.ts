import { type DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type ExecutionContext,
  type PlannedQuery,
  printSql,
  querySql,
  type SqlSource,
} from "../../src/compiler/index.js";
import { type GeoId, matchRegion, notDrawnIds } from "../../src/geo/aliases.js";
import "../../src/geo/counties.js";

const COUNTIES = [
  "Los Angeles County, CA",
  "los angeles, california",
  "06037",
  "6037",
  "Cook County,\tIL",
  "Cook\nCounty, IL",
  "\tCook, IL\t",
  "Prince George's County, MD",
  "Prince George" + "'" + "s, Maryland",
  "Doña Ana County, NM",
  "Fairfield County, CT",
  "09001",
  "Fairfax, VA",
  "Baltimore, MD",
  "Washington County",
  "cook county, il\tus-17031",
  "17031\t",
  "17031\n",
  "Narnia",
  "",
  " ",
  null,
  "St. Louis city, MO",
  "Saint Louis County, MO",
];
const STATES = [
  "CA",
  "California",
  "  california ",
  "06",
  "6.0",
  "Guam",
  "GU",
  "Narnia",
  null,
  "",
  "tx\t",
  "\tNY",
  "TX\tUS-TX",
  "ny\nus-ny",
  "Texas",
  "Puerto Rico",
  "DC",
  "Georgia",
];
const CHANNELS = ["web", "store", null];
const N = 6000;
let seed = 7919;
const rnd = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)] as T;
const lit = (s: string | null) => (s === null ? "NULL" : "'" + s.replaceAll("'", "''") + "'");
const idOf = (geo: GeoId, raw: string | null) => {
  if (raw === null) return null;
  const m = matchRegion(geo, raw);
  return m.kind === "matched" || m.kind === "not_drawn" ? m.id : null;
};
type Row = {
  ord: number;
  county: string | null;
  state: string | null;
  ch: string | null;
  amount: number | null;
};
const rows: Row[] = Array.from({ length: N }, (_, i) => ({
  ord: i,
  county: pick(COUNTIES),
  state: pick(STATES),
  ch: pick(CHANNELS),
  amount: rnd() < 0.05 ? null : Math.floor(rnd() * 2000) / 4 - 100,
}));
const COLUMNS: SqlSource["columns"] = [
  { name: "ordered_at", type: "TIMESTAMP WITH TIME ZONE" },
  { name: "unnest", type: "VARCHAR" },
  { name: "split_part", type: "VARCHAR" },
  { name: "chr", type: "VARCHAR" },
  { name: "amount", type: "DOUBLE" },
  { name: "hm_t", type: "VARCHAR" },
  { name: "hm_v", type: "VARCHAR" },
  { name: "__hm_ord", type: "BIGINT" },
];
const source: SqlSource = { name: "t", relation: '"__hm_source_t"', columns: COLUMNS };
const context = {
  asOf: "2026-10-31",
  timezone: "UTC",
  anchors: { week: "monday", quarter: "01-01", year: "01-01" },
  bindings: {},
} as unknown as ExecutionContext;
let c: DuckDBConnection;
beforeAll(async () => {
  c = await (await DuckDBInstance.create(":memory:")).connect();
  await c.run(
    'CREATE TABLE "__hm_source_t" (ordered_at TIMESTAMPTZ, "unnest" VARCHAR, "split_part" VARCHAR, "chr" VARCHAR, amount DOUBLE, hm_t VARCHAR, hm_v VARCHAR, "__hm_ord" BIGINT)',
  );
  await c.run(
    'INSERT INTO "__hm_source_t" VALUES ' +
      rows
        .map(
          (r) =>
            "(TIMESTAMPTZ '2026-06-01 00:00:00+00', " +
            [
              lit(r.county),
              lit(r.state),
              lit(r.ch),
              r.amount === null ? "NULL" : String(r.amount),
              lit(r.state),
              lit(r.county),
              String(r.ord),
            ].join(", ") +
            ")",
        )
        .join(", "),
  );
  await c.run("CREATE TABLE k (ord BIGINT, cid VARCHAR, sid VARCHAR)");
  await c.run(
    "INSERT INTO k VALUES " +
      rows
        .map(
          (r) =>
            "(" +
            r.ord +
            ", " +
            lit(idOf("us-counties", r.county)) +
            ", " +
            lit(idOf("us-states", r.state)) +
            ")",
        )
        .join(", "),
  );
});
afterAll(() => c?.closeSync());

const enc = (v: unknown) =>
  v === null
    ? "null"
    : typeof v === "bigint"
      ? String(v)
      : typeof v === "number"
        ? Number.isInteger(v)
          ? String(v)
          : v.toFixed(9)
        : String(v);
const read = async (sql: string, serial = true) => {
  if (serial) await c.run("SET threads = 1");
  try {
    return (await c.runAndReadAll(sql))
      .getRows()
      .map((r) => r.map(enc).join(" | "))
      .sort();
  } finally {
    await c.run("RESET threads");
  }
};
const RAW = (id: string, sql: string) => ({
  metric: id,
  components: [{ id, aggregate: "sql", sql, filters: [] }],
  combine: { op: "identity", component: id },
});
const SUMM = (id: string) => ({
  metric: id,
  components: [{ id, aggregate: "sum", column: "amount", filters: [] }],
  combine: { op: "identity", component: id },
});
const RAWS = [
  ["a", "sum(amount)"],
  ["b", "sum(amount) / nullif(count(*), 0)"],
  ["n", "count(*)"],
  ["s", "max(amount) - min(amount)"],
] as const;

type Dim =
  | {
      kind: "region";
      column: "unnest" | "split_part" | "hm_t" | "hm_v";
      geo: GeoId;
      unmatched?: "keep";
    }
  | { kind: "column"; column: "chr" };
const idCol = (d: Dim) => (d.kind !== "region" ? '"chr"' : d.geo === "us-counties" ? "cid" : "sid");
const keepOf = (d: Dim) => {
  if (d.kind !== "region" || d.unmatched === "keep") return [];
  const hidden = notDrawnIds(d.geo);
  return [
    idCol(d) +
      " IS NOT NULL" +
      (hidden.length ? " AND " + idCol(d) + " NOT IN (" + hidden.map(lit).join(", ") + ")" : ""),
  ];
};
function oracleSql(dims: Dim[], sets: number[][], measures: string[], where: string[]) {
  const refs = dims.map(idCol);
  const w = [...dims.flatMap(keepOf), ...where];
  return (
    "SELECT " +
    [...refs, ...measures, "GROUPING(" + refs.join(", ") + ")"].join(", ") +
    ' FROM "__hm_source_t" JOIN k ON k.ord = "__hm_ord"' +
    (w.length ? " WHERE " + w.join(" AND ") : "") +
    " GROUP BY GROUPING SETS (" +
    sets.map((s) => "(" + s.map((i) => refs[i]).join(", ") + ")").join(", ") +
    ")"
  );
}
const plan = (dims: Dim[], sets: number[][], measures: unknown[], params: unknown[] = []) =>
  ({
    id: "q",
    source: "t",
    input: { type: "csv", path: "t.csv" },
    window: { range: "all_time", shift: "none", column: "ordered_at" },
    dimensions: dims,
    groupingSets: sets,
    measures,
    params,
  }) as unknown as PlannedQuery;

const CASES: {
  name: string;
  dims: Dim[];
  sets: number[][];
  raw: boolean;
  params?: unknown[];
  bindings?: Record<string, unknown>;
  where?: string[];
}[] = [
  {
    name: "county(unnest)+state(split_part, keep)+chr, cube-ish sets, raw SQL",
    dims: [
      { kind: "region", column: "unnest", geo: "us-counties" },
      { kind: "region", column: "split_part", geo: "us-states", unmatched: "keep" },
      { kind: "column", column: "chr" },
    ],
    sets: [[0, 1, 2], [0, 1], [0], [1], [2], []],
    raw: true,
  },
  {
    name: "county keep + state default, ROLLUP, raw SQL",
    dims: [
      { kind: "region", column: "unnest", geo: "us-counties", unmatched: "keep" },
      { kind: "region", column: "split_part", geo: "us-states" },
    ],
    sets: [[0, 1], [0], []],
    raw: true,
  },
  {
    name: "same, keyed path (plain sum)",
    dims: [
      { kind: "region", column: "unnest", geo: "us-counties", unmatched: "keep" },
      { kind: "region", column: "split_part", geo: "us-states" },
    ],
    sets: [[0, 1], [0], []],
    raw: false,
  },
  {
    name: "region on hm_t / hm_v (keyed-path internal names), keyed",
    dims: [
      { kind: "region", column: "hm_v", geo: "us-counties" },
      { kind: "region", column: "hm_t", geo: "us-states", unmatched: "keep" },
    ],
    sets: [[0, 1], [1], []],
    raw: false,
  },
  {
    name: "region on hm_t / hm_v, raw SQL",
    dims: [
      { kind: "region", column: "hm_v", geo: "us-counties" },
      { kind: "region", column: "hm_t", geo: "us-states", unmatched: "keep" },
    ],
    sets: [[0, 1], [1], []],
    raw: true,
  },
];
for (const cs of CASES) {
  it(cs.name, async () => {
    const measures = cs.raw ? RAWS.map(([id, sql]) => RAW(id, sql)) : [SUMM("a")];
    const built = querySql(source, plan(cs.dims, cs.sets, measures), context);
    const got = (await read(printSql(built)))
      .map((r) =>
        r
          .split(" | ")
          .slice(0, cs.dims.length + measures.length + 1)
          .join(" | "),
      )
      .sort();
    const want = await read(
      oracleSql(
        cs.dims,
        cs.sets,
        cs.raw ? RAWS.map(([, s]) => s) : ["coalesce(sum(amount), 0)"],
        cs.where ?? [],
      ),
    );
    expect(got).toEqual(want);
    expect(got.length).toBeGreaterThan(5);
  }, 300_000);
}

const select = (id: string, column: string, geos: GeoId[]) => ({
  id,
  kind: "select",
  source: "t",
  column,
  geos,
  multiple: true,
});
for (const raw of [true, false]) {
  it("select filter on regions with a region dimension and ROLLUP, " +
    (raw ? "raw SQL" : "keyed"), async () => {
    const values = ["CA", "Texas", "Guam", "Narnia", "tx\t", "ny\nus-ny"];
    const dims: Dim[] = [
      { kind: "region", column: "unnest", geo: "us-counties", unmatched: "keep" },
      { kind: "column", column: "chr" },
    ];
    const measures = raw ? RAWS.map(([id, sql]) => RAW(id, sql)) : [SUMM("a")];
    const built = querySql(
      source,
      plan(dims, [[0, 1], [0], []], measures, [select("f", "split_part", ["us-states"])]),
      { ...context, bindings: { f: values } } as ExecutionContext,
    );
    const ids = [...new Set(values.flatMap((v) => idOf("us-states", v) ?? []))];
    const raws = values.filter((v) => idOf("us-states", v) === null);
    const where = [
      "(sid IN (" +
        ids.map(lit).join(", ") +
        ") OR " +
        '"split_part" IN (' +
        raws.map(lit).join(", ") +
        "))",
    ];
    const got = (await read(printSql(built)))
      .map((r) =>
        r
          .split(" | ")
          .slice(0, dims.length + measures.length + 1)
          .join(" | "),
      )
      .sort();
    const want = await read(
      oracleSql(
        dims,
        [[0, 1], [0], []],
        raw ? RAWS.map(([, s]) => s) : ["coalesce(sum(amount), 0)"],
        where,
      ),
    );
    expect(got).toEqual(want);
  }, 300_000);
}
