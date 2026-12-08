import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, writeProject } from "./fixture.js";

type Result = { status: string; actual: unknown };

let oracle: Oracle;
beforeAll(async () => {
  oracle = await Oracle.open();
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

async function load(table: string, csv: string) {
  const { root } = await writeProject({
    "hatchmark.yaml": config("UTC", {}),
    [`data/${table}.csv`]: `${csv}\n`,
  });
  await oracle.run(
    `CREATE OR REPLACE TABLE ${table} AS SELECT * FROM read_csv('${path.join(root, "data", `${table}.csv`)}', sample_size = -1)`,
  );
}

async function q(sql: string): Promise<number | null> {
  const [row] = await oracle.rows(sql);
  const v = row ? Object.values(row)[0] : null;
  return v === null || v === undefined ? null : Number(v);
}

const sumSql = (table: string, [start, end]: string[]) =>
  `SELECT sum(amount) FROM ${table} WHERE sold >= TIMESTAMP '${start}' AND sold < TIMESTAMP '${end}' + INTERVAL 1 DAY`;

const sumIn = (table: string, window: string[]) => q(sumSql(table, window));

async function hmTest(files: Record<string, unknown>): Promise<Result[]> {
  const { root } = await writeProject(files);
  let stdout = "";
  await cli(["test", "--json"], {
    stdout: (t) => {
      stdout += t;
    },
    stderr: () => {},
    cwd: root,
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return (JSON.parse(stdout) as { results: Result[] }).results;
}

const config = (timezone: string, sources: Record<string, unknown>) => ({
  ...PROJECT_DEFAULTS,
  name: "Horizon",
  timezone,
  sources,
});
const csvSource = (table: string, extra: Record<string, unknown> = {}) => ({
  [table]: { type: "csv", path: `data/${table}.csv`, ...extra },
});
const revenue = (table: string, tests: unknown[]) =>
  metric({ type: "aggregate", table, aggregate: "sum", column: "amount", time: "sold", tests });

describe("hatchmark test windows against a SQL oracle at the data's horizon", () => {
  it("reads windows longer than ten years, fully covered", async () => {
    const lines = ["id,sold,amount"];
    for (let y = 2010; y <= 2026; y++) lines.push(`y${y},${y}-02-01T12:00:00Z,${y - 2000}`);
    lines.push("z,2026-03-08T12:00:00Z,1000");
    const csv = lines.join("\n");
    await load("a", csv);
    const windows = [
      ["2010-01-01", "2026-03-07"],
      ["2016-03-08", "2026-03-07"],
      ["2016-03-07", "2026-03-07"],
      ["2016-03-06", "2026-03-07"],
      ["2010-01-01", "2026-03-10"],
    ];
    const want = await Promise.all(windows.map((w) => sumIn("a", w)));
    const results = await hmTest({
      "data/a.csv": `${csv}\n`,
      "hatchmark.yaml": config("UTC", csvSource("a")),
      "metrics/revenue.yaml": revenue(
        "a",
        windows.map((window, i) => ({ window, expect: want[i] })),
      ),
    });
    expect(results.map((r) => [r.status, r.actual])).toEqual(want.map((v) => ["pass", v]));
  });

  it("reads a horizon exactly at local midnight", async () => {
    const csv = ["id,sold,amount", "a,2026-03-07T10:00:00Z,100", "b,2026-03-08T00:00:00Z,7"].join(
      "\n",
    );
    await load("b", csv);
    const windows = [
      ["2026-03-08", "2026-03-08"],
      ["2026-03-07", "2026-03-09"],
      ["2026-03-07", "2026-03-07"],
    ];
    const want = await Promise.all(windows.map((w) => sumIn("b", w)));
    const results = await hmTest({
      "data/b.csv": `${csv}\n`,
      "hatchmark.yaml": config("UTC", csvSource("b")),
      "metrics/revenue.yaml": revenue(
        "b",
        windows.map((window, i) => ({ window, expect: want[i] ?? 0 })),
      ),
    });
    expect(results.map((r) => r.actual)).toEqual(want);
  });

  it.each([
    ["in the second 01:30 of a fall-back night", "2026-11-01T08:30:00Z"],
    ["in the first 01:30 of a fall-back night", "2026-11-01T07:30:00Z"],
    ["right after a spring-forward gap", "2026-03-08T09:00:00Z"],
  ])("reads a Denver horizon %s, for a ratio too", async (_, horizon) => {
    const fall = horizon.startsWith("2026-11");
    const base = fall
      ? ["2026-10-31T20:00:00Z", "2026-11-01T06:30:00Z", "2026-11-01T07:10:00Z"]
      : ["2026-03-07T20:00:00Z", "2026-03-08T06:30:00Z", "2026-03-08T08:59:00Z"];
    const csv = [
      "id,sold,amount,qty",
      ...base.map((t, i) => `r${i},${t},${10 ** i},${i + 1}`),
      `h,${horizon},1000,5`,
    ].join("\n");
    await load("c", csv);
    const day = fall ? "2026-11-01" : "2026-03-08";
    const windows = [
      [day, day],
      [fall ? "2026-10-31" : "2026-03-07", fall ? "2026-11-03" : "2026-03-10"],
    ];
    const local = "(timezone('America/Denver', sold))::DATE";
    const sums: (number | null)[] = [];
    const ratios: (number | null)[] = [];
    for (const [s, e] of windows) {
      const w = `${local} BETWEEN DATE '${s}' AND DATE '${e}'`;
      sums.push(await q(`SELECT sum(amount) FROM c WHERE ${w}`));
      ratios.push(await q(`SELECT sum(amount) / sum(qty) FROM c WHERE ${w}`));
    }
    const results = await hmTest({
      "data/c.csv": `${csv}\n`,
      "hatchmark.yaml": config("America/Denver", csvSource("c")),
      "metrics/revenue.yaml": revenue(
        "c",
        windows.map((window, i) => ({ window, expect: sums[i] ?? 0 })),
      ),
      "metrics/qty.yaml": metric({
        type: "aggregate",
        table: "c",
        aggregate: "sum",
        column: "qty",
        time: "sold",
      }),
      "metrics/per_unit.yaml": metric({
        type: "ratio",
        numerator: "revenue",
        denominator: "qty",
        tests: windows.map((window, i) => ({ window, expect: ratios[i] ?? 0 })),
      }),
    });
    expect(results.map((r) => r.status)).toEqual(["pass", "pass", "pass", "pass"]);
  });

  it("stops the partial day at a freshness lag in hours", async () => {
    const csv = [
      "id,sold,amount",
      "a,2026-03-07T10:00:00Z,100",
      "b,2026-03-08T01:00:00Z,7",
      "c,2026-03-08T05:00:00Z,20",
      "d,2026-03-08T12:00:00Z,3",
    ].join("\n");
    await load("e", csv);
    const windows = [
      ["2026-03-08", "2026-03-08"],
      ["2026-03-07", "2026-03-10"],
    ];
    const want = await Promise.all(
      windows.map(([s]) =>
        q(
          `SELECT sum(amount) FROM e WHERE sold >= TIMESTAMP '${s}' AND sold <= (SELECT max(sold) FROM e) - INTERVAL 6 HOUR`,
        ),
      ),
    );
    const results = await hmTest({
      "data/e.csv": `${csv}\n`,
      "hatchmark.yaml": config("UTC", csvSource("e", { freshness: { lag: { hours: 6 } } })),
      "metrics/revenue.yaml": revenue(
        "e",
        windows.map((window, i) => ({ window, expect: want[i] ?? 0 })),
      ),
    });
    expect(results.map((r) => r.actual)).toEqual(want);
  });

  it("stops at a freshness lag in days and at a through date", async () => {
    const csv = [
      "id,sold,amount",
      "a,2026-03-06T10:00:00Z,1000",
      "b,2026-03-07T10:00:00Z,100",
      "c,2026-03-08T01:00:00Z,7",
      "d,2026-03-08T12:00:00Z,3",
    ].join("\n");
    await load("f", csv);
    const windows = [
      ["2026-03-07", "2026-03-07"],
      ["2026-03-06", "2026-03-10"],
    ];
    const lag = await Promise.all(
      windows.map(([s]) =>
        q(
          `SELECT sum(amount) FROM f WHERE sold >= TIMESTAMP '${s}' AND sold <= (SELECT max(sold) FROM f) - INTERVAL 1 DAY`,
        ),
      ),
    );
    const through = await Promise.all(
      windows.map(([s]) =>
        q(
          `SELECT sum(amount) FROM f WHERE sold >= TIMESTAMP '${s}' AND sold < TIMESTAMP '2026-03-08'`,
        ),
      ),
    );
    for (const [freshness, want] of [
      [{ lag: { days: 1 } }, lag],
      [{ through: "2026-03-07" }, through],
    ] as const) {
      const results = await hmTest({
        "data/f.csv": `${csv}\n`,
        "hatchmark.yaml": config("UTC", csvSource("f", { freshness })),
        "metrics/revenue.yaml": revenue(
          "f",
          windows.map((window, i) => ({ window, expect: want[i] ?? 0 })),
        ),
      });
      expect(
        results.map((r) => r.actual),
        JSON.stringify(freshness),
      ).toEqual(want);
    }
  });

  it("applies where, segments and by on the partial day", async () => {
    const csv = [
      "id,sold,region,status,amount",
      "a,2026-03-07T10:00:00Z,West,paid,100",
      "b,2026-03-08T01:00:00Z,East,paid,7",
      "c,2026-03-08T05:00:00Z,West,refunded,20",
      "d,2026-03-08T09:00:00Z,,paid,4",
      "e,2026-03-08T12:00:00Z,West,paid,3",
    ].join("\n");
    await load("g", csv);
    const window = ["2026-03-08", "2026-03-09"];
    const paidWest = await q(
      "SELECT sum(amount) FROM g WHERE sold >= TIMESTAMP '2026-03-08' AND status = 'paid' AND region = 'West'",
    );
    const groups = await oracle.rows(
      "SELECT coalesce(region, '(empty)') k, sum(amount) v FROM g WHERE sold >= TIMESTAMP '2026-03-08' AND status = 'paid' GROUP BY 1",
    );
    const byRegion = Object.fromEntries(groups.map((r) => [String(r.k), Number(r.v)]));
    const paid = [{ column: "status", op: "eq", value: "paid" }];
    const results = await hmTest({
      "data/g.csv": `${csv}\n`,
      "hatchmark.yaml": config("UTC", csvSource("g")),
      "segments/west.yaml": {
        label: "West",
        filters: [{ column: "region", op: "eq", value: "West" }],
      },
      "metrics/revenue.yaml": revenue("g", [
        { window, where: paid, segments: ["west"], expect: paidWest ?? 0 },
        { window, where: paid, by: "region", expect: byRegion },
      ]),
    });
    expect(results.map((r) => r.status)).toEqual(["pass", "pass"]);
  });

  it("reads each of two sources up to its own horizon", async () => {
    const sales = ["id,sold,amount", "a,2026-03-07T10:00:00Z,100", "b,2026-03-08T12:00:00Z,3"].join(
      "\n",
    );
    const refunds = [
      "id,sold,amount",
      "x,2026-03-06T08:00:00Z,40",
      "y,2026-03-07T09:00:00Z,5",
    ].join("\n");
    await load("hs", sales);
    await load("hr", refunds);
    const window = ["2026-03-07", "2026-03-10"];
    const s = (await q("SELECT sum(amount) FROM hs WHERE sold >= TIMESTAMP '2026-03-07'")) ?? 0;
    const r = (await q("SELECT sum(amount) FROM hr WHERE sold >= TIMESTAMP '2026-03-07'")) ?? 0;
    const results = await hmTest({
      "data/s.csv": `${sales}\n`,
      "data/r.csv": `${refunds}\n`,
      "hatchmark.yaml": config("UTC", { ...csvSource("s"), ...csvSource("r") }),
      "metrics/revenue.yaml": revenue("s", [{ window, expect: s }]),
      "metrics/refunds.yaml": revenue("r", [{ window, expect: r }]),
    });
    expect(results.map((x) => [x.status, x.actual])).toEqual([
      ["pass", r],
      ["pass", s],
    ]);
  });

  it("ends a formula over two sources at its laggiest operand, as a ratio", async () => {
    const sales = ["id,sold,amount", "a,2026-03-07T10:00:00Z,100", "b,2026-03-08T12:00:00Z,3"].join(
      "\n",
    );
    const refunds = [
      "id,sold,amount",
      "x,2026-03-06T08:00:00Z,40",
      "y,2026-03-07T09:00:00Z,5",
    ].join("\n");
    await load("fs", sales);
    await load("fr", refunds);
    const horizon = "(SELECT least((SELECT max(sold) FROM fs), (SELECT max(sold) FROM fr)))";
    const clipped = (table: string, w: string[]) =>
      `coalesce((${sumSql(table, w)} AND sold <= ${horizon}), 0)`;
    const windows = [
      ["2026-03-07", "2026-03-10"],
      ["2026-03-06", "2026-03-06"],
      ["2026-03-01", "2026-03-31"],
      ["2026-03-06", "2026-03-07"],
    ];
    const net = await Promise.all(
      windows.map((w) => q(`SELECT ${clipped("fs", w)} - ${clipped("fr", w)}`)),
    );
    const ratio = await Promise.all(
      windows.map((w) => q(`SELECT ${clipped("fs", w)} / nullif(${clipped("fr", w)}, 0)`)),
    );
    expect(net).toEqual([-5, -40, -45, -45]);
    const results = await hmTest({
      "data/s.csv": `${sales}\n`,
      "data/r.csv": `${refunds}\n`,
      "hatchmark.yaml": config("UTC", { ...csvSource("s"), ...csvSource("r") }),
      "metrics/revenue.yaml": revenue("s", []),
      "metrics/refunds.yaml": revenue("r", []),
      "metrics/net.yaml": metric({
        type: "formula",
        expr: "revenue - refunds",
        tests: windows.map((window, i) => ({ window, expect: net[i] })),
      }),
      "metrics/cover.yaml": metric({
        type: "ratio",
        numerator: "revenue",
        denominator: "refunds",
        tests: windows.map((window, i) => ({ window, expect: ratio[i] })),
      }),
      "metrics/cover_formula.yaml": metric({
        type: "formula",
        expr: "revenue / refunds",
        tests: windows.map((window, i) => ({ window, expect: ratio[i] })),
      }),
    });
    expect(results.map((x) => x.status)).toEqual(Array(12).fill("pass"));
  });

  it("reads a covered window with no rows as 0, before the data and spanning it", async () => {
    const csv = ["id,sold,amount", "a,2026-03-06T10:00:00Z,1000", "b,2026-03-08T12:00:00Z,3"].join(
      "\n",
    );
    await load("i", csv);
    const windows = [
      ["2026-01-01", "2026-01-31"],
      ["2026-03-05", "2026-03-05"],
      ["2026-01-01", "2026-12-31"],
    ];
    const want = await Promise.all(windows.map(async (w) => (await sumIn("i", w)) ?? 0));
    const results = await hmTest({
      "data/i.csv": `${csv}\n`,
      "hatchmark.yaml": config("UTC", csvSource("i")),
      "metrics/revenue.yaml": revenue(
        "i",
        windows.map((window, i) => ({ window, expect: want[i] ?? 0 })),
      ),
    });
    expect(results.map((r) => r.actual)).toEqual(want);
  });

  it("reads a DATE time column past the data", async () => {
    const csv = ["id,sold,amount", "a,2026-03-06,1000", "b,2026-03-07,100", "c,2026-03-08,7"].join(
      "\n",
    );
    await load("m", csv);
    const windows = [
      ["2026-03-08", "2026-03-08"],
      ["2026-03-07", "2026-03-10"],
    ];
    const want = await Promise.all(
      windows.map(([s]) => q(`SELECT sum(amount) FROM m WHERE sold >= DATE '${s}'`)),
    );
    const results = await hmTest({
      "data/m.csv": `${csv}\n`,
      "hatchmark.yaml": config("UTC", csvSource("m")),
      "metrics/revenue.yaml": revenue(
        "m",
        windows.map((window, i) => ({ window, expect: want[i] ?? 0 })),
      ),
    });
    expect(results.map((r) => r.actual)).toEqual(want);
  });
});
