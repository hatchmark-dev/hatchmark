import { DuckDBInstance } from "@duckdb/node-api";
import { expect, it } from "vitest";
import {
  type BuiltQuery,
  type ExecutionContext,
  fanGroupsQuerySql,
  fanQuerySql,
  type PlannedQuery,
  printSql,
  querySql,
  type SqlSource,
} from "../../src/compiler/index.js";
import { type GeoId, matchRegion, notDrawnIds } from "../../src/geo/aliases.js";

const N = process.env.HM_SWEEP === "full" ? 1500 : 300;
let seed = 7;
const rnd = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)] as T;
const lit = (s: string | null) => (s === null ? "NULL" : `'${s.replaceAll("'", "''")}'`);
const qi = (s: string) => `"${s.replaceAll('"', '""')}"`;

const REGIONS = ["East", "east", "West", "North", "O'Brien", "Café", "", " East", null];
const CATS = ["A", "B", "C", null, "a"];
const STATES = [
  "CA",
  "ca",
  "California",
  "TX",
  "Texas",
  "NY",
  "New York",
  "Narnia",
  "",
  null,
  "Guam",
  "PR",
  "DC",
  "06",
];
const AMOUNTS = ["1", "2.5", "0.1", "0.2", "-3", "1e6", "NULL", "-0.0", "7.25"];

type Logical = "region" | "cat" | "st" | "amount" | "qty" | "cust";
const VARIANTS: { name: string; names: Record<Logical, string>; extra: string[] }[] = [
  {
    name: "plain",
    names: { region: "region", cat: "cat", st: "st", amount: "amount", qty: "qty", cust: "cust" },
    extra: [],
  },
  {
    name: "clash",
    names: {
      region: "hm_v",
      cat: "hm_tag",
      st: "hm_t",
      amount: "hm_k",
      qty: "hm_r",
      cust: "hm_values",
    },
    extra: ["hm_keys", "hm_tag_1", "hm_g0", "hm_d0", "hm_rows", "hm_region0", "hm_set"],
  },
  {
    name: "quoted",
    names: {
      region: 'we"ird col',
      cat: "Cat Name",
      st: "St.ate",
      amount: "amount$",
      qty: "QTY",
      cust: "hm_keys",
    },
    extra: ["hm_v", "HM_TAG"],
  },
];
const RELATIONS = [
  '"hm_keys"',
  '"hm_values"',
  '"HM_KEYS"',
  "hm_values",
  '"we""ird rel"',
  '(SELECT * FROM "hm_values")',
  '(SELECT * FROM hm_keys AS "hm_keys")',
  '"hm_r"',
  '"hm_t"',
  '"__hm_source_t"',
  '"__hm_keys"',
  '"__hm_values"',
  '"__HM_VALUES"',
  '(SELECT * FROM "__hm_values")',
  '(SELECT * FROM "__hm_keys")',
  '(SELECT * FROM "__hm_keys" UNION ALL BY NAME SELECT * FROM "__hm_values" WHERE FALSE)',
  '"__hm_regions0"',
];
const TABLES = [
  "hm_keys",
  "hm_values",
  'we"ird rel',
  "hm_r",
  "hm_t",
  "__hm_source_t",
  "__hm_keys",
  "__hm_values",
  "__hm_regions0",
];

const base = {
  asOf: "2026-10-31",
  timezone: "UTC",
  anchors: { week: "monday", quarter: "01-01", year: "01-01" },
  bindings: {},
} as unknown as ExecutionContext;

const sel = (id: string, column: string, geos?: GeoId[]) => ({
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
const MEASURES = (n: Record<Logical, string>) => [
  {
    metric: "amount",
    components: [{ id: "amount", aggregate: "sum", column: n.amount, filters: [] }],
    combine: { op: "identity", component: "amount" },
  },
  {
    metric: "rows",
    components: [{ id: "rows", aggregate: "count", filters: [] }],
    combine: { op: "identity", component: "rows" },
  },
  {
    metric: "custs",
    components: [{ id: "custs", aggregate: "count_distinct", column: n.cust, filters: [] }],
    combine: { op: "identity", component: "custs" },
  },
  {
    metric: "per",
    components: [
      { id: "q", aggregate: "sum", column: n.qty, filters: [] },
      { id: "qc", aggregate: "count_distinct", column: n.cust, filters: [] },
    ],
    combine: { op: "divide", numerator: "q", denominator: "qc" },
  },
  {
    metric: "top",
    components: [{ id: "top", aggregate: "max", column: n.amount, filters: [] }],
    combine: { op: "identity", component: "top" },
  },
  {
    metric: "avgq",
    components: [{ id: "avgq", aggregate: "avg", column: n.amount, filters: [] }],
    combine: { op: "identity", component: "avgq" },
  },
];
const ORACLE_MEASURES = (filter: string) => [
  `coalesce(sum(amount)${filter}, 0)`,
  `count(*)${filter}`,
  `count(DISTINCT cust)${filter}`,
  `coalesce(sum(qty)${filter}, 0)`,
  `count(DISTINCT cust)${filter}`,
  `max(amount)${filter}`,
  `avg(amount)${filter}`,
];

const idOf = (geo: GeoId, raw: string | null) => {
  if (raw === null) return null;
  const m = matchRegion(geo, raw);
  return m.kind === "matched" || m.kind === "not_drawn" ? m.id : null;
};

type Dim = { logical: Logical; region?: GeoId } | { time: true };
interface Case {
  name: string;
  dims: Dim[];
  sets: number[][];
  fan: { column: Logical; geos?: GeoId[] };
  other?: { column: Logical; geos?: GeoId[]; values: string[] }[];
  choices: string[][][];
}
const PLAIN_CHOICES = [
  [["East", "West"], ["North"], [], ["O'Brien", "Café"], ["Nowhere"], ["east"], [""]],
  [["East"], ["West"], ["O'Brien"]],
  [["East"], ["East"], ["West", "North"]],
];
const CASES: Case[] = [
  { name: "no dims", dims: [], sets: [[]], fan: { column: "region" }, choices: PLAIN_CHOICES },
  {
    name: "cat + total",
    dims: [{ logical: "cat" }],
    sets: [[0], []],
    fan: { column: "region" },
    choices: PLAIN_CHOICES,
  },
  {
    name: "cat x month rollup",
    dims: [{ logical: "cat" }, { time: true }],
    sets: [[0, 1], [0], []],
    fan: { column: "region" },
    choices: PLAIN_CHOICES,
  },
  {
    name: "cat x state region dim",
    dims: [{ logical: "cat" }, { logical: "st", region: "us-states" }],
    sets: [[0, 1], [0], []],
    fan: { column: "region" },
    choices: PLAIN_CHOICES,
  },
  {
    name: "cat + other select filters (plain and geo)",
    dims: [{ logical: "cat" }],
    sets: [[0], []],
    fan: { column: "region" },
    other: [
      { column: "cat", values: ["A", "B", "a"] },
      { column: "st", geos: ["us-states"], values: ["California", "TX", "Narnia"] },
    ],
    choices: PLAIN_CHOICES,
  },
  {
    name: "geo fan on state",
    dims: [{ logical: "cat" }],
    sets: [[0], []],
    fan: { column: "st", geos: ["us-states"] },
    choices: [
      [["CA", "Texas"], ["New York"], [], ["Narnia"], ["ca"], ["06", "DC"]],
      [["CA"], ["TX"], ["Narnia"]],
    ],
  },
  {
    name: "geo fan + region dim on same column",
    dims: [{ logical: "st", region: "us-states" }],
    sets: [[0], []],
    fan: { column: "st", geos: ["us-states"] },
    choices: [[["CA", "Texas"], ["New York"], [], ["ca"]]],
  },
];

it("fans select filters as an independent DuckDB oracle counts each choice", async () => {
  const failures: string[] = [];
  let checked = 0;
  let fannedJoin = 0;
  let grouped = 0;
  const raw = Array.from({ length: N }, (_, i) => ({
    i,
    day: 1 + Math.floor(rnd() * 280),
    region: pick(REGIONS),
    cat: pick(CATS),
    st: pick(STATES),
    amount: pick(AMOUNTS),
    qty: Math.floor(rnd() * 50),
    cust: `c${Math.floor(rnd() * 60)}`,
  }));
  for (const variant of VARIANTS) {
    const n = variant.names;
    const db = await (await DuckDBInstance.create(":memory:")).connect();
    const cols = [
      ["ordered_at", "TIMESTAMPTZ"],
      [n.region, "VARCHAR"],
      [n.cat, "VARCHAR"],
      [n.st, "VARCHAR"],
      [n.amount, "DOUBLE"],
      [n.qty, "BIGINT"],
      [n.cust, "VARCHAR"],
      ...variant.extra.map((e) => [e, "VARCHAR"]),
      ["__hm_ord", "BIGINT"],
    ] as const;
    const values = raw.map(
      (r) =>
        "(TIMESTAMPTZ '2026-01-01 00:00:00+00' + INTERVAL " +
        r.day +
        " DAY, " +
        lit(r.region) +
        ", " +
        lit(r.cat) +
        ", " +
        lit(r.st) +
        ", CAST(" +
        r.amount +
        " AS DOUBLE), " +
        r.qty +
        ", " +
        lit(r.cust) +
        variant.extra.map(() => ", 'x'").join("") +
        ", " +
        r.i +
        ")",
    );
    for (const t of TABLES) {
      await db.run(`CREATE TABLE ${qi(t)} (${cols.map(([c, ty]) => `${qi(c)} ${ty}`).join(", ")})`);
      await db.run(`INSERT INTO ${qi(t)} VALUES ${values.join(", ")}`);
    }
    await db.run(
      "CREATE TABLE oracle_t (i BIGINT, ordered_at TIMESTAMPTZ, region VARCHAR, cat VARCHAR, st VARCHAR, amount DOUBLE, qty BIGINT, cust VARCHAR, st_us VARCHAR)",
    );
    await db.run(
      "INSERT INTO oracle_t VALUES " +
        raw
          .map(
            (r) =>
              "(" +
              r.i +
              ", TIMESTAMPTZ '2026-01-01 00:00:00+00' + INTERVAL " +
              r.day +
              " DAY, " +
              lit(r.region) +
              ", " +
              lit(r.cat) +
              ", " +
              lit(r.st) +
              ", CAST(" +
              r.amount +
              " AS DOUBLE), " +
              r.qty +
              ", " +
              lit(r.cust) +
              ", " +
              lit(idOf("us-states", r.st)) +
              ")",
          )
          .join(", "),
    );
    const read = async (text: string) =>
      (await db.runAndReadAll(text))
        .getRows()
        .map((row) => row.map((v) => (v === null ? null : String(v))));
    for (const relation of RELATIONS) {
      const source: SqlSource = {
        name: "t",
        relation,
        columns: cols
          .map(([name, type]) => ({
            name,
            type: type === "TIMESTAMPTZ" ? "TIMESTAMP WITH TIME ZONE" : type,
          }))
          .filter((c) => c.name !== "__hm_ord"),
      };
      for (const c of CASES) {
        const dimensions = c.dims.map((d) =>
          "time" in d
            ? { kind: "time", column: "ordered_at", grain: { unit: "month" } }
            : d.region !== undefined
              ? { kind: "region", column: n[d.logical], geo: d.region }
              : { kind: "column", column: n[d.logical] },
        );
        const params = [
          sel("f", n[c.fan.column], c.fan.geos),
          ...(c.other ?? []).map((o, k) => sel(`o${k}`, n[o.column], o.geos)),
        ];
        const query = {
          id: "q",
          source: "t",
          input: { type: "csv", path: "data/t.csv" },
          window: { range: "all_time", shift: "none", column: "ordered_at" },
          dimensions,
          groupingSets: c.sets,
          measures: MEASURES(n),
          params,
        } as unknown as PlannedQuery;
        const otherBindings = Object.fromEntries(
          (c.other ?? []).map((o, k) => [`o${k}`, o.values]),
        );
        for (const choiceSet of c.choices) {
          const label = `${variant.name} | ${relation} | ${c.name} | ${JSON.stringify(choiceSet)}`;
          const contexts = choiceSet.map(
            (f) => ({ ...base, bindings: { ...otherBindings, f } }) as ExecutionContext,
          );
          let fannedRows: (string | null)[][];
          let built: BuiltQuery | undefined;
          try {
            built = fanQuerySql(source, query, contexts);
            if (built === undefined) {
              failures.push(`${label}: not fanned`);
              continue;
            }
            if (built.text.includes("__hm_keys")) fannedJoin++;
            fannedRows = await read(printSql(built));
          } catch (e) {
            failures.push(`${label}: fanned error ${String(e).slice(0, 200)}`);
            continue;
          }
          for (const [k, ctx] of contexts.entries()) {
            const at = `${label} ctx${k}`;
            let one: (string | null)[][];
            try {
              one = await read(printSql(querySql(source, query, ctx)));
            } catch (e) {
              failures.push(`${at}: unfanned error ${String(e).slice(0, 200)}`);
              continue;
            }
            const mine = fannedRows.filter((r) => r[0] === String(k)).map((r) => r.slice(1));
            if (mine.length > 0 && JSON.stringify(mine) !== JSON.stringify(one))
              failures.push(
                at +
                  ": fanned != unfanned\n" +
                  JSON.stringify(mine).slice(0, 400) +
                  "\n" +
                  JSON.stringify(one).slice(0, 400),
              );
            if (mine.length === 0 && one.some((r) => Number(r[c.dims.length + 1]) > 0))
              failures.push(`${at}: fanned dropped a context that has rows`);
            const conds: string[] = [];
            const fv = choiceSet[k] ?? [];
            const keepSql = (col: Logical, geos: GeoId[] | undefined, vals: string[]) => {
              if (vals.length === 0) return "TRUE";
              if (geos === undefined) return `${col} IN (${vals.map(lit).join(", ")})`;
              const ids = vals.flatMap((v) => idOf("us-states", v) ?? []);
              const raws = vals.filter((v) => idOf("us-states", v) === null);
              return (
                "(" +
                [
                  ids.length ? `st_us IN (${ids.map(lit).join(", ")})` : "FALSE",
                  raws.length ? `${col} IN (${raws.map(lit).join(", ")})` : "FALSE",
                ].join(" OR ") +
                ")"
              );
            };
            conds.push(keepSql(c.fan.column, c.fan.geos, fv));
            for (const o of c.other ?? []) conds.push(keepSql(o.column, o.geos, o.values));
            const odims = c.dims.map((d) =>
              "time" in d
                ? "CAST(date_trunc('month', ordered_at AT TIME ZONE 'UTC') AS DATE)"
                : d.region !== undefined
                  ? "st_us"
                  : d.logical,
            );
            for (const d of c.dims)
              if (!("time" in d) && d.region !== undefined)
                conds.push(
                  "st_us IS NOT NULL" +
                    (notDrawnIds("us-states").length
                      ? ` AND st_us NOT IN (${notDrawnIds("us-states").map(lit).join(", ")})`
                      : ""),
                );
            const refs = odims.map((_, j) => `d${j}`);
            const oracleText =
              "SELECT " +
              [
                ...odims.map((e, j) => `${e} AS d${j}`),
                ...ORACLE_MEASURES(""),
                ...(refs.length ? [`GROUPING(${refs.join(", ")})`] : []),
              ].join(", ") +
              " FROM oracle_t WHERE " +
              conds.join(" AND ") +
              (refs.length
                ? " GROUP BY GROUPING SETS (" +
                  c.sets.map((s) => `(${s.map((j) => refs[j]).join(", ")})`).join(", ") +
                  ")"
                : "");
            const oracle = await read(oracleText);
            const nd = c.dims.length;
            const keyOf = (r: (string | null)[]) =>
              JSON.stringify([
                ...r.slice(0, nd).map((x) => (x === null ? null : String(x))),
                nd ? r[nd + 7] : null,
              ]);
            const omap = new Map(oracle.map((r) => [keyOf(r), r.slice(nd, nd + 7)]));
            const bmap = new Map(
              one.map((r) => [
                JSON.stringify([...r.slice(0, nd), nd ? r[nd + 7] : null]),
                r.slice(nd, nd + 7),
              ]),
            );
            const oracleNonEmpty = [...omap.entries()].filter(
              ([, m]) => Number(m[1]) > 0 || nd === 0,
            );
            const close = (a: string | null, b: string | null) =>
              a === null || b === null
                ? a === b
                : Math.abs(Number(a) - Number(b)) <= 1e-9 * Math.max(1, Math.abs(Number(b)));
            for (const [key, m] of oracleNonEmpty) {
              const got = bmap.get(key);
              if (got === undefined) {
                if (Number(m[1]) > 0) failures.push(`${at}: missing group ${key}`);
                continue;
              }
              if (!m.every((x, j) => close(got[j] ?? null, x)))
                failures.push(
                  at +
                    ": group " +
                    key +
                    " oracle " +
                    JSON.stringify(m) +
                    " got " +
                    JSON.stringify(got),
                );
            }
            for (const key of bmap.keys())
              if (!omap.has(key) && Number(bmap.get(key)?.[1]) > 0)
                failures.push(`${at}: extra group ${key}`);
            checked++;
          }
          const regrouped = [...choiceSet].reverse().map(
            (f) =>
              ({
                ...base,
                bindings: {
                  ...Object.fromEntries((c.other ?? []).map((_, k) => [`o${k}`, []])),
                  f,
                },
              }) as ExecutionContext,
          );
          const groups = [contexts, regrouped];
          let joinedRows: (string | null)[][];
          try {
            const joined = fanGroupsQuerySql(source, query, groups);
            if (joined === undefined) {
              failures.push(`${label}: groups not fanned`);
              continue;
            }
            joinedRows = await read(printSql(joined));
          } catch (e) {
            failures.push(`${label}: grouped error ${String(e).slice(0, 200)}`);
            continue;
          }
          for (const [k, ctx] of groups.flat().entries()) {
            const one = await read(printSql(querySql(source, query, ctx)));
            const mine = joinedRows.filter((r) => r[0] === String(k)).map((r) => r.slice(1));
            const wrong =
              mine.length > 0
                ? JSON.stringify(mine) !== JSON.stringify(one)
                : one.some((r) => Number(r[c.dims.length + 1]) > 0);
            if (wrong) failures.push(`${label} grouped ctx${k}: grouped != unfanned`);
            grouped++;
          }
        }
      }
    }
    db.closeSync();
  }
  expect(checked).toBeGreaterThan(0);
  expect(fannedJoin).toBeGreaterThan(0);
  expect(grouped).toBeGreaterThan(0);
  expect(failures.slice(0, 6)).toEqual([]);
}, 900_000);
