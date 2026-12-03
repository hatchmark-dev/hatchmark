import { type DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ADMIN1, type Admin1GeoId } from "../../src/geo/aliases-admin1.js";
import "../../src/geo/counties.js";
import {
  type ExecutionContext,
  type PlannedQuery,
  printSql,
  querySql,
  type SqlSource,
} from "../../src/compiler/index.js";
import {
  type GeoId,
  matchRegion,
  normalizeRegionKeySql,
  regionAliases,
  regionKeySql,
} from "../../src/geo/aliases.js";

const GEOS: GeoId[] = [
  "us-states",
  "us-counties",
  "world-countries",
  ...(Object.keys(ADMIN1) as Admin1GeoId[]),
];
const FULL = process.env.HM_SWEEP === "full";
const COLLATIONS = [
  "NOCASE",
  "NOACCENT",
  "NOACCENT.NOCASE",
  "NFC",
  "en_US",
  "ja",
  "de",
  "en_US.NOCASE",
];
const lit = (s: string) => "'" + s.replaceAll("'", "''") + "'";
const oldSql = (geo: GeoId, expr: string) =>
  "map_extract_value(MAP {" +
  regionAliases(geo)
    .map(([k, id]) => lit(k) + ": " + lit(id))
    .join(", ") +
  "}, " +
  normalizeRegionKeySql(expr) +
  ")";
const idOf = (geo: GeoId, raw: string | null) => {
  if (raw === null) return null;
  const m = matchRegion(geo, raw);
  return m.kind === "matched" || m.kind === "not_drawn" ? m.id : null;
};
const TRICKY = [
  "三重",
  "三重\u200b",
  "三重\u00ad",
  "\u00ad三重",
  "三\u200d重",
  "Mie",
  "MIE\u200b",
  "北海道",
  "北海道\u200b",
  "ＣＡ",
  "Ca\u0301lifornia",
  "Califórnia",
  "cafe\u0301",
  "ß",
  "SS",
  "İstanbul",
  "ı",
  "Île-de-France",
  "ile de france",
  "São Paulo",
  "sao paulo",
  "Baÿern",
  "Bayern",
  "\u200b",
  "\u00ad",
  "06\u200b",
  "６",
  "-6",
  "6\u0301",
  "東京都\u2060",
  "Ōsaka",
  "osaka",
  "大阪府",
  "大阪府\u00ad",
  "Québec",
  "QUEBEC\u200c",
];
let c: DuckDBConnection;
beforeAll(async () => {
  c = await (await DuckDBInstance.create(":memory:")).connect();
});
afterAll(() => c?.closeSync());

for (const coll of COLLATIONS) {
  it("collation " + coll + ": new lookup = matchRegion = old MAP for every geo", async () => {
    const diffs: unknown[] = [];
    for (const geo of GEOS) {
      const aliases = regionAliases(geo);
      const inputs = [
        ...new Set([
          ...TRICKY,
          ...(FULL || geo !== "us-counties" ? aliases : aliases.slice(0, 300)).flatMap(([k]) => [
            k,
            k + "\u200b",
            k.toUpperCase(),
          ]),
        ]),
      ];
      await c.run("CREATE OR REPLACE TABLE t (i INTEGER, v VARCHAR COLLATE " + coll + ")");
      await c.run(
        "INSERT INTO t SELECT i, v FROM (SELECT unnest(range(" +
          (inputs.length + 1) +
          ")) AS i, unnest([" +
          inputs.map(lit).join(", ") +
          ", NULL]) AS v)",
      );
      const rows = (
        await c.runAndReadAll(
          "SELECT v, " +
            oldSql(geo, '"v"') +
            ", " +
            regionKeySql(geo, '"v"') +
            " FROM t ORDER BY i",
        )
      ).getRows();
      for (const [v, o, n] of rows)
        if (n !== idOf(geo, v as string | null) || o !== n)
          diffs.push([geo, v, o, n, idOf(geo, v as string | null)]);
    }
    expect(diffs).toEqual([]);
  }, 600_000);
}

it("inline (raw SQL) and keyed compiler paths on collated columns vs hand SQL over matchRegion ids", async () => {
  const vals = TRICKY.concat(["CA", "California", "Guam", "Narnia", null as unknown as string]);
  const out: string[] = [];
  for (const coll of ["en_US", "NOACCENT.NOCASE", "ja"]) {
    await c.run(
      'CREATE OR REPLACE TABLE "__hm_source_t" (ordered_at TIMESTAMPTZ, v VARCHAR COLLATE ' +
        coll +
        ', amount DOUBLE, "__hm_ord" BIGINT)',
    );
    const rows = Array.from({ length: 3000 }, (_, i) => vals[(i * 7) % vals.length] ?? null);
    await c.run(
      'INSERT INTO "__hm_source_t" VALUES ' +
        rows
          .map(
            (v, i) =>
              "(TIMESTAMPTZ '2026-06-01 00:00:00+00', " +
              (v === null ? "NULL" : lit(v)) +
              ", " +
              (i % 13) +
              ", " +
              i +
              ")",
          )
          .join(", "),
    );
    const source: SqlSource = {
      name: "t",
      relation: '"__hm_source_t"',
      columns: [
        { name: "ordered_at", type: "TIMESTAMP WITH TIME ZONE" },
        { name: "v", type: "VARCHAR" },
        { name: "amount", type: "DOUBLE" },
        { name: "__hm_ord", type: "BIGINT" },
      ],
    };
    const ctx = {
      asOf: "2026-10-31",
      timezone: "UTC",
      anchors: { week: "monday", quarter: "01-01", year: "01-01" },
      bindings: {},
    } as unknown as ExecutionContext;
    for (const geo of [
      "japan-prefectures",
      "us-states",
      "world-countries",
      "germany-states",
    ] as GeoId[]) {
      await c.run("CREATE OR REPLACE TABLE k (ord BIGINT, id VARCHAR)");
      await c.run(
        "INSERT INTO k VALUES " +
          rows
            .map(
              (v, i) =>
                "(" +
                i +
                ", " +
                (idOf(geo, v) === null ? "NULL" : lit(idOf(geo, v) as string)) +
                ")",
            )
            .join(", "),
      );
      for (const raw of [true, false]) {
        const measures = [
          raw
            ? {
                metric: "m",
                components: [{ id: "m", aggregate: "sql", sql: "sum(amount)", filters: [] }],
                combine: { op: "identity", component: "m" },
              }
            : {
                metric: "m",
                components: [{ id: "m", aggregate: "sum", column: "amount", filters: [] }],
                combine: { op: "identity", component: "m" },
              },
        ];
        const q = {
          id: "q",
          source: "t",
          input: { type: "csv", path: "t.csv" },
          window: { range: "all_time", shift: "none", column: "ordered_at" },
          dimensions: [{ kind: "region", column: "v", geo, unmatched: "keep" }],
          groupingSets: [[0], []],
          measures,
          params: [],
        } as unknown as PlannedQuery;
        const got = (await c.runAndReadAll(printSql(querySql(source, q, ctx))))
          .getRows()
          .map((r) => String(r[0]) + "=" + String(r[1]))
          .sort();
        const want = (
          await c.runAndReadAll(
            "SELECT id, " +
              (raw ? "sum(amount)" : "coalesce(sum(amount), 0)") +
              ' FROM "__hm_source_t" JOIN k ON ord = "__hm_ord" GROUP BY GROUPING SETS ((id), ())',
          )
        )
          .getRows()
          .map((r) => String(r[0]) + "=" + String(r[1]))
          .sort();
        if (JSON.stringify(got) !== JSON.stringify(want))
          out.push(
            coll +
              " " +
              geo +
              " " +
              (raw ? "raw" : "keyed") +
              " got=" +
              JSON.stringify(got) +
              " want=" +
              JSON.stringify(want),
          );
      }
    }
  }
  expect(out).toEqual([]);
}, 600_000);
