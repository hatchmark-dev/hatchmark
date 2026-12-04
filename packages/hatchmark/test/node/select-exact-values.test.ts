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
CREATE TABLE orders (day DATE, wide DECIMAL(38,18), m mood, zip VARCHAR, uid UUID, amount INTEGER);
INSERT INTO orders VALUES
 ('2026-06-01', 1.000000000000000001, '1', '94103', NULL, 1),
 ('2026-06-02', 1.000000000000000002, '1.0', '1.0', NULL, 2),
 ('2026-06-03', 2.5, 'a', '1000', NULL, 4),
 ('2026-06-03', 2.500000000000000001, 'a', '1', 'a99bad5a-4546-4c50-a9f5-570b27bc3a46', 16),
 ('2026-06-04', 1, NULL, NULL, 'a99bad5a-4546-4c50-a9f5-570b27bc3a47', 8)`;

const UUID_SEGMENT = {
  label: "One customer",
  filters: [{ column: "uid", op: "eq", value: "A99BAD5A-4546-4C50-A9F5-570B27BC3A46" }],
};

async function project(filter: string, segment = false) {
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
    "dashboards/d.yaml": `title: D\nperiod: { asOf: '2026-06-30', range: all_time, compare: none }\nfilters:\n  - { type: select, id: pick, ${filter} }\n${segment ? "  - { type: segment, id: seg, segments: [one] }\n" : ""}blocks:\n  - { type: kpi, id: total, metric: total }\n`,
    ...(segment ? { "segments/one.yaml": UUID_SEGMENT } : {}),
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

async function build(filter: string, opened: string[] | undefined = [], segment = false) {
  const root = await project(filter, segment);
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
    expect(keys).toEqual([
      "1",
      "1.000000000000000001",
      "1.000000000000000002",
      "2.5",
      "2.500000000000000001",
    ]);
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

  it("matches a DECIMAL default or option by value, whatever its spelling", async () => {
    const opened = await build("column: wide, default: '1.000'", ["1.000"]);
    expect(opened.diagnostics).toEqual([]);
    expect(kpi(opened.page, [])).toBe(await oracleSum("wide = 1"));
    const listed = await build("column: wide, options: ['2.50', 1]", ["2.50"]);
    expect(listed.diagnostics).toEqual([]);
    expect(kpi(listed.page, [])).toBe(await oracleSum("wide = 2.5"));
    expect(kpi(listed.page, [["pick", "1"]])).toBe(await oracleSum("wide = 1"));
  });

  it("matches no row for a fraction on an integer column instead of rounding it", async () => {
    const { diagnostics, page } = await build("column: amount, default: 1.5", ["1.5"]);
    expect(diagnostics.map((d) => d.code)).toEqual(["HM4099"]);
    expect(kpi(page, [])).toBe(await oracleSum("amount = 1.5"));
  });

  it("keeps a segment on a UUID column comparing as UUID, beside a select on it", async () => {
    const { code, page } = await build("column: uid", [], true);
    expect(code).toBe(0);
    const one = "uid = 'A99BAD5A-4546-4C50-A9F5-570B27BC3A46'";
    expect(kpi(page, [["seg", "one"]])).toBe(await oracleSum(one));
    const key = "a99bad5a-4546-4c50-a9f5-570b27bc3a47";
    expect(kpi(page, [["pick", key]])).toBe(await oracleSum(`uid = '${key}'`));
    expect(
      kpi(page, [
        ["pick", key],
        ["seg", "one"],
      ]),
    ).toBe(await oracleSum(`uid = '${key}' AND ${one}`));
  });

  for (const [filter, pointer, opened] of [
    ["column: zip, options: [1.0, 1e3]", "/filters/0/options/0", "1"],
    ["column: zip, multiple: true, options: ['1e3', 1e3]", "/filters/0/options/1", "1e3"],
  ] as const) {
    it(`warns about an option YAML reads as other text, and keeps it as read: ${filter}`, async () => {
      const root = await project(filter);
      const checked = await checkProject(root);
      expect(checked.code).toBe(0);
      const { code, diagnostics, page } = await build(filter, [opened]);
      expect(code).toBe(0);
      for (const report of [(checked.report as Report).diagnostics, diagnostics]) {
        expect(
          report.filter((d) => d.code === "HM4098").map((d) => [d.severity, d.pointer]),
        ).toEqual([["warning", pointer]]);
      }
      expect(kpi(page, [])).toBe(await oracleSum(`zip = '${opened}'`));
      expect(kpi(page, [["pick", "1000"]])).toBe(await oracleSum("zip = '1000'"));
    });
  }

  for (const [filter, pointer] of [
    ["column: m, default: 1.0", "/filters/0/default"],
    ["column: wide, default: 1.000000000000000001", "/filters/0/default"],
    ["column: wide, options: [1.000000000000000002]", "/filters/0/options/0"],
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
