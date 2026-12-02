import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { readSegments } from "@hatchmark/render/compiler/state-patch.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { run as cli } from "../../src/cli/main.js";
import {
  type BlockData,
  combinedState,
  customRangeDashboard,
  type DashboardData,
  type KpiData,
  type SegmentData,
  stateKey,
} from "../../src/compiler/index.js";
import { createDuckDbExecutor } from "../../src/node/index.js";
import { answerQuery, parseMetricQuery } from "../../src/query/index.js";
import { PROJECT_DEFAULTS } from "../../src/spec/index.js";
import { buildProject, loadAt, metric, Oracle, removeProjects, writeProject } from "./fixture.js";

vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

function rng(seed: number): () => number {
  let s = (seed * 2654435761) >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const AS_OF = "2026-06-30";
const COUNTRIES = ["US", "CA", "MX", "GB", "DE", ""];
const CUSTOMERS = 36;
const home = (c: number) => (c >= 30 ? null : (COUNTRIES[c % COUNTRIES.length] ?? null));
const customer = (c: number) => `c${String(c).padStart(2, "0")}`;

type Row = [string, string | null, string, string, number];

function rows(): Row[] {
  const random = rng(5);
  const start = Date.parse("2025-01-01T00:00:00Z");
  const end = Date.parse(`${AS_OF}T00:00:00Z`);
  return Array.from({ length: 900 }, () => {
    const c = Math.floor(random() * CUSTOMERS);
    const day = new Date(start + random() * (end - start)).toISOString().slice(0, 10);
    const product = `P${1 + Math.floor(random() * 5)}`;
    return [day, home(c), customer(c), product, Math.floor(random() * 500)];
  });
}

const FIXTURES: Record<string, Row[]> = {
  disjoint: rows(),
  overlap: [...rows(), ["2026-06-20", "US", customer(1), "P1", 10]],
  outside: [...rows(), ["2024-02-01", "US", customer(1), "P1", 10]],
  blanks: [...rows(), ["2026-06-10", null, customer(5), "P2", 10]],
};

const SETS = [
  ["US", "CA"],
  ["US", "GB", "MX"],
  ["CA", "GB", "DE", "MX"],
];
const PRESETS = ["last_30_days", "last_90_days", "last_12_months"];
const PERIOD = { type: "period", id: "period", options: PRESETS, default: "last_12_months" };
const COUNTRY = {
  type: "select",
  id: "country",
  column: "country",
  label: "Country",
  multiple: true,
};

const blocks = (t: string) => [
  { type: "kpi", id: "customers", metric: `customers_${t}` },
  { type: "kpi", id: "orders", metric: `orders_${t}` },
  { type: "kpi", id: "per", metric: `per_${t}` },
  { type: "line", id: "trend", metrics: [`customers_${t}`, `orders_${t}`], grain: "month" },
  { type: "table", id: "by_product", by: ["product"], metrics: [`customers_${t}`, `orders_${t}`] },
  {
    type: "table",
    id: "top",
    by: ["product"],
    metrics: [`customers_${t}`, `orders_${t}`],
    limit: 2,
    other: true,
  },
];
const dashboard = (t: string, country: Record<string, unknown> = {}) => ({
  title: t,
  period: { asOf: AS_OF, range: "last_12_months", compare: "previous_period" },
  filters: [PERIOD, { ...COUNTRY, ...country }],
  blocks: blocks(t),
});

const DASHBOARDS: Record<string, unknown> = {
  ...Object.fromEntries(Object.keys(FIXTURES).map((t) => [t, dashboard(t)])),
  ...Object.fromEntries(
    SETS.map((set, i) => [`disjoint_set${i}`, dashboard("disjoint", { default: set })]),
  ),
};

let root: string;
let oracle: Oracle;
let report: { distinct_sets?: unknown };
const pages = new Map<string, SegmentData>();

async function cliJson(
  ...args: string[]
): Promise<{ code: number; json: Record<string, unknown> }> {
  let stdout = "";
  const code = await cli([...args, "--json", "--cwd", root], {
    stdout: (t) => {
      stdout += t;
    },
    stderr: () => {},
    cwd: root,
    env: {},
    stdoutIsTTY: false,
    isAgent: async () => false,
  });
  return { code, json: JSON.parse(stdout.trim().split("\n").pop() ?? "null") };
}

beforeAll(async () => {
  const metrics = Object.keys(FIXTURES).flatMap((t) => {
    const base = { type: "aggregate", table: t, time: "t" };
    return [
      [
        `metrics/customers_${t}.yaml`,
        metric({ ...base, aggregate: "count_distinct", column: "customer" }),
      ],
      [`metrics/orders_${t}.yaml`, metric({ ...base, aggregate: "count" })],
      [
        `metrics/per_${t}.yaml`,
        metric({ type: "ratio", numerator: `orders_${t}`, denominator: `customers_${t}` }),
      ],
    ];
  });
  root = (
    await writeProject({
      "hatchmark.yaml": {
        ...PROJECT_DEFAULTS,
        name: "distinct",
        timezone: "UTC",
        sources: Object.fromEntries(
          Object.keys(FIXTURES).map((t) => [t, { type: "parquet", path: `data/${t}.parquet` }]),
        ),
      },
      ...Object.fromEntries(metrics),
      ...Object.fromEntries(
        Object.entries(DASHBOARDS).map(([n, s]) => [`dashboards/${n}.yaml`, s]),
      ),
    })
  ).root;
  await mkdir(path.join(root, "data"));
  oracle = await Oracle.open();
  const text = (v: string | null) => (v === null ? "NULL" : `'${v}'`);
  for (const [t, list] of Object.entries(FIXTURES)) {
    const values = list
      .map(([d, c, who, p, a]) => `(DATE '${d}', ${text(c)}, '${who}', '${p}', ${a})`)
      .join(", ");
    await oracle.run(
      `CREATE TABLE ${t} AS SELECT * FROM (VALUES ${values}) v(t, country, customer, product, amount)`,
    );
    await oracle.run(`COPY ${t} TO '${path.join(root, "data", `${t}.parquet`)}' (FORMAT PARQUET)`);
  }
  const built = await cliJson("build");
  expect(built.code, JSON.stringify(built.json).slice(0, 3000)).toBe(0);
  report = built.json;
  for (const name of Object.keys(DASHBOARDS)) {
    const html = await readFile(path.join(root, "dist", name, "index.html"), "utf8");
    const m = html.match(/<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s);
    pages.set(name, readSegments(JSON.parse(m?.[1] ?? "null")));
  }
});

afterAll(async () => {
  oracle?.close();
  await removeProjects();
});

const combine = (name: string, set: readonly string[]) => {
  const data = pages.get(name) as SegmentData;
  const options = data.selects?.find((s) => s.id === "country")?.options ?? [];
  const chosen = options.filter((o) => set.includes(o.key));
  expect(chosen.map((o) => o.key).sort()).toEqual([...set].sort());
  const state = combinedState(
    data.combine as NonNullable<SegmentData["combine"]>,
    stateKey([[]], ""),
    { country: chosen.map((o) => o.key) },
    { country: chosen.map((o) => o.value) },
  );
  if (state === undefined) throw new Error(`no combined state for ${set}`);
  return state;
};

const block = <T extends BlockData>(data: DashboardData | undefined, id: string) =>
  data?.blocks.find((b) => b.id === id) as T | undefined;

const within = (set: readonly string[], span: { start: string; end: string }) =>
  `country IN (${set.map((k) => `'${k}'`).join(", ")}) AND t >= DATE '${span.start}' AND t < DATE '${span.end}'`;

async function distinct(t: string, where: string): Promise<number> {
  const [row] = await oracle.rows(`SELECT count(DISTINCT customer) AS n FROM ${t} WHERE ${where}`);
  return Number(row?.n);
}

describe("distinct counts of a multiple select's sets", () => {
  it("records which sets add up, the same in build --json and check --json", async () => {
    const expected = Object.keys(DASHBOARDS)
      .sort()
      .map((name) => {
        const t = name.startsWith("disjoint") ? "disjoint" : name;
        return {
          dashboard: name,
          filter: "country",
          metric: `customers_${t}`,
          adds_up: t === "disjoint",
        };
      });
    expect(report.distinct_sets).toEqual(expected);
    const checked = await cliJson("check");
    expect(checked.code).toBe(0);
    expect(checked.json.distinct_sets).toEqual(expected);
  });

  it("adds up disjoint values exactly in every preset, like a build of the set", async () => {
    const problems: string[] = [];
    for (const [i, set] of SETS.entries()) {
      const state = combine("disjoint", set);
      const built = Object.values(pages.get(`disjoint_set${i}`)?.states ?? {}).find(
        (s) => (s.select?.country ?? []).length === set.length,
      );
      expect(built, `set ${i}`).toBeDefined();
      for (const preset of PRESETS) {
        const data = state.periods?.presets[preset];
        const want = built?.periods?.presets[preset];
        const kpi = block<KpiData>(data, "customers");
        expect(kpi?.presetOnly, `${set} ${preset}`).toBeUndefined();
        const span = kpi?.current;
        if (span === undefined) throw new Error("no window");
        const sql = await distinct("disjoint", within(set, span));
        if (kpi?.value !== sql) problems.push(`${set} ${preset}: ${kpi?.value} != ${sql}`);
        const kept = (d: DashboardData | undefined) => d?.blocks.filter((b) => b.id !== "top");
        expect(kept(data), `${set} ${preset}`).toEqual(kept(want));
        const top = block<BlockData & { withheld?: { metrics: string[] } }>(data, "top");
        expect(top?.withheld?.metrics, `${set} ${preset}`).toEqual(["customers_disjoint"]);
      }
      expect(state.data).toEqual(state.periods?.presets.last_12_months);
      const custom = state.periods?.custom;
      if (custom === undefined) throw new Error("no custom range data");
      const ranged = customRangeDashboard(custom, "period", {
        start: "2026-02-03",
        end: "2026-05-17",
      });
      const kpi = block<KpiData>(ranged, "customers");
      expect(kpi?.presetOnly).toBe(true);
      expect(kpi?.singleOnly).toBeUndefined();
      expect(kpi?.value).toBeNull();
    }
    expect(problems).toEqual([]);
  });

  it("answers a set through MCP's query with the number the page shows", async () => {
    const { project } = await loadAt(root);
    const config = project.config.spec;
    if (config === undefined) throw new Error("invalid hatchmark.yaml");
    const executor = await createDuckDbExecutor({ root, config });
    try {
      for (const set of SETS) {
        const parsed = parseMetricQuery({
          metrics: ["customers_disjoint"],
          range: "last_90_days",
          as_of: AS_OF,
          compare: "none",
          filters: [{ column: "country", op: "in", values: set }],
        });
        if (parsed.query === undefined) throw new Error(JSON.stringify(parsed.diagnostics));
        const { answer } = await answerQuery(project, parsed.query, executor);
        const shown = block<KpiData>(
          combine("disjoint", set).periods?.presets.last_90_days,
          "customers",
        );
        expect(answer?.values?.[0]?.current, `${set}`).toEqual(shown?.current);
        expect(answer?.values?.[0]?.value, `${set}`).toBe(shown?.value);
      }
    } finally {
      await executor.close();
    }
  });

  it.each([
    ["overlap", "a customer under two countries in the default preset", ["US", "CA"]],
    ["outside", "a customer under two countries only before every preset", ["US", "CA"]],
    ["blanks", "a customer under empty text and under no value", ["US", "CA"]],
  ])("keeps the hint for %s: %s", async (t, _, set) => {
    const problems: string[] = [];
    for (const preset of PRESETS) {
      const data = combine(t, set).periods?.presets[preset];
      const kpi = block<KpiData>(data, "customers");
      expect(kpi?.presetOnly, preset).toBe(true);
      expect(kpi?.singleOnly, preset).toBe("countries");
      expect(kpi?.value, preset).toBeNull();
      const trend = block<BlockData & { withheld?: unknown }>(data, "trend");
      expect(trend?.withheld, preset).toEqual({
        metrics: [`customers_${t}`],
        singleOnly: "countries",
      });
      const orders = block<KpiData>(data, "orders");
      const span = orders?.current;
      if (span === undefined) throw new Error("no window");
      const [row] = await oracle.rows(`SELECT count(*) AS n FROM ${t} WHERE ${within(set, span)}`);
      if (orders?.value !== Number(row?.n))
        problems.push(`${preset}: ${orders?.value} != ${row?.n}`);
    }
    expect(problems).toEqual([]);
  });
});

describe("a distinct count whose values meet on the latest partial day", () => {
  const events = (overlap: boolean) =>
    [
      "t,country,customer",
      "2026-06-10T10:00:00Z,US,c0",
      "2026-06-12T10:00:00Z,US,c1",
      "2026-06-15T10:00:00Z,CA,c2",
      "2026-06-28T09:00:00Z,MX,c3",
      ...(overlap ? ["2026-06-29T10:00:00Z,CA,c0"] : []),
      "2026-06-29T12:00:00Z,US,c4",
    ].join("\n");

  it.each([
    [true, false, null],
    [false, true, 4],
  ])(
    "overlap on the partial day %s: adds up %s, shows %s for US and CA",
    async (overlap, adds, shown) => {
      const { root: at } = await writeProject({
        "hatchmark.yaml": {
          ...PROJECT_DEFAULTS,
          name: "partial",
          timezone: "UTC",
          sources: { events: { type: "csv", path: "events.csv" } },
        },
        "events.csv": `${events(overlap)}\n`,
        "metrics/customers.yaml": metric({
          type: "aggregate",
          table: "events",
          time: "t",
          aggregate: "count_distinct",
          column: "customer",
        }),
        "dashboards/d.yaml": {
          title: "D",
          period: { asOf: "latest_data", range: "month_to_date", compare: "none" },
          filters: [
            {
              type: "period",
              id: "period",
              options: ["month_to_date", "last_30_days"],
              default: "month_to_date",
            },
            COUNTRY,
          ],
          blocks: [{ type: "kpi", id: "customers", metric: "customers" }],
        },
      });
      const built = await buildProject(at);
      expect(built.code).toBe(0);
      expect((built.report as { distinct_sets?: unknown }).distinct_sets).toEqual([
        { dashboard: "d", filter: "country", metric: "customers", adds_up: adds },
      ]);
      const html = await readFile(path.join(at, "dist", "d", "index.html"), "utf8");
      const data = readSegments(
        JSON.parse(
          html.match(
            /<script type="application\/json" data-hm-segments[^>]*>(.*?)<\/script>/s,
          )?.[1] ?? "null",
        ),
      ) as SegmentData;
      const state = combinedState(
        data.combine as NonNullable<SegmentData["combine"]>,
        stateKey([[]], ""),
        { country: ["US", "CA"] },
        { country: ["US", "CA"] },
      );
      const kpi = block<KpiData>(state?.periods?.presets.month_to_date, "customers");
      expect(kpi?.current?.endAt).toBeDefined();
      expect(kpi?.value).toBe(shown);
    },
  );
});
