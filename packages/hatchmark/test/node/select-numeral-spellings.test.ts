import { readFile } from "node:fs/promises";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, writeProject } from "./fixture.js";
import { plain, units } from "./numerals.oracle.js";

afterAll(removeProjects);

const WIDE_INTEGER = "12345678901234567890123456789012345678";

const ROWS = `CREATE TABLE orders (day DATE, narrow DECIMAL(4,1), whole DECIMAL(38,0), wide DECIMAL(38,18), n INTEGER, b BIGINT, h HUGEINT, amount INTEGER);
INSERT INTO orders VALUES
 ('2026-06-01', 0, ${WIDE_INTEGER}, 1.000000000000000001, 2, 2, 2, 1),
 ('2026-06-02', 2.5, 1, 16, 16, 16, 16, 2),
 ('2026-06-03', 2.6, 2, 2.5, 3, 3, 100000000000000000000000000000000000000, 4),
 ('2026-06-04', 0.1, 3, 2.500000000000000001, 2, 9007199254740993, 2, 16),
 ('2026-06-05', 1, 0, 0, 0, 0, 0, 8)`;

const PERIOD = { asOf: "2026-06-30", range: "all_time", compare: "none" };

type Report = { diagnostics: { code: string; pointer?: string }[] };
type Segments = {
  states: Record<
    string,
    { data: { selectFilters?: { selected: string[] }[]; blocks: { value?: number | null }[] } }
  >;
};

let oracle: Oracle;
beforeAll(async () => {
  oracle = await Oracle.open();
  await oracle.run(ROWS);
});
afterAll(() => oracle.close());

const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;

const COLUMNS = {
  narrow: { type: "DECIMAL(4,1)", scale: 1, precision: 4 },
  whole: { type: "DECIMAL(38,0)", scale: 0, precision: 38 },
  wide: { type: "DECIMAL(38,18)", scale: 18, precision: 38 },
  n: { type: "INTEGER", scale: 0, precision: undefined },
  b: { type: "BIGINT", scale: 0, precision: undefined },
  h: { type: "HUGEINT", scale: 0, precision: undefined },
} as const;
type Column = keyof typeof COLUMNS;

const COMMON = [
  "2",
  "+2",
  "2.0",
  "2E0",
  " 2 ",
  "2.5",
  "+2.5",
  "2.5E0",
  " 2.5 ",
  "002.5",
  "25e-1",
  ".5",
  "0",
  "-0",
  "0.00",
  "1.5_0",
  "2,5",
  "0x10",
  "0X10",
  "0b10000",
  "0x1_0",
  "-0x10",
  "0x10e1",
  "inf",
  "",
  "1e-38",
  "5e-2",
  "1e-400",
  "1e400",
  "1e38",
  `2.${"0".repeat(38)}1`,
  `${WIDE_INTEGER}.1`,
];

const SPELLINGS: Record<Column, string[]> = {
  narrow: [...COMMON, "0.1", "0.10", "999.9", "999.95", "99999", "1e3"],
  whole: [...COMMON, WIDE_INTEGER, `${WIDE_INTEGER}.0`, `${WIDE_INTEGER}e0`, "1.0", "1e+0"],
  wide: [
    ...COMMON,
    "1.000000000000000001",
    "2.500000000000000001",
    "2.5000000000000000001",
    "16e0",
  ],
  n: [...COMMON, "16", "2147483647", "2147483648"],
  b: [...COMMON, "9007199254740993", "9223372036854775808"],
  h: [
    ...COMMON,
    "1e38",
    "100000000000000000000000000000000000000.0",
    "170141183460469231731687303715884105728",
  ],
};

async function expected(column: Column, text: string): Promise<number> {
  const { type, scale, precision } = COLUMNS[column];
  const [parsed] = await oracle.rows(
    `SELECT TRY_CAST(${literal(text)} AS ${type}) IS NOT NULL AS ok`,
  );
  const value = units(text, scale, precision === undefined);
  if (parsed?.ok !== true || value === undefined) return 0;
  if (precision !== undefined && (value < 0n ? -value : value) >= 10n ** BigInt(precision))
    return 0;
  const [row] = await oracle.rows(
    `SELECT CAST(coalesce(sum(amount), 0) AS INTEGER) AS n FROM orders WHERE ${column} = CAST(${literal(plain(value, scale))} AS ${type})`,
  );
  return row?.n as number;
}

async function build(filter: Record<string, unknown>) {
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Spellings",
      timezone: "UTC",
      sources: { orders: { type: "duckdb", path: "orders.duckdb", table: "orders" } },
    },
    "metrics/total.yaml": metric({
      type: "aggregate",
      aggregate: "sum",
      table: "orders",
      column: "amount",
      time: "day",
    }),
    "dashboards/d.yaml": {
      title: "D",
      period: PERIOD,
      filters: [{ type: "select", id: "pick", ...filter }],
      blocks: [{ type: "kpi", id: "total", metric: "total" }],
    },
  });
  const db = await DuckDBInstance.create(path.join(root, "orders.duckdb"));
  const connection = await db.connect();
  try {
    await connection.run(ROWS);
  } finally {
    connection.closeSync();
    db.closeSync();
  }
  const out = path.join(root, "out");
  const { code, report } = await buildProject(root, ["--out", out]);
  const diagnostics = (report as Report).diagnostics.filter((d) => d.code !== "HM4010");
  if (code !== 0) return { code, diagnostics, segments: undefined };
  const html = await readFile(path.join(out, "d", "index.html"), "utf8");
  const raw = html.match(
    /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s,
  )?.[1];
  return {
    code,
    diagnostics,
    segments:
      raw === undefined ? undefined : (readSegments(JSON.parse(raw)) as unknown as Segments),
  };
}

function opened(segments: Segments | undefined, selected: string) {
  return Object.values(segments?.states ?? {}).find(
    (s) => JSON.stringify(s.data.selectFilters?.[0]?.selected) === JSON.stringify([selected]),
  )?.data.blocks[0]?.value;
}

describe("quoted numerals select the rows of the value they spell, or none", {
  timeout: 120_000,
}, () => {
  it("reads +2, 2.0, 2E0 and ' 2 ' as 2 on INTEGER, BIGINT and HUGEINT columns", async () => {
    for (const column of ["n", "b", "h"])
      for (const written of ["+2", "2.0", "2E0", " 2 "]) {
        const { code, diagnostics, segments } = await build({ column, default: written });
        expect(code, `${column} ${JSON.stringify(written)}`).toBe(0);
        expect(diagnostics, `${column} ${JSON.stringify(written)}`).toEqual([]);
        expect(opened(segments, written), `${column} ${JSON.stringify(written)}`).toBe(
          column === "b" ? 1 : 17,
        );
      }
  });

  it("opens 1e-38 on DECIMAL(4,1) on no rows with HM4099, though DuckDB casts it to 0.0", async () => {
    const { code, diagnostics, segments } = await build({ column: "narrow", default: "1e-38" });
    expect(code).toBe(0);
    expect(diagnostics.map((d) => [d.code, d.pointer])).toEqual([["HM4099", "/filters/0/default"]]);
    expect(opened(segments, "1e-38") ?? 0).toBe(0);
    expect(opened((await build({ column: "narrow", default: "0" })).segments, "0")).toBe(1);
  });

  it("reads hexadecimal and binary literals on integer columns as DuckDB does, and on no DECIMAL", async () => {
    for (const [column, written] of [
      ["n", "0x10"],
      ["b", "0b10000"],
    ] as const) {
      const opening = await build({ column, default: written });
      const listing = await build({ column, options: ["2", written] });
      expect([opening.code, listing.code], written).toEqual([0, 0]);
      expect([opening.diagnostics, listing.diagnostics], written).toEqual([[], []]);
      expect(
        [opened(opening.segments, written), opened(listing.segments, written)],
        written,
      ).toEqual([2, 2]);
    }
    const decimal = await build({ column: "wide", default: "0x10" });
    expect(decimal.code).toBe(0);
    expect(decimal.diagnostics.map((d) => [d.code, d.pointer])).toEqual([
      ["HM4099", "/filters/0/default"],
    ]);
    expect(opened(decimal.segments, "0x10") ?? 0).toBe(0);
  });

  it("flags a 38-digit integer with a fraction on DECIMAL(38,0), and keeps the integer's rows", async () => {
    const listed = [`${WIDE_INTEGER}.1`, WIDE_INTEGER];
    const { code, diagnostics, segments } = await build({ column: "whole", options: listed });
    expect(code).toBe(0);
    expect(diagnostics.map((d) => [d.code, d.pointer])).toEqual([
      ["HM4028", "/filters/0/options/0"],
    ]);
    expect(listed.map((text) => opened(segments, text) ?? 0)).toEqual([0, 1]);
  });

  for (const column of Object.keys(COLUMNS) as Column[]) {
    const { type } = COLUMNS[column];
    it(`opens each quoted default on ${type} on exactly the rows of its value, with HM4099 when none`, async () => {
      const wrong: unknown[] = [];
      for (const written of SPELLINGS[column]) {
        const want = await expected(column, written);
        const { code, diagnostics, segments } = await build({ column, default: written });
        const got = {
          code,
          rows: opened(segments, written) ?? 0,
          diagnostics: diagnostics.map((d) => d.code),
        };
        const exp = { code: 0, rows: want, diagnostics: want === 0 ? ["HM4099"] : [] };
        if (JSON.stringify(got) !== JSON.stringify(exp)) wrong.push({ written, got, exp });
      }
      expect(wrong).toEqual([]);
    });

    it(`flags exactly the listed options on ${type} that select no row, with HM4028`, async () => {
      const listed = [...new Set(SPELLINGS[column].filter((text) => text !== ""))];
      const { code, diagnostics, segments } = await build({ column, options: listed });
      expect(code, JSON.stringify(diagnostics)).toBe(0);
      const none: string[] = [];
      for (const text of listed) {
        const want = await expected(column, text);
        if (want === 0) none.push(text);
        expect(opened(segments, text) ?? 0, JSON.stringify(text)).toBe(want);
      }
      expect(
        diagnostics
          .filter((d) => d.code !== "HM4026")
          .map((d) => [d.code, listed[Number(d.pointer?.split("/").pop())]]),
      ).toEqual(none.map((text) => ["HM4028", text]));
    });
  }
});
