import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import {
  columnValues,
  createDuckDbExecutor,
  nodeProjectHost,
  openDataSession,
} from "../../src/node/index.js";
import {
  answerQuery,
  type ColumnValues,
  describeMetric,
  listDashboards,
  parseMetricQuery,
} from "../../src/query/index.js";
import { loadProject, type Project, type ProjectConfig } from "../../src/spec/index.js";
import { loadAt, Oracle, removeProjects, writeProject } from "./fixture.js";

const range = { start: "2026-03-01", end: "2026-04-01" };
const common = { label: "Example metric", better: "up", format: { type: "number" } };
const aggregate = (table: string, fields: Record<string, unknown>) => ({
  ...common,
  type: "aggregate",
  table,
  ...fields,
});

let oracle: Oracle;
let project: Project;
let root: string;
let config: ProjectConfig;
let executor: Awaited<ReturnType<typeof createDuckDbExecutor>>;

beforeAll(async () => {
  oracle = await Oracle.open();
  root = (
    await writeProject({
      "hatchmark.yaml": {
        version: 1,
        name: "Catalog output",
        dataDir: "data",
        metricsDir: "metrics",
        dashboardsDir: "dashboards",
        outDir: "dist",
        locale: "en-US",
        currency: "USD",
        timezone: "UTC",
        theme: "west-coast",
        telemetry: false,
        query: {
          columns: { orders: ["region", "shared_code"], signups: ["region"], ledger: ["tier"] },
        },
        sources: {
          orders: { type: "csv", path: "data/orders.csv" },
          signups: { type: "csv", path: "data/signups.csv" },
          ledger: { type: "parquet", path: "data/ledger.parquet" },
          watermark: {
            type: "parquet",
            path: "data/watermark.parquet",
            freshness: { column: "private_watermark" },
          },
        },
      },
      "data/orders.csv": [
        "d,region,shared_code,internal_amount,unbound_field,email",
        "2026-03-01,West,A,10,t1,boss@vip.example",
        "2026-03-02,West,B,20,t2,someone@mail.example",
      ].join("\n"),
      "data/signups.csv": "d,region\n2026-03-02,West\n",
      "metrics/aggregate_read.yaml": aggregate("orders", {
        aggregate: "sum",
        column: "internal_amount",
        time: "d",
      }),
      "metrics/ledger_rows.yaml": aggregate("ledger", { aggregate: "count" }),
      "metrics/ledger_count.yaml": aggregate("ledger", { aggregate: "count", time: "d" }),
      "metrics/signup_count.yaml": aggregate("signups", { aggregate: "count", time: "d" }),
      "metrics/float_net.yaml": aggregate("ledger", {
        aggregate: "sum",
        column: "internal_float",
        time: "d",
      }),
      "metrics/watermark_count.yaml": aggregate("watermark", { aggregate: "count", time: "d" }),
      "metrics/ratio_view.yaml": {
        ...common,
        type: "ratio",
        numerator: "aggregate_read",
        denominator: "signup_count",
      },
      "dashboards/static_note.yaml": {
        title: "A note",
        period: { range, asOf: "2026-03-02", compare: "none" },
        filters: [{ type: "select", id: "unused", column: "unbound_field", default: "t1" }],
        blocks: [{ type: "text", id: "note", markdown: "About the project" }],
      },
      "dashboards/static_metric.yaml": {
        title: "A count",
        period: { range, asOf: "2026-03-02", compare: "none" },
        filters: [{ type: "select", id: "who", column: "email", default: "boss@vip.example" }],
        blocks: [{ type: "text", id: "note", markdown: "Rows: {{ledger_rows}}" }],
      },
    })
  ).root;
  await oracle.run("CREATE TABLE ledger(d DATE, internal_float DOUBLE, tier VARCHAR)");
  await oracle.run(
    "INSERT INTO ledger VALUES ('2026-03-01', 8.125e17, 'gold'), ('2026-03-02', -8.125e17, 'silver')",
  );
  await oracle.run(`COPY ledger TO '${join(root, "data/ledger.parquet")}' (FORMAT parquet)`);
  await oracle.run(
    `COPY (SELECT DATE '2026-03-01' AS d, NULL::DATE AS private_watermark) TO '${join(root, "data/watermark.parquet")}' (FORMAT parquet)`,
  );
  project = (await loadAt(root)).project;
  const spec = project.config.spec;
  if (spec === undefined) throw new Error("invalid hatchmark.yaml");
  config = spec;
  executor = await createDuckDbExecutor({ root, config });
}, 60_000);
afterAll(async () => {
  await executor.close();
  oracle.close();
  await removeProjects();
});

const values: ColumnValues = (source, columns, limit) =>
  columnValues(() => openDataSession({ root, config }))(source, columns, limit);

async function ask(metric: string) {
  const parsed = parseMetricQuery({ metrics: [metric], range, compare: "none" });
  if (parsed.query === undefined) throw new Error(JSON.stringify(parsed.diagnostics));
  return answerQuery(project, parsed.query, executor);
}

async function cliQuery(...args: string[]): Promise<string> {
  let stdout = "";
  await cli(["query", ...args, "--cwd", root, "--json"], {
    cwd: root,
    env: {},
    stdout: (t) => {
      stdout += t;
    },
    stderr: () => {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return stdout;
}

describe("everything the query and catalog paths return passes one output filter", () => {
  it("keeps a hidden freshness column out of warnings, in core and the CLI", async () => {
    const core = await ask("watermark_count");
    expect(core.diagnostics.map((d) => d.code)).toContain("HM4011");
    for (const shown of [JSON.stringify(core), await cliQuery("watermark_count")]) {
      expect(shown).not.toContain("private_watermark");
    }
  });

  it("keeps the magnitude of cancelling values out of warnings, in core and the CLI", async () => {
    const core = await ask("float_net");
    expect(core.answer?.values?.[0]?.value).toBe(0);
    expect(core.diagnostics.map((d) => d.code)).toContain("HM4004");
    for (const shown of [JSON.stringify(core), await cliQuery("float_net")]) {
      expect(shown).not.toMatch(/8\.1\de\+?17|812500000000000000/);
    }
  });

  it("summarises a formula only from known metric names", async () => {
    const formulas = (
      await loadAt(
        (
          await writeProject({
            "hatchmark.yaml": {
              version: 1,
              name: "Odd formula",
              sources: { orders: { type: "csv", path: "data/orders.csv" } },
            },
            "data/orders.csv": "d,internal_amount\n2026-03-01,10\n",
            "metrics/total.yaml": aggregate("orders", { aggregate: "count", time: "d" }),
            "metrics/odd_formula.yaml": {
              ...common,
              type: "formula",
              expr: "total + internal_amount",
            },
            "metrics/calculated.yaml": {
              ...common,
              type: "formula",
              expr: "coalesce(total, 0) * 271828.125 - -total",
            },
            "metrics/scaled.yaml": aggregate("orders", {
              aggregate: "sum",
              column: "internal_amount",
              time: "d",
              scale: 314159.5,
            }),
          })
        ).root,
      )
    ).project;
    const odd = await describeMetric(formulas, "odd_formula");
    expect(odd.description?.definition.summary).toBe("A formula over other metrics.");
    const calculated = await describeMetric(formulas, "calculated");
    expect(calculated.description?.definition.summary).toBe("A formula over total.");
    const scaled = await describeMetric(formulas, "scaled");
    expect(JSON.stringify([calculated, scaled])).not.toMatch(/271828|314159|coalesce|\*/);
  });

  it("advertises and samples for a ratio only columns every source holds and opens", async () => {
    const ratio = await describeMetric(project, "ratio_view", values);
    expect(ratio.description?.columns.map((c) => c.name)).toEqual(["region"]);
  });

  it("lists a page's select only when its column is open on a source that holds it", () => {
    const pages = Object.fromEntries(listDashboards(project).dashboards.map((d) => [d.name, d]));
    expect(pages.static_note?.filters).toEqual([]);
    expect(pages.static_metric?.filters).toEqual([]);
    expect(JSON.stringify(listDashboards(project))).not.toMatch(/boss@vip|unbound_field|email/);
  });

  it("keeps a question file's contents out of a JSON parse error", async () => {
    await writeFile(join(root, "question.txt"), "SELECT 2718", "utf8");
    const shown = await cliQuery("--query", "@question.txt");
    expect(shown).toContain("HM0002");
    expect(shown).not.toContain("2718");
  });

  it("advertises exactly the columns the gate accepts when the host can't read a schema", async () => {
    const bare = (
      await writeProject({
        "hatchmark.yaml": {
          ...config,
          name: "Unknown schema",
          query: { columns: { ledger: ["tier"] } },
          sources: { ledger: { type: "parquet", path: "data/ledger.parquet" } },
        },
        "metrics/ledger_count.yaml": aggregate("ledger", { aggregate: "count", time: "d" }),
      })
    ).root;
    await mkdir(join(bare, "data"), { recursive: true });
    await oracle.run(`COPY ledger TO '${join(bare, "data/ledger.parquet")}' (FORMAT parquet)`);
    const { columns: _columns, ...host } = nodeProjectHost(bare, {});
    const unknown = (await loadProject(host)).project;
    if (unknown === undefined) throw new Error("project failed to load");
    expect(unknown.columns.has("ledger")).toBe(false);
    const spec = unknown.config.spec;
    if (spec === undefined) throw new Error("invalid hatchmark.yaml");
    const described = await describeMetric(unknown, "ledger_count", (source, columns, limit) =>
      columnValues(() => openDataSession({ root: bare, config: spec }))(source, columns, limit),
    );
    expect(described.description?.columns.map((c) => [c.name, c.values])).toEqual([
      ["tier", ["gold", "silver"]],
    ]);
    const bareExecutor = await createDuckDbExecutor({ root: bare, config: spec });
    const by = (column: string) => {
      const parsed = parseMetricQuery({ metrics: ["ledger_count"], by: [column], range });
      if (parsed.query === undefined) throw new Error(JSON.stringify(parsed.diagnostics));
      return answerQuery(unknown, parsed.query, bareExecutor);
    };
    try {
      expect((await by("tier")).answer).toBeDefined();
      const hidden = await by("internal_float");
      expect(hidden.diagnostics.map((d) => d.code)).toEqual(["HM2052"]);
    } finally {
      await bareExecutor.close();
    }
  });
});
