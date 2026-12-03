import { readFile } from "node:fs/promises";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run } from "../../src/cli/main.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, writeProject } from "./fixture.js";

afterAll(removeProjects);

const ROWS = `CREATE TABLE t (day DATE, w DECIMAL(38,18), s DECIMAL(4,1), big DECIMAL(38,0), bi BIGINT, u UUID, amount INTEGER);
INSERT INTO t VALUES
 ('2026-06-01', 1, 2.5, 12345678901234567890, 9007199254740993, 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', 1),
 ('2026-06-02', 1.000000000000000001, 2.6, 100000000000000000000, 9007199254740992, 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a12', 2),
 ('2026-06-03', 1.000000000000000001, 2.6, 1000000000000000000000, 1, NULL, 4),
 ('2026-06-04', 1.000000000000000002, NULL, 9007199254740992, 1, NULL, 8),
 ('2026-06-05', 2.5, -0.1, NULL, 1, NULL, 16),
 ('2026-06-06', 2.500000000000000001, 0.1, 12345678901234567891, 1, NULL, 32),
 ('2026-06-07', NULL, 0.1, 1, 1, NULL, 64),
 ('2026-06-08', -1.000000000000000001, 0, 1, 1, NULL, 128),
 ('2026-06-09', 0.000000000000000001, 0, 1, 1, NULL, 256)`;

const UPPER = "A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11";
const PERIOD = { asOf: "2026-06-30", range: "all_time", compare: "none" };
const RANGE = { start: "2026-06-01", end: "2026-07-01" };

type Key = string | number | boolean | null;
type Block = {
  id: string;
  value?: number | null;
  total?: number | { values: Record<string, number> };
  rows: {
    key: Key;
    keys: Key[];
    value: number;
    values: Record<string, number>;
    share?: Record<string, number>;
  }[];
  slices?: { key: Key; value: number }[];
  other?: { value: number };
};
type State = { data: { selectFilters?: { selected: string[] }[]; blocks: Block[] } };
type Segments = {
  selects: { options: { key: string }[] }[];
  states: Record<string, State>;
  picks: Record<string, { blocks: Record<string, Block[]> }>;
};
type Report = { diagnostics: { code: string; pointer?: string }[] };

let oracle: Oracle;
beforeAll(async () => {
  oracle = await Oracle.open();
  await oracle.run(ROWS);
});
afterAll(() => oracle.close());

async function sum(where: string): Promise<number> {
  const [row] = await oracle.rows(
    `SELECT CAST(coalesce(sum(amount), 0) AS INTEGER) AS n FROM t WHERE ${where}`,
  );
  return row?.n as number;
}

async function exactly(column: string, key: Key): Promise<string> {
  const [row] = await oracle.rows(`SELECT typeof(${column}) AS t FROM t LIMIT 1`);
  return `${column} = CAST('${String(key)}' AS ${String(row?.t)})`;
}

async function project(dashboard: unknown, files: Record<string, unknown> = {}) {
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Exact categories",
      timezone: "UTC",
      sources: { t: { type: "duckdb", path: "t.duckdb", table: "t" } },
      query: { columns: { t: ["w", "big", "u"] } },
    },
    "metrics/total.yaml": metric({
      type: "aggregate",
      aggregate: "sum",
      table: "t",
      column: "amount",
      time: "day",
    }),
    ...files,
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

async function build(dashboard: unknown) {
  const root = await project(dashboard);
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

function state(segments: Segments | undefined, selected: string[]) {
  return Object.values(segments?.states ?? {}).find(
    (s) => JSON.stringify(s.data.selectFilters?.[0]?.selected ?? []) === JSON.stringify(selected),
  )?.data;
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
  return JSON.parse(stdout) as {
    values: { value: number }[];
    rows: { items: { key: Record<string, Key> }[] };
  };
}

describe("DECIMAL, BIGINT and UUID categories against DuckDB", { timeout: 60_000 }, () => {
  it("groups, shares and folds Other as GROUP BY with ROLLUP does", async () => {
    const { code, segments } = await build({
      title: "D",
      period: PERIOD,
      blocks: [
        {
          type: "table",
          id: "tab",
          metrics: ["total"],
          by: ["w"],
          percentOfTotal: ["total"],
          limit: 4,
          other: true,
          totals: true,
        },
        { type: "pie", id: "pie", metric: "total", by: "w", limit: 3 },
        { type: "bar_list", id: "bl", metric: "total", by: "w", limit: 20 },
        { type: "table", id: "tbig", metrics: ["total"], by: ["big"] },
      ],
    });
    expect(code).toBe(0);
    const blocks = state(segments, [])?.blocks ?? [];
    const of = async (column: string, key: Key) =>
      sum(key === null ? `${column} IS NULL` : await exactly(column, key));
    const total = await sum("true");
    const block = (id: string) => blocks.find((b) => b.id === id);
    const [groups] = await oracle.rows(
      "SELECT count(DISTINCT coalesce(CAST(w AS VARCHAR), 'null')) AS n FROM t",
    );
    expect(block("bl")?.rows.length).toBe(groups?.n);
    for (const row of block("bl")?.rows ?? [])
      expect(row.value, String(row.key)).toBe(await of("w", row.key));
    const tab = block("tab");
    expect(typeof tab?.total === "object" ? tab.total.values.total : undefined).toBe(total);
    for (const row of tab?.rows.slice(0, 4) ?? []) {
      const own = await of("w", row.keys[0] ?? null);
      expect(row.values.total, String(row.keys[0])).toBe(own);
      expect(row.share?.total).toBeCloseTo(own / total, 12);
    }
    expect(tab?.rows.reduce((s, r) => s + (r.values.total ?? 0), 0)).toBe(total);
    const pie = block("pie");
    expect(pie?.total).toBe(total);
    for (const slice of pie?.slices ?? [])
      expect(slice.value, String(slice.key)).toBe(await of("w", slice.key));
    expect((pie?.slices ?? []).reduce((s, x) => s + x.value, 0) + (pie?.other?.value ?? 0)).toBe(
      total,
    );
    for (const row of block("tbig")?.rows ?? []) {
      expect(row.values.total, String(row.keys[0])).toBe(await of("big", row.keys[0] ?? null));
    }
  });

  for (const column of ["w", "big"]) {
    it(`sorts the categories of ${column} by exact value in tables and query, as ORDER BY does`, async () => {
      const expected = (
        await oracle.rows(
          `SELECT DISTINCT CAST(${column} AS VARCHAR) AS k, ${column} AS v FROM t ORDER BY v ASC NULLS LAST`,
        )
      ).map((row) => (row.k === null ? null : String(row.k)));
      const spelled = async (keys: Key[]) => {
        const out: (string | null)[] = [];
        for (const key of keys) {
          if (key === null) out.push(null);
          else {
            const [row] = await oracle.rows(
              `SELECT CAST(CAST('${String(key)}' AS ${column === "w" ? "DECIMAL(38,18)" : "DECIMAL(38,0)"}) AS VARCHAR) AS k`,
            );
            out.push(String(row?.k));
          }
        }
        return out;
      };
      const { code, segments } = await build({
        title: "D",
        period: PERIOD,
        blocks: [
          {
            type: "table",
            id: "t",
            metrics: ["total"],
            by: [column],
            sort: { by: column, order: "asc" },
          },
          { type: "table", id: "other", metrics: ["total"], by: ["bi"] },
        ],
      });
      expect(code).toBe(0);
      const shown = state(segments, [])?.blocks[0]?.rows.map((r) => r.keys[0] ?? null) ?? [];
      expect(await spelled(shown)).toEqual(expected);
      const root = await project({
        title: "D",
        period: PERIOD,
        blocks: [{ type: "kpi", id: "k", metric: "total" }],
      });
      const answer = await query(root, {
        metrics: ["total"],
        by: [column],
        range: RANGE,
        sort: { by: column, order: "asc" },
      });
      expect(await spelled(answer.rows.items.map((i) => i.key[column] ?? null))).toEqual(expected);
    });
  }

  it("keeps each select choice and each crossfilter pick on a DECIMAL column to its own rows", async () => {
    const select = await build({
      title: "D",
      period: PERIOD,
      filters: [{ type: "select", id: "pick", column: "w" }],
      blocks: [{ type: "kpi", id: "k", metric: "total" }],
    });
    expect(select.code).toBe(0);
    for (const option of select.segments?.selects[0]?.options ?? []) {
      expect(state(select.segments, [option.key])?.blocks[0]?.value, option.key).toBe(
        await sum(await exactly("w", option.key)),
      );
    }
    const picks = await build({
      title: "D",
      period: PERIOD,
      blocks: [
        { type: "table", id: "tw", metrics: ["total"], by: ["w"] },
        { type: "table", id: "tbi", metrics: ["total"], by: ["bi"] },
      ],
    });
    expect(picks.code).toBe(0);
    let checked = 0;
    for (const [key, pick] of Object.entries(picks.segments?.picks ?? {})) {
      const [, id, value] = JSON.parse(key) as [string, string, string | null];
      if (id !== "w" || value === null) continue;
      const other = Object.values(pick.blocks)[0]?.find((b) => b.id === "tbi");
      const shown = other?.rows.reduce((s, r) => s + (r.values.total ?? 0), 0);
      expect(shown, value).toBe(await sum(await exactly("w", value)));
      checked++;
    }
    expect(checked).toBeGreaterThan(4);
  });

  it("answers a metric filter on a DECIMAL value with that value's rows only", async () => {
    const root = await project({
      title: "D",
      period: PERIOD,
      blocks: [{ type: "kpi", id: "k", metric: "total" }],
    });
    for (const value of [2.5, "2.5", 1, "1.000000000000000001", "1.0000000000000000005"]) {
      const answer = await query(root, {
        metrics: ["total"],
        range: RANGE,
        filters: [{ column: "w", op: "eq", value }],
      });
      const [row] = await oracle.rows(
        `SELECT CAST(coalesce(sum(amount), 0) AS INTEGER) AS n FROM t WHERE CAST(w AS DECIMAL(38,19)) = CAST('${value}' AS DECIMAL(38,19))`,
      );
      expect(answer.values[0]?.value, JSON.stringify(value)).toBe(row?.n);
    }
  });

  it("keeps a UUID metric filter matching whatever the case of its literal", async () => {
    const root = await project(
      { title: "D", period: PERIOD, blocks: [{ type: "kpi", id: "k", metric: "fu" }] },
      {
        "metrics/fu.yaml": metric({
          type: "aggregate",
          aggregate: "sum",
          table: "t",
          column: "amount",
          time: "day",
          filters: [{ column: "u", op: "eq", value: UPPER }],
        }),
      },
    );
    const answer = await query(root, { metrics: ["fu"], range: RANGE });
    expect(answer.values[0]?.value).toBe(await sum(`u = '${UPPER}'`));
  });

  for (const [written, holds] of [
    ["2.55", "s = 2.55"],
    ["99999", "false"],
  ] as const) {
    it(`opens a quoted default ${written} that DECIMAL(4,1) cannot hold on no rows, and says so`, async () => {
      const { code, diagnostics, segments } = await build({
        title: "D",
        period: PERIOD,
        filters: [{ type: "select", id: "pick", column: "s", default: written }],
        blocks: [{ type: "kpi", id: "k", metric: "total" }],
      });
      expect(code).toBe(0);
      expect(diagnostics.map((d) => d.code)).toEqual(["HM4099"]);
      expect(state(segments, [written])?.blocks[0]?.value ?? 0).toBe(await sum(holds));
    });
  }

  it("treats an equivalent spelling on a DECIMAL column and an uppercase UUID as the value they hold", async () => {
    for (const [column, written, holds] of [
      ["s", "2.50", "s = 2.5"],
      ["u", UPPER, `u = '${UPPER}'`],
    ] as const) {
      const { code, diagnostics, segments } = await build({
        title: "D",
        period: PERIOD,
        filters: [{ type: "select", id: "pick", column, default: written }],
        blocks: [{ type: "kpi", id: "k", metric: "total" }],
      });
      expect(code).toBe(0);
      expect(diagnostics).toEqual([]);
      expect(state(segments, [written])?.blocks[0]?.value).toBe(await sum(holds));
    }
  });

  it("stops on an unquoted BIGINT default past 2^53", async () => {
    const { code, diagnostics } = await build(
      "title: D\nperiod: { asOf: '2026-06-30', range: all_time, compare: none }\nfilters:\n  - { type: select, id: p, column: bi, default: 9007199254740993 }\nblocks:\n  - { type: kpi, id: k, metric: total }\n",
    );
    expect(code).not.toBe(0);
    expect(diagnostics.map((d) => [d.code, d.pointer])).toEqual([["HM4098", "/filters/0/default"]]);
  });
});
