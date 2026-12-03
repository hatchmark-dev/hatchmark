import { readFile } from "node:fs/promises";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, describe, expect, it } from "vitest";
import { type PageData, resolvePageState } from "../../src/compiler/page-state.js";
import type { SelectChoices } from "../../src/compiler/segment-build.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, writeProject } from "./fixture.js";

afterAll(removeProjects);

const FULL = process.env.HM_SWEEP === "full";

const AS_OF = "2026-06-05";

const ROWS = `CREATE TYPE mood AS ENUM ('1', '1.0', 'a');
CREATE TABLE orders (day DATE, wide DECIMAL(38,18), m mood, uid UUID, amount INTEGER);
INSERT INTO orders VALUES
 ('2026-05-10', 2.5, '1', NULL, 32),
 ('2026-06-01', 1.000000000000000001, '1', NULL, 1),
 ('2026-06-02', 1.000000000000000002, '1.0', NULL, 2),
 ('2026-06-03', 2.5, 'a', NULL, 4),
 ('2026-06-03', 2.500000000000000001, 'a', 'a99bad5a-4546-4c50-a9f5-570b27bc3a46', 16),
 ('2026-06-04', 1, NULL, 'a99bad5a-4546-4c50-a9f5-570b27bc3a47', 8)`;

const PRESETS = [
  ["last_30_days", 30],
  ["last_3_days", 3],
] as const;

async function page(filters: string, blocks: string): Promise<PageData> {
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
    "segments/kept.yaml": { label: "Kept", filters: [{ column: "amount", op: "gte", value: 2 }] },
    "segments/one.yaml": {
      label: "One customer",
      filters: [{ column: "uid", op: "eq", value: "A99BAD5A-4546-4C50-A9F5-570B27BC3A46" }],
    },
    "dashboards/d.yaml": `title: D
period: { asOf: '${AS_OF}', range: last_30_days, compare: none }
filters:
${filters}  - { type: segment, id: seg, segments: [kept, one] }
  - { type: period, id: range, options: [last_30_days, {last: 3, unit: day}], default: last_30_days, custom: false }
blocks:
  - { type: kpi, id: total, metric: total }
${blocks}`,
  });
  const db = await DuckDBInstance.create(path.join(root, "orders.duckdb"));
  const connection = await db.connect();
  try {
    await connection.run(ROWS);
  } finally {
    connection.closeSync();
    db.closeSync();
  }
  const built = await buildProject(root);
  expect(built.code, JSON.stringify(built.report)).toBe(0);
  const html = await readFile(path.join(root, "dist", "d", "index.html"), "utf8");
  const json = (attr: string) =>
    JSON.parse(
      html.match(
        new RegExp(`<script type="application/json" ${attr}[^>]*>(.*?)</script>`, "s"),
      )?.[1] ?? "null",
    );
  const segments = readSegments(json("data-hm-segments"));
  const states = Object.values(segments.states as Record<string, { data: PageData["data"] }>);
  const data = states.map((s) => s.data).find((d) => d.segmentFilter?.selected.length === 0);
  expect(data).toBeTruthy();
  return { data, segments, periods: json("data-hm-periods") } as PageData;
}

function kpi(data: PageData, args: [string, string][], pick?: string) {
  const state = resolvePageState(data, new URLSearchParams(new URLSearchParams(args).toString()));
  if ("problem" in state) return state.problem;
  if (pick !== undefined && state.picks?.[pick] === undefined) return "no pick";
  const block = state.data.blocks[0];
  return block?.type === "kpi" ? block.value : undefined;
}

describe("exact and non-VARCHAR values against DuckDB", { timeout: 120_000 }, () => {
  const where = (days: number, segment: string) =>
    `day BETWEEN DATE '${AS_OF}' - ${days - 1} AND DATE '${AS_OF}'${
      segment === "kept"
        ? " AND amount >= 2"
        : segment === "one"
          ? " AND uid = 'A99BAD5A-4546-4C50-A9F5-570B27BC3A46'"
          : ""
    }`;

  async function sweep(data: PageData, id: string, picks: [string, string][], pick = false) {
    const oracle = await Oracle.open();
    try {
      await oracle.run(ROWS);
      const range = data.data.periodFilter?.options.map((o) => o.key) ?? [];
      for (const [key, predicate] of picks) {
        for (const [i, [, days]] of PRESETS.entries()) {
          for (const segment of ["", "kept", "one"]) {
            const args: [string, string][] = [
              [id, key],
              ["range", range[i] ?? ""],
            ];
            if (segment !== "") args.push(["seg", segment]);
            const [row] = await oracle.rows(
              `SELECT coalesce(sum(amount), 0) AS n FROM orders WHERE ${predicate} AND ${where(days, segment)}`,
            );
            const shown = pick && row?.n === 0 ? "no pick" : row?.n;
            expect(kpi(data, args, pick ? id : undefined), JSON.stringify(args)).toBe(shown);
          }
        }
      }
    } finally {
      oracle.close();
    }
  }

  const DECIMALS: [string, string][] = [
    ["1", "wide = 1"],
    ["1.000000000000000001", "wide = 1.000000000000000001"],
    ["2.5", "wide = 2.5"],
    ["2.500000000000000001", "wide = 2.500000000000000001"],
  ];

  it("keeps each DECIMAL choice of a header select apart from its neighbours", async () => {
    const data = await page("  - { type: select, id: pick, column: wide }\n", "");
    await sweep(data, "pick", DECIMALS);
  });

  it("keeps each DECIMAL and ENUM pick apart from its neighbours after a URL round trip", async () => {
    const data = await page(
      "",
      "  - { type: bar_list, id: by_wide, metric: total, by: wide }\n  - { type: bar_list, id: by_enum, metric: total, by: m }\n",
    );
    await sweep(data, "wide", DECIMALS, true);
    await sweep(
      data,
      "m",
      [
        ["1", "m = '1'"],
        ["1.0", "m = '1.0'"],
        ["a", "m = 'a'"],
      ],
      true,
    );
  });

  it("keeps a UUID select and a UUID segment with an uppercase literal on the same rows as SQL", async () => {
    const data = await page("  - { type: select, id: pick, column: uid }\n", "");
    await sweep(data, "pick", [
      ["a99bad5a-4546-4c50-a9f5-570b27bc3a46", "uid = 'a99bad5a-4546-4c50-a9f5-570b27bc3a46'"],
      ["a99bad5a-4546-4c50-a9f5-570b27bc3a47", "uid = 'a99bad5a-4546-4c50-a9f5-570b27bc3a47'"],
      ["", "true"],
    ]);
  });
});

describe.skipIf(!FULL)(
  "DECIMAL neighbours on many scales, full sweep",
  { timeout: 600_000 },
  () => {
    it("keeps every select choice in exact order and to its own rows", async () => {
      for (const [type, values] of [
        [
          "DECIMAL(38,18)",
          [
            "0.000000000000000001",
            "-0.000000000000000001",
            "123456789.123456789123456789",
            "123456789.123456789123456788",
            "0.1",
            "0.100000000000000001",
          ],
        ],
        [
          "DECIMAL(38,0)",
          [
            "9007199254740993",
            "9007199254740992",
            "-9007199254740993",
            "99999999999999999999999999999999999999",
          ],
        ],
        [
          "DECIMAL(18,6)",
          ["0.000001", "0.1", "0.100001", "-999999999999.999999", "999999999999.999999"],
        ],
        ["DECIMAL(4,1)", ["0.1", "-0.1", "999.9", "-999.9"]],
      ] as const) {
        const rows = values.map(
          (v, i) => `('2026-06-0${(i % 5) + 1}', CAST('${v}' AS ${type}), ${2 ** i})`,
        );
        const ddl = `CREATE TABLE orders (day DATE, v ${type}, amount BIGINT); INSERT INTO orders VALUES ${rows.join(", ")}`;
        const { root } = await writeProject({
          "hatchmark.yaml": {
            ...PROJECT_DEFAULTS,
            name: "Sweep",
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
          "dashboards/d.yaml": `title: D\nperiod: { asOf: '2026-06-30', range: all_time, compare: none }\nfilters:\n  - { type: select, id: pick, column: v }\nblocks:\n  - { type: kpi, id: total, metric: total }\n`,
        });
        const db = await DuckDBInstance.create(path.join(root, "orders.duckdb"));
        const connection = await db.connect();
        try {
          await connection.run(ddl);
        } finally {
          connection.closeSync();
          db.closeSync();
        }
        const built = await buildProject(root);
        expect(built.code, JSON.stringify(built.report)).toBe(0);
        const html = await readFile(path.join(root, "dist", "d", "index.html"), "utf8");
        const segments = readSegments(
          JSON.parse(
            html.match(
              /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s,
            )?.[1] ?? "null",
          ),
        );
        const states = Object.values(segments.states as Record<string, { data: PageData["data"] }>);
        const oracle = await Oracle.open();
        try {
          await oracle.run(ddl);
          const keys =
            (segments.selects as SelectChoices[] | undefined)?.[0]?.options.map((o) => o.key) ?? [];
          expect(keys.length, type).toBe(values.length);
          const ordered = await oracle.rows("SELECT v FROM orders ORDER BY v");
          const spelled = [];
          for (const key of keys) {
            const [row] = await oracle.rows(
              `SELECT CAST(CAST('${key}' AS ${type}) AS VARCHAR) AS k`,
            );
            spelled.push(String(row?.k));
          }
          expect(spelled, type).toEqual(ordered.map((row) => String(row.v)));
          for (const key of keys) {
            const data = states.find((s) => s.data.selectFilters?.[0]?.selected[0] === key)?.data;
            const block = data?.blocks[0];
            const [row] = await oracle.rows(
              `SELECT coalesce(sum(amount), 0) AS n FROM orders WHERE v = CAST('${key}' AS ${type})`,
            );
            expect(block?.type === "kpi" ? block.value : undefined, `${type} ${key}`).toBe(row?.n);
          }
        } finally {
          oracle.close();
        }
      }
    });
  },
);
