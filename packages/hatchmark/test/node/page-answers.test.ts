import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { stateDir } from "../../src/node/state.js";
import {
  answerQuery,
  answerText,
  type MetricQuery,
  parseMetricQuery,
} from "../../src/query/index.js";
import type { PageAnswers } from "../../src/query/page-answers.js";
import { PROJECT_DEFAULTS, type Project } from "../../src/spec/index.js";
import { buildProject, metric, removeProjects, writeProject } from "./fixture.js";

const base = { type: "aggregate", table: "orders", time: "ordered_at" };
const END = Date.parse("2026-11-30T00:00:00Z");

function orders(): string {
  const lines = ["ordered_at,customer_id,region,channel,category,status,amount"];
  for (let i = 0; i < 900; i++) {
    const at = new Date(END - ((i * 7919) % 420) * 86_400_000 - ((i * 37) % 24) * 3_600_000);
    lines.push(
      [
        at.toISOString(),
        `C${(i * 13) % 97}`,
        ["Americas", "EMEA", "APAC"][i % 3],
        ["Organic search", "Social", "Email", "Direct"][i % 4],
        ["Apparel", "Electronics", "Home"][Math.floor(i / 3) % 3],
        i % 9 === 0 ? "refunded" : "paid",
        ((i * 53) % 240) + 0.5,
      ].join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

const PERIODS = [{ last: 30, unit: "day" }, { to_date: "quarter" }, "last_12_months"];

let root: string;
let project: Project;
let built: PageAnswers;

beforeAll(async () => {
  ({ root, project } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      name: "page-answers",
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
      nav: ["plain", { group: "Sales", pages: ["sales"] }],
    },
    "data/orders.csv": orders(),
    "segments/big.yaml": { label: "Big", filters: [{ column: "amount", op: "gte", value: 100 }] },
    "segments/web.yaml": {
      label: "Web",
      filters: [{ column: "channel", op: "in", values: ["Organic search", "Social"] }],
    },
    "metrics/revenue.yaml": metric(
      { ...base, aggregate: "sum", column: "amount" },
      { type: "currency" },
    ),
    "metrics/orders.yaml": metric({ ...base, aggregate: "count" }),
    "metrics/customers.yaml": metric({
      ...base,
      aggregate: "count_distinct",
      column: "customer_id",
    }),
    "metrics/aov.yaml": {
      label: "AOV",
      type: "ratio",
      numerator: "revenue",
      denominator: "orders",
      format: { type: "currency", decimals: 2 },
      better: "up",
    },
    "dashboards/sales.yaml": {
      title: "Sales",
      period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
      filters: [
        { type: "period", id: "period", options: PERIODS, default: "last_12_months" },
        { type: "select", id: "region", column: "region" },
        {
          type: "select",
          id: "category",
          column: "category",
          options: ["Apparel", "Electronics", "Home", "Toys"],
          default: "Electronics",
        },
        {
          type: "select",
          id: "status",
          column: "status",
          multiple: true,
          default: ["paid"],
        },
        { type: "segment", id: "segment", segments: ["big", "web"], default: ["web"] },
      ],
      blocks: [
        { type: "kpi", id: "revenue", metric: "revenue" },
        { type: "kpi", id: "orders", metric: "orders", compare: "none" },
        { type: "kpi", id: "customers", metric: "customers" },
        { type: "kpi", id: "aov", metric: "aov" },
        { type: "table", id: "by_region", by: ["region"], metrics: ["revenue"] },
      ],
    },
    "dashboards/plain.yaml": {
      title: "Plain",
      period: { asOf: "latest_data", range: "last_90_days", compare: "previous_year" },
      blocks: [{ type: "kpi", id: "orders", metric: "orders" }],
    },
  }));
  const site = await buildProject(root, ["--split"]);
  expect([site.code, JSON.stringify(site.report).slice(0, 1500)]).toEqual([0, expect.anything()]);
  built = JSON.parse(await readFile(path.join(stateDir(root, {}), "answers.json"), "utf8"));
}, 120_000);
afterAll(removeProjects);

describe("answers from the built pages", () => {
  it("covers every KPI in every period, select value and added segment", () => {
    expect(built.unanswered).toEqual([]);
    const regions = 3;
    const variants = 1 + regions + 3 + 1;
    const sales = built.answers.filter((a) => a.dashboard === "sales");
    expect(sales.length).toBe(PERIODS.length * variants * 4);
    expect(built.answers.filter((a) => a.dashboard === "plain").length).toBe(1);
    const keys = built.answers.map((a) => JSON.stringify([a.dashboard, a.block, a.state]));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("equals the live answer to the same question, number for number", async () => {
    const config = project.config.spec;
    if (config === undefined) throw new Error("no project config");
    const executor = await createDuckDbExecutor({ root, config });
    try {
      for (const entry of built.answers) {
        const asked = Object.fromEntries(
          Object.entries(entry.state).filter(
            ([key]) => !entry.defaults.includes(key as keyof typeof entry.state),
          ),
        );
        const { query, diagnostics } = parseMetricQuery({
          dashboard: entry.dashboard,
          block: entry.block,
          ...asked,
        });
        expect(diagnostics).toEqual([]);
        const live = await answerQuery(project, query as MetricQuery, executor);
        expect(live.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
        expect([entry.dashboard, entry.block, entry.state, entry.answer]).toEqual([
          entry.dashboard,
          entry.block,
          entry.state,
          live.answer,
        ]);
        expect(entry.text).toBe(answerText(entry.answer));
        expect(entry.metrics).toEqual(
          entry.answer.block?.data.type === "kpi" ? [entry.answer.block.data.metric] : [],
        );
      }
    } finally {
      await executor.close();
    }
  }, 300_000);

  it("states the page's defaults in full", () => {
    const first = built.answers.find(
      (a) => a.dashboard === "sales" && a.defaults.length === 3 && a.block === "revenue",
    );
    expect(first?.state).toEqual({
      range: "last_12_months",
      filters: [
        { column: "category", op: "eq", value: "Electronics" },
        { column: "status", op: "in", values: ["paid"] },
      ],
      segments: ["web"],
    });
  });
});
