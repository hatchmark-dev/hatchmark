import { type DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type BuiltQuery,
  batchQuerySql,
  type ExecutionContext,
  fanQuerySql,
  type PlannedQuery,
  printSql,
  querySql,
  type SqlSource,
} from "../../src/compiler/index.js";
import { type GeoId, matchRegion, notDrawnIds } from "../../src/geo/aliases.js";
import "../../src/geo/counties.js";

const SWEEP = process.env.HM_SWEEP === "full";
const N = SWEEP ? 20000 : 3000;
const BUDGET = SWEEP ? 3_600_000 : 600_000;

let seed = 12345;
const rnd = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)] as T;
const sqlText = (s: string | null) => (s === null ? "NULL" : `'${s.replaceAll("'", "''")}'`);

const STATES = [
  "CA",
  "ca",
  " CA",
  "California",
  "CALIFORNIA",
  "Calif.",
  "06",
  "6",
  " 06 ",
  "6.0",
  "+6",
  "-0",
  "TX",
  "Texas",
  "NY",
  "New York",
  "Guam",
  "GU",
  "PR",
  "Narnia",
  "Carolina",
  "",
  "  ",
  null,
  "Georgia",
  "US",
  "USA",
  "United States",
  "Côte d'Ivoire",
  "Congo",
  "Korea",
  "DC",
  "Washington",
  "Ontario",
  "ON",
  "Bayern",
  "Tokyo",
  "13",
  "Queensland",
  "England",
  "Île-de-France",
  "São Paulo",
  "Jalisco",
];
const DOUBLES = [
  "6",
  "-0.0",
  "0",
  "'NaN'",
  "NULL",
  "48",
  "36",
  "1e21",
  "6.0001",
  "840",
  "-6",
  "'Infinity'",
  "250",
  "124",
  "13",
];
const INTEGERS = ["6", "48", "36", "1", "NULL", "0", "840", "250", "124", "13", "-6", "392"];
const DECIMALS = ["6.0", "48.0", "NULL", "36.0", "-0.0", "6.5"];
const COUNTIES = [
  "06037",
  "6037",
  "06073",
  "48201",
  "48201 ",
  "36061",
  "99999",
  null,
  "",
  "Los Angeles, CA",
  "Cook, IL",
];
const AMOUNTS = ["1e16", "1", "-1e16", "0.1", "0.2", "3.3", "-0.0", "'NaN'", "NULL", "123456.789"];
const COLLATED = [
  "CA",
  "ca",
  "Califórnia",
  "California",
  "6",
  "6\u0301",
  "48",
  "TEXAS",
  "texas ",
  "Bayern",
  "Baÿern",
  null,
  "Côte d'Ivoire",
  "Cote d'Ivoire",
  "São Paulo",
  "Sao Paulo",
];
const CLASH = ["hm_region0", "hm_region0_1", "hm_v", "hm_r", "hm_d0"];

const RAW: SqlSource["columns"] = [
  { name: "ordered_at", type: "TIMESTAMP WITH TIME ZONE" },
  { name: "snap", type: "DATE" },
  { name: "st", type: "VARCHAR" },
  { name: "code", type: "DOUBLE" },
  { name: "icode", type: "INTEGER" },
  { name: "dcode", type: "DECIMAL(6,1)" },
  { name: "county", type: "VARCHAR" },
  { name: "nc", type: "VARCHAR" },
  { name: "amount", type: "DOUBLE" },
  { name: "qty", type: "INTEGER" },
  { name: "cust", type: "VARCHAR" },
  ...CLASH.map((name) => ({ name, type: "VARCHAR" })),
  { name: "__hm_ord", type: "BIGINT" },
];
const TABLES = ["__hm_source_t", "__hm_regions0"];
const context: ExecutionContext = {
  asOf: "2026-10-31",
  timezone: "UTC",
  anchors: { week: "monday", quarter: "01-01", year: "01-01" },
  bindings: {},
} as ExecutionContext;

let connection: DuckDBConnection;
const texts = new Map<string, (string | null)[]>();

beforeAll(async () => {
  connection = await (await DuckDBInstance.create(":memory:")).connect();
  await connection.run("SET preserve_insertion_order = true");
  const rows: string[] = [];
  for (let i = 0; i < N; i++) {
    const day = 1 + Math.floor(rnd() * 300);
    rows.push(
      `(TIMESTAMPTZ '2026-01-01 00:00:00+00' + INTERVAL ${day} DAY, DATE '2026-01-01' + ${Math.floor(day / 7) * 7}, ${sqlText(pick(STATES))}, CAST(${pick(DOUBLES)} AS DOUBLE), ${pick(INTEGERS)}, CAST(${pick(DECIMALS)} AS DECIMAL(6,1)), ${sqlText(pick(COUNTIES))}, ${sqlText(COLLATED[i % COLLATED.length] ?? null)}, CAST(${pick(AMOUNTS)} AS DOUBLE), ${Math.floor(rnd() * 100)}, 'c${Math.floor(rnd() * 400)}', ${CLASH.map(() => sqlText(pick(["CA", "Texas", "Narnia", null, "Germany"]))).join(", ")}, ${i})`,
    );
  }
  const names = RAW.map((c) => `"${c.name}"`).join(", ");
  const types = RAW.map(
    (c) => `"${c.name}" ${c.name === "nc" ? "VARCHAR COLLATE NOACCENT.NOCASE" : c.type}`,
  ).join(", ");
  for (const table of TABLES) {
    await connection.run(`CREATE TABLE "${table}" (${types})`);
    for (let s = 0; s < rows.length; s += 2000) {
      await connection.run(
        `INSERT INTO "${table}" SELECT * FROM (VALUES ${rows.slice(s, s + 2000).join(", ")}) v(${names})`,
      );
    }
  }
  const read = await connection.runAndReadAll(
    `SELECT ${RAW.map((c) => `CAST("${c.name}" AS VARCHAR)`).join(", ")} FROM "__hm_source_t" ORDER BY "__hm_ord"`,
  );
  const table = read.getRows();
  RAW.forEach((c, i) => {
    texts.set(
      c.name,
      table.map((row) => (row[i] === null ? null : String(row[i]))),
    );
  });
}, 600_000);

afterAll(() => connection?.closeSync());

type Region = { kind: "region"; column: string; geo: GeoId; unmatched?: "keep"; within?: string[] };
type Select = { id: string; kind: "select"; column: string; geos?: GeoId[] };
type Dimension = Region | Record<string, unknown>;

const idOf = (geo: GeoId, raw: string | null) => {
  if (raw === null) return null;
  const match = matchRegion(geo, raw);
  return match.kind === "matched" || match.kind === "not_drawn" ? match.id : null;
};

const SUM = (id: string, column: string) => ({
  metric: id,
  components: [{ id, aggregate: "sum", column, filters: [] }],
  combine: { op: "identity", component: id },
});
const MEASURES = [
  SUM("amount", "amount"),
  {
    metric: "rows",
    components: [{ id: "rows", aggregate: "count", filters: [] }],
    combine: { op: "identity", component: "rows" },
  },
  {
    metric: "custs",
    components: [{ id: "custs", aggregate: "count_distinct", column: "cust", filters: [] }],
    combine: { op: "identity", component: "custs" },
  },
  {
    metric: "per",
    components: [
      { id: "q", aggregate: "sum", column: "qty", filters: [] },
      { id: "qc", aggregate: "count_distinct", column: "cust", filters: [] },
    ],
    combine: { op: "divide", numerator: "q", denominator: "qc" },
  },
  {
    metric: "top",
    components: [{ id: "top", aggregate: "max", column: "amount", filters: [] }],
    combine: { op: "identity", component: "top" },
  },
];
const RAW_SQL = (id: string, sql: string) => [
  {
    metric: id,
    components: [{ id, aggregate: "sql", sql, filters: [] }],
    combine: { op: "identity", component: id },
  },
];

interface Case {
  name: string;
  dimensions: Dimension[];
  groupingSets: number[][];
  params?: (Select | Record<string, unknown>)[];
  measures?: unknown[];
  window?: Record<string, unknown>;
  evaluation?: Record<string, unknown>;
  among?: { dimensions: Region[]; rows: (string | null)[][] };
  bindings?: Record<string, unknown>;
  table?: string;
}

const planned = (
  c: Case,
  dimensions: unknown[],
  params: unknown[],
  among?: unknown,
): PlannedQuery =>
  ({
    id: "q",
    source: "t",
    input: { type: "csv", path: "data/t.csv" },
    window: c.window ?? { range: "all_time", shift: "none", column: "ordered_at" },
    dimensions,
    groupingSets: c.groupingSets,
    measures: c.measures ?? MEASURES,
    params,
    ...(among === undefined ? {} : { among }),
    ...(c.evaluation === undefined ? {} : { evaluation: c.evaluation }),
  }) as unknown as PlannedQuery;

const regionsOf = (c: Case): Region[] =>
  [...c.dimensions, ...(c.among?.dimensions ?? [])].filter((d): d is Region => d.kind === "region");

function oracle(
  c: Case,
  bindings: Record<string, unknown>,
): { source: SqlSource; query: PlannedQuery } {
  const keys = new Map<string, string>();
  const keyOf = (column: string, geo: GeoId) => {
    const at = `${column} ${geo}`;
    if (!keys.has(at)) keys.set(at, `oracle_k${keys.size}`);
    return keys.get(at) as string;
  };
  for (const r of regionsOf(c)) keyOf(r.column, r.geo);
  const keep = Array.from({ length: N }, () => true);
  for (const r of c.dimensions.filter((d): d is Region => d.kind === "region")) {
    if (r.unmatched === "keep") continue;
    const hidden = new Set(notDrawnIds(r.geo));
    const rows = texts.get(r.column) ?? [];
    rows.forEach((raw, i) => {
      const id = idOf(r.geo, raw);
      if (id === null || hidden.has(id) || (r.within !== undefined && !r.within.includes(id)))
        keep[i] = false;
    });
  }
  const params: unknown[] = [];
  for (const p of c.params ?? []) {
    const select = p as Select;
    if (select.kind !== "select" || select.geos === undefined) {
      params.push(p);
      continue;
    }
    const values = (bindings[select.id] as string[] | undefined) ?? [];
    if (values.length === 0) continue;
    const ids = select.geos.map((geo) => new Set(values.flatMap((v) => idOf(geo, v) ?? [])));
    const raws = values.filter((v) => select.geos?.every((geo) => idOf(geo, v) === null));
    const rows = texts.get(select.column) ?? [];
    rows.forEach((raw, i) => {
      const hit =
        select.geos?.some((geo, g) => ids[g]?.has(idOf(geo, raw) ?? "")) ||
        (raw !== null && raws.includes(raw));
      if (!hit) keep[i] = false;
    });
  }
  const values = [...keys].map(([at, name]) => {
    const [column, geo] = [at.slice(0, at.indexOf(" ")), at.slice(at.indexOf(" ") + 1) as GeoId];
    return { name, ids: (texts.get(column) ?? []).map((raw) => idOf(geo, raw)) };
  });
  const rows = keep.flatMap((kept, i) =>
    kept ? [`(${[String(i), ...values.map((v) => sqlText(v.ids[i] ?? null))].join(", ")})`] : [],
  );
  const relation =
    rows.length === 0
      ? `(SELECT *${values.map((v) => `, CAST(NULL AS VARCHAR) AS "${v.name}"`).join("")} FROM "__hm_source_t" WHERE FALSE)`
      : `(SELECT "r".*${values.map((v) => `, "k"."${v.name}"`).join("")} FROM "__hm_source_t" AS "r" JOIN (VALUES ${rows.join(", ")}) AS "k"("hm_i"${values.map((v) => `, "${v.name}"`).join("")}) ON "r"."__hm_ord" = "k"."hm_i")`;
  const plain = (d: Dimension) =>
    d.kind === "region"
      ? { kind: "column", column: keyOf((d as Region).column, (d as Region).geo) }
      : d;
  return {
    source: {
      name: "t",
      relation,
      columns: [...RAW, ...values.map((v) => ({ name: v.name, type: "VARCHAR" }))],
    },
    query: planned(
      c,
      c.dimensions.map(plain),
      params,
      c.among === undefined
        ? undefined
        : { dimensions: c.among.dimensions.map(plain), rows: c.among.rows },
    ),
  };
}

const encode = (v: unknown): string => {
  if (typeof v === "number") return Object.is(v, -0) ? "-0" : String(v);
  if (typeof v === "bigint") return `${v}n`;
  if (v === null || v === undefined) return "null";
  if (typeof v === "object")
    return JSON.stringify(v, (_, x) => (typeof x === "bigint" ? `${x}n` : x));
  return JSON.stringify(v);
};

async function rowsOf(built: BuiltQuery): Promise<string[][]> {
  if (built.serial) await connection.run("SET threads = 1");
  try {
    return (await connection.runAndReadAll(printSql(built)))
      .getRows()
      .map((row) => row.map(encode));
  } finally {
    if (built.serial) await connection.run("RESET threads");
  }
}
const sorted = (rows: string[][]) => rows.map((r) => r.join(" | ")).sort();

const CASES: Case[] = [];
const DIM_COLUMNS: [string, GeoId[]][] = [
  ["st", ["us-states", "world-countries", "canada-provinces", "japan-prefectures"]],
  ["nc", ["us-states", "world-countries", "germany-states", "brazil-states"]],
  ["code", ["us-states", "world-countries"]],
  ["icode", ["us-states", "world-countries"]],
  ["dcode", ["us-states"]],
  ["county", ["us-counties"]],
  ["hm_region0", ["us-states", "world-countries"]],
  ["hm_v", ["us-states"]],
];
const SWEEP_GEOS: GeoId[] = [
  "us-states",
  "world-countries",
  "us-counties",
  "canada-provinces",
  "uk-nations",
  "germany-states",
  "australia-states",
  "japan-prefectures",
  "brazil-states",
  "mexico-states",
  "india-states",
  "france-regions",
  "uk-regions",
];
for (const [column, geos] of DIM_COLUMNS) {
  for (const geo of SWEEP ? SWEEP_GEOS : geos) {
    for (const unmatched of ["keep", undefined] as const) {
      CASES.push({
        name: `${column} by ${geo}${unmatched === undefined ? "" : " keep"}`,
        dimensions: [
          { kind: "region", column, geo, ...(unmatched === undefined ? {} : { unmatched }) },
        ],
        groupingSets: [[0], []],
      });
    }
  }
}
const select = (id: string, column: string, geos?: GeoId[]) => ({
  id,
  kind: "select",
  source: "t",
  column,
  operator: "in",
  multiple: true,
  default: [],
  sources: ["t"],
  ...(geos === undefined ? {} : { geos }),
});
CASES.push(
  {
    name: "within",
    dimensions: [{ kind: "region", column: "st", geo: "us-states", within: ["CA", "TX", "GU"] }],
    groupingSets: [[0], []],
  },
  {
    name: "two geographies on one column",
    dimensions: [
      { kind: "region", column: "st", geo: "us-states", unmatched: "keep" },
      { kind: "region", column: "st", geo: "world-countries", unmatched: "keep" },
    ],
    groupingSets: [[0, 1], [0], [1], []],
  },
  {
    name: "region by month",
    dimensions: [
      { kind: "region", column: "code", geo: "us-states", unmatched: "keep" },
      { kind: "time", column: "ordered_at", grain: { unit: "month" } },
    ],
    groupingSets: [[0, 1], [1], []],
  },
  {
    name: "region beside its raw column",
    dimensions: [
      { kind: "region", column: "st", geo: "us-states" },
      { kind: "column", column: "st" },
    ],
    groupingSets: [[0, 1], [0], []],
  },
  {
    name: "relation named like a lookup",
    table: "__hm_regions0",
    dimensions: [
      { kind: "region", column: "st", geo: "us-states", unmatched: "keep" },
      { kind: "region", column: "code", geo: "world-countries" },
    ],
    groupingSets: [[0, 1], []],
  },
);
const FILTERS: [string, string[], GeoId[]][] = [
  ["st", ["California", "NY", "Narnia", ""], ["us-states"]],
  ["code", ["CA", "Germany", "6"], ["us-states", "world-countries"]],
  ["icode", ["06", "840"], ["us-states", "world-countries"]],
  ["nc", ["California", "Germany", "6\u0301", "Côte d'Ivoire"], ["us-states", "world-countries"]],
  ["st", ["Guam"], ["us-states"]],
];
for (const [column, values, geos] of FILTERS) {
  const label = `${column} in ${values.join("/")} over ${geos.join("+")}`;
  CASES.push(
    {
      name: `filter ${label}, map of st`,
      dimensions: [{ kind: "region", column: "st", geo: "us-states", unmatched: "keep" }],
      groupingSets: [[0], []],
      params: [select("f", column, geos)],
      bindings: { f: values },
    },
    {
      name: `filter ${label}, map of the same column`,
      dimensions: [{ kind: "region", column, geo: "world-countries" }],
      groupingSets: [[0], []],
      params: [select("f", column, geos)],
      bindings: { f: values },
    },
    {
      name: `filter ${label}, KPI`,
      dimensions: [],
      groupingSets: [[]],
      params: [select("f", column, geos)],
      bindings: { f: values },
    },
  );
}
CASES.push(
  {
    name: "two region filters and a plain filter",
    dimensions: [{ kind: "region", column: "county", geo: "us-counties", unmatched: "keep" }],
    groupingSets: [[0], []],
    params: [
      select("f", "st", ["us-states"]),
      select("g", "code", ["world-countries"]),
      select("h", "qty"),
    ],
    bindings: { f: ["CA", "Texas"], g: ["US", "840", "Germany"], h: [1, 2, 3, 50] },
  },
  {
    name: "unbound region filter",
    dimensions: [{ kind: "region", column: "st", geo: "us-states" }],
    groupingSets: [[0], []],
    params: [select("f", "st", ["us-states"])],
  },
  {
    name: "Other rows",
    dimensions: [{ kind: "region", column: "st", geo: "us-states" }],
    groupingSets: [[0], []],
    among: {
      dimensions: [{ kind: "region", column: "st", geo: "us-states" }],
      rows: [["CA"], ["GU"], [null], ["TX"]],
    },
  },
  {
    name: "Other rows on a collated column",
    dimensions: [{ kind: "region", column: "nc", geo: "us-states", unmatched: "keep" }],
    groupingSets: [[0], []],
    among: {
      dimensions: [{ kind: "region", column: "nc", geo: "us-states", unmatched: "keep" }],
      rows: [["CA"], [null]],
    },
  },
  {
    name: "cohorts with a region filter",
    dimensions: [
      {
        kind: "cohort",
        column: "ordered_at",
        entity: "cust",
        grain: { unit: "month" },
        filters: [],
      },
      { kind: "region", column: "st", geo: "us-states" },
    ],
    groupingSets: [[0, 1]],
    params: [select("f", "st", ["us-states"])],
    bindings: { f: ["CA", "TX", "NY"] },
  },
);
for (const pickOne of SWEEP ? ["last", "first", "avg", "min", "max"] : ["last", "max"]) {
  CASES.push({
    name: `snapshot ${pickOne} with a region filter`,
    dimensions: [
      { kind: "region", column: "st", geo: "us-states" },
      { kind: "time", column: "snap", grain: { unit: "month" } },
    ],
    groupingSets: [[0, 1], [1]],
    evaluation: { kind: "snapshot", column: "snap", pick: pickOne },
    params: [select("f", "code", ["us-states"])],
    bindings: { f: ["CA", "TX", "36"] },
  });
}
for (const [range, shift] of SWEEP
  ? [
      ["last_30_days", "previous_period"],
      ["year_to_date", "none"],
      ["last_12_months", "previous_year"],
      ["month_to_date", "previous_period"],
    ]
  : [["last_30_days", "previous_period"]]) {
  CASES.push({
    name: `${range} ${shift}`,
    dimensions: [{ kind: "region", column: "st", geo: "us-states" }],
    groupingSets: [[0], []],
    window: { range, shift, column: "ordered_at" },
  });
}
for (const [name, sql] of [
  ["sum", "sum(qty * 2)"],
  ["sorted list", "list_sort(list(qty))"],
  ["arg_max", "arg_max(cust, qty * 1000000 + __hm_ord)"],
] as const) {
  CASES.push(
    {
      name: `raw SQL ${name} by region`,
      dimensions: [{ kind: "region", column: "st", geo: "us-states" }],
      groupingSets: [[0], []],
      measures: RAW_SQL("m", sql),
    },
    {
      name: `raw SQL ${name} with a region filter`,
      dimensions: [],
      groupingSets: [[]],
      measures: RAW_SQL("m", sql),
      params: [select("f", "st", ["us-states"])],
      bindings: { f: ["CA", "TX", "NY", "Guam"] },
    },
  );
}

const sourceOf = (c: Case): SqlSource => ({
  name: "t",
  relation: `"${c.table ?? "__hm_source_t"}"`,
  columns: RAW,
});

it("keys map regions as a per-row oracle says, for every dimension, filter and query shape", {
  timeout: BUDGET,
}, async () => {
  const diffs: string[] = [];
  for (const c of CASES) {
    const bindings = c.bindings ?? {};
    const actual = await rowsOf(
      querySql(sourceOf(c), planned(c, c.dimensions, c.params ?? [], c.among), {
        ...context,
        bindings,
      } as ExecutionContext),
    );
    const o = oracle(c, bindings);
    const expected = await rowsOf(
      querySql(o.source, o.query, { ...context, bindings } as ExecutionContext),
    );
    if (JSON.stringify(sorted(actual)) !== JSON.stringify(sorted(expected))) diffs.push(c.name);
  }
  expect(diffs).toEqual([]);
});

it("keys map regions in batched and fanned queries as the per-row oracle does for each context", {
  timeout: BUDGET,
}, async () => {
  const c: Case = {
    name: "map of st with a state filter",
    dimensions: [{ kind: "region", column: "st", geo: "us-states", unmatched: "keep" }],
    groupingSets: [[0], []],
    params: [select("f", "st", ["us-states"]), select("g", "code", ["world-countries"])],
  };
  const contexts = [
    { f: ["CA"], g: ["US"] },
    { f: ["TX", "Narnia"], g: ["US"] },
    { f: ["NY"], g: ["US"] },
  ];
  const expected = await Promise.all(
    contexts.map(async (bindings) => {
      const o = oracle(c, bindings);
      return rowsOf(querySql(o.source, o.query, { ...context, bindings } as ExecutionContext));
    }),
  );
  const at = contexts.map((bindings) => ({ ...context, bindings }) as ExecutionContext);
  const query = planned(c, c.dimensions, c.params ?? []);
  const fanned = fanQuerySql(sourceOf(c), query, at);
  expect(fanned).toBeDefined();
  for (const built of [batchQuerySql(sourceOf(c), query, at), fanned as BuiltQuery]) {
    const rows = await rowsOf(built);
    contexts.forEach((_, i) => {
      const mine = rows.filter((r) => r[0] === String(i)).map((r) => r.slice(1));
      expect(sorted(mine)).toEqual(sorted(expected[i] ?? []));
    });
  }
});
