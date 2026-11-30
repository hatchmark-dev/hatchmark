import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { answerQuery, parseMetricQuery } from "../../src/query/index.js";
import { parseDiagnostics } from "../../src/spec/index.js";
import { loadAt, removeProjects, writeProject } from "./fixture.js";

const metric = (label: string, body: Record<string, unknown>) => ({
  label,
  format: { type: "number" },
  better: "up",
  type: "aggregate",
  table: "orders",
  time: "ordered_on",
  ...body,
});

const ORDERS = [
  "ordered_on,region,channel,email,amount,net",
  "2026-01-05,West,Direct,a@example.com,100,100",
  "2026-01-06,West,Retail,b@example.com,50,-30",
  "2026-01-07,East,Direct,c@example.com,80,-200",
  "2026-01-08,East,Retail,a@example.com,20,40",
  "2026-01-09,North,Direct,d@example.com,30,10",
].join("\n");
const SIGNUPS = [
  "signed_on,region,email",
  "2026-01-05,West,a@example.com",
  "2026-01-07,East,c@example.com",
].join("\n");

const config = (query?: unknown) => ({
  version: 1,
  name: "Exposure",
  dataDir: "data",
  metricsDir: "metrics",
  dashboardsDir: "dashboards",
  outDir: "dist",
  locale: "en-US",
  currency: "USD",
  timezone: "UTC",
  theme: "west-coast",
  telemetry: false,
  sources: {
    orders: { type: "csv", path: "data/orders.csv" },
    signups: { type: "csv", path: "data/signups.csv" },
  },
  ...(query === undefined ? {} : { query }),
});

const files = (query?: unknown) => ({
  "hatchmark.yaml": config(query),
  "data/orders.csv": ORDERS,
  "data/signups.csv": SIGNUPS,
  "metrics/revenue.yaml": metric("Revenue", { aggregate: "sum", column: "amount" }),
  "metrics/net.yaml": metric("Net", { aggregate: "sum", column: "net" }),
  "metrics/signups.yaml": metric("Signups", {
    table: "signups",
    time: "signed_on",
    aggregate: "count",
  }),
  "metrics/per_signup.yaml": {
    label: "Revenue per signup",
    format: { type: "number" },
    better: "up",
    type: "ratio",
    numerator: "revenue",
    denominator: "signups",
  },
  "segments/direct.yaml": {
    label: "Direct",
    filters: [{ column: "channel", op: "eq", value: "Direct" }],
  },
  "dashboards/sales.yaml": {
    title: "Sales",
    period: {
      asOf: "2026-01-31",
      range: { start: "2026-01-01", end: "2026-02-01" },
      compare: "none",
    },
    blocks: [{ type: "table", id: "by_region", by: ["region"], metrics: ["revenue", "signups"] }],
  },
});

const RANGE = { range: { start: "2026-01-01", end: "2026-02-01" }, as_of: "2026-01-31" };

async function open(query?: unknown) {
  const { root } = await writeProject(files(query));
  const { project, diagnostics } = await loadAt(root);
  const spec = project.config.spec;
  if (spec === undefined) return { project, diagnostics, ask: undefined };
  const executor = await createDuckDbExecutor({ root, config: spec });
  executors.push(executor);
  const ask = async (input: Record<string, unknown>) => {
    const parsed = parseMetricQuery({ ...RANGE, ...input });
    if (parsed.query === undefined) return { diagnostics: parsed.diagnostics };
    return answerQuery(project, parsed.query, executor);
  };
  return { project, diagnostics, ask };
}

const executors: { close(): Promise<void> }[] = [];
let ask: NonNullable<Awaited<ReturnType<typeof open>>["ask"]>;
beforeAll(async () => {
  const opened = await open();
  if (opened.ask === undefined) throw new Error("invalid project");
  ask = opened.ask;
}, 60_000);
afterAll(async () => {
  for (const e of executors) await e.close();
  await removeProjects();
});

const errors = (result: {
  diagnostics: { code: string; severity: string; pointer?: string; expected?: string[] }[];
}) =>
  result.diagnostics
    .filter((d) => d.severity === "error")
    .map((d) => [d.code, d.pointer, d.expected]);

describe("queries reach only the columns the project shows", () => {
  it("refuses grouping, filtering and sorting by a column no page, segment or metric shows", async () => {
    const shown = ["channel", "region"];
    const cases: [Record<string, unknown>, string][] = [
      [{ metrics: ["revenue"], by: ["email"] }, "/by/0"],
      [{ metrics: ["revenue"], by: ["EMAIL"] }, "/by/0"],
      [
        { metrics: ["revenue"], filters: [{ column: "email", op: "eq", value: "a@example.com" }] },
        "/filters/0/column",
      ],
      [{ metrics: ["revenue"], by: ["region"], sort: { by: "email", order: "asc" } }, "/sort/by"],
      [{ metrics: ["revenue"], by: ["no_such_column"] }, "/by/0"],
    ];
    for (const [input, pointer] of cases) {
      const result = await ask(input);
      expect([JSON.stringify(input), errors(result)]).toEqual([
        JSON.stringify(input),
        [["HM2052", pointer, shown]],
      ]);
      expect("answer" in result && result.answer).toBeFalsy();
    }
  });

  it("refuses a column one source of a ratio shows and the other hides", async () => {
    const result = await ask({ metrics: ["per_signup"], by: ["email"] });
    expect(errors(result).map(([code]) => code)).toEqual(["HM2052"]);
  });

  it("refuses a filter column one source of a ratio lacks, listing only shown columns", async () => {
    const result = await ask({
      metrics: ["per_signup"],
      filters: [{ column: "channel", op: "eq", value: "Direct" }],
    });
    expect(errors(result)).toEqual([["HM2052", "/filters/0/column", ["region"]]]);
  });

  it("opens columns that query.columns lists, or every column with all", async () => {
    for (const columns of [{ orders: ["email"] }, { orders: "all" }]) {
      const opened = await open({ columns });
      const result = await opened.ask?.({ metrics: ["revenue"], by: ["email"] });
      expect(errors(result ?? { diagnostics: [] })).toEqual([]);
      expect(result && "answer" in result ? result.answer?.rows?.items.length : 0).toBe(4);
    }
    const signups = await open({ columns: { orders: ["email"] } });
    const hidden = await signups.ask?.({ metrics: ["signups"], by: ["email"] });
    expect(errors(hidden ?? { diagnostics: [] }).map(([code]) => code)).toEqual(["HM2052"]);
  });

  it("names an unknown source in query.columns", async () => {
    const opened = await open({ columns: { refunds: "all" } });
    expect(parseDiagnostics(opened.project).map((d) => [d.code, d.pointer])).toContainEqual([
      "HM3007",
      "/query/columns/refunds",
    ]);
  });
});

describe("shares and windows in rows answers", () => {
  it("gives shares of a total only when every part and the total are positive or zero", async () => {
    const result = await ask({ metrics: ["revenue", "net"], by: ["region"] });
    const rows = result && "answer" in result ? result.answer?.rows : undefined;
    expect(rows?.total?.values.net?.value).toBe(-80);
    for (const item of rows?.items ?? []) {
      expect(item.values.revenue?.share).toBeCloseTo((item.values.revenue?.value ?? 0) / 280, 12);
      expect(item.values.net?.share).toBeUndefined();
      expect(item.values.net?.share_formatted).toBeUndefined();
    }
    expect(rows?.total?.values.net?.share).toBeUndefined();
    expect(Object.keys(rows?.shares_omitted ?? {})).toEqual(["net"]);
  });

  it("states only the asked range and comparison at the top, and each number's window on the number", async () => {
    const result = await ask({ metrics: ["revenue"], compare: "previous_period" });
    const answer = result && "answer" in result ? result.answer : undefined;
    expect(answer?.window).toEqual({ range: RANGE.range, compare: "previous_period" });
    expect(answer?.values?.[0]?.current).toEqual({ start: "2026-01-01", end: "2026-01-10" });
  });
});
