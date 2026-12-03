import { readFile } from "node:fs/promises";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, describe, expect, it } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { type PageData, resolvePageState } from "../../src/compiler/page-state.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, writeProject } from "./fixture.js";

afterAll(removeProjects);

type Diagnostics = { diagnostics: { code: string; severity: string; pointer?: string }[] };

describe("a select default on a text column against DuckDB", { timeout: 60_000 }, () => {
  const ROWS = `CREATE TABLE orders (day DATE, txt VARCHAR, n INTEGER, amount INTEGER, status VARCHAR);
INSERT INTO orders VALUES
 ('2026-06-29','1',1,1,'paid'),
 ('2026-06-29','01',2,2,'paid'),
 ('2026-06-24',' 1',1,4,'other'),
 ('2026-06-19','1 ',2,8,'paid'),
 ('2026-06-29','a',3,16,'paid'),
 ('2026-06-29','A',3,32,'paid'),
 ('2026-06-29',NULL,NULL,64,'paid'),
 ('2026-05-29','1',1,128,'paid');
CREATE TYPE spelling AS ENUM ('1', '01', ' 1', '1 ', 'a', 'A');
ALTER TABLE orders ADD COLUMN e spelling;
UPDATE orders SET e = txt;
ALTER TABLE orders ADD COLUMN wide DECIMAL(38,18);
UPDATE orders SET wide = CASE n WHEN 1 THEN 1.000000000000000001 WHEN 2 THEN 1.000000000000000002 WHEN 3 THEN 2.5 END;
UPDATE orders SET wide = 1 WHERE txt = '1 '`;
  const WITHOUT_LETTERS = "UPDATE orders SET txt = NULL WHERE txt IN ('a', 'A')";

  const dashboard = (column: string, value: number, multiple: boolean) => ({
    title: "Oracle",
    period: { asOf: "2026-06-30", range: "last_30_days", compare: "none" },
    filters: [
      { type: "select", id: "pick", column, default: multiple ? [value] : value, multiple },
      {
        type: "period",
        id: "period",
        options: ["last_30_days", "last_7_days"],
        default: "last_30_days",
        custom: false,
      },
      { type: "segment", id: "seg", segments: ["paid"] },
    ],
    blocks: [{ type: "kpi", id: "total", metric: "total" }],
  });

  async function page(
    column: string,
    multiple: boolean,
    filters: Record<string, unknown>[] = [],
  ): Promise<PageData> {
    const { root } = await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "Oracle",
        timezone: "UTC",
        sources: { orders: { type: "duckdb", path: "orders.duckdb", table: "orders" } },
      },
      "dashboards/d.yaml": dashboard(column, 1, multiple),
      "segments/paid.yaml": {
        label: "Paid",
        filters: [{ column: "status", op: "eq", value: "paid" }],
      },
      "metrics/total.yaml": metric({
        type: "aggregate",
        aggregate: "sum",
        table: "orders",
        column: "amount",
        time: "day",
        filters,
      }),
    });
    const db = await DuckDBInstance.create(path.join(root, "orders.duckdb"));
    const connection = await db.connect();
    try {
      await connection.run(ROWS);
      if (filters.length > 0) await connection.run(WITHOUT_LETTERS);
    } finally {
      connection.closeSync();
      db.closeSync();
    }
    const out = path.join(root, "out");
    const built = await buildProject(root, ["--out", out]);
    expect(built.code, JSON.stringify(built.report)).toBe(0);
    const html = await readFile(path.join(out, "d", "index.html"), "utf8");
    const json = (attr: string) =>
      JSON.parse(
        html.match(
          new RegExp(`<script type="application/json" ${attr}[^>]*>(.*?)</script>`, "s"),
        )?.[1] ?? "null",
      );
    const segments = readSegments(json("data-hm-segments"));
    expect(segments).toBeTruthy();
    const states = Object.values(segments.states as Record<string, { data: PageData["data"] }>);
    const data = states.map((s) => s.data).find((d) => d.selectFilters?.[0]?.selected?.[0] === "1");
    expect(data).toBeTruthy();
    return { data, segments, periods: json("data-hm-periods") } as PageData;
  }

  function kpi(data: PageData, args: [string, string][]) {
    const state = resolvePageState(data, new URLSearchParams(args));
    expect(state).not.toHaveProperty("problem");
    if ("problem" in state) return undefined;
    const block = state.data.blocks[0];
    return block?.type === "kpi" ? block.value : undefined;
  }

  async function sum(oracle: Oracle, where: string, days: number, paid: boolean) {
    const [row] = await oracle.rows(
      `SELECT coalesce(sum(amount), 0) AS n FROM orders WHERE (${where}) AND day BETWEEN DATE '2026-06-30' - ${days - 1} AND DATE '2026-06-30'${paid ? " AND status = 'paid'" : ""}`,
    );
    return row?.n;
  }

  const quoted = (s: string) => `'${s.replaceAll("'", "''")}'`;

  it("opens on the written value and resolves exact URL strings across periods and segments", async () => {
    const oracle = await Oracle.open();
    try {
      await oracle.run(ROWS);
      for (const column of ["txt", "e", "n"]) {
        const text = column !== "n";
        const data = await page(column, true);
        expect(kpi(data, [])).toBe(
          await sum(oracle, text ? `${column} = '1'` : "n = 1", 30, false),
        );
        const picks = text
          ? [["01"], [" 1"], ["1 "], ["a"], ["A"], ["1", "01"], []]
          : [["1"], ["2"], ["1", "2"], []];
        for (const chosen of picks) {
          for (const [days, paid] of [
            [30, false],
            [7, true],
          ] as const) {
            const args: [string, string][] = [
              ["period", days === 7 ? "last_7_days" : "last_30_days"],
              ["seg", paid ? "paid" : ""],
            ];
            if (chosen.length === 0) args.push(["pick", ""]);
            for (const x of chosen) args.push(["pick", x]);
            const where =
              chosen.length === 0
                ? "true"
                : `${column} IN (${chosen.map((x) => (text ? quoted(x) : x)).join(", ")})`;
            expect(kpi(data, args), JSON.stringify(args)).toBe(
              await sum(oracle, where, days, paid),
            );
          }
        }
      }
    } finally {
      oracle.close();
    }
  });

  it("keeps each exact DECIMAL value its own choice across periods, segments and sets", async () => {
    const oracle = await Oracle.open();
    try {
      await oracle.run(ROWS);
      const data = await page("wide", true);
      const held = await oracle.rows(
        "SELECT DISTINCT CAST(wide AS VARCHAR) AS v FROM orders WHERE wide IS NOT NULL ORDER BY wide",
      );
      const exact = held.map((row) => String(row.v).replace(/\.?0+$/, ""));
      expect(exact).toEqual(["1", "1.000000000000000001", "1.000000000000000002", "2.5"]);
      expect(data.segments?.selects?.[0]?.options.map((o) => o.key)).toEqual([
        "1",
        "1.000000000000000001",
        "1.000000000000000002",
        "2.5",
      ]);
      expect(kpi(data, [["pick", "1"]])).toBe(await sum(oracle, "wide = 1", 30, false));
      for (const chosen of [
        ["1.000000000000000001"],
        ["1.000000000000000002"],
        ["1", "1.000000000000000001"],
        ["1.000000000000000001", "1.000000000000000002", "2.5"],
        [],
      ]) {
        for (const [days, paid] of [
          [30, false],
          [7, true],
        ] as const) {
          const args: [string, string][] = [
            ["period", days === 7 ? "last_7_days" : "last_30_days"],
            ["seg", paid ? "paid" : ""],
          ];
          if (chosen.length === 0) args.push(["pick", ""]);
          for (const x of chosen) args.push(["pick", x]);
          const where = chosen.length === 0 ? "true" : `wide IN (${chosen.join(", ")})`;
          expect(kpi(data, args), JSON.stringify(args)).toBe(await sum(oracle, where, days, paid));
        }
      }
    } finally {
      oracle.close();
    }
  });

  it("keeps a metric's in predicate on a text column equal to its eq predicate", async () => {
    const eq = await page("n", false, [{ column: "txt", op: "eq", value: 1 }]);
    const among = await page("n", false, [{ column: "txt", op: "in", values: [1] }]);
    const oracle = await Oracle.open();
    try {
      await oracle.run(ROWS);
      await oracle.run(WITHOUT_LETTERS);
      const expected = await sum(oracle, "n = 1 AND txt = 1", 30, false);
      expect(kpi(eq, [])).toBe(expected);
      expect(kpi(among, [])).toBe(expected);
    } finally {
      oracle.close();
    }
  });
});

describe("a select default written as a number that reads as other text", {
  timeout: 60_000,
}, () => {
  const ZIPS = [
    "94103",
    "94103.0",
    "1.0",
    "1",
    "1e3",
    "1000",
    "1.50",
    "1.5",
    "SW1A 1AA",
    "-0",
    "0",
  ];

  for (const [filter, pointer] of [
    ["default: 94103.0", "/filters/0/default"],
    ["default: 1.0", "/filters/0/default"],
    ["default: 1e3", "/filters/0/default"],
    ["default: 1.50", "/filters/0/default"],
    ["default: -0", "/filters/0/default"],
    ["default: 1e21", "/filters/0/default"],
    ["multiple: true, default: [1000, 1e3]", "/filters/0/default/1"],
    ["options: ['1.0', '1'], default: 1.0", "/filters/0/default"],
    ["options: [1.0, 1e3]", "/filters/0/options/0"],
    ["multiple: true, options: ['1e3', 1e3]", "/filters/0/options/1"],
  ] as const) {
    it(`stops check and build for ${filter}`, async () => {
      const { root } = await writeProject({
        "hatchmark.yaml": {
          ...PROJECT_DEFAULTS,
          name: "Zips",
          timezone: "UTC",
          sources: { orders: { type: "csv", path: "orders.csv" } },
        },
        "orders.csv": `day,zip,amount\n${ZIPS.map((z, i) => `2026-04-10,${JSON.stringify(z)},${2 ** i}`).join("\n")}\n`,
        "metrics/revenue.yaml": metric({
          type: "aggregate",
          table: "orders",
          aggregate: "sum",
          column: "amount",
          time: "day",
        }),
        "dashboards/d.yaml": `title: D\nperiod: { asOf: '2026-04-18', range: all_time, compare: none }\nfilters:\n  - { type: select, id: zip, column: zip, ${filter} }\nblocks:\n  - { type: kpi, id: revenue, metric: revenue }\n`,
      });
      for (const command of ["check", "build"]) {
        let stdout = "";
        const code = await cli([command, "--json", "--cwd", root], {
          stdout: (text) => {
            stdout += text;
          },
          stderr: () => {},
          cwd: root,
          env: {},
          stdoutIsTTY: false,
          isAgent: async () => false,
        });
        const report = JSON.parse(stdout.trim().split("\n").pop() ?? "null") as Diagnostics;
        const errors = report.diagnostics.filter((d) => d.severity === "error");
        expect(code, command).not.toBe(0);
        expect(
          errors.map((d) => [d.code, d.pointer]),
          command,
        ).toEqual([["HM4098", pointer]]);
      }
    });
  }
});
