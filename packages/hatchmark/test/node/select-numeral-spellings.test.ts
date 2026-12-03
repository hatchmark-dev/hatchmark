import { readFile } from "node:fs/promises";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, writeProject } from "./fixture.js";

afterAll(removeProjects);

const ROWS = `CREATE TABLE orders (day DATE, wide DECIMAL(38,18), amount INTEGER);
INSERT INTO orders VALUES
 ('2026-06-01', 1.000000000000000001, 1),
 ('2026-06-02', 16, 2),
 ('2026-06-03', 2.5, 4),
 ('2026-06-03', 2.500000000000000001, 16),
 ('2026-06-04', 1, 8)`;

const PERIOD = { asOf: "2026-06-30", range: "all_time", compare: "none" };

type Report = { diagnostics: { code: string; pointer?: string }[] };
type Segments = {
  selects: { options: { key: string }[] }[];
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

async function castsExactly(text: string, type: string): Promise<boolean> {
  const [row] = await oracle.rows(
    `SELECT coalesce(CAST(CAST(TRY_CAST(${literal(text)} AS ${type}) AS DECIMAL(38,30)) AS VARCHAR) = CAST(TRY_CAST(${literal(text)} AS DECIMAL(38,30)) AS VARCHAR), FALSE) AS ok`,
  );
  return row?.ok === true;
}

async function sum(column: string, text: string, type: string): Promise<number> {
  const [row] = await oracle.rows(
    `SELECT CAST(coalesce(sum(amount), 0) AS INTEGER) AS n FROM orders WHERE ${column} = TRY_CAST(${literal(text)} AS ${type})`,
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

const DECIMAL = "DECIMAL(38,18)";
const READ = ["+2.5", "2.5E0", " 2.5 ", "002.5", "2.50", "1.000000000000000001"];
const REJECTED = ["2,5", "0x10", "inf", "", "2.5000000000000000001", "1e400"];

describe("quoted numerals on a DECIMAL(38,18) column, as DuckDB casts them", {
  timeout: 60_000,
}, () => {
  for (const written of READ) {
    it(`opens default ${JSON.stringify(written)} on the rows of the value DuckDB reads`, async () => {
      expect(await castsExactly(written, DECIMAL)).toBe(true);
      const { code, diagnostics, segments } = await build({ column: "wide", default: written });
      expect(code).toBe(0);
      expect(diagnostics).toEqual([]);
      const expected = await sum("wide", written, DECIMAL);
      expect(expected).toBeGreaterThan(0);
      expect(opened(segments, written)).toBe(expected);
    });
  }

  for (const written of REJECTED) {
    it(`opens default ${JSON.stringify(written)}, which DuckDB rounds or cannot cast, on no rows with HM4099`, async () => {
      expect(await castsExactly(written, DECIMAL)).toBe(false);
      const { code, diagnostics, segments } = await build({ column: "wide", default: written });
      expect(code).toBe(0);
      expect(diagnostics.map((d) => [d.code, d.pointer])).toEqual([
        ["HM4099", "/filters/0/default"],
      ]);
      expect(opened(segments, written) ?? 0).toBe(0);
    });
  }

  it("warns with HM4028 for exactly the listed options DuckDB rounds or cannot cast", async () => {
    const listed = [...READ, ...REJECTED.filter((text) => text !== "")];
    const { code, diagnostics, segments } = await build({ column: "wide", options: listed });
    expect(code).toBe(0);
    const unread: string[] = [];
    for (const text of listed) if (!(await castsExactly(text, DECIMAL))) unread.push(text);
    expect(diagnostics.map((d) => [d.code, d.pointer])).toEqual(
      unread.map((text) => ["HM4028", `/filters/0/options/${listed.indexOf(text)}`]),
    );
    for (const text of listed)
      expect(opened(segments, text) ?? 0, JSON.stringify(text)).toBe(
        unread.includes(text) ? 0 : await sum("wide", text, DECIMAL),
      );
  });
});
