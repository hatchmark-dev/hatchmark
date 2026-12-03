import { rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DashboardData } from "../../src/compiler/index.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { answerQuery, answerText, parseMetricQuery } from "../../src/query/index.js";
import type { Project } from "../../src/spec/index.js";
import { copyProject, loadAt, Oracle, run } from "./fixture.js";

const NORTHWIND = fileURLToPath(new URL("../../../../examples/northwind-cloud/", import.meta.url));
const WINDOW = "day >= DATE '2025-12-01' AND day < DATE '2026-11-29'";

let oracle: Oracle;
let project: Project;
let root: string;
let page: DashboardData;
let executor: Awaited<ReturnType<typeof createDuckDbExecutor>>;

beforeAll(async () => {
  oracle = await Oracle.open();
  root = await copyProject(NORTHWIND, "hatchmark-blocks-");
  project = (await loadAt(root)).project;
  const config = project.config.spec;
  if (config === undefined) throw new Error("invalid hatchmark.yaml");
  executor = await createDuckDbExecutor({ root, config });
  const shown = await run(root, project, "revenue");
  if (shown.data === undefined) throw new Error(JSON.stringify(shown.diagnostics));
  page = shown.data;
  await oracle.run(
    `CREATE TABLE movements AS SELECT * FROM read_csv('${root}/data/arr_movements.csv', header = true, columns = {'day': 'DATE', 'account': 'VARCHAR', 'plan': 'VARCHAR', 'region': 'VARCHAR', 'kind': 'VARCHAR', 'amount': 'DOUBLE'})`,
  );
}, 120_000);
afterAll(async () => {
  await executor.close();
  oracle.close();
  await rm(root, { recursive: true, force: true });
});

async function ask(input: Record<string, unknown>) {
  const parsed = parseMetricQuery({ dashboard: "revenue", ...input });
  if (parsed.query === undefined) return { diagnostics: parsed.diagnostics };
  return answerQuery(project, parsed.query, executor);
}

const errors = (r: { diagnostics: { severity: string }[] }) =>
  r.diagnostics.filter((d) => d.severity === "error");

async function movement(kind: string, where = ""): Promise<number> {
  const [row] = await oracle.rows(
    `SELECT sum(amount) AS v FROM movements WHERE kind = '${kind}' AND ${WINDOW}${where}`,
  );
  return Number(row?.v);
}

describe("a block question answers with exactly the numbers the block shows", () => {
  it("gives every block of a page that compares, as the page assembles it", async () => {
    expect(page.blocks.map((b) => b.type).sort()).toEqual(
      ["area", "cohort", "kpi", "kpi", "kpi", "kpi", "table", "text", "waterfall"].sort(),
    );
    for (const shown of page.blocks) {
      const result = await ask({ block: shown.id });
      expect(errors(result)).toEqual([]);
      expect(result.answer?.kind).toBe("block");
      expect(result.answer?.block).toEqual({
        dashboard: "revenue",
        id: shown.id,
        type: shown.type,
        data: shown,
      });
      expect(result.answer?.provenance.as_of).toBe(page.asOf);
      expect(result.answer?.window).toEqual({
        range: page.period.range,
        compare: page.period.compare,
      });
      expect(result.answer?.matches.map((m) => m.block)).toEqual([shown.id]);
    }
  });

  it("matches the waterfall's steps to SQL over the page's window", async () => {
    const bridge = page.blocks.find((b) => b.type === "waterfall");
    if (bridge?.type !== "waterfall") throw new Error("no waterfall");
    const result = await ask({ block: bridge.id });
    const data = result.answer?.block?.data;
    if (data?.type !== "waterfall") throw new Error("no waterfall answer");
    expect(data.window).toEqual({ start: "2025-12-01", end: "2026-11-29" });
    const step = (m: string) => data.steps.find((s) => s.metric === m)?.value;
    expect(step("new_arr")).toBeCloseTo(await movement("new"), 6);
    expect(step("expansion_arr")).toBeCloseTo(await movement("expansion"), 6);
    expect(answerText(result.answer as never)).toContain(
      "Every number the block shows is in block.data.",
    );
  });

  it("gives a KPI's comparison, a chart's series and a table's rows with their text", async () => {
    const kpi = page.blocks.find((b) => b.type === "kpi" && b.metric === "new_arr");
    if (kpi?.type !== "kpi") throw new Error("no KPI");
    const card = await ask({ block: kpi.id });
    expect(card.answer?.values?.[0]?.previous).toBe(kpi.previousValue);
    expect(card.answer?.values?.[0]?.change_formatted).toBeDefined();
    const off = await ask({ block: kpi.id, compare: "none" });
    expect(off.answer?.values?.[0]?.previous).toBeUndefined();
    expect(off.answer?.window.compare).toBe("none");
    expect(off.answer?.matches).toEqual([]);

    const area = page.blocks.find((b) => b.type === "area");
    if (area?.type !== "area") throw new Error("no area");
    const series = await ask({ block: area.id });
    expect(series.answer?.series?.lines.map((l) => l.values)).toEqual(
      area.series.map((s) => s.values),
    );

    const table = page.blocks.find((b) => b.type === "table");
    if (table?.type !== "table") throw new Error("no table");
    const rows = await ask({ block: table.id });
    expect(rows.answer?.rows?.items.map((i) => i.values.account_arr?.value)).toEqual(
      table.rows.filter((r) => r.kind !== "other").map((r) => r.values.account_arr),
    );
  });

  it("reads the block under a filter of the question's own, citing nothing", async () => {
    const bridge = page.blocks.find((b) => b.type === "waterfall");
    const result = await ask({
      block: bridge?.id,
      filters: [{ column: "region", op: "eq", value: "EMEA" }],
    });
    expect(errors(result)).toEqual([]);
    const data = result.answer?.block?.data;
    if (data?.type !== "waterfall") throw new Error("no waterfall answer");
    const step = data.steps.find((s) => s.metric === "new_arr")?.value;
    expect(step).toBeCloseTo(await movement("new", " AND region = 'EMEA'"), 6);
    expect(step).not.toBeCloseTo(await movement("new"), 6);
    expect(result.answer?.matches).toEqual([]);
  });

  it("refuses a block it can't place and a question that mixes block and metrics", async () => {
    const bridge = page.blocks.find((b) => b.type === "waterfall")?.id ?? "";
    const typo = `${bridge}0`;
    const unknown = await ask({ block: typo });
    expect(unknown.diagnostics.map((d) => [d.code, d.message, d.expected])).toEqual([
      [
        "HM0002",
        `unknown block "${typo}" on dashboard "revenue"; did you mean "${bridge}"?`,
        page.blocks.map((b) => b.id),
      ],
    ]);
    const mixed = parseMetricQuery({
      dashboard: "revenue",
      block: "waterfall_2",
      metrics: ["arr"],
      grain: "month",
    });
    expect(mixed.diagnostics.map((d) => [d.code, d.pointer])).toEqual([
      ["HM3007", "/metrics"],
      ["HM3007", "/grain"],
    ]);
    const alone = parseMetricQuery({ block: "waterfall_2" });
    expect(alone.diagnostics.map((d) => [d.code, d.pointer])).toEqual([["HM3007", "/block"]]);
    const empty = parseMetricQuery({ range: "last_12_months" });
    expect(empty.diagnostics.map((d) => [d.code, d.pointer])).toEqual([["HM3007", "/metrics"]]);
  });
});
