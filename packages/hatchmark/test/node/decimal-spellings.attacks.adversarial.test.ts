import { readFile } from "node:fs/promises";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run } from "../../src/cli/main.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, writeProject } from "./fixture.js";
import { plain, units } from "./numerals.oracle.js";

afterAll(removeProjects);

const ROWS = `CREATE TABLE t (day DATE, w DECIMAL(38,18), s DECIMAL(4,1), big DECIMAL(38,0), bi BIGINT, n INTEGER, amount INTEGER);
INSERT INTO t VALUES
 ('2026-06-01', 1, 2.5, 12345678901234567890, 9007199254740993, 2, 1),
 ('2026-06-02', 1.000000000000000001, 2.6, 100000000000000000000, 9007199254740992, 16, 2),
 ('2026-06-03', 1.000000000000000001, 2.6, 1000000000000000000000, 1, 3, 4),
 ('2026-06-04', 1.000000000000000002, NULL, 9007199254740992, 1, NULL, 8),
 ('2026-06-05', 2.5, -0.1, NULL, 1, 2, 16),
 ('2026-06-06', 2.500000000000000001, 0.1, 12345678901234567891, 1, -2, 32),
 ('2026-06-07', NULL, 0.1, 1, 1, 0, 64),
 ('2026-06-08', -1.000000000000000001, 0, 1, 1, 1, 128),
 ('2026-06-09', 0.000000000000000001, 0, 1, 2, 2, 256)`;

const PERIOD = { asOf: "2026-06-30", range: "all_time", compare: "none" };
const RANGE = { start: "2026-06-01", end: "2026-07-01" };

const RADIX = [
  "0x10",
  "0X10",
  "0b10000",
  "0b1",
  "0x1_0",
  "0x10e1",
  "-0x10",
  "+0x10",
  "0x_10",
  "0x10_",
  "0o7",
  "0x1.8",
  " 0x10 ",
  "0x80000000",
  "0x0",
  "0b1e1",
  "0x8000000000000000",
  "0x7fffffff",
];

const ODD = [
  "2",
  "+2",
  " 2 ",
  "2.0",
  "2E0",
  "2e+0",
  "20e-1",
  "002",
  "-0",
  "0",
  "\t2\t",
  "\n2",
  "2 ",
  "2.5",
  "2.50",
  "1_0",
  "1__0",
  "_1",
  "1_",
  "1._5",
  "1.5_0",
  "1_0.5",
  "+-2",
  "--2",
  "2e",
  "e2",
  ".",
  "-.",
  "1.e1",
  "1.",
  ".5",
  "0e0",
  "1e1_0",
  "1,0",
  "inf",
  "nan",
  "",
  " ",
  "abc",
  "4",
  "8.000",
  "128e0",
  "2147483648",
  "9223372036854775808",
  "9007199254740993",
  "9007199254740993.0",
  "9007199254740993.5",
  "1e2",
  "2.55",
  "999.9",
  "999.95",
  "99999",
  "1e3",
];

const EXTRA = process.env.HM_SWEEP === "full" ? [...RADIX, ...ODD] : RADIX;

const SPELLINGS: Record<
  string,
  { type: string; scale: number; precision?: number; values: string[] }
> = {
  s: {
    type: "DECIMAL(4,1)",
    scale: 1,
    precision: 4,
    values: [
      "2.5",
      "+2.5",
      " 2.5 ",
      "2.50",
      "2.5E0",
      "25e-1",
      "002.5",
      "+0.10",
      "-.1",
      "-0",
      "0.00",
      ".5",
      "2.55",
      "2.56",
      "999.9",
      "999.95",
      "99999",
      "1e3",
      "1e-38",
      "5e-2",
      "2,5",
      "0x10",
      "inf",
      "nan",
      "abc",
      "2.5000000000000000001",
      ...EXTRA,
    ],
  },
  big: {
    type: "DECIMAL(38,0)",
    scale: 0,
    precision: 38,
    values: [
      "1e+21",
      "1E21",
      "12345678901234567890",
      "12345678901234567890.0",
      "12345678901234567890.5",
      " 1 ",
      "1.0",
      "+1",
      "1.5",
      "1e38",
      "12345678901234567890123456789012345678.1",
    ],
  },
  w: {
    type: "DECIMAL(38,18)",
    scale: 18,
    precision: 38,
    values: [
      "1.000000000000000001",
      "+1.000000000000000001",
      "1.0000000000000000010",
      "1.0000000000000000015",
      "1e-18",
      "1e-19",
      "2.5e0",
    ],
  },
  bi: {
    type: "BIGINT",
    scale: 0,
    values: [
      "1",
      "+1",
      " 1 ",
      "1.0",
      "1E0",
      "1.5",
      "0x1",
      "9007199254740993",
      "9.007199254740993e15",
      "9223372036854775808",
      "2,5",
      ...EXTRA,
    ],
  },
  n: {
    type: "INTEGER",
    scale: 0,
    values: [
      "2",
      "+2",
      "2.0",
      "2E0",
      " 2 ",
      "-2",
      "-2.0",
      "2.5",
      "0x10",
      "0b10000",
      "0X1_0",
      "",
      "16",
      "1.6e1",
      "2147483648",
      "inf",
      ...EXTRA,
    ],
  },
};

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

async function expected(column: string, text: string): Promise<number> {
  const { type, scale, precision } = SPELLINGS[column] ?? { type: "", scale: 0 };
  const [parsed] = await oracle.rows(
    `SELECT TRY_CAST(${literal(text)} AS ${type}) IS NOT NULL AS ok`,
  );
  const value = units(text, scale, precision === undefined);
  if (parsed?.ok !== true || value === undefined) return 0;
  if (precision !== undefined && (value < 0n ? -value : value) >= 10n ** BigInt(precision))
    return 0;
  const [row] = await oracle.rows(
    `SELECT CAST(coalesce(sum(amount), 0) AS INTEGER) AS n FROM t WHERE ${column} = CAST(${literal(plain(value, scale))} AS ${type})`,
  );
  return row?.n as number;
}

async function project(dashboard: unknown) {
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Spellings",
      timezone: "UTC",
      sources: { t: { type: "duckdb", path: "t.duckdb", table: "t" } },
      query: { columns: { t: Object.keys(SPELLINGS) } },
    },
    "metrics/total.yaml": metric({
      type: "aggregate",
      aggregate: "sum",
      table: "t",
      column: "amount",
      time: "day",
    }),
    "dashboards/d.yaml": dashboard,
  });
  const db = await DuckDBInstance.create(path.join(root, "t.duckdb"));
  const connection = await db.connect();
  try {
    await connection.run(ROWS);
  } finally {
    connection.closeSync();
    db.closeSync();
  }
  return root;
}

async function build(filter: Record<string, unknown>) {
  const root = await project({
    title: "D",
    period: PERIOD,
    filters: [{ type: "select", id: "pick", ...filter }],
    blocks: [{ type: "kpi", id: "k", metric: "total" }],
  });
  const out = path.join(root, "out");
  const { code, report } = await buildProject(root, ["--out", out]);
  const diagnostics = (report as Report).diagnostics.filter(
    (d) => d.code !== "HM4010" && d.code !== "HM4026",
  );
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

async function query(root: string, asked: unknown) {
  let stdout = "";
  await run(["query", "--query", JSON.stringify(asked), "--cwd", root, "--json"], {
    stdout: (text) => {
      stdout += text;
    },
    stderr: () => {},
    cwd: root,
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return JSON.parse(stdout) as { values?: { value: number }[]; diagnostics?: unknown };
}

describe("a quoted number selects rows exactly when DuckDB reads it and the column holds it without rounding (HM_SWEEP=full for every odd spelling)", {
  timeout: 300_000,
}, () => {
  for (const column of Object.keys(SPELLINGS)) {
    const values = [...new Set(SPELLINGS[column]?.values ?? [])];

    it(`answers eq and neq query filters on ${column} for every spelling`, async () => {
      const root = await project({
        title: "D",
        period: PERIOD,
        blocks: [{ type: "kpi", id: "k", metric: "total" }],
      });
      const [all] = await oracle.rows("SELECT CAST(sum(amount) AS INTEGER) AS v FROM t");
      for (const value of values) {
        const want = await expected(column, value);
        const eq = await query(root, {
          metrics: ["total"],
          range: RANGE,
          filters: [{ column, op: "eq", value }],
        });
        const neq = await query(root, {
          metrics: ["total"],
          range: RANGE,
          filters: [{ column, op: "neq", value }],
        });
        expect(
          [eq.values?.[0]?.value ?? eq.diagnostics, neq.values?.[0]?.value ?? neq.diagnostics],
          JSON.stringify(value),
        ).toEqual([want, (all?.v as number) - want]);
      }
    });

    it(`opens a select default on ${column} on exactly those rows, with HM4099 only when none`, async () => {
      const wrong: unknown[] = [];
      for (const value of values) {
        const want = await expected(column, value);
        const { code, diagnostics, segments } = await build({ column, default: value });
        const got = [code, opened(segments, value) ?? 0, diagnostics.map((d) => d.code)];
        const exp = [0, want, want === 0 ? ["HM4099"] : []];
        if (JSON.stringify(got) !== JSON.stringify(exp)) wrong.push({ value, got, exp });
      }
      expect(wrong).toEqual([]);
    });

    it(`flags exactly the options on ${column} that select no row, with HM4028`, async () => {
      const usable = values.filter((value) => value.trim() !== "");
      for (let at = 0; at < usable.length; at += 40) {
        const listed = usable.slice(at, at + 40);
        const { code, diagnostics, segments } = await build({ column, options: listed });
        expect(code, JSON.stringify(diagnostics)).toBe(0);
        const none: string[] = [];
        for (const value of listed) {
          const want = await expected(column, value);
          if (want === 0) none.push(value);
          expect(opened(segments, value) ?? 0, JSON.stringify(value)).toBe(want);
        }
        expect(
          diagnostics.map((d) => [d.code, listed[Number(d.pointer?.split("/").pop())]]),
        ).toEqual(none.map((value) => ["HM4028", value]));
      }
    });
  }
});
