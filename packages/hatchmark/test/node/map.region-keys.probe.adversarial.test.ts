import { type DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type GeoId,
  matchRegion,
  normalizeRegionKeySql,
  regionAliases,
  regionKeySql,
} from "../../src/geo/aliases.js";
import { ADMIN1, type Admin1GeoId } from "../../src/geo/aliases-admin1.js";
import "../../src/geo/counties.js";

const GEOS: GeoId[] = [
  "us-states",
  "us-counties",
  "world-countries",
  ...(Object.keys(ADMIN1) as Admin1GeoId[]),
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
let c: DuckDBConnection;
beforeAll(async () => {
  c = await (await DuckDBInstance.create(":memory:")).connect();
  await c.run("SET threads = 4");
});
afterAll(() => c?.closeSync());

it("alias tables carry no delimiter, empty key or duplicate field-1", () => {
  const bad: string[] = [];
  for (const geo of GEOS) {
    const seen = new Set<string>();
    for (const [k, id] of regionAliases(geo)) {
      if (/[\t\n\r]/.test(k) || /[\t\n\r]/.test(id) || k === "" || id === "")
        bad.push(geo + " " + JSON.stringify([k, id]));
      if (seen.has(k)) bad.push(geo + " dup " + k);
      seen.add(k);
    }
  }
  expect(bad).toEqual([]);
});

const EXTRA = [
  "",
  " ",
  "\t",
  "\n",
  "a\tb",
  "06\t",
  "\tCA",
  "CA\n",
  "ca\tus-ca",
  "california\tUS-CA",
  "x\nca\tUS-CA",
  "北海道",
  "北海道\t01",
  "東京都",
  "-6",
  "(6)",
  "６",
  "06",
  "6.0",
  " 06 ",
  "NULL",
  "null",
  "'",
  "''",
  "\\",
  "ca'",
  "US-CA",
  "us-ca",
  "\u3000北海道\u3000",
  "Calif.",
  "Narnia",
  "Congo",
  "Korea",
];
for (const geo of GEOS) {
  it("old MAP, new lookup and matchRegion agree on every alias and oddity: " + geo, async () => {
    const aliases = regionAliases(geo);
    const inputs = [
      ...new Set([
        ...aliases.map(([k]) => k),
        ...aliases.map(([, id]) => id),
        ...aliases.map(([k]) => k.toUpperCase() + " "),
        ...EXTRA,
      ]),
    ];
    await c.run(
      "CREATE OR REPLACE TABLE t AS SELECT unnest(" +
        "[" +
        inputs.map(lit).join(", ") +
        ", NULL]) AS v",
    );
    const rows = (
      await c.runAndReadAll(
        "SELECT v, " + oldSql(geo, '"v"') + ", " + regionKeySql(geo, '"v"') + " FROM t",
      )
    ).getRows();
    const diffs = rows
      .filter(([v, o, n]) => o !== n || n !== idOf(geo, v as string | null))
      .slice(0, 10);
    expect(diffs).toEqual([]);
    expect(rows.length).toBe(inputs.length + 1);
  }, 600_000);
}

it("name capture: outer columns named like the subquery's pieces (__hm_ names are refused at load)", async () => {
  const names = [
    "unnest",
    "string_split",
    "split_part",
    "chr",
    "hm_alias",
    "__hm_alias",
    "__HM_ALIAS",
    "__hm_aliases",
    "generate_series",
    "range",
  ];
  await c.run(
    "CREATE OR REPLACE TABLE cap AS SELECT * FROM (VALUES ('CA', 'Texas', 'Texas', 'Texas', 'Texas', 'Texas', 'Texas', 'Texas', 'Texas', 'Texas', 'Texas'), ('Narnia', 'TX\tUS-TX', 'TX', 'TX', 'TX', 'TX', 'TX', 'TX', 'TX', 'TX', 'TX')) v(\"v\", " +
      names.map((n, i) => '"' + n + (i === 6 ? "_" : "") + '"').join(", ") +
      ")",
  );
  for (const col of [
    "v",
    "unnest",
    "string_split",
    "split_part",
    "chr",
    "hm_alias",
    "generate_series",
    "range",
  ]) {
    const r = (
      await c.runAndReadAll(
        'SELECT "' +
          col +
          '", ' +
          regionKeySql("us-states", '"' + col + '"') +
          " FROM cap ORDER BY v",
      )
    ).getRows();
    expect(
      r.map((x) => x[1]),
      col,
    ).toEqual(r.map((x) => idOf("us-states", x[0] as string)));
  }
});

it("scalar subquery under GROUPING SETS / ROLLUP, in GROUP BY, FILTER and window", async () => {
  await c.run(
    "CREATE OR REPLACE TABLE g AS SELECT * FROM (VALUES ('CA', 'a', 1.0), ('California', 'b', 2.0), ('TX', 'a', 4.0), ('Narnia', 'b', 8.0), (NULL, 'a', 16.0), ('06', 'b', 32.0)) v(st, ch, amt)",
  );
  const k = regionKeySql("us-states", '"st"');
  const o = oldSql("us-states", '"st"');
  const shapes = (e: string) => [
    "SELECT " +
      e +
      " AS r, ch, sum(amt), GROUPING(" +
      e +
      ", ch) FROM g GROUP BY GROUPING SETS ((" +
      e +
      ", ch), (" +
      e +
      "), ()) ORDER BY ALL",
    "SELECT " + e + " AS r, ch, sum(amt) FROM g GROUP BY ROLLUP (" + e + ", ch) ORDER BY ALL",
    "SELECT ch, sum(amt) FILTER (WHERE " +
      e +
      " = 'US-CA'), count(DISTINCT " +
      e +
      ") FROM g GROUP BY CUBE (ch) ORDER BY ALL",
    "SELECT st, sum(amt) OVER (PARTITION BY " + e + ") FROM g ORDER BY ALL",
    "SELECT r, sum(amt) FROM (SELECT *, " +
      e +
      " AS r FROM g) GROUP BY GROUPING SETS ((r), ()) ORDER BY ALL",
    "SELECT DISTINCT " + e + " FROM g ORDER BY 1",
    "SELECT " + e + " AS r, sum(amt) FROM g GROUP BY ALL HAVING " + e + " IS NOT NULL ORDER BY ALL",
  ];
  const a = shapes(o),
    b = shapes(k);
  for (let i = 0; i < a.length; i++) {
    const old = JSON.stringify((await c.runAndReadAll(a[i] as string)).getRows(), (_, x) =>
      typeof x === "bigint" ? String(x) : x,
    );
    let neu: string;
    try {
      neu = JSON.stringify((await c.runAndReadAll(b[i] as string)).getRows(), (_, x) =>
        typeof x === "bigint" ? String(x) : x,
      );
    } catch (e) {
      neu = "ERROR " + (e as Error).message.slice(0, 300);
    }
    expect(neu, "shape " + i).toBe(old);
  }
});
