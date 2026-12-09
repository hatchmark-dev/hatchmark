import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { answerQuery, parseMetricQuery, type QueryAnswer } from "../../src/query/index.js";
import type { Project } from "../../src/spec/index.js";
import { checkReferences } from "../../src/spec/references.js";
import { fromYaml, toYaml } from "../yaml.js";
import { loadAt, Oracle, removeProjects, run, writeProject } from "./fixture.js";

const REGIONS = ["US-West", "US-East", "EU", "APAC"];
const CHANNELS = ["Direct", "Retail", "Online"];
const range = { start: "2026-01-01", end: "2026-07-01" };

function rows(): string[] {
  let seed = 7;
  const next = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const out = ["d,region,channel,amount,refunded"];
  const day = Date.UTC(2025, 0, 1);
  for (let i = 0; i < 546; i++) {
    const d = new Date(day + i * 86_400_000).toISOString().slice(0, 10);
    const n = 1 + Math.floor(next() * 3);
    for (let j = 0; j < n; j++) {
      const region = REGIONS[Math.floor(next() * REGIONS.length)];
      const channel = CHANNELS[Math.floor(next() * CHANNELS.length)];
      const amount = Math.round(next() * 50000) / 100;
      const refunded = next() < 0.12 ? 1 : 0;
      out.push(`${d},${region},${channel},${amount},${refunded}`);
    }
  }
  return out;
}
const ORDERS = rows();

const metric = (body: Record<string, unknown>) => ({
  type: "aggregate",
  table: "orders",
  time: "d",
  label: "Metric",
  better: "up",
  format: { type: "number" },
  ...body,
});
const kpi = (name: string) => ({ type: "kpi", id: name, metric: name });
const blocks = [
  kpi("revenue"),
  kpi("orders"),
  kpi("refund_rate"),
  { type: "line", id: "trend", metrics: ["revenue"], grain: "month", split: "region" },
  { type: "bar", id: "by_channel", metrics: ["revenue"], by: "channel" },
  { type: "table", id: "by_region", by: ["region"], metrics: ["revenue", "refund_rate"] },
];
const page = (extra: Record<string, unknown> = {}) => ({
  title: "Page",
  period: { asOf: "2026-06-30", range, compare: "previous_period" },
  blocks,
  ...extra,
});

const NAV = [
  { page: "plain", label: "Home" },
  { group: "Filtered", pages: ["seg", { page: "sel", label: "Select" }, "per", "multi"] },
  { group: "Other", pages: [{ page: "query", label: "Query page" }] },
];

const FILES = {
  "hatchmark.yaml": {
    version: 1,
    name: "Nav query",
    dataDir: "data",
    metricsDir: "metrics",
    dashboardsDir: "dashboards",
    outDir: "dist",
    locale: "en-US",
    currency: "USD",
    timezone: "UTC",
    telemetry: false,
    sources: { orders: { type: "csv", path: "data/orders.csv" } },
    nav: NAV,
  },
  "data/orders.csv": ORDERS.join("\n"),
  "metrics/revenue.yaml": metric({ aggregate: "sum", column: "amount" }),
  "metrics/orders.yaml": metric({ aggregate: "count" }),
  "metrics/refunds.yaml": metric({ aggregate: "sum", column: "refunded" }),
  "metrics/refund_rate.yaml": {
    label: "Refund rate",
    format: { type: "percent" },
    better: "down",
    type: "ratio",
    numerator: "refunds",
    denominator: "orders",
  },
  "segments/us.yaml": {
    label: "US",
    filters: [{ column: "region", op: "in", values: ["US-West", "US-East"] }],
  },
  "segments/direct.yaml": {
    label: "Direct",
    filters: [{ column: "channel", op: "eq", value: "Direct" }],
  },
  "dashboards/plain.yaml": page(),
  "dashboards/seg.yaml": page({
    filters: [{ type: "segment", id: "seg", segments: ["us", "direct"], default: ["us"] }],
  }),
  "dashboards/sel.yaml": page({
    filters: [{ type: "select", id: "channel", column: "channel", default: "Retail" }],
  }),
  "dashboards/multi.yaml": page({
    filters: [
      { type: "select", id: "region", column: "region", multiple: true, default: ["EU", "APAC"] },
    ],
  }),
  "dashboards/per.yaml": page({
    filters: [
      {
        type: "period",
        id: "period",
        options: [
          { last: 3, unit: "month" },
          { last: 6, unit: "month" },
        ],
        default: { last: 3, unit: "month" },
      },
    ],
  }),
  "dashboards/query.yaml": page({
    filters: [{ type: "select", id: "channel", column: "channel", default: "Direct" }],
  }),
};

const DEFAULT_WHERE: Record<string, string> = {
  plain: "TRUE",
  seg: "region IN ('US-West', 'US-East')",
  sel: "channel = 'Retail'",
  multi: "region IN ('EU', 'APAC')",
  per: "TRUE",
  query: "channel = 'Direct'",
};
const WINDOW: Record<string, [string, string]> = {
  plain: [range.start, range.end],
  seg: [range.start, range.end],
  sel: [range.start, range.end],
  multi: [range.start, range.end],
  per: ["2026-04-01", "2026-07-01"],
  query: [range.start, range.end],
};

let oracle: Oracle;
let navigated: Project;
let bare: Project;
let root: string;
let bareRoot: string;
let executor: Awaited<ReturnType<typeof createDuckDbExecutor>>;
let bareExecutor: Awaited<ReturnType<typeof createDuckDbExecutor>>;

beforeAll(async () => {
  oracle = await Oracle.open();
  const written = await writeProject(FILES);
  expect(written.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  expect(checkReferences(written.project).filter((d) => d.severity === "error")).toEqual([]);
  navigated = written.project;
  root = written.root;
  expect(navigated.config.spec?.nav).toEqual(NAV);
  const { nav: _, ...config } = FILES["hatchmark.yaml"];
  const plain = await writeProject({ ...FILES, "hatchmark.yaml": config });
  bare = plain.project;
  bareRoot = plain.root;
  expect(bare.config.spec?.nav).toBeUndefined();
  executor = await createDuckDbExecutor({ root, config: navigated.config.spec as never });
  bareExecutor = await createDuckDbExecutor({ root: bareRoot, config: bare.config.spec as never });
  await oracle.run(
    "CREATE TABLE orders AS SELECT * FROM (VALUES " +
      ORDERS.slice(1)
        .map((l) => {
          const [d, region, channel, amount, refunded] = l.split(",");
          return `(DATE '${d}', '${region}', '${channel}', ${amount}, ${refunded})`;
        })
        .join(", ") +
      ") AS t(d, region, channel, amount, refunded)",
  );
}, 120_000);
afterAll(async () => {
  await executor.close();
  await bareExecutor.close();
  oracle.close();
  await removeProjects();
});

async function ask(input: Record<string, unknown>, project = navigated): Promise<QueryAnswer> {
  const parsed = parseMetricQuery(input);
  if (parsed.query === undefined) throw new Error(JSON.stringify(parsed.diagnostics));
  const result = await answerQuery(
    project,
    parsed.query,
    project === bare ? bareExecutor : executor,
  );
  expect(
    result.diagnostics.filter((d) => d.severity === "error"),
    JSON.stringify(input),
  ).toEqual([]);
  if (result.answer === undefined) throw new Error("no answer");
  return result.answer;
}

async function both(input: Record<string, unknown>): Promise<QueryAnswer> {
  const withNav = await ask(input);
  expect(JSON.stringify(withNav)).toBe(JSON.stringify(await ask(input, bare)));
  return withNav;
}

async function scalar(sql: string): Promise<number> {
  const [row] = await oracle.rows(sql);
  return Number(row?.v);
}
const within = ([start, end]: [string, string]) => `d >= DATE '${start}' AND d < DATE '${end}'`;
const metricSql: Record<string, string> = {
  revenue: "coalesce(sum(amount), 0)::DOUBLE",
  orders: "count(*)::DOUBLE",
  refund_rate: "(sum(refunded)::DOUBLE / count(*))",
};
const sql = (m: string, where: string) => `SELECT ${metricSql[m]} AS v FROM orders WHERE ${where}`;
const close = (a: unknown, b: number) => expect(Number(a)).toBeCloseTo(b, 6);

describe("query answers on a project with nav match SQL and the nav-less project", () => {
  for (const name of Object.keys(DEFAULT_WHERE)) {
    const w = WINDOW[name] as [string, string];
    const base = `${DEFAULT_WHERE[name]} AND ${within(w)}`;
    it(`answers KPIs on ${name} with the page's defaults`, async () => {
      for (const m of ["revenue", "orders", "refund_rate"]) {
        const answer = await both({ metrics: [m], dashboard: name });
        close(answer.values?.[0]?.value, await scalar(sql(m, base)));
        const block = await both({ dashboard: name, block: m });
        expect(block.values?.[0]?.value).toBe(answer.values?.[0]?.value);
      }
    });

    it(`answers the series and table blocks on ${name}`, async () => {
      const trend = await both({ dashboard: name, block: "trend" });
      const series = trend.series;
      if (series === undefined) throw new Error("no series");
      expect(series.lines.length).toBeGreaterThan(0);
      for (const line of series.lines) {
        for (const [i, bucket] of series.buckets.entries()) {
          const month = bucket.slice(0, 7);
          const expected = await scalar(
            sql(
              "revenue",
              `${base} AND strftime(d, '%Y-%m') = '${month}' AND region = '${line.split}'`,
            ),
          );
          const got = line.values[i];
          if (got === null) expect(expected).toBe(0);
          else close(got, expected);
        }
      }
      const table = await both({ dashboard: name, block: "by_region" });
      const items = table.rows?.items ?? [];
      expect(items.length).toBeGreaterThan(0);
      for (const item of items) {
        const where = `${base} AND region = '${item.key.region}'`;
        close(item.values.revenue?.value, await scalar(sql("revenue", where)));
        close(item.values.refund_rate?.value, await scalar(sql("refund_rate", where)));
      }
      close(table.rows?.total?.values.refund_rate?.value, await scalar(sql("refund_rate", base)));
      const bars = await both({ dashboard: name, block: "by_channel" });
      expect(bars.block?.type).toBe("bar");
    });

    it(`answers a metric series and rows read through ${name}`, async () => {
      const series = await both({ metrics: ["revenue"], dashboard: name, grain: "month" });
      const line = series.series?.lines[0];
      if (line === undefined) throw new Error("no line");
      let total = 0;
      for (const v of line.values) total += Number(v ?? 0);
      close(total, await scalar(sql("revenue", base)));
      const grouped = await both({
        metrics: ["revenue", "refund_rate"],
        by: ["channel"],
        dashboard: name,
      });
      expect((grouped.rows?.items ?? []).length).toBeGreaterThan(0);
      for (const item of grouped.rows?.items ?? []) {
        const where = `${base} AND channel = '${item.key.channel}'`;
        close(item.values.revenue?.value, await scalar(sql("revenue", where)));
        close(item.values.refund_rate?.value, await scalar(sql("refund_rate", where)));
      }
    });
  }

  it("answers filtered, segmented and re-ranged questions through pages", async () => {
    const full = within([range.start, range.end]);
    const seg = await both({ metrics: ["revenue"], dashboard: "seg", segments: ["direct"] });
    close(seg.values?.[0]?.value, await scalar(sql("revenue", `channel = 'Direct' AND ${full}`)));
    const sel = await both({
      metrics: ["revenue"],
      dashboard: "sel",
      filters: [{ column: "channel", op: "eq", value: "Online" }],
    });
    close(sel.values?.[0]?.value, await scalar(sql("revenue", `channel = 'Online' AND ${full}`)));
    const per = await both({
      metrics: ["revenue"],
      dashboard: "per",
      range: { last: 6, unit: "month" },
    });
    close(per.values?.[0]?.value, await scalar(sql("revenue", full)));
    const filtered = await both({
      metrics: ["refund_rate"],
      dashboard: "multi",
      filters: [{ column: "channel", op: "in", values: ["Direct", "Retail"] }],
    });
    close(
      filtered.values?.[0]?.value,
      await scalar(
        sql(
          "refund_rate",
          `region IN ('EU', 'APAC') AND channel IN ('Direct', 'Retail') AND ${full}`,
        ),
      ),
    );
  });

  it("answers questions without a dashboard", async () => {
    const value = await both({ metrics: ["revenue"], range, compare: "none" });
    close(value.values?.[0]?.value, await scalar(sql("revenue", within([range.start, range.end]))));
    await both({ metrics: ["revenue", "orders"], grain: "week" });
    await both({ metrics: ["refund_rate"], by: ["region", "channel"] });
    await both({ metrics: ["revenue"], grain: "month", by: ["region"], segments: ["us"] });
  });

  it("answers the same KPI the page runner shows for every page", async () => {
    for (const name of Object.keys(DEFAULT_WHERE)) {
      const shown = await run(root, navigated, name);
      expect(shown.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      const card = shown.data?.blocks.find((b) => b.id === "revenue") as { value?: unknown };
      const answer = await ask({ metrics: ["revenue"], dashboard: name });
      expect(answer.values?.[0]?.value).toBe(card.value);
    }
  });
});

describe("the CLI on a project with nav", () => {
  async function cliQuery(
    at: string,
    ...args: string[]
  ): Promise<{ code: number; out: Record<string, unknown> }> {
    let stdout = "";
    const code = await cli(["query", ...args, "--cwd", at, "--json"], {
      cwd: at,
      env: {},
      stdout: (t) => {
        stdout += t;
      },
      stderr: () => {},
      stdoutIsTTY: false,
      isAgent: async () => false,
    });
    return { code, out: JSON.parse(stdout) };
  }

  it("answers hatchmark query the same with and without nav", async () => {
    const cases = [
      ["revenue", "--dashboard", "seg"],
      ["revenue", "--dashboard", "query"],
      ["refund_rate", "--dashboard", "multi", "--where", "channel=Direct"],
      ["revenue", "--dashboard", "per", "--range", "2026-02-01..2026-03-31"],
      ["revenue", "--grain", "month", "--by", "region"],
      ["revenue", "orders", "--by", "channel", "--segment", "us"],
      ["--query", JSON.stringify({ dashboard: "sel", block: "by_region" })],
    ];
    for (const args of cases) {
      const a = await cliQuery(root, ...args);
      const b = await cliQuery(bareRoot, ...args);
      expect(a.code, `${args.join(" ")} ${JSON.stringify(a.out.diagnostics)}`).toBe(0);
      expect(JSON.stringify(a.out)).toBe(JSON.stringify(b.out));
    }
    const ranged = (
      await cliQuery(root, "revenue", "--dashboard", "per", "--range", "2026-02-01..2026-03-31")
    ).out as unknown as QueryAnswer;
    close(
      ranged.values?.[0]?.value,
      await scalar(sql("revenue", within(["2026-02-01", "2026-04-01"]))),
    );
  });

  it("answers a query while check still reports a nav entry with an unknown page", async () => {
    const file = path.join(root, "hatchmark.yaml");
    const original = await readFile(file, "utf8");
    const config = fromYaml(original) as Record<string, unknown>;
    await writeFile(file, toYaml({ ...config, nav: [NAV[0], "missing", ...NAV.slice(1)] }));
    try {
      const loaded = await loadAt(root);
      const q = await cliQuery(root, "revenue", "--dashboard", "seg");
      expect(q.code).toBe(0);
      expect((q.out.diagnostics as { code: string }[] | undefined) ?? []).toEqual([]);
      expect(checkReferences(loaded.project).map((d) => d.code)).toEqual(["HM2062"]);
    } finally {
      await writeFile(file, original);
    }
  });
});
