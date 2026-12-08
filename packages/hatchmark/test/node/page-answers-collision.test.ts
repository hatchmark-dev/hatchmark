import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { stateDir } from "../../src/node/state.js";
import { answerQuery, parseMetricQuery } from "../../src/query/index.js";
import type { PageAnswers } from "../../src/query/page-answers.js";
import { PROJECT_DEFAULTS, type Project } from "../../src/spec/index.js";
import { buildProject, metric, removeProjects, writeProject } from "./fixture.js";

afterAll(removeProjects);

const select = (id: string) => ({ type: "select", id, column: "region", default: "East" });
const regions = ["East", "West"];
const period = { asOf: "latest_data", range: { last: 2, unit: "day" }, compare: "previous_period" };

async function fixture(filters: object[] = []) {
  return writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      timezone: "America/New_York",
      nav: ["sales"],
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "data/orders.csv":
      "ordered_at,region,status,amount\n2026-07-29T14:00:00Z,East,paid,5\n2026-07-29T16:00:00Z,West,paid,7\n2026-07-30T14:00:00Z,East,paid,10\n2026-07-30T16:00:00Z,West,returned,80\n2026-07-31T14:00:00Z,East,paid,20\n2026-07-31T16:00:00Z,West,paid,30\n",
    "metrics/revenue.yaml": metric({
      type: "aggregate",
      table: "orders",
      time: "ordered_at",
      aggregate: "sum",
      column: "amount",
    }),
    "segments/large.yaml": {
      label: "Large",
      filters: [{ column: "amount", op: "gte", value: 20 }],
    },
    "segments/paid.yaml": {
      label: "Paid",
      filters: [{ column: "status", op: "eq", value: "paid" }],
    },
    "dashboards/sales.yaml": {
      title: "Sales",
      period,
      filters,
      blocks: [{ type: "kpi", id: "revenue", metric: "revenue", sparkline: true }],
    },
  });
}

async function live(root: string, project: Project, args: Record<string, unknown>) {
  const config = project.config.spec;
  if (!config) throw new Error("invalid config");
  const executor = await createDuckDbExecutor({ root, config });
  try {
    const { query, diagnostics } = parseMetricQuery({
      dashboard: "sales",
      block: "revenue",
      ...args,
    });
    expect(diagnostics).toEqual([]);
    if (!query) throw new Error("invalid query");
    const result = await answerQuery(project, query, executor);
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    return result.answer;
  } finally {
    await executor.close();
  }
}

async function artifact(root: string) {
  const site = await buildProject(root, ["--split"]);
  expect(site.code, JSON.stringify(site.report)).toBe(0);
  const raw = await readFile(path.join(stateDir(root, {}), "answers.json"), "utf8");
  return { raw, body: JSON.parse(raw) as PageAnswers };
}

it("records both predicates when two selects filter the same column, and each answer equals live", async () => {
  const { root, project } = await fixture([select("area"), select("territory")]);
  const { body } = await artifact(root);
  expect(body.unanswered).toEqual([]);
  const east = { column: "region", op: "eq", value: regions[0] };
  const west = { column: "region", op: "eq", value: regions[1] };
  expect(body.answers.map((a) => a.state.filters)).toEqual([
    [east, east],
    [west, east],
    [east, west],
  ]);
  for (const entry of body.answers) {
    const asked = Object.fromEntries(
      Object.entries(entry.state).filter(
        ([key]) => !entry.defaults.includes(key as keyof typeof entry.state),
      ),
    );
    expect([entry.state, entry.answer]).toEqual([entry.state, await live(root, project, asked)]);
  }
  const alone = await live(root, project, { filters: [west] });
  expect(alone?.values?.[0]?.value).toBe(110);
  expect(body.answers.map((a) => a.answer.values?.[0]?.value)).not.toContain(110);
});
