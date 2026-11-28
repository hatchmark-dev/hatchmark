import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { metric, Oracle, removeProjects, writeProject } from "./fixture.js";

const SALES = [
  "id,sold,region,status,amount",
  "s1,2026-03-08,West,paid,2000000000",
  "s2,2026-03-08,East,paid,10",
  "s3,2026-03-08,,paid,20",
  "s4,2026-03-08,(empty),paid,7",
  "s5,2026-03-09,West,refunded,40",
].join("\n");
const FIXTURE =
  "id,sold,region,status,amount,channel\nf1,2026-03-08,West,paid,20,direct\nf2,2026-03-08,East,paid,5,retail\n";
const ACCOUNTS = "account,as_of,mrr\na1,2026-01-01,10\na2,2026-01-01,0\na1,2026-02-01,11\n";
const LABELS = "region,title\nWest,West\nEast,East\n";

const CONFIG = {
  ...PROJECT_DEFAULTS,
  name: "review",
  timezone: "UTC",
  sources: {
    sales: { type: "csv", path: "data/sales.csv" },
    accounts: { type: "csv", path: "data/accounts.csv", snapshot: "as_of" },
    labels: { type: "csv", path: "data/labels.csv" },
    joined: {
      type: "lookup",
      from: "sales",
      lookups: [{ table: "labels", key: { region: "region" } }],
    },
  },
};

const FILES = {
  "data/sales.csv": `${SALES}\n`,
  "data/accounts.csv": ACCOUNTS,
  "data/labels.csv": LABELS,
  "tests/fixture.csv": FIXTURE,
  "tests/channels.csv": "id,sold,channel,status,amount\nc1,2026-03-08,direct,paid,20\n",
  "tests/decimal.csv":
    "id,sold,region,status,amount\nd1,2026-03-08,West,paid,1.0000001\nd2,2026-03-09,West,paid,10.1\n",
  "tests/huge.csv": "id,sold,region,status,amount\nh1,2026-03-08,West,paid,1000000000000000\n",
  "tests/round.csv":
    "id,sold,region,status,amount\nr1,2026-03-08,West,paid,1.00000049\nr2,2026-03-09,West,paid,1.0000005\n",
  "tests/partial.csv":
    "id,sold,region,status,amount\np1,2026-03-07T12:00:00Z,West,paid,100\np2,2026-03-08T12:00:00Z,West,paid,3\n",
};

const WINDOW = ["2026-03-08", "2026-03-08"];

const revenue = (tests: unknown[], body: Record<string, unknown> = {}) =>
  metric({
    type: "aggregate",
    table: "sales",
    aggregate: "sum",
    column: "amount",
    time: "sold",
    tests,
    ...body,
  });
const count = metric({ type: "aggregate", table: "sales", aggregate: "count", time: "sold" });

let oracle: Oracle;
beforeAll(async () => {
  oracle = await Oracle.open();
  const { root } = await writeProject({ ...FILES, "hatchmark.yaml": CONFIG });
  for (const [table, file] of [
    ["sales", "data/sales.csv"],
    ["accounts", "data/accounts.csv"],
    ["fixture", "tests/fixture.csv"],
  ]) {
    await oracle.run(
      `CREATE TABLE ${table} AS SELECT * FROM read_csv('${root}/${file}', sample_size = -1)`,
    );
  }
});
afterAll(async () => {
  oracle.close();
  await removeProjects();
});

async function value(sql: string): Promise<number> {
  const [row] = await oracle.rows(sql);
  return Number(Object.values(row ?? {})[0]);
}

async function hm(
  command: string,
  metrics: Record<string, unknown>,
  config: Record<string, unknown> = CONFIG,
) {
  const { root } = await writeProject({
    ...FILES,
    "hatchmark.yaml": config,
    ...Object.fromEntries(Object.entries(metrics).map(([n, s]) => [`metrics/${n}.yaml`, s])),
  });
  let stdout = "";
  const code = await cli([command, "--json"], {
    stdout: (t) => {
      stdout += t;
    },
    stderr: () => {},
    cwd: root,
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, out: JSON.parse(stdout) };
}

const typo = [{ column: "regoin", op: "eq", value: "West" }];
const at = (d: { code: string; file?: string; pointer?: string }) => [d.code, d.file, d.pointer];

describe("hatchmark test: review cases", () => {
  it("holds the absolute tolerance on large values, and never rounds through an overflow", async () => {
    const total = await value("SELECT sum(amount) FROM sales WHERE sold = DATE '2026-03-08'");
    const { code, out } = await hm("test", {
      revenue: revenue([
        { window: WINDOW, expect: total },
        { window: WINDOW, expect: total + 0.5, tolerance: 0 },
        { window: WINDOW, expect: total + 1.25, tolerance: 0.5 },
        { window: WINDOW, expect: total + 1, tolerance: 1 },
        { window: WINDOW, expect: total + 1 },
      ]),
      huge: revenue([{ window: WINDOW, expect: 1.1e305 }], {
        filters: [{ column: "id", op: "eq", value: "s1" }],
        aggregate: "max",
      }),
    });
    expect(code).toBe(1);
    const status = (target: string) =>
      out.results
        .filter((r: { target: string }) => r.target === target)
        .map((r: { status: string }) => r.status);
    expect(status("revenue")).toEqual(["pass", "fail", "fail", "pass", "fail"]);
    expect(status("huge")).toEqual(["fail"]);
  });

  it("reports one HM2018 at the test for a where or by typo, from check and test", async () => {
    for (const [name, metrics, pointer] of [
      [
        "metric",
        { revenue: revenue([{ window: WINDOW, expect: 0, where: typo }]) },
        "/tests/0/where/0/column",
      ],
      [
        "by",
        { revenue: revenue([{ window: WINDOW, expect: { West: 0 }, by: "regoin" }]) },
        "/tests/0/by",
      ],
      [
        "ratio",
        {
          revenue: revenue([]),
          orders: count,
          aov: metric({
            type: "ratio",
            numerator: "revenue",
            denominator: "orders",
            tests: [{ window: WINDOW, expect: 0, where: typo }],
          }),
        },
        "/tests/0/where/0/column",
      ],
    ] as const) {
      const file = name === "ratio" ? "metrics/aov.yaml" : "metrics/revenue.yaml";
      for (const command of ["check", "test"]) {
        const { code, out } = await hm(command, metrics);
        expect(code, `${name} ${command}`).toBe(1);
        expect(out.diagnostics.map(at), `${name} ${command}`).toEqual([["HM2018", file, pointer]]);
      }
    }
  });

  it("checks a test's columns against its fixture, not the source it swaps", async () => {
    const direct = await value("SELECT sum(amount) FROM fixture WHERE channel = 'direct'");
    const tests = [
      {
        window: WINDOW,
        data: { sales: "tests/fixture.csv" },
        where: [{ column: "channel", op: "eq", value: "direct" }],
        expect: direct,
      },
      {
        window: WINDOW,
        data: { sales: "tests/fixture.csv" },
        where: [{ column: "chanel", op: "eq", value: "direct" }],
        expect: direct,
      },
    ];
    const check = await hm("check", { revenue: revenue(tests), orders: count });
    expect(check.code).toBe(0);
    const { code, out } = await hm("test", { revenue: revenue(tests), orders: count });
    expect(code).toBe(1);
    expect(out.results.map((r: { status: string }) => r.status)).toEqual(["pass", "error"]);
    expect(out.diagnostics.map(at)).toEqual([
      ["HM2018", "metrics/revenue.yaml", "/tests/1/where/0/column"],
    ]);
  });

  it("counts every row of a snapshot source and refuses row counts on a lookup source", async () => {
    const rows = await value("SELECT count(*) FROM accounts");
    const snapshot = await hm(
      "test",
      {},
      {
        ...CONFIG,
        sources: {
          ...CONFIG.sources,
          accounts: {
            ...CONFIG.sources.accounts,
            tests: [{ rows: { min: rows, max: rows } }, { rows: { max: rows - 1 } }],
          },
        },
      },
    );
    expect(snapshot.code).toBe(1);
    expect(
      snapshot.out.results.map((r: { status: string; actual: number }) => [r.status, r.actual]),
    ).toEqual([
      ["pass", rows],
      ["fail", rows],
    ]);
    const lookup = await hm(
      "test",
      {},
      {
        ...CONFIG,
        sources: {
          ...CONFIG.sources,
          joined: { ...CONFIG.sources.joined, tests: [{ rows: { min: 1 } }] },
        },
      },
    );
    expect(lookup.code).toBe(2);
    expect(lookup.out.diagnostics.map(at)).toEqual([
      ["HM3002", "hatchmark.yaml", "/sources/joined/tests"],
    ]);
  });

  it("refuses to pin (empty) when the data has both empty values and the text (empty)", async () => {
    const empty = await value("SELECT sum(amount) FROM sales WHERE region IS NULL");
    const { code, out } = await hm("test", {
      revenue: revenue([{ window: WINDOW, by: "region", expect: { "(empty)": empty } }]),
    });
    expect(code).toBe(1);
    expect(out.results[0]).toMatchObject({ status: "fail", actual: { "(empty)": null } });
    expect(out.diagnostics[0].message).toContain("ambiguous");
  });

  it("keeps HM4031 for horizons and HM4030 for compared values", async () => {
    const total = await value("SELECT sum(amount) FROM sales");
    const untimed = {
      ...revenue([
        { window: WINDOW, expect: total },
        { window: WINDOW, by: "status", expect: {} },
      ]),
    };
    delete (untimed as Record<string, unknown>).time;
    const plain = await hm("test", { revenue: untimed });
    expect(plain.code).toBe(0);
    expect(plain.out.diagnostics).toEqual([]);
    const unsupported = await hm("test", {
      zoned: revenue([{ window: WINDOW, expect: 0 }], { table: "joined" }),
    });
    expect(unsupported.code).toBe(1);
    expect(unsupported.out).toMatchObject({ passed: 0, failed: 0, errors: 1 });
    expect(unsupported.out.diagnostics.map(at)).toEqual([
      ["HM4023", "metrics/zoned.yaml", "/tests/0"],
    ]);
  });

  it("rejects a data swap of a lookup source", async () => {
    const { code, out } = await hm("test", {
      zoned: revenue([{ window: WINDOW, expect: 0, data: { joined: "tests/fixture.csv" } }], {
        table: "joined",
      }),
    });
    expect(code).toBe(1);
    expect(out.diagnostics.map(at)).toEqual([
      ["HM2019", "metrics/zoned.yaml", "/tests/0/data/joined"],
    ]);
  });

  it("never widens an explicit tolerance with the size of the value", async () => {
    const huge = { sales: "tests/huge.csv" };
    const { out } = await hm("test", {
      revenue: revenue([
        { window: WINDOW, data: huge, expect: 1000000000000000.5, tolerance: 0 },
        { window: WINDOW, data: huge, expect: 1000000000000001, tolerance: 0.25 },
        { window: WINDOW, data: huge, expect: 1000000000000001, tolerance: 1 },
      ]),
    });
    expect(out.results.map((r: { status: string }) => r.status)).toEqual(["fail", "fail", "pass"]);
  });

  it("holds a tolerance exactly at its decimal boundary", async () => {
    const data = { sales: "tests/decimal.csv" };
    const day = ["2026-03-09", "2026-03-09"];
    const { out } = await hm("test", {
      revenue: revenue([
        { window: WINDOW, data, expect: 1, tolerance: 0.0000001 },
        { window: WINDOW, data, expect: 1.0000002, tolerance: 0.0000001 },
        { window: WINDOW, data, expect: 0.9999999, tolerance: 0.0000001 },
        { window: day, data, expect: 10.0999, tolerance: 0.0001 },
        { window: day, data, expect: 10.1001, tolerance: 0.0001 },
        { window: day, data, expect: 10.1002, tolerance: 0.0001 },
        { window: day, data, expect: 10.0998, tolerance: 0.0001 },
      ]),
    });
    expect(out.results.map((r: { status: string }) => r.status)).toEqual([
      "pass",
      "pass",
      "fail",
      "pass",
      "pass",
      "fail",
      "fail",
    ]);
  });

  it("compares both sides rounded half away from zero to 6 decimals without a tolerance", async () => {
    const data = { sales: "tests/round.csv" };
    const day = ["2026-03-09", "2026-03-09"];
    const { out } = await hm("test", {
      revenue: revenue([
        { window: WINDOW, data, expect: 1.00000051 },
        { window: WINDOW, data, expect: 0.99999951 },
        { window: WINDOW, data, expect: 1 },
        { window: day, data, expect: 1.000001 },
        { window: day, data, expect: 1 },
      ]),
    });
    expect(out.results.map((r: { status: string }) => r.status)).toEqual([
      "fail",
      "pass",
      "pass",
      "pass",
      "fail",
    ]);
  });

  it("checks each test only against its own fixture or source", async () => {
    const west = await value(
      "SELECT sum(amount) FROM sales WHERE region = 'West' AND sold = DATE '2026-03-08'",
    );
    const config = {
      ...CONFIG,
      sources: {
        ...CONFIG.sources,
        sales: {
          ...CONFIG.sources.sales,
          tests: [{ rows: { min: 1 }, where: [{ column: "region", op: "eq", value: "West" }] }],
        },
      },
    };
    const { code, out } = await hm(
      "test",
      {
        revenue: revenue([
          { window: WINDOW, where: [{ column: "region", op: "eq", value: "West" }], expect: west },
          {
            window: WINDOW,
            data: { sales: "tests/channels.csv" },
            where: [{ column: "channel", op: "eq", value: "direct" }],
            expect: 20,
          },
        ]),
      },
      config,
    );
    expect(code).toBe(0);
    expect(out.results.map((r: { status: string }) => r.status)).toEqual(["pass", "pass", "pass"]);
  });

  it("ignores segments and targets the tested metric doesn't read", async () => {
    const { root } = await writeProject({
      ...FILES,
      "hatchmark.yaml": {
        ...CONFIG,
        sources: {
          ...CONFIG.sources,
          plan: { type: "csv", path: "data/plan.csv" },
        },
      },
      "data/plan.csv": "day,amount\n2026-03-08,30\n",
      "segments/known.yaml": {
        label: "Known",
        filters: [{ column: "region", op: "in_table", table: "labels", key: "region" }],
      },
      "metrics/revenue.yaml": revenue(
        [
          {
            window: WINDOW,
            data: { sales: "tests/channels.csv" },
            where: [{ column: "channel", op: "eq", value: "direct" }],
            expect: 20,
          },
        ],
        {
          targets: [
            {
              id: "plan",
              label: "Plan",
              grain: "day",
              table: "plan",
              date: "day",
              value: "amount",
            },
          ],
        },
      ),
    });
    let stdout = "";
    const code = await cli(["test", "--json"], {
      stdout: (t) => {
        stdout += t;
      },
      stderr: () => {},
      cwd: root,
      env: {},
      stdoutIsTTY: false,
      isAgent: async () => false,
    });
    expect(JSON.parse(stdout).diagnostics).toEqual([]);
    expect(code).toBe(0);
  });

  it("gives the test fields for a usage error before the command runs", async () => {
    for (const options of [["--bogus"], ["--format", "bogus"], ["--cwd"]]) {
      let stdout = "";
      const code = await cli(["test", "--json", ...options], {
        stdout: (t) => {
          stdout += t;
        },
        stderr: () => {},
        cwd: "/",
        env: {},
        stdoutIsTTY: false,
        isAgent: async () => false,
      });
      expect(code, options.join(" ")).toBe(2);
      expect(JSON.parse(stdout), options.join(" ")).toMatchObject({
        ok: false,
        passed: 0,
        failed: 0,
        errors: 0,
        results: [],
        diagnostics: [expect.objectContaining({ code: "HM0002" })],
      });
    }
  });

  it("gives the test fields with HM9001 and exit 4 when DuckDB fails to start", async () => {
    const { root } = await writeProject({
      ...FILES,
      "hatchmark.yaml": {
        ...CONFIG,
        sources: {
          ...CONFIG.sources,
          sales: { ...CONFIG.sources.sales, tests: [{ rows: { min: 1 } }] },
        },
      },
    });
    const create = DuckDBInstance.create;
    DuckDBInstance.create = async () => {
      throw new Error("DuckDB failed to start");
    };
    let stdout = "";
    try {
      const code = await cli(["test", "--json"], {
        stdout: (t) => {
          stdout += t;
        },
        stderr: () => {},
        cwd: root,
        env: {},
        stdoutIsTTY: false,
        isAgent: async () => false,
      });
      expect(code).toBe(4);
    } finally {
      DuckDBInstance.create = create;
    }
    expect(JSON.parse(stdout)).toMatchObject({
      ok: false,
      passed: 0,
      failed: 0,
      errors: 0,
      results: [],
      diagnostics: [expect.objectContaining({ code: "HM9001" })],
    });
  });

  it("warns HM4031 when the window has no complete day, with and without by", async () => {
    const data = { sales: "tests/partial.csv" };
    const { out } = await hm("test", {
      revenue: revenue([
        { window: WINDOW, data, expect: 3 },
        { window: WINDOW, data, by: "region", expect: { West: 3 } },
      ]),
    });
    expect(out.diagnostics.filter((d: { code: string }) => d.code === "HM4031").map(at)).toEqual([
      ["HM4031", "metrics/revenue.yaml", "/tests/0"],
      ["HM4031", "metrics/revenue.yaml", "/tests/1"],
    ]);
  });

  it("gives the test fields for an unknown name", async () => {
    const { root } = await writeProject({
      ...FILES,
      "hatchmark.yaml": CONFIG,
      "metrics/revenue.yaml": revenue([]),
    });
    let stdout = "";
    const code = await cli(["test", "revenu", "--json"], {
      stdout: (t) => {
        stdout += t;
      },
      stderr: () => {},
      cwd: root,
      env: {},
      stdoutIsTTY: false,
      isAgent: async () => false,
    });
    expect(code).toBe(2);
    expect(JSON.parse(stdout)).toMatchObject({
      ok: false,
      error_count: 1,
      passed: 0,
      failed: 0,
      errors: 0,
      results: [],
      diagnostics: [expect.objectContaining({ code: "HM0002" })],
    });
  });

  it("gives one JSON shape and exit 2 without a project", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "hatchmark-empty-"));
    let stdout = "";
    const code = await cli(["test", "--json"], {
      stdout: (t) => {
        stdout += t;
      },
      stderr: () => {},
      cwd: root,
      env: {},
      stdoutIsTTY: false,
      isAgent: async () => false,
    });
    await rm(root, { recursive: true, force: true });
    expect(code).toBe(2);
    expect(JSON.parse(stdout)).toMatchObject({
      ok: false,
      passed: 0,
      failed: 0,
      errors: 0,
      results: [],
    });
  });
});
