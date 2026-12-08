import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { stateDir } from "../../src/node/state.js";
import {
  answerQuery,
  answerText,
  type MetricQuery,
  parseMetricQuery,
} from "../../src/query/index.js";
import type { PageAnswers } from "../../src/query/page-answers.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, metric, Oracle, removeProjects, writeProject } from "./fixture.js";

afterAll(removeProjects);

function canon(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canon);
  if (v !== null && typeof v === "object")
    return Object.fromEntries(
      Object.keys(v as object)
        .sort()
        .map((k) => [k, canon((v as Record<string, unknown>)[k])]),
    );
  return v;
}
function firstDiff(a: unknown, b: unknown, at = ""): string | undefined {
  if (JSON.stringify(canon(a)) === JSON.stringify(canon(b))) return undefined;
  if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {
    const keys = new Set([...Object.keys(a as object), ...Object.keys(b as object)]);
    for (const k of keys) {
      const d = firstDiff(
        (a as Record<string, unknown>)[k],
        (b as Record<string, unknown>)[k],
        `${at}/${k}`,
      );
      if (d !== undefined) return d;
    }
  }
  return (
    at +
    ": recorded " +
    JSON.stringify(a)?.slice(0, 200) +
    " live " +
    JSON.stringify(b)?.slice(0, 200)
  );
}

interface Outcome {
  built: PageAnswers;
  mismatches: string[];
  live: Map<string, unknown>;
  report: unknown;
}

async function compare(files: Record<string, unknown>): Promise<Outcome> {
  const { root, project, diagnostics } = await writeProject(files);
  const errors = diagnostics.filter((d) => d.severity === "error");
  if (errors.length > 0) throw new Error(JSON.stringify(errors).slice(0, 1500));
  const site = await buildProject(root, ["--split"]);
  if (site.code !== 0)
    throw new Error(
      JSON.stringify(
        (site.report as { diagnostics: { severity: string }[] }).diagnostics.filter(
          (d) => d.severity === "error",
        ),
      ).slice(0, 2000),
    );
  const built: PageAnswers = JSON.parse(
    await readFile(path.join(stateDir(root, {}), "answers.json"), "utf8"),
  );
  const config = project.config.spec;
  if (config === undefined) throw new Error("no config");
  const executor = await createDuckDbExecutor({ root, config });
  const mismatches: string[] = [];
  const live = new Map<string, unknown>();
  try {
    const ask = async (dashboard: string, block: string, asked: Record<string, unknown>) => {
      const parsed = parseMetricQuery({ dashboard, block, ...asked });
      if (parsed.query === undefined) return { parse: parsed.diagnostics };
      return answerQuery(project, parsed.query as MetricQuery, executor);
    };
    for (const entry of built.answers) {
      const asked = Object.fromEntries(
        Object.entries(entry.state).filter(([k]) => !entry.defaults.includes(k as never)),
      );
      const tag = `${entry.dashboard}/${entry.block} ${JSON.stringify(entry.state)}`;
      const result = await ask(entry.dashboard, entry.block, asked);
      if ("parse" in result) {
        mismatches.push(
          tag +
            " :: recorded but the question does not parse " +
            JSON.stringify(result.parse).slice(0, 300),
        );
        continue;
      }
      live.set(tag, result.answer);
      const errs = result.diagnostics.filter((d) => d.severity === "error");
      if (errs.length > 0 || result.answer === undefined) {
        mismatches.push(
          tag +
            " :: recorded an answer, live errors " +
            JSON.stringify(errs.map((d) => [d.code, d.message])),
        );
        continue;
      }
      const d = firstDiff(entry.answer, result.answer);
      if (d !== undefined) mismatches.push(`${tag} :: ${d}`);
      if (entry.text !== answerText(result.answer))
        mismatches.push(`${tag} :: text differs: ${entry.text} | ${answerText(result.answer)}`);
    }
    for (const gap of built.unanswered) {
      const tag = `${gap.dashboard}/${gap.block} ${JSON.stringify(gap.state)}`;
      const result = await ask(gap.dashboard, gap.block, gap.state as Record<string, unknown>);
      const ok =
        !("parse" in result) &&
        result.answer !== undefined &&
        !result.diagnostics.some((d) => d.severity === "error");
      if (ok && !("parse" in result)) live.set(tag, result.answer);
      const withheld = gap.diagnostics.some((d) => d.message.startsWith("the page shows no value"));
      if (ok && !withheld) {
        mismatches.push(
          tag +
            " :: unanswered but live answers: " +
            JSON.stringify(gap.diagnostics.map((d) => [d.code, d.message])),
        );
      }
    }
  } finally {
    await executor.close();
  }
  return { built, mismatches, live, report: site.report };
}

const base = (table: string, time: string) => ({ type: "aggregate", table, time });
const config = (timezone: string, extra: Record<string, unknown> = {}) => ({
  ...PROJECT_DEFAULTS,
  name: "attack",
  timezone,
  sources: { orders: { type: "csv", path: "data/orders.csv" } },
  ...extra,
});
const ordersMetrics = {
  "metrics/revenue.yaml": {
    ...metric(
      { ...base("orders", "at"), aggregate: "sum", column: "amount" },
      { type: "currency" },
    ),
    targets: [
      {
        id: "plan",
        label: "Plan",
        grain: "month",
        values: {
          "2026-01-01": 9000,
          "2026-02-01": 9000,
          "2026-03-01": 9500,
          "2026-10-01": 9000,
          "2026-11-01": 9000,
        },
      },
    ],
  },
  "metrics/orders.yaml": metric({ ...base("orders", "at"), aggregate: "count" }),
  "metrics/customers.yaml": metric({
    ...base("orders", "at"),
    aggregate: "count_distinct",
    column: "customer",
  }),
  "metrics/refunds.yaml": metric({
    ...base("orders", "at"),
    aggregate: "count",
    filters: [{ column: "refunded", op: "eq", value: true }],
  }),
  "metrics/aov.yaml": {
    label: "AOV",
    type: "ratio",
    numerator: "revenue",
    denominator: "orders",
    format: { type: "currency", decimals: 2 },
    better: "up",
  },
  "metrics/refund_rate.yaml": {
    label: "Refund rate",
    type: "ratio",
    numerator: "refunds",
    denominator: "orders",
    format: { type: "percent" },
    better: "down",
  },
};
const kpis = [
  { type: "kpi", id: "revenue", metric: "revenue", target: "plan" },
  { type: "kpi", id: "orders", metric: "orders", compare: "previous_year" },
  { type: "kpi", id: "customers", metric: "customers" },
  { type: "kpi", id: "aov", metric: "aov", compare: "none" },
  { type: "kpi", id: "refund_rate", metric: "refund_rate" },
];

function hourly(
  start: string,
  end: string,
  step: number,
  row: (at: Date, i: number) => string[],
): string {
  const out: string[] = [];
  let i = 0;
  for (let t = Date.parse(start); t < Date.parse(end); t += step * 3_600_000)
    out.push(row(new Date(t), i++).join(","));
  return out.join("\n");
}

describe("answers.json equals live answerQuery", () => {
  const zones =
    process.env.HM_SWEEP === "full"
      ? [
          "America/New_York",
          "America/Havana",
          "America/Santiago",
          "Europe/London",
          "Australia/Lord_Howe",
        ]
      : ["America/New_York"];
  for (const tz of zones) {
    it(`periods across DST changes in ${tz}`, async () => {
      const csv =
        "at,customer,region,channel,amount,refunded\n" +
        hourly("2024-12-01T00:00:00Z", "2026-11-10T00:00:00Z", 5, (at, i) => [
          at.toISOString(),
          `C${(i * 31) % 157}`,
          ["US-West", "US-East", "EU"][i % 3] as string,
          ["Direct", "Retail"][Math.floor(i / 3) % 2] as string,
          String(((i * 53) % 240) + 0.25),
          i % 11 === 0 ? "true" : "false",
        ]);
      const options = [
        { to_date: "quarter" },
        { to_date: "year" },
        { to_date: "month" },
        { to_date: "week" },
        { last: 1, unit: "day" },
        { last: 7, unit: "day" },
        { last_complete: "month" },
        { last_complete: "quarter" },
        { start: "2026-03-01", end: "2026-03-20" },
        { start: "2026-10-25", end: "2026-11-15" },
        "last_12_months",
      ];
      const page = (asOf: string) => ({
        title: `P ${asOf}`,
        period: { asOf, range: { to_date: "quarter" }, compare: "previous_period" },
        filters: [{ type: "period", id: "period", options, default: { to_date: "quarter" } }],
        blocks: [{ type: "group", blocks: kpis.slice(0, 3) }, ...kpis.slice(3)],
      });
      const o = await compare({
        "hatchmark.yaml": config(tz, { anchors: { week: "sunday" } }),
        "data/orders.csv": csv,
        ...ordersMetrics,
        "dashboards/spring.yaml": page("2026-03-08"),
        "dashboards/spring2.yaml": page("2026-03-09"),
        "dashboards/sept.yaml": page("2026-09-06"),
        "dashboards/april.yaml": page("2026-04-05"),
        "dashboards/fall.yaml": page("2026-11-01"),
        "dashboards/fall2.yaml": page("2026-10-04"),
        "dashboards/latest.yaml": {
          ...page("2026-11-01"),
          period: { asOf: "latest_data", range: { to_date: "quarter" }, compare: "previous_year" },
        },
      });
      expect(o.built.answers.length).toBeGreaterThan(0);
      expect(o.mismatches).toEqual([]);
    }, 600_000);
  }

  it("selects with null, empty, odd, numeric and boolean values; multi-selects; segments", async () => {
    const regions = ["US-West", "", "EU", "Retail, wholesale", "a=b&c%20d", "Zürich"];
    const csv =
      "at,customer,region,channel,store,is_new,amount,refunded\n" +
      hourly("2025-06-01T00:00:00Z", "2026-11-01T00:00:00Z", 7, (at, i) => [
        at.toISOString(),
        `C${(i * 17) % 89}`,
        i % 13 === 0
          ? '""'
          : (regions[i % regions.length] as string).includes(",")
            ? `"${regions[i % regions.length]}"`
            : (regions[i % regions.length] as string),
        ["Direct", "Retail", "Online"][Math.floor(i / 5) % 3] as string,
        String((i % 4) + 1),
        i % 3 === 0 ? "true" : "false",
        String(((i * 29) % 300) + 0.5),
        i % 7 === 0 ? "true" : "false",
      ]);
    const segs = {
      "segments/big.yaml": { label: "Big", filters: [{ column: "amount", op: "gte", value: 150 }] },
      "segments/direct.yaml": {
        label: "Direct",
        filters: [{ column: "channel", op: "eq", value: "Direct" }],
      },
      "segments/new.yaml": { label: "New", filters: [{ column: "is_new", op: "eq", value: true }] },
      "segments/nullregion.yaml": {
        label: "No region",
        filters: [{ column: "region", op: "is_null" }],
      },
    };
    const o = await compare({
      "hatchmark.yaml": config("America/Chicago"),
      "data/orders.csv": csv,
      ...ordersMetrics,
      ...segs,
      "dashboards/sel.yaml": {
        title: "Selects",
        period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
        filters: [
          {
            type: "period",
            id: "period",
            options: [{ last: 30, unit: "day" }, "last_12_months"],
            default: "last_12_months",
          },
          { type: "select", id: "region", column: "region" },
          {
            type: "segment",
            id: "segment",
            segments: ["big", "direct", "new", "nullregion"],
            default: ["big"],
          },
        ],
        blocks: kpis,
      },
      "dashboards/typed.yaml": {
        title: "Typed selects",
        period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
        filters: [
          { type: "select", id: "store", column: "store", default: 2 },
          { type: "select", id: "fresh", column: "is_new" },
          { type: "segment", id: "segment", segments: ["nullregion", "direct"] },
        ],
        blocks: kpis,
      },
      "dashboards/multi.yaml": {
        title: "Multi",
        period: { asOf: "latest_data", range: "last_12_months", compare: "previous_year" },
        filters: [
          {
            type: "select",
            id: "channel",
            column: "channel",
            multiple: true,
            default: ["Direct", "Online"],
          },
          {
            type: "select",
            id: "listed",
            column: "region",
            options: ["EU", "Zürich", "Nowhere"],
            default: "Nowhere",
          },
          {
            type: "segment",
            id: "segment",
            segments: ["big", "direct", "new"],
            default: ["big", "direct", "new"],
          },
        ],
        blocks: kpis,
      },
      "dashboards/three.yaml": {
        title: "Three segments on",
        period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
        filters: [
          { type: "select", id: "channel", column: "channel", default: "Retail" },
          {
            type: "segment",
            id: "segment",
            segments: ["big", "direct", "new", "nullregion"],
            default: ["big", "direct", "new"],
          },
        ],
        blocks: kpis,
      },
    });
    expect(o.built.answers.length).toBeGreaterThan(0);
    expect(o.mismatches).toEqual([]);
  }, 600_000);

  it("minimal: a select value with no rows in the window, on a count_distinct KPI", async () => {
    const lines = ["at,customer,region,channel,amount,refunded"];
    for (let i = 0; i < 240; i++) {
      const old = i % 4 === 0;
      const at = new Date(
        Date.parse(old ? "2025-01-10T12:00:00Z" : "2026-10-31T12:00:00Z") - (i % 20) * 86_400_000,
      );
      lines.push(
        [
          at.toISOString(),
          `C${i % 23}`,
          old ? "Old" : ["East", "West"][i % 2],
          ["Direct", "Online", "Retail"][i % 3],
          String(i + 1),
          "false",
        ].join(","),
      );
    }
    const kp = [
      { type: "kpi", id: "customers", metric: "customers" },
      { type: "kpi", id: "orders", metric: "orders" },
      { type: "kpi", id: "aov", metric: "aov" },
      { type: "kpi", id: "revenue", metric: "revenue" },
    ];
    const pg = (filters: unknown[]) => ({
      title: "P",
      period: { asOf: "latest_data", range: { last: 30, unit: "day" }, compare: "previous_period" },
      filters,
      blocks: kp,
    });
    const o = await compare({
      "hatchmark.yaml": config("UTC"),
      "data/orders.csv": lines.join("\n"),
      ...ordersMetrics,
      "segments/direct.yaml": {
        label: "Direct",
        filters: [{ column: "channel", op: "eq", value: "Direct" }],
      },
      "dashboards/listed.yaml": pg([
        { type: "select", id: "region", column: "region", options: ["East", "Old"] },
      ]),
      "dashboards/multi_derived.yaml": pg([
        {
          type: "select",
          id: "channel",
          column: "channel",
          multiple: true,
          default: ["Direct", "Online"],
        },
        { type: "select", id: "region", column: "region" },
      ]),
      "dashboards/multi_listed.yaml": pg([
        {
          type: "select",
          id: "channel",
          column: "channel",
          multiple: true,
          default: ["Direct", "Online"],
        },
        { type: "select", id: "region", column: "region", options: ["East", "Old"] },
      ]),
      "dashboards/multi_only.yaml": pg([
        {
          type: "select",
          id: "channel",
          column: "channel",
          multiple: true,
          default: ["Direct", "Online"],
        },
      ]),
      "dashboards/seg_derived.yaml": pg([
        { type: "select", id: "region", column: "region" },
        { type: "segment", id: "segment", segments: ["direct"], default: ["direct"] },
      ]),
    });
    const oracle = await Oracle.open();
    try {
      await oracle.run(
        "CREATE TABLE o AS SELECT * FROM (VALUES " +
          lines
            .slice(1)
            .map((l) => {
              const [at, c, r, ch] = l.split(",");
              return (
                "(TIMESTAMP '" +
                (at as string).replace("T", " ").replace("Z", "") +
                "', '" +
                c +
                "', '" +
                r +
                "', '" +
                ch +
                "')"
              );
            })
            .join(", ") +
          ") t(ts, customer, region, channel)",
      );
      const [{ last } = {}] = await oracle.rows("SELECT max(ts)::DATE::VARCHAR AS last FROM o");
      for (const region of ["East", "West", "Old"]) {
        const [row] = await oracle.rows(
          "SELECT count(DISTINCT customer)::INT AS n FROM o WHERE region = '" +
            region +
            "' AND channel IN ('Direct', 'Online') AND ts >= DATE '" +
            last +
            "' - INTERVAL 29 DAY AND ts < DATE '" +
            last +
            "' + INTERVAL 1 DAY",
        );
        const withheld = o.built.unanswered.find(
          (u) =>
            u.dashboard === "multi_derived" &&
            u.block === "customers" &&
            u.state.filters?.some((f) => "value" in f && f.value === region),
        );
        expect(
          withheld?.diagnostics.map((d) => d.message),
          region,
        ).toEqual([
          'the page shows no value for block "customers" in this state: Can\'t add up across values. Pick one.',
        ]);
        const live = o.live.get(`multi_derived/customers ${JSON.stringify(withheld?.state)}`) as
          | { values?: { value: unknown }[] }
          | undefined;
        expect([region, live?.values?.[0]?.value]).toEqual([region, row?.n]);
      }
    } finally {
      oracle.close();
    }
    expect(o.mismatches).toEqual([]);
  }, 600_000);

  it("formula metrics, empty pages, pages left out of nav, nested groups", async () => {
    const csv =
      "at,customer,region,channel,amount,refunded\n" +
      hourly("2025-06-01T00:00:00Z", "2026-11-01T00:00:00Z", 9, (at, i) => [
        at.toISOString(),
        `C${i % 41}`,
        ["US-West", "EU"][i % 2] as string,
        ["Direct", "Retail"][i % 2] as string,
        String((i % 50) + 1),
        i % 5 === 0 ? "true" : "false",
      ]);
    const o = await compare({
      "hatchmark.yaml": {
        ...config("UTC"),
        sources: {
          orders: { type: "csv", path: "data/orders.csv" },
          empty: { type: "csv", path: "data/empty.csv" },
        },
        nav: [{ group: "Main", pages: ["formula", { page: "nested", label: "Nested" }] }],
      },
      "data/orders.csv": csv,
      "data/empty.csv": "at,customer,region,channel,amount,refunded\n",
      ...ordersMetrics,
      "metrics/blend.yaml": {
        label: "Blend",
        type: "formula",
        expr: "revenue * 2 + orders",
        format: { type: "number" },
        better: "up",
      },
      "metrics/empty_rev.yaml": metric({
        ...base("empty", "at"),
        aggregate: "sum",
        column: "amount",
      }),
      "metrics/empty_orders.yaml": metric({ ...base("empty", "at"), aggregate: "count" }),
      "segments/direct.yaml": {
        label: "Direct",
        filters: [{ column: "channel", op: "eq", value: "Direct" }],
      },
      "dashboards/formula.yaml": {
        title: "Formula",
        period: { asOf: "latest_data", range: "last_90_days", compare: "previous_period" },
        filters: [{ type: "segment", id: "segment", segments: ["direct"] }],
        blocks: [
          { type: "kpi", id: "blend", metric: "blend" },
          { type: "kpi", id: "revenue", metric: "revenue" },
        ],
      },
      "dashboards/only_formula.yaml": {
        title: "Only formula",
        period: { asOf: "latest_data", range: "last_90_days", compare: "previous_period" },
        blocks: [
          { type: "kpi", id: "blend", metric: "blend" },
          { type: "text", id: "note", markdown: "hi" },
        ],
      },
      "dashboards/empty.yaml": {
        title: "Empty",
        period: { asOf: "2026-10-15", range: "last_90_days", compare: "previous_period" },
        filters: [{ type: "select", id: "region", column: "region" }],
        blocks: [
          { type: "kpi", id: "empty_rev", metric: "empty_rev" },
          { type: "kpi", id: "empty_orders", metric: "empty_orders" },
        ],
      },
      "dashboards/empty_fixed.yaml": {
        title: "Empty fixed",
        period: { asOf: "2026-10-15", range: { last: 30, unit: "day" }, compare: "previous_year" },
        filters: [
          {
            type: "period",
            id: "period",
            options: [{ last: 30, unit: "day" }, { to_date: "year" }],
            default: { last: 30, unit: "day" },
          },
        ],
        blocks: [
          { type: "kpi", id: "empty_rev", metric: "empty_rev" },
          { type: "kpi", id: "revenue", metric: "revenue" },
        ],
      },
      "dashboards/nested.yaml": {
        title: "Nested",
        period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
        filters: [{ type: "select", id: "channel", column: "channel", default: "Direct" }],
        blocks: [
          {
            type: "group",
            title: "Outer",
            blocks: [
              { type: "kpi", id: "revenue", metric: "revenue", target: "plan" },
              { type: "group", direction: "column", blocks: [kpis[2], kpis[4]] },
            ],
          },
          { type: "line", id: "trend", metrics: ["revenue"], grain: "month" },
        ],
      },
      "dashboards/outside.yaml": {
        title: "Outside nav",
        period: { asOf: "latest_data", range: "last_12_months", compare: "previous_period" },
        blocks: [kpis[1], kpis[3]],
      },
    });
    const pages = new Set(
      [...o.built.answers, ...o.built.unanswered].map((a) => `${a.dashboard}/${a.block}`),
    );
    expect(pages.size).toBeGreaterThan(0);
    expect(o.mismatches).toEqual([]);
  }, 600_000);

  it("title values the page withholds, ratios on count_distinct, multi-selects with segments and periods", async () => {
    const lines = ["at,customer,region,channel,device,amount,refunded"];
    for (let i = 0; i < 600; i++) {
      const at = new Date(
        Date.parse("2026-10-31T12:00:00Z") - (i % 120) * 86_400_000 - (i % 7) * 3_600_000,
      );
      lines.push(
        [
          at.toISOString(),
          `C${(i * 7) % 61}`,
          ["East", "West"][i % 2],
          ["Direct", "Online", "Retail"][i % 3],
          ["web", "app"][Math.floor(i / 2) % 2],
          String((i % 90) + 1),
          i % 6 === 0 ? "true" : "false",
        ].join(","),
      );
    }
    const blocks = [
      {
        type: "kpi",
        id: "revenue_titled",
        metric: "revenue",
        title: "Revenue from {{customers}} customers ({{customers.change_pct}})",
      },
      { type: "kpi", id: "per_customer", metric: "per_customer" },
      { type: "kpi", id: "customers", metric: "customers", sparkline: true },
      { type: "kpi", id: "orders", metric: "orders", title: "{{orders}} orders, {{aov}} each" },
    ];
    const page = (filters: unknown[]) => ({
      title: "P",
      period: { asOf: "latest_data", range: { last: 30, unit: "day" }, compare: "previous_period" },
      filters,
      blocks,
    });
    const multi = {
      type: "select",
      id: "channel",
      column: "channel",
      multiple: true,
      default: ["Direct", "Online"],
    };
    const region = { type: "select", id: "region", column: "region" };
    const o = await compare({
      "hatchmark.yaml": config("America/New_York"),
      "data/orders.csv": lines.join("\n"),
      ...ordersMetrics,
      "metrics/per_customer.yaml": {
        label: "Per customer",
        type: "ratio",
        numerator: "revenue",
        denominator: "customers",
        format: { type: "currency" },
        better: "up",
      },
      "segments/big.yaml": { label: "Big", filters: [{ column: "amount", op: "gte", value: 40 }] },
      "segments/web.yaml": {
        label: "Web",
        filters: [{ column: "device", op: "eq", value: "web" }],
      },
      "dashboards/region.yaml": page([multi, region]),
      "dashboards/segment.yaml": page([
        multi,
        { type: "segment", id: "segment", segments: ["big", "web"], default: ["big"] },
      ]),
      "dashboards/period.yaml": page([
        {
          type: "period",
          id: "period",
          options: [{ last: 30, unit: "day" }, { to_date: "quarter" }, { last_complete: "month" }],
          default: { last: 30, unit: "day" },
        },
        multi,
      ]),
      "dashboards/two_multi.yaml": page([
        multi,
        { type: "select", id: "device", column: "device", multiple: true, default: ["web", "app"] },
        region,
      ]),
      "dashboards/no_multi.yaml": page([
        region,
        { type: "segment", id: "segment", segments: ["big", "web"] },
      ]),
    });
    expect(o.mismatches).toEqual([]);
    const titled = o.built.unanswered.filter((g) => g.block === "revenue_titled");
    expect(titled.length).toBeGreaterThan(0);
    for (const g of titled)
      expect(g.diagnostics.map((d) => d.message).join("; ")).toMatch(/^the page shows no value/);
    for (const entry of o.built.answers) {
      const values = Object.values(
        (
          entry.answer as {
            block?: { data?: { titleValues?: Record<string, { presetOnly?: true }> } };
          }
        ).block?.data?.titleValues ?? {},
      );
      expect(values.some((v) => v.presetOnly === true)).toBe(false);
    }
  }, 120_000);
});
