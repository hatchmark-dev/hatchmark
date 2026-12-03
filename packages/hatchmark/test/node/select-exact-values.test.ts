import { readFile } from "node:fs/promises";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, describe, expect, it } from "vitest";
import { type PageData, resolvePageState } from "../../src/compiler/page-state.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import {
  buildProject,
  checkProject,
  metric,
  Oracle,
  removeProjects,
  writeProject,
} from "./fixture.js";

afterAll(removeProjects);

type Report = { diagnostics: { code: string; severity: string; pointer?: string }[] };

const ROWS = `CREATE TYPE mood AS ENUM ('1', '1.0', 'a');
CREATE TABLE orders (day DATE, wide DECIMAL(38,18), m mood, zip VARCHAR, amount INTEGER);
INSERT INTO orders VALUES
 ('2026-06-01', 1.000000000000000001, '1', '94103', 1),
 ('2026-06-02', 1.000000000000000002, '1.0', '1.0', 2),
 ('2026-06-03', 2.5, 'a', '1000', 4),
 ('2026-06-04', 1, NULL, NULL, 8)`;

async function project(filter: string) {
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "Exact",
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
    "dashboards/d.yaml": `title: D\nperiod: { asOf: '2026-06-30', range: all_time, compare: none }\nfilters:\n  - { type: select, id: pick, ${filter} }\nblocks:\n  - { type: kpi, id: total, metric: total }\n`,
  });
  const db = await DuckDBInstance.create(path.join(root, "orders.duckdb"));
  const connection = await db.connect();
  try {
    await connection.run(ROWS);
  } finally {
    connection.closeSync();
    db.closeSync();
  }
  return root;
}

async function build(filter: string, opened: string[] | undefined = []) {
  const root = await project(filter);
  const out = path.join(root, "out");
  const { code, report } = await buildProject(root, ["--out", out]);
  const diagnostics = (report as Report).diagnostics.filter((d) => d.code !== "HM4010");
  if (code !== 0 || opened === undefined) return { code, diagnostics, page: undefined };
  const html = await readFile(path.join(out, "d", "index.html"), "utf8");
  const json = (attr: string) =>
    JSON.parse(
      html.match(
        new RegExp(`<script type="application/json" ${attr}[^>]*>(.*?)</script>`, "s"),
      )?.[1] ?? "null",
    );
  const segments = readSegments(json("data-hm-segments"));
  const states = Object.values(segments.states as Record<string, { data: PageData["data"] }>);
  const data = states
    .map((s) => s.data)
    .find((d) => JSON.stringify(d.selectFilters?.[0]?.selected) === JSON.stringify(opened));
  expect(data).toBeTruthy();
  const page = { data, segments, periods: json("data-hm-periods") } as PageData;
  return { code, diagnostics, page };
}

function kpi(page: PageData | undefined, args: [string, string][]) {
  if (page === undefined) return undefined;
  const state = resolvePageState(page, new URLSearchParams(args));
  if ("problem" in state) return state.problem;
  const block = state.data.blocks[0];
  return block?.type === "kpi" ? block.value : undefined;
}

async function oracleSum(where: string) {
  const oracle = await Oracle.open();
  try {
    await oracle.run(ROWS);
    const [row] = await oracle.rows(
      `SELECT coalesce(sum(amount), 0) AS n FROM orders WHERE ${where}`,
    );
    return row?.n;
  } finally {
    oracle.close();
  }
}

describe("select filters on exact and non-VARCHAR columns", { timeout: 60_000 }, () => {
  it("gives each exact DECIMAL value its own choice and its own rows", async () => {
    const { code, diagnostics, page } = await build("column: wide");
    expect(code).toBe(0);
    expect(diagnostics).toEqual([]);
    const keys = page?.segments?.selects?.[0]?.options.map((o) => o.key);
    expect(keys).toEqual(["1", "1.000000000000000001", "1.000000000000000002", "2.5"]);
    for (const key of keys ?? []) {
      expect(kpi(page, [["pick", key]]), key).toBe(await oracleSum(`wide = ${key}`));
    }
    const quoted = await build("column: wide, default: '1.000000000000000002'", [
      "1.000000000000000002",
    ]);
    expect(quoted.diagnostics).toEqual([]);
    expect(kpi(quoted.page, [])).toBe(await oracleSum("wide = 1.000000000000000002"));
  });

  it("compares an ENUM column as text, as its choices show it", async () => {
    const { code, diagnostics, page } = await build("column: m, default: 1", ["1"]);
    expect(code).toBe(0);
    expect(diagnostics).toEqual([]);
    expect(page?.segments?.selects?.[0]?.options.map((o) => o.value)).toEqual(["1", "1.0", "a"]);
    expect(kpi(page, [])).toBe(await oracleSum("m = '1'"));
    for (const key of ["1.0", "a"]) {
      expect(kpi(page, [["pick", key]]), key).toBe(await oracleSum(`m = '${key}'`));
    }
    const listed = await build("column: m, options: [1, a]", ["1"]);
    expect(listed.code).toBe(0);
    expect(kpi(listed.page, [])).toBe(await oracleSum("m = '1'"));
    expect(kpi(listed.page, [["pick", "a"]])).toBe(await oracleSum("m = 'a'"));
  });

  for (const [filter, pointer] of [
    ["column: m, default: 1.0", "/filters/0/default"],
    ["column: zip, options: [1.0, 1e3]", "/filters/0/options/0"],
    ["column: zip, multiple: true, options: ['1e3', 1e3]", "/filters/0/options/1"],
    ["column: wide, default: 1.000000000000000001", "/filters/0/default"],
  ] as const) {
    it(`stops check and build on a number YAML reads as other text: ${filter}`, async () => {
      const root = await project(filter);
      for (const [command, run] of [
        ["check", checkProject],
        ["build", buildProject],
      ] as const) {
        const { code, report } = await run(
          root,
          command === "build" ? ["--out", path.join(root, "out")] : [],
        );
        expect(code, command).not.toBe(0);
        expect(
          (report as Report).diagnostics
            .filter((d) => d.severity === "error")
            .map((d) => [d.code, d.pointer]),
          command,
        ).toEqual([["HM4098", pointer]]);
      }
    });
  }

  for (const [filter, pointer] of [
    ["column: zip, default: '94104'", "/filters/0/default"],
    ["column: zip, multiple: true, default: ['94103', 'zzz']", "/filters/0/default/1"],
    ["column: wide, default: 3", "/filters/0/default"],
    ["column: m, default: b", "/filters/0/default"],
  ] as const) {
    it(`warns about a default no row holds: ${filter}`, async () => {
      const { code, diagnostics } = await build(filter, undefined);
      expect(code).toBe(0);
      expect(diagnostics.map((d) => [d.code, d.severity, d.pointer])).toEqual([
        ["HM4099", "warning", pointer],
      ]);
    });
  }
});
