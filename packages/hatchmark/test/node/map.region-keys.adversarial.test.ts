import { type DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PlannedQuery } from "../../src/compiler/index.js";
import { printSql, querySql, type SqlSource } from "../../src/compiler/index.js";
import { type GeoId, matchRegion } from "../../src/geo/aliases.js";

const DOUBLES = [6, 6.0001, -6, 0, -0, 48, 36, 1e21, Number.NaN, null, 66, 11, 72, 840];
const TEXTS = [
  "CA",
  "California",
  " 06 ",
  "6.0",
  "Calif.",
  "TX",
  "Texas",
  "GU",
  "Guam",
  "Narnia",
  "Carolina",
  "",
  null,
  "US",
  "United States",
  "Côte d'Ivoire",
  "Congo",
  "-0",
  "+6",
];

const source: SqlSource = {
  name: "t",
  relation: '"__hm_source_t"',
  columns: [
    { name: "ordered_at", type: "TIMESTAMP WITH TIME ZONE" },
    { name: "code", type: "DOUBLE" },
    { name: "place", type: "VARCHAR" },
    { name: "hm_region0", type: "VARCHAR" },
    { name: "hm_v", type: "VARCHAR" },
    { name: "hm_r", type: "INTEGER" },
    { name: "amount", type: "DOUBLE" },
    { name: "__hm_ord", type: "BIGINT" },
  ],
};
const context = {
  asOf: "2026-10-31",
  timezone: "UTC",
  anchors: { week: "monday", quarter: "01-01", year: "01-01" },
  bindings: {},
} as const;

const query = (
  dimensions: unknown[],
  params: unknown[] = [],
  bindings: Record<string, unknown> = {},
) => ({
  query: {
    id: "q",
    source: "t",
    input: { type: "csv", path: "data/t.csv" },
    window: { range: "all_time", shift: "none", column: "ordered_at" },
    dimensions,
    groupingSets: [dimensions.map((_, i) => i)],
    measures: [
      {
        metric: "amount",
        components: [{ id: "amount", aggregate: "sum", column: "amount", filters: [] }],
        combine: { op: "identity", component: "amount" },
      },
      {
        metric: "rows",
        components: [{ id: "rows", aggregate: "count", filters: [] }],
        combine: { op: "identity", component: "rows" },
      },
    ],
    params,
  } as unknown as PlannedQuery,
  context: { ...context, bindings },
});

let connection: DuckDBConnection;
let rows: { text: string | null; place: string | null; amount: number }[];

beforeAll(async () => {
  connection = await (await DuckDBInstance.create(":memory:")).connect();
  const values: string[] = [];
  let n = 0;
  for (const code of DOUBLES) {
    for (const place of TEXTS) {
      n++;
      const c =
        code === null
          ? "NULL"
          : Number.isNaN(code)
            ? "'NaN'::DOUBLE"
            : `${Object.is(code, -0) ? "-0.0" : code}::DOUBLE`;
      const p = place === null ? "NULL" : `'${place.replaceAll("'", "''")}'`;
      values.push(
        `(TIMESTAMPTZ '2026-01-01 00:00:00+00', ${c}, ${p}, 'CA', 'TX', ${n}, ${n}.25, ${n})`,
      );
    }
  }
  await connection.run(
    `CREATE TABLE "__hm_source_t" AS SELECT * FROM (VALUES ${values.join(", ")}) t(ordered_at, code, place, hm_region0, hm_v, hm_r, amount, __hm_ord)`,
  );
  const read = await connection.runAndReadAll(
    'SELECT CAST(code AS VARCHAR), place, amount FROM "__hm_source_t"',
  );
  rows = read.getRows().map(([text, place, amount]) => ({
    text: text === null ? null : String(text),
    place: place === null ? null : String(place),
    amount: Number(amount),
  }));
});

afterAll(() => connection?.closeSync());

const idOf = (geo: GeoId, raw: string | null) => {
  const match = matchRegion(geo, raw);
  return match.kind === "matched" || match.kind === "not_drawn" ? match.id : null;
};

const oracle = (keys: (r: (typeof rows)[number]) => (string | null)[] | undefined) => {
  const groups = new Map<string, { amount: number; rows: number }>();
  for (const row of rows) {
    const key = keys(row);
    if (key === undefined) continue;
    const at = JSON.stringify(key);
    const g = groups.get(at) ?? { amount: 0, rows: 0 };
    g.amount += row.amount;
    g.rows += 1;
    groups.set(at, g);
  }
  return [...groups]
    .map(([k, g]) => [...JSON.parse(k), g.amount, g.rows])
    .sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
};

const actual = async (q: ReturnType<typeof query>, dims: number) => {
  const built = querySql(source, q.query, q.context);
  const read = await connection.runAndReadAll(printSql(built));
  return read
    .getRows()
    .map((r) => [
      ...r.slice(0, dims).map((v) => (v === null ? null : String(v))),
      Number(r[dims]),
      Number(r[dims + 1]),
    ])
    .sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
};

describe("region keys resolved once per distinct value", () => {
  it("groups a DOUBLE column by the region its text names, -0.0 and NaN included", async () => {
    for (const geo of ["us-states", "world-countries"] as const) {
      const q = query([{ kind: "region", column: "code", geo, unmatched: "keep" }]);
      expect(await actual(q, 1)).toEqual(oracle((r) => [idOf(geo, r.text)]));
    }
  });

  it("keys one column for two geographies and filters another by region", async () => {
    const q = query(
      [
        { kind: "region", column: "place", geo: "us-states", unmatched: "keep" },
        { kind: "region", column: "place", geo: "world-countries", unmatched: "keep" },
      ],
      [
        {
          id: "f",
          kind: "select",
          column: "code",
          operator: "in",
          multiple: true,
          default: [],
          sources: ["t"],
          geos: ["us-states"],
        },
      ],
      { f: ["California", "NY"] },
    );
    const kept = new Set(["CA", "NY"]);
    expect(await actual(q, 2)).toEqual(
      oracle((r) =>
        kept.has(idOf("us-states", r.text) ?? "")
          ? [idOf("us-states", r.place), idOf("world-countries", r.place)]
          : undefined,
      ),
    );
  });

  it("keeps source columns named like the keys it adds", async () => {
    const q = query([
      { kind: "region", column: "hm_region0", geo: "us-states", unmatched: "keep" },
      { kind: "region", column: "hm_v", geo: "us-states", unmatched: "keep" },
      { kind: "region", column: "place", geo: "us-states", unmatched: "keep" },
    ]);
    expect(await actual(q, 3)).toEqual(oracle((r) => ["CA", "TX", idOf("us-states", r.place)]));
  });

  it("normalizes region values only over the distinct values of each column", () => {
    const q = query([
      { kind: "region", column: "place", geo: "us-states" },
      { kind: "region", column: "code", geo: "world-countries" },
    ]);
    const { text } = querySql(source, q.query, q.context);
    expect(text.match(/strip_accents/g)).toHaveLength(2);
    expect(text.match(/MAP \{/g)).toHaveLength(2);
    const keyed = [...text.matchAll(/LEFT JOIN \(SELECT "hm_v".*?FROM \(SELECT DISTINCT /gs)].join(
      "",
    );
    expect(keyed.match(/strip_accents/g)).toHaveLength(2);
  });
});
