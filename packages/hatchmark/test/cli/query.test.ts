import { appendFile, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { query } from "../../src/cli/commands/query.js";
import { run } from "../../src/cli/main.js";
import { copyProject, EXAMPLE, Oracle, removeProjects, writeProject } from "../node/fixture.js";

let root: string;
let scratch: string;
beforeAll(async () => {
  root = await copyProject(EXAMPLE, "hatchmark-query-");
  await appendFile(path.join(root, "hatchmark.yaml"), "query:\n  columns:\n    orders: [amount]\n");
  scratch = await mkdtemp(path.join(tmpdir(), "hatchmark-query-input-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(scratch, { recursive: true, force: true });
});

async function cli(argv: string[], json = true) {
  let stdout = "";
  const code = await run([...argv, "--cwd", root, ...(json ? ["--json"] : ["--format", "human"])], {
    stdout: (t) => {
      stdout += t;
    },
    stderr: () => {},
    cwd: root,
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, stdout, json: () => JSON.parse(stdout) };
}

const codes = (out: { diagnostics: { code: string; pointer?: string }[] }) =>
  out.diagnostics.map((d) => [d.code, d.pointer]);

describe("hatchmark query", () => {
  it("prints nothing for a clean answer with --quiet, and states the operators --query refuses", async () => {
    const quiet = await cli(["query", "orders", "--quiet"], false);
    expect([quiet.code, quiet.stdout]).toEqual([0, ""]);
    const help = (await cli(["query", "--help"], false)).stdout;
    expect(help).toContain("except in_table and not_in_table");
    expect(help).not.toContain("every filter operator and");
  });

  it("answers a dashboard's KPI with its value, formatted text, comparison and matching card", async () => {
    const out = await cli(["query", "revenue", "orders", "--dashboard", "sales"]);
    expect(out.code).toBe(0);
    const answer = out.json();
    expect(answer).toMatchObject({ format_version: "1", ok: true, kind: "value", error_count: 0 });
    expect(answer.values.map((v: { metric: string }) => v.metric)).toEqual(["revenue", "orders"]);
    expect(answer.values[0]).toMatchObject({ change_kind: "relative" });
    expect(typeof answer.values[0].value).toBe("number");
    expect(answer.matches).toContainEqual({
      dashboard: "sales",
      block: "revenue",
      metrics: ["revenue"],
    });

    await copyFile(
      path.join(root, "dashboards/sales.yaml"),
      path.join(root, "dashboards/sales-overview.yaml"),
    );
    const hyphenated = await cli(["query", "revenue", "orders", "--dashboard", "sales-overview"]);
    await rm(path.join(root, "dashboards/sales-overview.yaml"));
    expect(hyphenated.code).toBe(0);
    expect(hyphenated.json().values).toEqual(answer.values);

    await mkdir(path.join(root, "dashboards/finance"));
    await copyFile(
      path.join(root, "dashboards/sales.yaml"),
      path.join(root, "dashboards/finance/close.yaml"),
    );
    const nested = await cli(["query", "revenue", "orders", "--dashboard", "finance/close"]);
    await rm(path.join(root, "dashboards/finance"), { recursive: true });
    expect(nested.code).toBe(0);
    expect(nested.json().values).toEqual(answer.values);
    expect((await cli(["query", "revenue", "--dashboard", "Sales Overview"])).json()).toMatchObject(
      {
        ok: false,
        diagnostics: [{ code: "HM3005", pointer: "/dashboard" }],
      },
    );

    const human = await cli(["query", "revenue", "orders", "--dashboard", "sales"], false);
    expect(human.code).toBe(0);
    const lines = human.stdout.trim().split("\n");
    const [revenue, orders] = answer.values;
    expect(lines[0]?.startsWith(`Revenue: ${revenue.formatted} for `)).toBe(true);
    expect(lines[0]).toContain(
      `, ${revenue.change_formatted} vs ${revenue.previous_formatted} for `,
    );
    expect(lines[1]).toContain(`Orders: ${orders.formatted}`);
    expect(lines).toContain(
      "Definitions: Revenue (metrics/revenue.yaml), Orders (metrics/orders.yaml).",
    );
    expect(lines).toContain("Same numbers as block revenue on dashboard sales.");
    expect(lines.some((l) => /^As of \w{3} \d{1,2}, \d{4} \(orders\)\.$/.test(l))).toBe(true);
  });

  it("builds the same question from options as from the --query JSON", async () => {
    const flags = await cli([
      "query",
      "revenue",
      "orders",
      "--range",
      "2026-01-01..2026-03-31",
      "--as-of",
      "2026-03-31",
      "--by",
      "country",
      "--where",
      "channel=Direct,Paid search",
      "--where",
      "region!=EMEA",
      "--where",
      "amount>=20",
      "--sort",
      "orders:asc",
      "--limit",
      "3",
    ]);
    const json = {
      metrics: ["revenue", "orders"],
      range: { start: "2026-01-01", end: "2026-04-01" },
      as_of: "2026-03-31",
      by: ["country"],
      filters: [
        { column: "channel", op: "in", values: ["Direct", "Paid search"] },
        { column: "region", op: "neq", value: "EMEA" },
        { column: "amount", op: "gte", value: "20" },
      ],
      sort: { by: "orders", order: "asc" },
      limit: 3,
    };
    const inline = await cli(["query", "--query", JSON.stringify(json)]);
    await writeFile(path.join(scratch, "q.json"), JSON.stringify(json));
    const file = await cli(["query", "--query", `@${path.join(scratch, "q.json")}`]);
    expect(flags.code).toBe(0);
    expect(flags.json()).toEqual(inline.json());
    expect(file.json()).toEqual(inline.json());
    const rows = flags.json().rows;
    expect(rows.items).toHaveLength(3);
    expect(rows.groups).toBeGreaterThan(3);
    expect(rows.other.groups).toBe(rows.groups - 3);
    const counts = rows.items.map(
      (i: { values: { orders: { value: number } } }) => i.values.orders.value,
    );
    expect(counts).toEqual([...counts].sort((a, b) => a - b));

    const human = (await cli(["query", "--query", JSON.stringify(json)], false)).stdout.split("\n");
    expect(human).toContain("| country | Revenue | Orders |");
    expect(human.some((l) => l.startsWith(`| Other (${rows.other.groups} groups) |`))).toBe(true);
    expect(human).toContain(
      `| Total | ${rows.total.values.revenue.formatted} | ${rows.total.values.orders.formatted} |`,
    );
  });

  it("filters by a number exactly, past 2^53, as the JSON filter does", async () => {
    const big = await copyProject(EXAMPLE, "hatchmark-query-big-");
    try {
      await writeFile(
        path.join(big, "data/orders.csv"),
        [
          "order_id,ordered_at,customer_id,country,region,channel,category,status,amount",
          "0,2025-12-02T12:00:00Z,C0,Canada,North,Direct,Apparel,paid,900719925474099300",
          "1,2025-12-02T12:00:00Z,C1,United States,West,Direct,Apparel,paid,9007199254740992",
          "2,2025-12-02T12:00:00Z,C2,Germany,East,Direct,Apparel,paid,9007199254740993",
          "3,2026-01-02T12:00:00Z,C3,Japan,APAC,Direct,Apparel,paid,1",
        ].join("\n"),
      );
      await appendFile(
        path.join(big, "hatchmark.yaml"),
        "query:\n  columns:\n    orders: [amount]\n",
      );
      const regions = async (argv: string[]) => {
        let stdout = "";
        await run([...argv, "--cwd", big, "--json"], {
          stdout: (t) => {
            stdout += t;
          },
          stderr: () => {},
          cwd: big,
          env: {},
          stdoutIsTTY: false,
          isAgent: async () => false,
        });
        const answer = JSON.parse(stdout);
        return (answer.rows?.items ?? []).map((i: { key: { region: string } }) => i.key.region);
      };
      const flags = await regions([
        "query",
        "orders",
        "--range",
        "all_time",
        "--by",
        "region",
        "--where",
        "amount=9007199254740993",
      ]);
      const json = await regions([
        "query",
        "--query",
        JSON.stringify({
          metrics: ["orders"],
          range: "all_time",
          by: ["region"],
          filters: [{ column: "amount", op: "eq", value: "9007199254740993" }],
        }),
      ]);
      expect(flags).toEqual(["East"]);
      expect(json).toEqual(flags);
      const listed = await regions([
        "query",
        "orders",
        "--range",
        "all_time",
        "--by",
        "region",
        "--where",
        "amount=900719925474099300,9007199254740993",
      ]);
      expect(listed.sort()).toEqual(["East", "North"]);
    } finally {
      await rm(big, { recursive: true, force: true });
    }
  });

  it("filters a DECIMAL column by the exact decimal written, as the JSON filter does", async () => {
    const oracle = await Oracle.open();
    try {
      const { root: exact } = await writeProject({
        "hatchmark.yaml": {
          version: 1,
          name: "Decimals",
          dataDir: "data",
          metricsDir: "metrics",
          dashboardsDir: "dashboards",
          outDir: "dist",
          locale: "en-US",
          currency: "USD",
          timezone: "UTC",
          telemetry: false,
          sources: { orders: { type: "parquet", path: "data/orders.parquet" } },
          query: { columns: { orders: "all" } },
        },
        "data/.keep": "",
        "metrics/orders.yaml": {
          label: "Orders",
          format: { type: "number" },
          better: "up",
          type: "aggregate",
          table: "orders",
          time: "ordered_at",
          aggregate: "count",
        },
      });
      await oracle.run(
        "CREATE TABLE orders AS SELECT * FROM (VALUES (DATE '2026-01-02', 'West', 0.100000000000000000::DECIMAL(20,18)), (DATE '2026-01-02', 'East', 0.100000000000000001::DECIMAL(20,18)), (DATE '2026-01-03', 'North', 0::DECIMAL(20,18))) AS t(ordered_at, region, amount)",
      );
      await oracle.run(
        `COPY orders TO '${path.join(exact, "data/orders.parquet")}' (FORMAT parquet)`,
      );
      const regions = async (argv: string[]) => {
        let stdout = "";
        await run([...argv, "--cwd", exact, "--json"], {
          stdout: (t) => {
            stdout += t;
          },
          stderr: () => {},
          cwd: exact,
          env: {},
          stdoutIsTTY: false,
          isAgent: async () => false,
        });
        return (JSON.parse(stdout).rows?.items ?? []).map(
          (i: { key: { region: string } }) => i.key.region,
        );
      };
      const flags = await regions([
        "query",
        "orders",
        "--range",
        "all_time",
        "--by",
        "region",
        "--where",
        "amount=0.1",
      ]);
      const json = await regions([
        "query",
        "--query",
        JSON.stringify({
          metrics: ["orders"],
          range: "all_time",
          by: ["region"],
          filters: [{ column: "amount", op: "eq", value: "0.1" }],
        }),
      ]);
      expect(flags).toEqual(["West"]);
      expect(json).toEqual(flags);
    } finally {
      oracle.close();
      await removeProjects();
    }
  });

  it("reads --query from standard input", async () => {
    const result = await query(
      {
        io: {
          stdout() {},
          stderr() {},
          cwd: root,
          env: {},
          stdoutIsTTY: false,
          isAgent: async () => false,
        },
        root,
        mode: "json",
        color: false,
        quiet: false,
      },
      [],
      { by: [], where: [], segments: [], query: "-" },
      undefined,
      async () => '{"metrics":["orders"],"range":"all_time"}',
    );
    expect(result.exitCode).toBe(0);
    expect(result.json).toMatchObject({ kind: "value", values: [{ metric: "orders" }] });
  });

  it("prints a series as a table with the partial bucket marked", async () => {
    const out = await cli([
      "query",
      "revenue",
      "--grain",
      "month",
      "--by",
      "region",
      "--range",
      "year_to_date",
    ]);
    expect(out.code).toBe(0);
    const series = out.json().series;
    expect(series.lines.length).toBeGreaterThan(1);
    const human = (
      await cli(
        ["query", "revenue", "--grain", "month", "--by", "region", "--range", "year_to_date"],
        false,
      )
    ).stdout.split("\n");
    const header = `|  | ${series.lines.map((l: { split: string }) => l.split).join(" | ")} |`;
    expect(human).toContain(header);
    const last = series.labels.length - 1;
    const partial = series.lines[0].partial?.some((p: { index: number }) => p.index === last);
    const row = human.find((l) => l.startsWith(`| ${series.labels[last]}`));
    expect(row?.includes("(partial)")).toBe(partial === true);
  });

  it("refuses unclear input with the reason and how to fix it", async () => {
    const cases: [string[], number, (string | undefined)[][]][] = [
      [["query"], 2, [["HM0003", undefined]]],
      [["query", "revenue", "--query", '{"metrics":["revenue"]}'], 2, [["HM0002", undefined]]],
      [["query", "--query", "{"], 2, [["HM0002", undefined]]],
      [["query", "revenue", "--where", "region"], 2, [["HM0002", undefined]]],
      [["query", "revenue", "--where", "amount>1,2"], 2, [["HM0002", undefined]]],
      [["query", "revenue", "--limit", "2.5", "--by", "region"], 2, [["HM0002", undefined]]],
      [["query", "revenue", "--grain", "month", "--limit", "3"], 2, [["HM3007", "/limit"]]],
      [
        ["query", "revenue", "--compare", "previous_year", "--by", "region"],
        2,
        [["HM3007", "/compare"]],
      ],
      [["query", "--query", '{"metrics":["orders"],"exitCode":2}'], 2, [["HM3002", "/exitCode"]]],
      [["query", "orders", "--range", "2026-02-01..2026-02-30"], 2, [["HM0002", undefined]]],
      [["query", "orders", "--range", "2026-02-01..2026-13-01"], 2, [["HM0002", undefined]]],
      [
        ["query", "orders", "--by", "region", "--sort", "orders:asc:typo"],
        2,
        [["HM0002", undefined]],
      ],
      [["query", "orders", "--by", "region", "--sort", "orders:up"], 2, [["HM0002", undefined]]],
      [
        [
          "query",
          "--query",
          '{"metrics":["orders"],"filters":[{"column":"region","op":"in_table","table":"orders","key":"region"}]}',
        ],
        2,
        [["HM3007", "/filters/0/op"]],
      ],
    ];
    for (const [argv, code, expected] of cases) {
      const out = await cli(argv);
      expect([argv.join(" "), out.code, codes(out.json())]).toEqual([
        argv.join(" "),
        code,
        expected,
      ]);
    }
    const unknown = await cli(["query", "revenu"]);
    expect(unknown.code).toBe(1);
    expect(unknown.json().diagnostics.map((d: { code: string }) => d.code)).toContain("HM2003");
  });
});
