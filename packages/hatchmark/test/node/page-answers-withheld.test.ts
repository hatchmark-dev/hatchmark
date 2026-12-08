import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { stateDir } from "../../src/node/state.js";
import type { PageAnswers } from "../../src/query/page-answers.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, removeProjects, writeProject } from "./fixture.js";

afterAll(removeProjects);

function orders(): string {
  const lines = ["ordered_at,customer,channel,region,amount"];
  for (let i = 0; i < 600; i++) {
    const at = new Date(Date.parse("2026-10-31T12:00:00Z") - (i % 120) * 86_400_000);
    lines.push(
      [
        at.toISOString(),
        `C${(i * 7) % 61}`,
        ["Direct", "Online", "Retail"][i % 3],
        ["East", "West"][i % 2],
        (i % 90) + 1,
      ].join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

const base = { type: "aggregate", table: "orders", time: "ordered_at" };

it("leaves out the states where the page withholds a KPI or a value its title shows", async () => {
  const { root } = await writeProject({
    "hatchmark.yaml": {
      ...PROJECT_DEFAULTS,
      timezone: "UTC",
      sources: { orders: { type: "csv", path: "data/orders.csv" } },
    },
    "data/orders.csv": orders(),
    "metrics/revenue.yaml": metric({ ...base, aggregate: "sum", column: "amount" }),
    "metrics/customers.yaml": metric({ ...base, aggregate: "count_distinct", column: "customer" }),
    "dashboards/sales.yaml": {
      title: "Sales",
      period: { asOf: "latest_data", range: { last: 30, unit: "day" }, compare: "none" },
      filters: [
        {
          type: "select",
          id: "channel",
          column: "channel",
          multiple: true,
          default: ["Direct", "Online"],
        },
        { type: "select", id: "region", column: "region" },
      ],
      blocks: [
        { type: "kpi", id: "revenue", metric: "revenue" },
        { type: "kpi", id: "titled", metric: "revenue", title: "From {{customers}} customers" },
        { type: "kpi", id: "customers", metric: "customers" },
      ],
    },
  });
  const site = await buildProject(root, ["--split"]);
  expect(site.code, JSON.stringify(site.report)).toBe(0);
  const built: PageAnswers = JSON.parse(
    await readFile(path.join(stateDir(root, {}), "answers.json"), "utf8"),
  );
  const picked = (a: { state: { filters?: unknown[] } }) => (a.state.filters ?? []).length > 1;
  expect(built.answers.filter((a) => !picked(a)).map((a) => a.block)).toEqual([
    "revenue",
    "titled",
    "customers",
  ]);
  expect(built.answers.filter(picked).map((a) => a.block)).toEqual(["revenue", "revenue"]);
  expect(
    built.unanswered.map((g) => [g.block, g.diagnostics.map((d) => d.message.split(":")[0])]),
  ).toEqual(
    ["East", "West"].flatMap(() => [
      ["titled", ['the page shows no value for block "titled" in this state']],
      ["customers", ['the page shows no value for block "customers" in this state']],
    ]),
  );
});
