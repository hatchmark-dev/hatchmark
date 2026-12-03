import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { runDashboard } from "../../src/compiler/index.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { answerQuery, parseMetricQuery } from "../../src/query/index.js";
import { fromYaml, toYaml } from "../yaml.js";
import { copyProject, EXAMPLE, loadAt, run } from "./fixture.js";

const FULL = process.env.HM_SWEEP === "full";
const EXAMPLES = fileURLToPath(new URL("../../../../examples/", import.meta.url));
const roots: string[] = [];

afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

type Page = Record<string, unknown> & {
  period?: Record<string, unknown>;
  filters?: Record<string, unknown>[];
};
type Variant = { name: string; question: Record<string, unknown>; page: (p: Page) => Page };

async function copy(from: string): Promise<string> {
  const root = await copyProject(from, "hatchmark-block-");
  roots.push(root);
  return root;
}

const withFilter = (p: Page, type: string, patch: Record<string, unknown>): Page => ({
  ...p,
  filters: (p.filters ?? []).map((f) =>
    f.type === type || f.id === type ? { ...f, ...patch } : f,
  ),
});

function variants(p: Page): Variant[] {
  const out: Variant[] = [];
  for (const compare of ["none", "previous_period", "previous_year"]) {
    if (p.period?.compare === compare) continue;
    out.push({
      name: `compare ${compare}`,
      question: { compare },
      page: (d) => ({ ...d, period: { ...d.period, compare } }),
    });
  }
  const preset = (p.filters ?? []).find((f) => f.type === "period");
  for (const option of (preset?.options as unknown[] | undefined) ?? []) {
    if (JSON.stringify(option) === JSON.stringify(preset?.default)) continue;
    out.push({
      name: `period preset ${JSON.stringify(option)}`,
      question: { range: option },
      page: (d) => withFilter(d, "period", { default: option }),
    });
  }
  for (const asOf of ["latest_data", "latest_common_data", "2026-06-30"]) {
    if (p.period?.asOf === asOf) continue;
    out.push({
      name: `as of ${asOf}`,
      question: { as_of: asOf },
      page: (d) => ({ ...d, period: { ...d.period, asOf } }),
    });
  }
  return out;
}

async function expectSameBlocks(
  root: string,
  dashboard: string,
  question: Record<string, unknown>,
  oracleRoot: string = root,
): Promise<number> {
  const { project } = await loadAt(root);
  const config = project.config.spec;
  if (config === undefined) throw new Error("invalid hatchmark.yaml");
  const shown = await run(oracleRoot, (await loadAt(oracleRoot)).project, dashboard);
  if (shown.data === undefined) return 0;
  const executor = await createDuckDbExecutor({ root, config });
  try {
    for (const block of shown.data.blocks) {
      const parsed = parseMetricQuery({ dashboard, block: block.id, ...question });
      if (parsed.query === undefined) throw new Error(JSON.stringify(parsed.diagnostics));
      const result = await answerQuery(project, parsed.query, executor);
      expect(
        result.diagnostics.filter((d) => d.severity === "error"),
        `${dashboard}/${block.id}${JSON.stringify(question)}`,
      ).toEqual([]);
      expect(result.answer?.provenance.as_of, block.id).toBe(shown.data.asOf);
      expect(result.answer?.block?.data, `${dashboard}/${block.id}`).toEqual(block);
    }
  } finally {
    await executor.close();
  }
  return shown.data.blocks.length;
}

async function pageFile(root: string, dashboard: string): Promise<Page> {
  return fromYaml(await readFile(`${root}/dashboards/${dashboard}.yaml`, "utf8")) as Page;
}

const names = (await readdir(EXAMPLES, { withFileTypes: true }))
  .filter((d) => d.isDirectory() && !["embed"].includes(d.name))
  .map((d) => d.name);

describe("every block of every example answers as its page shows it", () => {
  for (const name of names) {
    it(name, async () => {
      const root = await copy(`${EXAMPLES}${name}/`);
      const { project } = await loadAt(root);
      let blocks = 0;
      for (const dashboard of project.dashboards.keys()) {
        blocks += await expectSameBlocks(root, dashboard, {});
        if (!FULL) continue;
        const original = await pageFile(root, dashboard);
        const oracle = await copy(`${EXAMPLES}${name}/`);
        for (const variant of variants(original)) {
          await writeFile(`${oracle}/dashboards/${dashboard}.yaml`, toYaml(variant.page(original)));
          await expectSameBlocks(root, dashboard, variant.question, oracle);
        }
      }
      expect(blocks).toBeGreaterThan(0);
    }, 600_000);
  }
});

describe("a range that is one of the page's period presets", () => {
  it("reads a cohort as the page does with that preset picked", async () => {
    const root = await copy(`${EXAMPLES}northwind-cloud/`);
    const oracle = await copy(`${EXAMPLES}northwind-cloud/`);
    const original = await pageFile(oracle, "revenue");
    await writeFile(
      `${oracle}/dashboards/revenue.yaml`,
      toYaml(withFilter(original, "period", { default: "year_to_date" })),
    );
    const shown = await run(oracle, (await loadAt(oracle)).project, "revenue");
    const cohort = shown.data?.blocks.find((b) => b.type === "cohort");
    if (cohort?.type !== "cohort") throw new Error("no cohort");
    const { project } = await loadAt(root);
    const config = project.config.spec;
    if (config === undefined) throw new Error("invalid hatchmark.yaml");
    const executor = await createDuckDbExecutor({ root, config });
    try {
      const parsed = parseMetricQuery({
        dashboard: "revenue",
        block: cohort.id,
        range: "year_to_date",
      });
      if (parsed.query === undefined) throw new Error(JSON.stringify(parsed.diagnostics));
      const result = await answerQuery(project, parsed.query, executor);
      expect(result.answer?.block?.data).toEqual(cohort);
      expect(result.answer?.matches).toEqual([]);
    } finally {
      await executor.close();
    }
  }, 120_000);
});

const SEGMENTS = {
  big: { label: "Big", filters: [{ column: "amount", op: "gte", value: 100 }] },
  small: { label: "Small", filters: [{ column: "amount", op: "lt", value: 30 }] },
};

const KITCHEN: Page = {
  title: "Every block",
  period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
  filters: [
    {
      type: "period",
      id: "period",
      options: ["last_12_months", { to_date: "quarter" }],
      default: "last_12_months",
      custom: false,
    },
    { type: "grain", id: "grain", options: ["week", "month"], default: "month" },
    { type: "select", id: "region", column: "region" },
    {
      type: "select",
      id: "channel",
      column: "channel",
      options: ["Direct", "Email", "Social"],
      default: "Email",
    },
    { type: "segment", id: "seg", segments: ["big", "small"], default: [] },
  ],
  blocks: [
    { type: "kpi", metric: "revenue", sparkline: true, title: "Revenue {{revenue.change_pct}}" },
    { type: "kpi", metric: "refund_rate", compare: "previous_year" },
    {
      type: "group",
      blocks: [
        { type: "kpi", metric: "customers" },
        { type: "kpi", metric: "avg_order_value" },
      ],
    },
    {
      type: "line",
      metrics: ["revenue"],
      grain: "month",
      grains: ["week", "month"],
      split: "region",
    },
    {
      type: "line",
      metrics: ["orders", "refunded_orders"],
      grain: "month",
      grains: ["week", "month"],
    },
    {
      type: "area",
      metrics: ["revenue"],
      grain: "month",
      grains: ["week", "month"],
      split: "channel",
      stack: "percent",
    },
    { type: "bar", metrics: ["orders"], by: "country" },
    { type: "bar", metrics: ["revenue"], grain: "month", grains: ["week", "month"] },
    { type: "pie", metric: "revenue", by: "region" },
    { type: "donut", metric: "orders", by: "category", limit: 2 },
    { type: "bar_list", metric: "revenue", by: "country", limit: 5 },
    {
      type: "table",
      by: ["country"],
      metrics: ["revenue", "orders", "avg_order_value", "refund_rate"],
      percentOfTotal: ["revenue"],
      limit: 5,
    },
    { type: "table", by: ["region", "category"], metrics: ["revenue", "customers"], limit: 4 },
    { type: "scatter", x: "orders", y: "revenue", by: "country", color: "region" },
    { type: "heatmap", x: "region", y: "category", value: "revenue" },
    { type: "funnel", steps: ["placed_orders", "orders"] },
    { type: "cohort", metric: "customers", grain: "quarter" },
    { type: "map", geo: "world-countries", region: "country", value: "orders" },
    { type: "map", id: "catmap", geo: "world-countries", region: "country", value: "category" },
    { type: "heatmap", id: "catheat", x: "region", y: "channel", value: "status" },
    { type: "text", markdown: "Plain prose with no numbers." },
    {
      type: "text",
      markdown: "Revenue was {{revenue}}, {{revenue.change_pct}} on {{revenue.previous}}.",
    },
  ],
};

async function kitchen(page: Page): Promise<string> {
  const root = await copy(EXAMPLE);
  await mkdir(`${root}/segments`, { recursive: true });
  for (const [name, segment] of Object.entries(SEGMENTS)) {
    await writeFile(`${root}/segments/${name}.yaml`, toYaml(segment));
  }
  await writeFile(`${root}/dashboards/kitchen.yaml`, toYaml(page));
  return root;
}

const KITCHEN_VARIANTS: Variant[] = [
  { name: "defaults", question: {}, page: (p) => p },
  {
    name: "a select filter",
    question: { filters: [{ column: "region", op: "eq", value: "EMEA" }] },
    page: (p) => withFilter(p, "region", { default: "EMEA" }),
  },
  {
    name: "a filter that matches no rows",
    question: { filters: [{ column: "region", op: "eq", value: "Nowhere" }] },
    page: (p) => withFilter(p, "region", { default: "Nowhere" }),
  },
  {
    name: "a segment",
    question: { segments: ["big"] },
    page: (p) => withFilter(p, "seg", { default: ["big"] }),
  },
  {
    name: "a period preset",
    question: { range: { to_date: "quarter" } },
    page: (p) => withFilter(p, "period", { default: { to_date: "quarter" } }),
  },
  {
    name: "another comparison",
    question: { compare: "previous_year" },
    page: (p) => ({ ...p, period: { ...p.period, compare: "previous_year" } }),
  },
  {
    name: "a fixed as-of",
    question: { as_of: "2026-03-15" },
    page: (p) => ({ ...p, period: { ...p.period, asOf: "2026-03-15" } }),
  },
];

describe("every block type answers as its page shows it", () => {
  const root = kitchen(KITCHEN);
  for (const variant of FULL ? KITCHEN_VARIANTS : KITCHEN_VARIANTS.slice(0, 5)) {
    it(variant.name, async () => {
      const oracle = await kitchen(variant.page(KITCHEN));
      expect(await expectSameBlocks(await root, "kitchen", variant.question, oracle)).toBe(23);
    }, 300_000);
  }
});

describe("a range a reader picks on a page that offers the calendar", () => {
  for (const range of [{ start: "2026-01-01", end: "2026-07-01" }, { to_date: "quarter" }]) {
    it(JSON.stringify(range), async () => {
      const calendar: Page = withFilter(KITCHEN, "period", { custom: true });
      const root = await kitchen(calendar);
      const { project } = await loadAt(root);
      const config = project.config.spec;
      if (config === undefined) throw new Error("invalid hatchmark.yaml");
      const executor = await createDuckDbExecutor({ root, config });
      try {
        const shown = await runDashboard(project, "kitchen", executor, undefined, {
          period: range,
        });
        expect(shown.data?.blocks.length).toBe(23);
        for (const block of shown.data?.blocks ?? []) {
          const parsed = parseMetricQuery({ dashboard: "kitchen", block: block.id, range });
          if (parsed.query === undefined) throw new Error(JSON.stringify(parsed.diagnostics));
          const result = await answerQuery(project, parsed.query, executor);
          expect(
            result.diagnostics.filter((d) => d.severity === "error"),
            block.id,
          ).toEqual([]);
          expect(result.answer?.block?.data, block.id).toEqual(block);
          expect(result.answer?.window.range, block.id).toEqual(range);
        }
      } finally {
        await executor.close();
      }
    }, 300_000);
  }
});

type State = { name: string; bindings: Record<string, unknown>; question: Record<string, unknown> };

const CUSTOM = { start: "2026-01-01", end: "2026-07-01" };
const region = (value: string) => ({ filters: [{ column: "region", op: "eq", value }] });
const STATES: State[] = [
  ...[
    "last_12_months",
    { to_date: "quarter" },
    CUSTOM,
    { start: "2025-02-10", end: "2025-03-03" },
  ].map((range) => ({
    name: `range ${JSON.stringify(range)}`,
    bindings: { period: range },
    question: { range },
  })),
  ...["Americas", "EMEA", "APAC"].map((value) => ({
    name: `region ${value}`,
    bindings: { region: value },
    question: region(value),
  })),
  ...["Direct", "Social"].map((value) => ({
    name: `channel ${value}`,
    bindings: { channel: value },
    question: { filters: [{ column: "channel", op: "eq", value }] },
  })),
  { name: "segment big", bindings: { seg: ["big"] }, question: { segments: ["big"] } },
  {
    name: "segments big and small",
    bindings: { seg: ["big", "small"] },
    question: { segments: ["big", "small"] },
  },
  {
    name: "custom range, a region and a segment",
    bindings: { period: CUSTOM, region: "EMEA", seg: ["big"] },
    question: { range: CUSTOM, ...region("EMEA"), segments: ["big"] },
  },
  {
    name: "a preset and a region",
    bindings: { period: { to_date: "quarter" }, region: "APAC" },
    question: { range: { to_date: "quarter" }, ...region("APAC") },
  },
];

describe("every state a reader can pick on a page", () => {
  for (const state of STATES) {
    it(state.name, async () => {
      const root = await kitchen(withFilter(KITCHEN, "period", { custom: true }));
      const { project } = await loadAt(root);
      const config = project.config.spec;
      if (config === undefined) throw new Error("invalid hatchmark.yaml");
      const executor = await createDuckDbExecutor({ root, config });
      try {
        const shown = await runDashboard(project, "kitchen", executor, undefined, state.bindings);
        expect(shown.data?.blocks.length).toBe(23);
        for (const block of shown.data?.blocks ?? []) {
          const parsed = parseMetricQuery({
            dashboard: "kitchen",
            block: block.id,
            ...state.question,
          });
          if (parsed.query === undefined) throw new Error(JSON.stringify(parsed.diagnostics));
          const result = await answerQuery(project, parsed.query, executor);
          expect(
            result.diagnostics.filter((d) => d.severity === "error"),
            block.id,
          ).toEqual([]);
          expect(result.answer?.provenance.as_of, block.id).toBe(shown.data?.asOf);
          expect(result.answer?.block?.data, block.id).toEqual(block);
        }
      } finally {
        await executor.close();
      }
    }, 300_000);
  }
});

const PICKS: [string, string, string, string[]][] = [
  ["northwind-cloud", "revenue", "plan", ["Starter", "Growth", "Enterprise"]],
  ["northwind-cloud", "revenue", "region", ["Americas", "EMEA", "APAC"]],
  ["harbor-hotels", "portfolio", "brand", ["Harbor Hotels", "Harbor Stay", "Harbor Reserve"]],
  ["harbor-hotels", "portfolio", "region", ["Europe", "Americas", "Asia Pacific"]],
  ["juniper-co", "online_store", "channel", ["Paid search", "Organic search", "Email"]],
  ["meridian-pay", "global_payments", "network", ["Visa", "Mastercard", "Amex"]],
];

describe("a select pick on an example page, including blocks the select leaves alone", () => {
  for (const [name, dashboard, column, values] of FULL ? PICKS : PICKS.slice(4, 5)) {
    it(`${name} ${column}`, async () => {
      const root = await copy(`${EXAMPLES}${name}/`);
      const { project } = await loadAt(root);
      const config = project.config.spec;
      if (config === undefined) throw new Error("invalid hatchmark.yaml");
      const select = project.dashboards
        .get(dashboard)
        ?.spec?.filters?.find((f) => f.type === "select" && f.column === column);
      if (select === undefined) throw new Error(`no ${column} select`);
      const executor = await createDuckDbExecutor({ root, config });
      try {
        for (const value of values) {
          const shown = await runDashboard(project, dashboard, executor, undefined, {
            [select.id]: value,
          });
          for (const block of shown.data?.blocks ?? []) {
            const parsed = parseMetricQuery({
              dashboard,
              block: block.id,
              filters: [{ column, op: "eq", value }],
            });
            if (parsed.query === undefined) throw new Error(JSON.stringify(parsed.diagnostics));
            const result = await answerQuery(project, parsed.query, executor);
            const at = `${block.id} ${value}`;
            expect(
              result.diagnostics.filter((d) => d.severity === "error"),
              at,
            ).toEqual([]);
            expect(result.answer?.block?.data, at).toEqual(block);
          }
        }
      } finally {
        await executor.close();
      }
    }, 300_000);
  }
});
